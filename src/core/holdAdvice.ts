import { HOLD_CHOICES, type AutoTestTrade } from './autoBacktest'

/**
 * The Advisor's hold-limit answer. The app works it out itself, so every answer has one: the auto-bots' kept 1-minute
 * days replayed at each hold limit, and a change recommended only when it did better in both halves of those days, so
 * one lucky stretch can't decide it. The replay takes every trade: it doesn't know the most open auto positions.
 */

export interface HoldAdviceRow {
  holdMin: number
  trades: number
  net: number
  /** The net of the older and of the newer half of the days */
  older: number
  newer: number
}
export interface HoldAdvice {
  /** change: another limit did better in both halves; keep: none did; few: too little to judge; none: no history kept */
  verdict: 'change' | 'keep' | 'few' | 'none'
  /** The hold limit in use when it was worked out, and the one to use (the same unless the verdict is change) */
  current: number
  recommended: number
  /** The first and last day replayed, and the first day of the newer half; '' with no history */
  from: string
  to: string
  newerFrom: string
  /** How many auto-bots were replayed, and whether only the ones switched on were (all of them when none is on) */
  bots: number
  onOnly: boolean
  rows: HoldAdviceRow[]
  /** The trades sold at the limit in use: how many, how many of them won, and their net */
  atLimit: { count: number; wins: number; net: number }
  /** Where the change to apply is among the answer's suggestions; null when there is nothing to apply */
  suggestion: number | null
}

/** With fewer trades than this at the limit in use, or fewer days, no limit is judged. */
export const HOLD_MIN_TRADES = 20
export const HOLD_MIN_DAYS = 4

/** The limits compared: the usual ones and the one in use. */
export const holdChoices = (current: number) => [...new Set([...HOLD_CHOICES, current])].sort((x, y) => x - y)

const sum = (list: Pick<AutoTestTrade, 'net'>[]) => Math.round(list.reduce((n, t) => n + t.net, 0) * 100) / 100

/** `byHold`: every bot's replayed trades at each limit, the one in use included. `days`: every day replayed, traded or not. */
export function holdAdvice(byHold: Map<number, AutoTestTrade[]>, days: Iterable<string>, current: number, o: { bots: number; onOnly: boolean }): HoldAdvice {
  const span = [...new Set(days)].sort()
  const newerFrom = span[Math.floor(span.length / 2)] ?? ''
  const rows = [...byHold]
    .sort(([x], [y]) => x - y)
    .map(([holdMin, list]) => ({
      holdMin,
      trades: list.length,
      net: sum(list),
      older: sum(list.filter((t) => t.day < newerFrom)),
      newer: sum(list.filter((t) => t.day >= newerFrom)),
    }))
  const sold = (byHold.get(current) ?? []).filter((t) => t.exit === 'hold')
  const out: HoldAdvice = {
    verdict: 'none',
    current,
    recommended: current,
    from: span[0] ?? '',
    to: span[span.length - 1] ?? '',
    newerFrom,
    ...o,
    rows: span.length ? rows : [],
    atLimit: { count: sold.length, wins: sold.filter((t) => t.net > 0).length, net: sum(sold) },
    suggestion: null,
  }
  const now = rows.find((r) => r.holdMin === current)
  if (!span.length || !now) return out
  if (now.trades < HOLD_MIN_TRADES || span.length < HOLD_MIN_DAYS) return { ...out, verdict: 'few' }
  const better = rows.filter((r) => r.older > now.older && r.newer > now.newer)
  if (!better.length) return { ...out, verdict: 'keep' }
  return { ...out, verdict: 'change', recommended: better.reduce((x, y) => (y.net > x.net ? y : x)).holdMin }
}

const money = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** The answer in plain words, for the page, the suggestion's reason and the AI. */
export function holdWords(h: HoldAdvice): string {
  const at = (m: number) => h.rows.find((r) => r.holdMin === m)
  const now = at(h.current)
  const to = at(h.recommended)
  if (h.verdict === 'none' || !now || !to) return 'The hold limit can’t be judged: no 1-minute history is kept for the auto-bots. Run a 20-day test under Auto → Backtest, then ask again.'
  if (h.verdict === 'few') return `Too little to judge the hold limit: ${now.trades} replayed trade${now.trades === 1 ? '' : 's'}, ${h.from === h.to ? h.from : `${h.from} to ${h.to}`}. Keep ${h.current} minutes for now.`
  const sold = h.atLimit.count ? ` At ${h.current} minutes, ${h.atLimit.count} trades were sold at the limit: ${h.atLimit.wins} won, ${money(h.atLimit.net)} in all.` : ''
  if (h.verdict === 'keep') return `Keep ${h.current} minutes: no other limit did better in both halves of the days.${sold}${now.net < 0 ? ` The bots lose at ${h.current} minutes too, so the hold limit alone won’t make them profitable.` : ''}`
  const still = to.net < 0 ? ` The bots still lose at ${h.recommended} minutes: this loses less, it does not make them profitable.` : ''
  return `${h.recommended} minutes did better than ${h.current} in both halves of the days: ${money(to.net)} instead of ${money(now.net)}.${sold}${still}`
}
