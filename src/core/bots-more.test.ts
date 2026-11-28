import { describe, expect, it } from 'vitest'
import { gapAndGo, momentum } from './bots-more'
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
