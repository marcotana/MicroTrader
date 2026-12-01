import { et } from '../src/core/indicators.ts'
import type { Bar, Timeframe } from '../src/core/types.ts'

export interface Dividend {
  /** Ex-date, epoch ms */
  t: number
  amount: number
}
type Chart = {
  chart?: {
    result?: {
      timestamp?: number[]
      indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] }
      events?: { dividends?: Record<string, { amount?: number; date?: number }> }
    }[]
    error?: { description?: string } | null
  }
}
const dividendsOf = (r: NonNullable<NonNullable<Chart['chart']>['result']>[number]): Dividend[] =>
  Object.values(r.events?.dividends ?? {})
    .filter((d) => typeof d.amount === 'number' && typeof d.date === 'number')
    .map((d) => ({ t: d.date! * 1000, amount: d.amount! }))

/**
 * Daily bars with each dividend on the bar of its ex-date (or the next bar, when that day had none). Any `div` the
 * bars already carry is replaced, so applying it again after merging new bars never counts a dividend twice.
 */
export function withDividends(bars: Bar[], divs: Dividend[]): Bar[] {
  const at = new Map<number, number>()
  for (const d of divs) {
    const day = et(d.t).day
    const k = bars.findIndex((b) => et(b.t).day >= day)
    if (k >= 0) at.set(k, (at.get(k) ?? 0) + d.amount)
  }
  return bars.map((b, k) => {
    const { div: _old, ...rest } = b
    return at.has(k) ? { ...rest, div: at.get(k) } : rest
  })
}

/** Two years of dividends from Yahoo's chart endpoint (unofficial). */
export async function yahooDividends(symbol: string, f: typeof fetch = fetch): Promise<Dividend[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?interval=1d&range=2y&events=div`
  const res = await f(url, { headers: { 'User-Agent': 'Mozilla/5.0 (local research tool)' }, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`Yahoo answered ${res.status} for ${symbol}`)
  const r = ((await res.json()) as Chart).chart?.result?.[0]
  if (!r) throw new Error(`No data for ${symbol}`)
  return dividendsOf(r)
}

/**
 * Bars from Yahoo Finance's chart endpoint: unofficial and free, used for backtests (60 days of 5-minute bars, 2
 * years of daily) and as the fallback when TWS isn't connected. It can change or rate-limit without notice; the page
 * says which source each set of bars came from.
 */
/** Yahoo writes class shares with a dash: BRK.B is BRK-B. */
export const yahooSymbol = (s: string) => s.replace(/\./g, '-')

/** Yahoo's spans, longest first: on a 422 (the stock hasn't traded that long, a new listing) the next shorter one is tried. */
const SPANS: Record<Timeframe, string[]> = { '5m': ['60d', '1mo', '5d'], '1d': ['10y', '5y', '2y', '1y', '6mo', '3mo', '1mo'] }

/** `range` is Yahoo's span (60d at most for 5-minute bars; 2y by default for daily, 5y for long backtests). */
export async function yahooBars(symbol: string, tf: Timeframe, f: typeof fetch = fetch, range?: string): Promise<Bar[]> {
  const first = range ?? (tf === '5m' ? '60d' : '2y')
  const at = SPANS[tf].indexOf(first)
  const spans = at < 0 ? [first] : SPANS[tf].slice(at)
  let res: Response | undefined
  for (const span of spans) {
    const q = tf === '5m' ? `interval=5m&range=${span}` : `interval=1d&range=${span}&events=div`
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?${q}&includePrePost=false`
    res = await f(url, { headers: { 'User-Agent': 'Mozilla/5.0 (local research tool)' }, signal: AbortSignal.timeout(20_000) })
    if (res.status !== 422) break
  }
  if (!res!.ok) throw new Error(`Yahoo answered ${res!.status} for ${symbol}`)
  const j = (await res!.json()) as Chart
  const r = j.chart?.result?.[0]
  if (!r?.timestamp) throw new Error(j.chart?.error?.description ?? `No bars for ${symbol}`)
  const q0 = r.indicators?.quote?.[0] ?? {}
  const out: Bar[] = []
  r.timestamp.forEach((ts, i) => {
    const o = q0.open?.[i]
    const h = q0.high?.[i]
    const l = q0.low?.[i]
    const c = q0.close?.[i]
    if (o == null || h == null || l == null || c == null) return
    out.push({ t: ts * 1000, o, h, l, c, v: q0.volume?.[i] ?? 0 })
  })
  return tf === '1d' ? withDividends(out, dividendsOf(r)) : out
}

/** `base` with `tail` merged in by bar start: a bar at the same time is replaced, newer ones are appended. */
export function mergeBars(base: Bar[], tail: Bar[]): Bar[] {
  const byT = new Map(base.map((b) => [b.t, b]))
  for (const b of tail) byT.set(b.t, b)
  return [...byT.values()].sort((a, b) => a.t - b.t)
}

/** Drops the bar still forming (its period hasn't ended), so a signal is never read off half a bar. */
export function completed(bars: Bar[], tf: Timeframe, now = Date.now()): Bar[] {
  if (tf !== '5m') return bars
  return bars.filter((b) => b.t + 5 * 60_000 <= now)
}
