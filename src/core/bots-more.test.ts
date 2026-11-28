import { describe, expect, it } from 'vitest'
import { dividendPullback, gapAndGo, momentum, sma50Pullback, trailingYield, trend200 } from './bots-more'
import type { Bar } from './types'

/** 5-minute bars for one ET session starting 9:30 (14:30 UTC in winter), from closes; tight highs/lows. */
function session(day: string, closes: number[], vols?: number[]): Bar[] {
  const t0 = Date.parse(`${day}T14:30:00Z`)
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c
    return { t: t0 + i * 300_000, o, h: Math.max(o, c) + 0.01, l: Math.min(o, c) - 0.01, c, v: vols?.[i] ?? 1000 }
  })
}
const flat = (n: number, v = 10) => Array.from({ length: n }, (_, i) => v + (i % 2) * 0.02)

describe('momentum on heavy volume', () => {
  const prior = (days: string[]) => days.flatMap((d) => session(d, flat(20)))
  /** Today: a slow climb, then bar 6 jumps to a new high on `vol` shares, then bar 7 does it again. */
  const today = (vol: number) => session('2026-12-04', [10, 10.02, 10.04, 10.06, 10.08, 10.1, 10.4, 10.7], [1000, 1000, 1000, 1000, 1000, 1000, vol, vol])
  const p = momentum.defaults
  const three = ['2026-12-01', '2026-12-02', '2026-12-03']

  it('signals a new high of day on heavy volume above VWAP', () => {
    const bars = [...prior(three), ...today(5000)]
    const sig = momentum.evaluate(bars, bars.length - 2, p)
    expect(sig).not.toBeNull()
    expect(sig!.entry).toBe(10.4)
    expect(sig!.stop).toBeLessThan(10.4)
    expect(sig!.why.join(' ')).toMatch(/5\.0× the usual volume/)
  })

  it('stays quiet on a new high on ordinary volume', () => {
    const bars = [...prior(three), ...today(1500)]
    expect(momentum.evaluate(bars, bars.length - 2, p)).toBeNull()
  })

  it('signals once a day', () => {
    const bars = [...prior(three), ...today(5000)]
    expect(momentum.evaluate(bars, bars.length - 1, p)).toBeNull()
  })

  it('needs three prior sessions to know the usual volume', () => {
    const bars = [...prior(three.slice(1)), ...today(5000)]
    expect(momentum.evaluate(bars, bars.length - 2, p)).toBeNull()
  })
})

describe('gap and go', () => {
  const prior = session('2026-12-03', flat(21)) // ends at 10.00
  const p = gapAndGo.defaults

  it('buys the first break of the opening bar after a 5% gap', () => {
    const bars = [...prior, ...session('2026-12-04', [10.5, 10.45, 10.48, 10.6])]
    const sig = gapAndGo.evaluate(bars, bars.length - 1, p)
    expect(sig).not.toBeNull()
    expect(sig!.why[0]).toMatch(/Gapped up 5\.\d% /)
    expect(sig!.entry - sig!.stop).toBeGreaterThan(0)
  })

  it('ignores a 1% gap', () => {
    const bars = [...prior, ...session('2026-12-04', [10.1, 10.05, 10.08, 10.2])]
    expect(gapAndGo.evaluate(bars, bars.length - 1, p)).toBeNull()
  })

  it('ignores a second break the same day', () => {
    const bars = [...prior, ...session('2026-12-04', [10.5, 10.45, 10.6, 10.4, 10.7])]
    expect(gapAndGo.evaluate(bars, bars.length - 1, p)).toBeNull()
  })
})

/** Daily bars from closes, one per calendar day from 2025-01-01; dividends by bar index. */
function daily(closes: number[], divs: Record<number, number> = {}, lastLow?: number): Bar[] {
  const t0 = Date.parse('2025-01-01T14:30:00Z')
  return closes.map((c, k) => {
    const o = k ? closes[k - 1] : c
    const l = k === closes.length - 1 && lastLow != null ? lastLow : Math.min(o, c) - 0.2
    return { t: t0 + k * 864e5, o, h: Math.max(o, c) + 0.2, l, c, v: 1e6, ...(divs[k] ? { div: divs[k] } : {}) }
  })
}
const rising = (n: number, from: number) => Array.from({ length: n }, (_, k) => from + 0.1 * k)
const sma50At = (c: number[]) => c.slice(-50).reduce((a, v) => a + v, 0) / 50

