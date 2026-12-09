import { AUTO_FROM_MIN, AUTO_UNTIL_MIN, spreadMax, entryCheck, roundTrip, type AutoListId, type AutoSettings } from './auto'
import type { AutoStrategy } from './autoStrategies'
import { et } from './indicators'
import type { Bar } from './types'

export interface AutoBacktestResult {
  net: number
  gross: number
  fees: number
  trades: number
  wins: number
  /** The lowest day's net; 0 when no day traded */
  worstDay: number
}

/** Why a replayed trade was sold: its stop, its target, the hold limit, the 3:55 pm close-out, or the data ending. */
export type AutoTestExit = 'stop' | 'target' | 'hold' | 'close' | 'end'
export interface AutoTestTrade {
  symbol: string
  day: string
  /** The signal bar's time (the buy) and the bar it was sold on */
  t: number
  tOut: number
  buy: number
  sell: number
  shares: number
  /** After fees */
  net: number
  exit: AutoTestExit
}
export interface AutoBacktestDetail extends AutoBacktestResult {
  /** In time order */
  tradeList: AutoTestTrade[]
  /** Days that traded, oldest first */
  days: { day: string; net: number; trades: number }[]
  /** The largest drop from a high in the running total after fees, in dollars (0 when it never fell) */
  maxDrawdown: number
  /** The stocks' own average change over the trading window (9:35 to 3:45), in percent; null with no bars */
  buyHold: number | null
}
/** One symbol's 1-minute bars for one day, oldest first. */
export interface AutoTestRun {
  symbol: string
  day: string
  bars: Bar[]
}

/** Where a test takes its symbols from: each bot's own list for each day, these instead, or its own plus these. */
export type AutoTestSymbols = 'own' | 'instead' | 'plus'
/** The periods a test can cover, in trading days back from yesterday. */
export const AUTO_TEST_PERIODS = [1, 3, 5, 10, 20] as const
/** Extra symbols a test can add, at most. */
export const AUTO_TEST_MAX_SYMBOLS = 30
/** One run of a test batch: one bot's numbers over one period, as stored and listed. */
export interface AutoTestRow {
  id: string
  batch: string
  at: number
  bot: string
  botName: string
  strategy: string
  list: AutoListId
  /** Run with the unsaved numbers from the bot's card */
  draft: boolean
  params: Record<string, number>
  period: number
  /** The first and last day replayed */
  from: string
  to: string
  mode: AutoTestSymbols
  extra: string[]
  /** Distinct symbols replayed */
  symbols: number
  net: number
  gross: number
  fees: number
  trades: number
  wins: number
  worstDay: number
  maxDrawdown: number
  buyHold: number | null
  /** Money in auto positions at once when it ran: the % column is the net against it */
  budget: number
  /** Days of a scanner list that had none saved, so today's was used */
  fallbackDays: number
  /** History requests TWS refused: those symbol-weeks are missing */
  missing: number
  /** It counted towards going live (20 days, saved numbers, own list) */
  counts: boolean
}
/** One hold limit's result on a run's days: what the same test would have made with positions held this long at most. */
export interface HoldRow {
  holdMin: number
  /** The hold limit the run itself used */
  current: boolean
  net: number
  trades: number
  wins: number
  exits: Partial<Record<AutoTestExit, { count: number; net: number }>>
}
/**
 * `holds` and `universe` are missing on runs saved before hold limits were compared. `universe` is every symbol-day
 * the run replayed ([symbol, day], traded or not), so a suggested change can be replayed on exactly the same history.
 */
export type AutoTestDetail = Pick<AutoBacktestDetail, 'tradeList' | 'days'> & { holds?: HoldRow[]; universe?: [string, string][] }
/** The hold limits a test is replayed at, in minutes. */
export const HOLD_CHOICES = [5, 10, 15, 20, 30, 45, 60] as const

const CLOSE_ALL_MIN = 15 * 60 + 55
const cents = (v: number) => Math.round(v * 100) / 100

/** A replay's trades counted by why they were sold, with each exit's net after fees. */
export function exitTotals(trades: Pick<AutoTestTrade, 'exit' | 'net'>[]): HoldRow['exits'] {
  const out: HoldRow['exits'] = {}
  for (const t of trades) {
    const x = (out[t.exit] ??= { count: 0, net: 0 })
    x.count++
    x.net += t.net
  }
  for (const x of Object.values(out)) x.net = cents(x.net)
  return out
}

/**
 * The same replay at each hold limit (HOLD_CHOICES, plus the one in use), everything else unchanged: what the hold
 * limit alone does to the result, and where the trades it no longer sells end up (their stop, their target, 3:55 pm).
 */
