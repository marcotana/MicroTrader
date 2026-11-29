import { et } from './indicators'
import { openPnl, type Fill, type TradeResult } from './pnl'
import type { LossWindow } from './settings'

/**
 * Spending caps, loss limits and wash-sale blocks, worked out from the app's trades and their fills. Shared by the
 * server (which enforces them) and the page (which shows how much of each is used). Windows are calendar windows in
 * New York time: the day from midnight, the week from Monday, the month from the 1st.
 */

export interface LimitTrade {
  id: string
  symbol: string
  bot: string
  status: string
  shares: number
  /** Entry limit price */
  limit: number
  openedAt: number
  /** When the app saw the trade end; the exit time when no sell fill was recorded */
  closedAt: number | null
  result: TradeResult
  /** TWS price now; null when unknown */
  marketPrice: number | null
  fills: Fill[]
}

/** Midnight in New York on the calendar day `day` (YYYY-MM-DD), whatever daylight saving says. */
function midnightOf(day: string): number {
  const est = Date.parse(`${day}T05:00:00Z`)
  return et(est).min === 0 ? est : Date.parse(`${day}T04:00:00Z`)
}
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10)

function startDay(w: LossWindow, now: number): string {
  const e = et(now)
  if (w === 'day') return e.day
  if (w === 'week') return addDays(e.day, -((e.dow + 6) % 7))
  return `${e.day.slice(0, 7)}-01`
}
export const windowStart = (w: LossWindow, now: number): number => midnightOf(startDay(w, now))
export const windowKey = (w: LossWindow, now: number): string => `${w}:${w === 'month' ? startDay(w, now).slice(0, 7) : startDay(w, now)}`
/** When the window holding `now` ends: the next one's start. */
export function windowEnd(w: LossWindow, now: number): number {
  const s = startDay(w, now)
  return windowStart(w, Date.parse(`${addDays(s, w === 'day' ? 1 : w === 'week' ? 7 : 32)}T12:00:00Z`))
}
export const WINDOW_LABEL: Record<LossWindow, string> = { day: 'today', week: 'this week', month: 'this month' }

const filledCost = (r: TradeResult) => (r.bought && r.entryPrice != null ? r.bought * r.entryPrice : 0)
/** A trade that was filled is closed once it has ended, even if the app saw it as cancelled (stopped out between looks). */
const isClosed = (t: LimitTrade) => t.status === 'closed' || (t.status === 'cancelled' && t.result.bought > 0)
const exitTime = (t: LimitTrade) => t.result.exitedAt ?? t.closedAt

/**
 * What an entry cost: working entries at their limit, filled ones at what was filled. A trade that filled (open or
 * closed) before its fills were recorded counts at its limit, so a cap can't be overshot while fills are on their way.
 */
const entryCost = (t: LimitTrade) =>
  t.status === 'working' || ((t.status === 'open' || t.status === 'closed') && !t.result.bought) ? t.shares * t.limit : filledCost(t.result)

/** New money put into entries sent at or after `from`. */
export function spentSince(trades: LimitTrade[], from: number): number {
  return trades.filter((t) => t.openedAt >= from).reduce((a, t) => a + entryCost(t), 0)
}

/** What is in the market now, at cost: working entries at their limit, open trades' shares still held at their entry. */
export function inMarket(trades: LimitTrade[]): number {
  return trades.reduce((a, t) => {
    if (t.status === 'working' || (t.status === 'open' && !t.result.bought)) return a + t.shares * t.limit
    if (t.status === 'open' && t.result.entryPrice != null) return a + Math.max(0, t.result.bought - t.result.sold) * t.result.entryPrice
    return a
  }, 0)
}

export interface WindowLoss {
  /** P&L in the window, after commissions; negative is a loss */
  pnl: number
  /** Trades whose fills are missing or whose starting price couldn't be read */
  leftOut: number
  /** Open trades holding shares with no market price yet */
  unpriced: number
}

