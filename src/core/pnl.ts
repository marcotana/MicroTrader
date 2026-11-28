import { BACKTEST_DEFAULTS } from './backtest'
import { OPEN_MIN, et } from './indicators'

/** One execution of an app order, from TWS. */
export interface Fill {
  execId: string
  tradeId: string
  side: 'BUY' | 'SELL'
  shares: number
  price: number
  at: number
  /** What IBKR charged, when TWS reported it */
  commission: number | null
}

/** IBKR fixed pricing, as the backtest charges it: $0.005 a share, at least $1 an order. */
export const estCommission = (shares: number) => Math.max(BACKTEST_DEFAULTS.minCommission, shares * BACKTEST_DEFAULTS.commissionPerShare)

export interface TradeResult {
  bought: number
  sold: number
  /** Share-weighted average prices */
  entryPrice: number | null
  exitPrice: number | null
  enteredAt: number | null
  exitedAt: number | null
  commission: number
  /** Known once the shares sold match the shares bought: a mismatch means fills are missing or doubled */
  realized: number | null
}

const avg = (fs: Fill[]) => {
  const n = fs.reduce((a, f) => a + f.shares, 0)
  return n ? fs.reduce((a, f) => a + f.shares * f.price, 0) / n : null
}

/**
 * IBKR reports a corrected execution under the same id with a new last part ("….01.01" then "….01.02"): the latest
 * report replaces the earlier ones.
 */
function latestReports(fills: Fill[]): Fill[] {
  const byBase = new Map<string, Fill>()
  for (const f of fills) {
    const dot = f.execId.lastIndexOf('.')
    const base = dot > 0 ? f.execId.slice(0, dot) : f.execId
    const had = byBase.get(base)
    if (!had || f.execId > had.execId) byBase.set(base, f)
  }
  return [...byBase.values()]
}

/** What IBKR charged; fills without a commission report are estimated together per side, since the minimum is per order. */
function commissionOf(fs: Fill[]): number {
  const known = fs.reduce((a, f) => a + (f.commission ?? 0), 0)
  const unreported = fs.filter((f) => f.commission == null).reduce((a, f) => a + f.shares, 0)
  return known + (unreported ? estCommission(unreported) : 0)
}

export function tradeResult(all: Fill[]): TradeResult {
  const fills = latestReports(all)
  const buys = fills.filter((f) => f.side === 'BUY')
  const sells = fills.filter((f) => f.side === 'SELL')
  const bought = buys.reduce((a, f) => a + f.shares, 0)
  const sold = sells.reduce((a, f) => a + f.shares, 0)
  const entryPrice = avg(buys)
  const exitPrice = avg(sells)
  const commission = commissionOf(buys) + commissionOf(sells)
  const realized = bought > 0 && sold === bought && entryPrice != null && exitPrice != null ? sold * exitPrice - bought * entryPrice - commission : null
  return {
    bought,
    sold,
    entryPrice,
    exitPrice,
    enteredAt: buys.length ? Math.min(...buys.map((f) => f.at)) : null,
    exitedAt: sells.length ? Math.max(...sells.map((f) => f.at)) : null,
    commission,
    realized,
  }
}

/** P&L of the shares still held at the market price, after the commissions paid so far. */
export function openPnl(r: TradeResult, marketPrice: number | null): number | null {
  if (marketPrice == null || r.entryPrice == null) return null
  return (marketPrice - r.entryPrice) * (r.bought - r.sold) - r.commission
}

export interface BotPnl {
  booked: number
  open: number
  total: number
  /** Closed trades whose P&L is known */
  closed: number
  wins: number
  /** Closed trades whose fills are missing or don't add up: left out of every total */
  unknown: number
  openTrades: number
  /** Open trades holding shares that TWS gave no market price for: their open P&L is left out */
  unpriced: number
}
export const emptyPnl = (): BotPnl => ({ booked: 0, open: 0, total: 0, closed: 0, wins: 0, unknown: 0, openTrades: 0, unpriced: 0 })

export function summarize(trades: { bot: string; status: string; result: TradeResult; marketPrice: number | null }[]): Record<string, BotPnl> {
  const out: Record<string, BotPnl> = {}
  for (const t of trades) {
    const b = (out[t.bot] ??= emptyPnl())
    // A trade marked cancelled that has fills was filled and stopped out between two looks at TWS.
    if (t.status === 'closed' || (t.status === 'cancelled' && t.result.bought > 0)) {
      if (t.result.realized == null) b.unknown++
      else {
        b.closed++
        b.booked += t.result.realized
        if (t.result.realized > 0) b.wins++
      }
    } else if (t.status === 'open') {
      b.openTrades++
      const v = openPnl(t.result, t.marketPrice)
      if (v == null && t.result.bought > t.result.sold) b.unpriced++
      b.open += v ?? 0
    }
  }
  for (const b of Object.values(out)) b.total = b.booked + b.open
  return out
}

export type Range = '1D' | '1W' | '1M' | 'All'
export const RANGES: Range[] = ['1D', '1W', '1M', 'All']

/** 9:30 am ET on the ET day `day` (YYYY-MM-DD), whatever daylight saving says. */
function openOf(day: string): number {
  const est = Date.parse(`${day}T14:30:00Z`)
  return et(est).min === OPEN_MIN ? est : Date.parse(`${day}T13:30:00Z`)
}

/** Where a chart range starts. 1D is the latest session that has begun. */
export function rangeStart(range: Range, now: number, first: number | null): number {
  if (range === '1W') return now - 7 * 864e5
  if (range === '1M') return now - 30 * 864e5
  if (range === 'All') return first ?? now - 864e5
  for (let k = 0; k < 7; k++) {
    const e = et(now - k * 864e5)
    if (e.dow < 1 || e.dow > 5) continue
    const start = openOf(e.day)
    if (start <= now) return start
  }
  return now - 864e5
}
