import { describe, expect, it } from 'vitest'
import { AUTO_STRATEGIES, autoStrategy } from './autoStrategies'
import { atr, ema, sessionVwap } from './indicators'
import type { Bar } from './types'

const T0 = Date.parse('2026-12-01T15:00:00Z') // 10:00 am ET, a Tuesday
const bar = (i: number, c: number, v = 100, h = c + 0.02, l = c - 0.02): Bar => ({ t: T0 + i * 60_000, o: c, h, l, c, v })
const s = (id: string) => autoStrategy(id)!
const params = (id: string) => ({ ...s(id).defaults })

describe('auto strategies: VWAP reclaim', () => {
  // Flat at $10, a three-bar dip to a $9.80 low, then a close back above VWAP.
  const bars = (lastVol = 300) => [
    ...Array.from({ length: 22 }, (_, i) => bar(i, 10)),
    bar(22, 9.9, 100, 9.95, 9.85),
    bar(23, 9.88, 100, 9.92, 9.8),
    bar(24, 9.9, 100, 9.95, 9.85),
    bar(25, 10.1, lastVol, 10.12, 9.95),
  ]

  it('fires on the bar that closes back above VWAP on heavy volume', () => {
    const b = bars()
    const sig = s('vwapReclaim').evaluate(b, 25, params('vwapReclaim'))
    expect(sig).not.toBeNull()
    expect(sig!.entry).toBe(10.1)
    expect(sig!.stop).toBeCloseTo(9.79) // a cent under the dip's low
    expect(sig!.target).toBeCloseTo(10.1 + 1.5 * (10.1 - 9.79))
    expect(sig!.why.length).toBeGreaterThan(0)
  })

  it('not a bar early, and not on light volume', () => {
    expect(s('vwapReclaim').evaluate(bars(), 24, params('vwapReclaim'))).toBeNull()
    expect(s('vwapReclaim').evaluate(bars(140), 25, params('vwapReclaim'))).toBeNull() // 1.4× average
  })

  it('needs the dip inside the lookback', () => {
    expect(s('vwapReclaim').evaluate(bars(), 25, { ...params('vwapReclaim'), lookback: 3 })).not.toBeNull()
    const late = [...bars().slice(0, 25).map((x, i) => (i >= 22 && i < 24 ? bar(i, 10) : x)), bar(25, 10.1, 300, 10.12, 9.95)]
    // only bar 24 dipped; a lookback of 1 still sees it, so it fires
    expect(s('vwapReclaim').evaluate(late, 25, { ...params('vwapReclaim'), lookback: 1 })).not.toBeNull()
  })
})

describe('auto strategies: micro breakout', () => {
  // A gentle climb, then a close well above the last 15 bars' high.
  const bars = (lastVol = 250, lastC = 10.4) => [...Array.from({ length: 25 }, (_, i) => bar(i, 10 + i * 0.01)), bar(25, lastC, lastVol, lastC + 0.02, 10.25)]

  it('fires on a close above the range high, on volume, above VWAP, short trend up', () => {
    const sig = s('microBreakout').evaluate(bars(), 25, params('microBreakout'))
    expect(sig).not.toBeNull()
    expect(sig!.entry).toBe(10.4)
    expect(sig!.stop).toBeCloseTo(10.24) // a cent under the breakout bar's low
    expect(sig!.target).toBeCloseTo(10.4 + 1.5 * 0.16)
  })

  it('not a bar early, not on light volume, not inside the range', () => {
    expect(s('microBreakout').evaluate(bars(), 24, params('microBreakout'))).toBeNull()
    expect(s('microBreakout').evaluate(bars(150), 25, params('microBreakout'))).toBeNull()
    expect(s('microBreakout').evaluate(bars(250, 10.25), 25, params('microBreakout'))).toBeNull() // range high is 10.26
  })

  it('not below VWAP or with the short trend down', () => {
    const down = [...Array.from({ length: 25 }, (_, i) => bar(i, 11 - i * 0.03)), bar(25, 10.4, 250, 10.42, 10.25)]
    expect(s('microBreakout').evaluate(down, 25, { ...params('microBreakout'), range: 5 })).toBeNull()
  })
})

describe('auto strategies: dip in an uptrend', () => {
  // A steady climb, then one sharp down bar on little volume.
  const bars = (lastC = 10.26) => [...Array.from({ length: 24 }, (_, i) => bar(i, 10 + i * 0.02)), bar(24, lastC, 10)]

  it('fires when the 2-bar RSI drops under the limit above VWAP', () => {
    const b = bars()
    const sig = s('dipUptrend').evaluate(b, 24, params('dipUptrend'))
    expect(sig).not.toBeNull()
    const stop = 10.26 - 1.5 * atr(b, 14)[24]
    expect(sig!.entry).toBe(10.26)
    expect(sig!.stop).toBeCloseTo(stop)
    expect(sig!.target).toBeCloseTo(Math.max(ema(b.map((x) => x.c), 9)[24], 10.26 + (10.26 - stop)))
  })

  it('not a bar early, not a mild dip, not under VWAP', () => {
    expect(s('dipUptrend').evaluate(bars(), 23, params('dipUptrend'))).toBeNull()
    expect(s('dipUptrend').evaluate(bars(10.4), 24, params('dipUptrend'))).toBeNull() // RSI about 25
    const b = bars(10.1)
    expect(10.1).toBeLessThan(sessionVwap(b)[24])
    expect(s('dipUptrend').evaluate(b, 24, params('dipUptrend'))).toBeNull()
  })
})

describe('auto strategies: shape', () => {
  it('three strategies, matching the settings info, never firing on too little history', () => {
    expect(AUTO_STRATEGIES.map((x) => x.id)).toEqual(['vwapReclaim', 'microBreakout', 'dipUptrend'])
    const few = Array.from({ length: 5 }, (_, i) => bar(i, 10 + i))
    for (const x of AUTO_STRATEGIES) expect(x.evaluate(few, 4, x.defaults)).toBeNull()
  })
})