describe('pullback to the 50-day average', () => {
  /** An up-trend, a nine-day pullback under the 50-day average, then a last bar at `ratio` × that average. */
  function series(ratio: number) {
    // A steady climb leaves the price about 4% over its 50-day average before the dip.
    const c = Array.from({ length: 250 }, (_, k) => 50 + 0.15 * k)
    for (let k = 1; k <= 9; k++) c.push(87.35 - 0.4 * k)
    let last = sma50At([...c, c[c.length - 1]]) * ratio
    last = sma50At([...c, last]) * ratio
    const s50 = sma50At([...c, last])
    return daily([...c, last], {}, s50)
  }
  it('buys a close back above the average after touching it in an uptrend', () => {
    const bars = series(1.01)
    const sig = sma50Pullback.evaluate(bars, bars.length - 1, sma50Pullback.defaults)
    expect(sig).not.toBeNull()
    expect(sig!.why[0]).toMatch(/50-day average/)
  })
  it('waits while the close is still under the average', () => {
    const bars = series(0.99)
    expect(sma50Pullback.evaluate(bars, bars.length - 1, sma50Pullback.defaults)).toBeNull()
    expect(sma50Pullback.nearSetup!(bars, bars.length - 1, sma50Pullback.defaults)).toBeNull()
  })
})

describe('200-day trend follower', () => {
  it('buys a close above the last 55 days in a rising 200-day trend', () => {
    const bars = daily(rising(260, 50))
    expect(trend200.evaluate(bars, bars.length - 1, trend200.defaults)).not.toBeNull()
  })
  it('waits below the recent high', () => {
    const c = rising(260, 50)
    c.push(c[c.length - 1] - 1)
    const bars = daily(c)
    expect(trend200.evaluate(bars, bars.length - 1, trend200.defaults)).toBeNull()
  })
  it('exits on a close below the 50-day average', () => {
    const c = rising(260, 50)
    c.push(60)
    const bars = daily(c)
    expect(trend200.exitAt!(bars, bars.length - 1, trend200.defaults, 70)).toMatch(/below the 50-day average/)
  })
})

describe('dividend payer on a pullback', () => {
  /** 400 days rising to about 70, a 6% pullback, then an up day; four 0.5 dividends in the last year. */
  function series(divs: Record<number, number>) {
    const c = rising(400, 30)
    for (let k = 1; k <= 5; k++) c.push(69.9 - 0.9 * k)
    c.push(c[c.length - 1] + 0.4)
    return daily(c, divs)
  }
  const quarterly = { 100: 0.5, 190: 0.5, 280: 0.5, 370: 0.5 }

  it('buys a dividend payer that pulled back in an uptrend', () => {
    const bars = series(quarterly)
    const sig = dividendPullback.evaluate(bars, bars.length - 1, dividendPullback.defaults)
    expect(sig).not.toBeNull()
    expect(sig!.why.join(' ')).toMatch(/Pays about 3\.\d% a year in dividends/)
  })
  it('skips a stock that pays no dividend', () => {
    const bars = series({})
    expect(dividendPullback.evaluate(bars, bars.length - 1, dividendPullback.defaults)).toBeNull()
  })
  it('trailingYield sums a year of dividends, ignores later ones and short histories', () => {
    const bars = daily(Array(400).fill(40), { 100: 0.25, 190: 0.25, 280: 0.25, 370: 0.25, 390: 9 })
    expect(trailingYield(bars, 380)).toBeCloseTo(2.5)
    expect(trailingYield(bars, 300)).toBeNull()
  })
  it('sells back at the 20-day high only above the entry', () => {
    const bars = daily(rising(400, 30))
    expect(dividendPullback.exitAt!(bars, bars.length - 1, dividendPullback.defaults, 60)).toMatch(/20-day high/)
    expect(dividendPullback.exitAt!(bars, bars.length - 1, dividendPullback.defaults, 80)).toBeNull()
  })
})
