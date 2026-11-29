import { describe, expect, it } from 'vitest'
import { backtest, periodStart, type BacktestOptions } from './backtest'
import type { Bar, Strategy } from './types'

const NO_COSTS: BacktestOptions = { slipPct: 0, commissionPerShare: 0, minCommission: 0 }
const LIMITS = { riskPerTrade: 100, maxPosition: 100_000 }
/** Daily bars, one a day from 2 June 2026, with these opens, highs, lows and closes (a flat 10 when not given). */
const T0 = Date.parse('2026-06-02T13:30:00Z')
const bars = (n: number, f: (i: number) => Partial<Bar> = () => ({})): Bar[] => Array.from({ length: n }, (_, i) => ({ t: T0 + i * 864e5, o: 10, h: 10.2, l: 9.8, c: 10, v: 1e6, ...f(i) }))
/** A swing strategy that signals at the given bars: entry at the close, stop 1 below, target 3 above. */
const stub = (at: (i: number) => boolean, o: Partial<Strategy> = {}): Strategy => ({
  id: 't',
  name: 't',
  timeframe: '1d',
  style: 'swing',
  suggests: 'balanced',
  summary: '',
  rules: [],
  params: [],
  defaults: {},
  evaluate: (b, i) => (at(i) ? { entry: b[i].c, stop: b[i].c - 1, target: b[i].c + 3, why: [] } : null),
  ...o,
})

describe('backtest periods', () => {
  it('period starts', () => {
    const now = Date.parse('2026-12-01T17:00:00Z')
    expect(periodStart('10d', now)).toBe(now - 10 * 864e5)
    expect(periodStart('6mo', now)).toBe(now - 182 * 864e5)
    expect(periodStart('1y', now)).toBe(now - 365 * 864e5)
    expect(periodStart('5y', now)).toBe(now - 1825 * 864e5)
  })

  it('counts only trades entered in the period, from bars that started before it', () => {
    const b = bars(260)
    // Needs 200 bars of history before it can signal, like a 200-day average.
    const s = stub((i) => i === 200 || i === 100)
    const r = backtest(s, b, {}, LIMITS, { ...NO_COSTS, from: b[201].t })
    expect(r.trades.map((t) => t.entryT)).toEqual([b[201].t])
    expect(r.stats.from).toBe(b[201].t)
  })
})

describe('backtest exits', () => {
  // Entry at bar 1's open (10), stop 9, target 13; the price rises to a 12 high, then dips to 10.9.
  const path = bars(6, (i) => [{}, { o: 10, h: 10.5, l: 9.9, c: 10.4 }, { o: 10.5, h: 12, l: 10.4, c: 11.8 }, { o: 11.5, h: 11.6, l: 10.9, c: 11 }, { o: 11, h: 11.1, l: 10.8, c: 11 }, { o: 11, h: 11.1, l: 10.8, c: 11 }][i])
  const once = stub((i) => i === 0)

  it('a trailing stop rises with the highs by the starting risk and sells on the dip', () => {
    const [t] = backtest(once, path, {}, LIMITS, { ...NO_COSTS, trailing: true }).trades
    expect(t).toMatchObject({ exit: 11, reason: 'Trailing stop', exitT: path[3].t })
  })

  it('without trailing the same trade is still open at the end', () => {
    expect(backtest(once, path, {}, LIMITS, NO_COSTS).trades[0].reason).toBe('Still open at the end of the data')
  })

  it("applies the strategy's reversal exit only when asked", () => {
    const s = stub((i) => i === 0, { reversalAt: (b, i) => (i === 2 ? 'Setup failed' : null) })
    expect(backtest(s, path, {}, LIMITS, { ...NO_COSTS, reversal: true }).trades[0]).toMatchObject({ reason: 'Setup failed', exitT: path[2].t })
    expect(backtest(s, path, {}, LIMITS, NO_COSTS).trades[0].reason).not.toBe('Setup failed')
  })

  it('wash-sale days skip a re-entry after a loss', () => {
    // Signals at 0 and 3; the first trade is stopped out on bar 2.
    const b = bars(10, (i) => (i === 2 ? { o: 10, h: 10, l: 8.5, c: 9 } : {}))
    const s = stub((i) => i === 0 || i === 3)
    expect(backtest(s, b, {}, LIMITS, NO_COSTS).trades).toHaveLength(2)
    const r = backtest(s, b, {}, LIMITS, { ...NO_COSTS, washDays: 31 })
    expect(r.trades).toHaveLength(1)
    expect(r.trades[0].pnl).toBeLessThan(0)
  })
})

describe('backtest end date', () => {
  it('takes no entry at or after `to`', () => {
    // Each trade hits its target (13) two bars after entry.
    const b = bars(40, (i) => (i === 8 || i === 22 || i === 28 ? { h: 14 } : {}))
    const sig = stub((i) => i === 5 || i === 19 || i === 25)
    expect(backtest(sig, b, {}, LIMITS, NO_COSTS).trades.map((t) => t.entryT)).toEqual([b[6].t, b[20].t, b[26].t])
    const r = backtest(sig, b, {}, LIMITS, { ...NO_COSTS, to: b[20].t })
    expect(r.trades.map((t) => t.entryT)).toEqual([b[6].t])
    expect(r.stats.to).toBe(b[19].t)
  })
})
