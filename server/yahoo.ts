import type { Bar, Timeframe } from '../src/core/types.ts'

/**
 * Bars from Yahoo Finance's chart endpoint: unofficial and free, used for backtests (60 days of 5-minute bars, 2
 * years of daily) and as the fallback when TWS isn't connected. It can change or rate-limit without notice; the page
 * says which source each set of bars came from.
 */
/** Yahoo writes class shares with a dash: BRK.B is BRK-B. */
export const yahooSymbol = (s: string) => s.replace(/\./g, '-')

export async function yahooBars(symbol: string, tf: Timeframe, f: typeof fetch = fetch): Promise<Bar[]> {
  const q = tf === '5m' ? 'interval=5m&range=60d' : 'interval=1d&range=2y'
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?${q}&includePrePost=false`
  const res = await f(url, { headers: { 'User-Agent': 'Mozilla/5.0 (local research tool)' }, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`Yahoo answered ${res.status} for ${symbol}`)
  const j = (await res.json()) as {
    chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] } }[]; error?: { description?: string } | null }
  }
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
  return out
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