const commissionSince = (fills: Fill[], from: number, est: number) => fills.filter((f) => f.at >= from).reduce((a, f) => a + (f.commission ?? est), 0)

/**
 * P&L of a scope's trades over a window. 'window' counts only what happened since the window started: a trade entered
 * before it starts from `refPrice` (the stock's close at the window start). 'whole' counts trades closed in the window
 * at their whole booked P&L, and open trades at their whole open P&L.
 */
export function windowLoss(trades: LimitTrade[], from: number, count: 'window' | 'whole', refPrice: (symbol: string) => number | null): WindowLoss {
  const out: WindowLoss = { pnl: 0, leftOut: 0, unpriced: 0 }
  for (const t of trades) {
    const r = t.result
    const closed = isClosed(t)
    const open = t.status === 'open'
    if (closed) {
      const x = exitTime(t)
      if (x == null || x < from) continue
    } else if (!open) continue
    const held = r.bought - r.sold
    if (count === 'whole') {
      if (closed) {
        if (r.realized == null) out.leftOut++
        else out.pnl += r.realized
      } else {
        const v = openPnl(r, t.marketPrice)
        if (v == null) {
          if (held > 0) out.unpriced++
        } else out.pnl += v
      }
      continue
    }
    if (closed && r.realized == null) {
      out.leftOut++
      continue
    }
    // Nothing bought: nothing gained or lost.
    if (r.entryPrice == null) continue
    const before = r.enteredAt != null && r.enteredAt < from
    const start = before ? refPrice(t.symbol) : r.entryPrice
    if (start == null) {
      out.leftOut++
      continue
    }
    if (open && held > 0 && t.marketPrice == null) {
      out.unpriced++
      continue
    }
    // Estimated commissions are spread per fill here; small next to the moves a loss limit is about.
    const est = 1
    let pnl = -commissionSince(t.fills, from, est)
    if (r.sold && r.exitPrice != null && (r.exitedAt ?? 0) >= from) pnl += r.sold * (r.exitPrice - start)
    if (open && held > 0) pnl += held * (t.marketPrice! - start)
    out.pnl += pnl
  }
  out.pnl = Math.round(out.pnl * 100) / 100
  return out
}

const WASH_DAYS = 31
/**
 * Stocks no bot may buy because an app trade in them closed at a loss in the last 31 days, with when the block ends.
 * A trade whose result isn't known counts as a loss, unless its average exit was at or above its average entry.
 */
export function washBlocks(trades: LimitTrade[], now: number): Map<string, { until: number; soldAt: number }> {
  const out = new Map<string, { until: number; soldAt: number }>()
  for (const t of trades) {
    if (!isClosed(t)) continue
    const soldAt = exitTime(t)
    if (soldAt == null) continue
    const r = t.result
    const loss = r.realized != null ? r.realized < 0 : !(r.exitPrice != null && r.entryPrice != null && r.exitPrice >= r.entryPrice)
    if (!loss) continue
    const until = soldAt + WASH_DAYS * 864e5
    if (until <= now) continue
    if ((out.get(t.symbol)?.soldAt ?? -1) < soldAt) out.set(t.symbol, { until, soldAt })
  }
  return out
}

export interface CapUse {
  label: string
  used: number
  cap: number
  /** When the window ends and the cap is free again */
  lifts: number | null
}
/** How much of each new-money cap that is set is used now. */
export function capUses(trades: LimitTrade[], caps: { perDay: number | null; perWeek: number | null; perMonth: number | null }, now: number): CapUse[] {
  const out: CapUse[] = []
  for (const [w, cap] of [['day', caps.perDay], ['week', caps.perWeek], ['month', caps.perMonth]] as [LossWindow, number | null][]) {
    if (cap == null) continue
    out.push({ label: WINDOW_LABEL[w], used: Math.round(spentSince(trades, windowStart(w, now)) * 100) / 100, cap, lifts: windowEnd(w, now) })
  }
  return out
}