export function holdSweep(runs: AutoTestRun[], s: AutoStrategy, p: Record<string, number>, a: AutoSettings, list: AutoListId): HoldRow[] {
  const mins = [...new Set([...HOLD_CHOICES, a.limits.holdMin])].sort((x, y) => x - y)
  return mins.map((holdMin) => {
    const r = backtestAutoDetail(runs, s, p, { ...a, limits: { ...a.limits, holdMin } }, list)
    return { holdMin, current: holdMin === a.limits.holdMin, net: cents(r.net), trades: r.trades, wins: r.wins, exits: exitTotals(r.tradeList) }
  })
}

/** The totals only, for callers that have plain days of bars. */
export function backtestAuto(barsByDay: Bar[][], s: AutoStrategy, p: Record<string, number>, a: AutoSettings, list: AutoListId): AutoBacktestResult {
  const { net, gross, fees, trades, wins, worstDay } = backtestAutoDetail(barsByDay.map((bars) => ({ symbol: '', day: '', bars })), s, p, a, list)
  return { net, gross, fees, trades, wins, worstDay }
}

/**
 * Replays one auto-bot over symbol-days of 1-minute bars, one position at a time per symbol-day.
 * The spread is taken as half the list's spread limit: buys fill at the signal bar's close plus half of it, market
 * sells (stop, hold limit, 3:55 pm) at the price minus half of it, and the target fills at the target. When a bar
 * touches both the stop and the target, the stop is assumed. Sizes and the fee check are the live ones.
 */
export function backtestAutoDetail(runs: AutoTestRun[], s: AutoStrategy, p: Record<string, number>, a: AutoSettings, list: AutoListId): AutoBacktestDetail {
  const out: AutoBacktestDetail = { net: 0, gross: 0, fees: 0, trades: 0, wins: 0, worstDay: 0, tradeList: [], days: [], maxDrawdown: 0, buyHold: null }
  const params = { ...s.defaults, ...p }
  // Days are keyed by the run's day; plain runs (no day) are each their own day.
  const byDay = new Map<string, { net: number; trades: number }>()
  const changes: number[] = []
  runs.forEach(({ symbol, day, bars }, k) => {
    const dayKey = day || `#${k}`
    const inWindow = bars.filter((b) => et(b.t).min >= AUTO_FROM_MIN && et(b.t).min < AUTO_UNTIL_MIN)
    if (inWindow.length && inWindow[0].o > 0) changes.push((inWindow[inWindow.length - 1].c / inWindow[0].o - 1) * 100)
    for (let i = 0; i < bars.length; i++) {
      const min = et(bars[i].t).min
      if (min < AUTO_FROM_MIN || min >= AUTO_UNTIL_MIN) continue
      const sig = s.evaluate(bars, i, params)
      if (!sig) continue
      const half = (bars[i].c * spreadMax(list, bars[i].c)) / 4
      const buy = bars[i].c + half
      const check = entryCheck({ ...sig, bid: bars[i].c - half, ask: buy, list }, a.limits.maxTotal, a, 1)
      if (!check.ok) continue
      let sell: number | null = null
      let exit: AutoTestExit = 'end'
      let j = i + 1
      for (; j < bars.length; j++) {
        const b = bars[j]
        if (b.l <= sig.stop) [sell, exit] = [sig.stop - half, 'stop']
        else if (b.h >= sig.target) [sell, exit] = [sig.target, 'target']
        else if (et(b.t).min >= CLOSE_ALL_MIN) [sell, exit] = [b.c - half, 'close']
        else if (b.t - bars[i].t >= a.limits.holdMin * 60_000) [sell, exit] = [b.c - half, 'hold']
        if (sell != null) break
      }
      // Data ended with the trade open: sold at the last close.
      if (sell == null) {
        j = bars.length - 1
        sell = bars[j].c - half
      }
      const gross = (sell - buy) * check.shares
      const fees = roundTrip(check.shares, buy, sell, a.fees)
      const net = gross - fees
      out.gross += gross
      out.fees += fees
      out.net += net
      out.trades++
      if (net > 0) out.wins++
      out.tradeList.push({ symbol, day, t: bars[i].t, tOut: bars[j].t, buy, sell, shares: check.shares, net, exit })
      const d = byDay.get(dayKey) ?? { net: 0, trades: 0 }
      byDay.set(dayKey, { net: d.net + net, trades: d.trades + 1 })
      i = j
    }
  })
  out.tradeList.sort((x, y) => x.t - y.t)
  out.days = [...byDay].map(([day, d]) => ({ day, ...d })).sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0))
  out.worstDay = out.days.length ? Math.min(...out.days.map((d) => d.net)) : 0
  let total = 0
  let high = 0
  for (const t of out.tradeList) {
    total += t.net
    high = Math.max(high, total)
    out.maxDrawdown = Math.max(out.maxDrawdown, high - total)
  }
  out.buyHold = changes.length ? changes.reduce((n, c) => n + c, 0) / changes.length : null
  return out
}
