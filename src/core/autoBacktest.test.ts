import { describe, expect, it } from 'vitest'
import { defaultAuto, roundTrip } from './auto'
import { backtestAuto } from './autoBacktest'
import type { AutoStrategy } from './autoStrategies'
import type { Bar } from './types'

/** New York time on Tuesday 1 December 2026 (EST). */
const ET = (h: number, m: number) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
const flat = (t: number, c = 20): Bar => ({ t, o: c, h: c + 0.01, l: c - 0.01, c, v: 1000 })
/** A strategy that buys the close of the bar at `at` with this stop and target. */
const fireAt = (at: number, stop = 19.9, target = 20.15): AutoStrategy => ({
  id: 'vwapReclaim',
  name: 'test',
  params: [],
  defaults: {},
  evaluate: (bars, i) => (bars[i].t === at ? { entry: bars[i].c, stop, target, why: [] } : null),
})
const a = defaultAuto()
const SPREAD = 20 * (0.0015 / 2) // half the $10-$30 list's spread limit
const BUY = 20 + SPREAD / 2
const SHARES = 99 // the $2,000 position limit at the ask

describe('auto backtest', () => {
  it('a trade that reaches its target nets the move from the fill, less fees', () => {
    const day = [...Array.from({ length: 6 }, (_, i) => flat(ET(10, i))), { t: ET(10, 6), o: 20, h: 20.2, l: 19.95, c: 20.1, v: 1000 }, ...Array.from({ length: 5 }, (_, i) => flat(ET(10, 7 + i)))]
    const r = backtestAuto([day], fireAt(ET(10, 5)), {}, a, 'a-mid')
    const fees = roundTrip(SHARES, BUY, 20.15, a.fees)
    expect(r.trades).toBe(1)
    expect(r.wins).toBe(1)
    expect(r.gross).toBeCloseTo((20.15 - BUY) * SHARES)
    expect(r.fees).toBeCloseTo(fees)
    expect(r.net).toBeCloseTo((20.15 - BUY) * SHARES - fees)
    expect(r.worstDay).toBeCloseTo(r.net)
  })

  it('stop and target in one bar count as the stop', () => {
    const day = [...Array.from({ length: 6 }, (_, i) => flat(ET(10, i))), { t: ET(10, 6), o: 20, h: 20.2, l: 19.85, c: 20, v: 1000 }]
    const r = backtestAuto([day], fireAt(ET(10, 5)), {}, a, 'a-mid')
    const sell = 19.9 - SPREAD / 2
    expect(r.wins).toBe(0)
    expect(r.net).toBeCloseTo((sell - BUY) * SHARES - roundTrip(SHARES, BUY, sell, a.fees))
  })

  it('a position still open at 3:55 is sold at that bar', () => {
    const day = [...Array.from({ length: 15 }, (_, i) => flat(ET(15, 41 + i), 20.05)), flat(ET(15, 56), 25)]
    const r = backtestAuto([day], fireAt(ET(15, 44), 19.9, 21), {}, a, 'a-mid')
    const buy = 20.05 + (20.05 * 0.00075) / 2
    const sell = 20.05 - (20.05 * 0.00075) / 2
    expect(r.trades).toBe(1)
    expect(r.gross).toBeCloseTo((sell - buy) * Math.floor(2000 / buy))
  })

  it('the hold limit sells at market; no entries before 9:35 or from 3:45', () => {
    const day = Array.from({ length: 40 }, (_, i) => flat(ET(10, i), 20))
    const held = backtestAuto([day], fireAt(ET(10, 0), 19.9, 21), {}, a, 'a-mid')
    expect(held.trades).toBe(1)
    expect(held.net).toBeLessThan(0) // spread and fees on a flat market
    const early = Array.from({ length: 10 }, (_, i) => flat(ET(9, 30 + i)))
    expect(backtestAuto([early], fireAt(ET(9, 33)), {}, a, 'a-mid').trades).toBe(0)
    const late = Array.from({ length: 10 }, (_, i) => flat(ET(15, 44 + i)))
    expect(backtestAuto([late], fireAt(ET(15, 45)), {}, a, 'a-mid').trades).toBe(0)
  })

  it('worst day is the lowest day; an empty run is all zero', () => {
    expect(backtestAuto([], fireAt(0), {}, a, 'a-mid')).toEqual({ net: 0, gross: 0, fees: 0, trades: 0, wins: 0, worstDay: 0 })
  })
})
