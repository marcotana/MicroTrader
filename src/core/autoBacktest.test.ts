import { describe, expect, it } from 'vitest'
import { defaultAuto, roundTrip } from './auto'
import { backtestAuto, backtestAutoDetail, holdSweep } from './autoBacktest'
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

describe('auto backtest: detail for the Test tab', () => {
  const up = [...Array.from({ length: 6 }, (_, i) => flat(ET(10, i))), { t: ET(10, 6), o: 20, h: 20.2, l: 19.95, c: 20.1, v: 1000 }, ...Array.from({ length: 5 }, (_, i) => flat(ET(10, 7 + i)))]
  const down = [...Array.from({ length: 6 }, (_, i) => flat(ET(10, i))), { t: ET(10, 6), o: 20, h: 20.05, l: 19.85, c: 19.9, v: 1000 }]

  it('lists each trade with its symbol, day, prices and why it was sold', () => {
    const r = backtestAutoDetail([{ symbol: 'AAA', day: '2026-12-01', bars: up }, { symbol: 'BBB', day: '2026-12-01', bars: down }], fireAt(ET(10, 5)), {}, a, 'a-mid')
    expect(r.tradeList.map((t) => [t.symbol, t.day, t.exit])).toEqual([['AAA', '2026-12-01', 'target'], ['BBB', '2026-12-01', 'stop']])
    expect(r.tradeList[0]).toMatchObject({ t: ET(10, 5), tOut: ET(10, 6), shares: SHARES, sell: 20.15 })
    expect(r.tradeList[0].buy).toBeCloseTo(BUY)
    expect(r.tradeList.reduce((n, t) => n + t.net, 0)).toBeCloseTo(r.net)
    expect(r.days).toEqual([{ day: '2026-12-01', net: r.net, trades: 2 }])
  })

  it('deepest fall is the largest drop from a high in the running total, in time order', () => {
    // BBB loses at 10:06 on the 1st; AAA wins at 10:06 on the 2nd, after it.
    const nextDay = (bars: Bar[]) => bars.map((b) => ({ ...b, t: b.t + 864e5 }))
    const r = backtestAutoDetail(
      [{ symbol: 'AAA', day: '2026-12-02', bars: nextDay(up) }, { symbol: 'BBB', day: '2026-12-01', bars: down }],
      { ...fireAt(0), evaluate: (bars, i) => (et5(bars[i].t) ? { entry: bars[i].c, stop: 19.9, target: 20.15, why: [] } : null) },
      {}, a, 'a-mid',
    )
    const loss = r.tradeList.find((t) => t.symbol === 'BBB')!.net
    expect(r.tradeList.map((t) => t.symbol)).toEqual(['BBB', 'AAA'])
    expect(r.maxDrawdown).toBeCloseTo(-loss) // the fall from the start (0) to the loss
    expect(r.days.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-02'])
  })

  it('buy and hold is the average change of each symbol-day from 9:35 to 3:45, in percent', () => {
    const day = [flat(ET(9, 31), 10), flat(ET(9, 35), 20), flat(ET(12, 0), 21), flat(ET(15, 50), 30)]
    const r = backtestAutoDetail([{ symbol: 'AAA', day: '2026-12-01', bars: day }, { symbol: 'BBB', day: '2026-12-01', bars: [] }], fireAt(0), {}, a, 'a-mid')
    expect(r.buyHold).toBeCloseTo(5) // 20 to 21; the bars outside the window and the empty day don't count
    expect(backtestAutoDetail([], fireAt(0), {}, a, 'a-mid')).toMatchObject({ buyHold: null, maxDrawdown: 0, tradeList: [], days: [] })
  })
})

describe('auto backtest: hold limits compared', () => {
  // Flat for 12 minutes after the buy, then a climb through the target at 10:13.
  const slow = [...Array.from({ length: 13 }, (_, i) => flat(ET(10, i))), { t: ET(10, 13), o: 20, h: 20.2, l: 20, c: 20.18, v: 1000 }, ...Array.from({ length: 60 }, (_, i) => flat(ET(10, 14) + i * 60_000, 20.18))]
  const runs = [{ symbol: 'AAA', day: '2026-12-01', bars: slow }]

  it('replays the same days at each hold limit, with the exits each one gives', () => {
    const rows = holdSweep(runs, fireAt(ET(10, 0)), {}, a, 'a-mid')
    expect(rows.map((r) => r.holdMin)).toEqual([5, 10, 15, 20, 30, 45, 60])
    expect(rows.filter((r) => r.current).map((r) => r.holdMin)).toEqual([20])
    const at = (m: number) => rows.find((r) => r.holdMin === m)!
    expect(at(5)).toMatchObject({ trades: 1, wins: 0, exits: { hold: { count: 1 } } })
    expect(at(5).net).toBeLessThan(0)
    expect(at(15)).toMatchObject({ trades: 1, wins: 1, exits: { target: { count: 1 } } })
    expect(at(15).net).toBe(at(60).net)
    expect(at(20).net).toBeCloseTo(backtestAutoDetail(runs, fireAt(ET(10, 0)), {}, a, 'a-mid').net, 2)
    expect(at(15).exits.target!.net).toBe(at(15).net)
  })

  it('adds the hold limit in use when it is not one of the usual ones', () => {
    const rows = holdSweep(runs, fireAt(ET(10, 0)), {}, { ...a, limits: { ...a.limits, holdMin: 12 } }, 'a-mid')
    expect(rows.map((r) => r.holdMin)).toEqual([5, 10, 12, 15, 20, 30, 45, 60])
    expect(rows.find((r) => r.current)!.holdMin).toBe(12)
  })
})

/** True on the 10:05 bar of any day. */
const et5 = (t: number) => new Date(t).getUTCHours() === 15 && new Date(t).getUTCMinutes() === 5
