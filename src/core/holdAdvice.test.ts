import { describe, expect, it } from 'vitest'
import type { AutoTestExit, AutoTestTrade } from './autoBacktest'
import { holdAdvice, holdChoices, holdWords } from './holdAdvice'

const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
/** Ten trades a day, each with that day's net. */
const trades = (perDay: number[], exit: AutoTestExit = 'hold'): AutoTestTrade[] =>
  perDay.flatMap((net, d) => Array.from({ length: 10 }, () => ({ symbol: 'A', day: DAYS[d], t: 1, tOut: 2, buy: 1, sell: 1, shares: 1, net, exit })))
const go = (o: Record<number, number[]>, current = 20, days = DAYS) =>
  holdAdvice(new Map(Object.entries(o).map(([m, p]) => [Number(m), trades(p)])), days, current, { bots: 2, onOnly: true })

describe('hold-limit advice', () => {
  it('compares the usual limits and the one in use', () => {
    expect(holdChoices(20)).toEqual([5, 10, 15, 20, 30, 45, 60])
    expect(holdChoices(12)).toEqual([5, 10, 12, 15, 20, 30, 45, 60])
  })

  it('recommends the best limit that did better in both halves, and says when it still loses', () => {
    const h = go({ 20: [-3, -3, -3, -3], 30: [-2, -2, -2, -2], 60: [-1, -1, -2, -2] })
    expect(h).toMatchObject({ verdict: 'change', current: 20, recommended: 60, from: '2026-12-01', to: '2026-12-04', newerFrom: '2026-12-03', atLimit: { count: 40, wins: 0, net: -120 } })
    expect(h.rows[2]).toEqual({ holdMin: 60, trades: 40, net: -60, older: -20, newer: -40 })
    expect(holdWords(h)).toBe(
      '60 minutes did better than 20 in both halves of the days: -$60.00 instead of -$120.00. At 20 minutes, 40 trades were sold at the limit: 0 won, -$120.00 in all. The bots still lose at 60 minutes: this loses less, it does not make them profitable.',
    )
  })

  it('does not call a profitable limit a losing one', () => {
    expect(holdWords(go({ 20: [-3, -3, -3, -3], 60: [1, 1, 1, 1] }))).not.toContain('still lose')
  })

  it('one lucky half is not enough, even with the best total', () => {
    const h = go({ 20: [-3, -3, -3, -3], 60: [-4, -4, 50, 50] })
    expect(h).toMatchObject({ verdict: 'keep', recommended: 20 })
    expect(holdWords(h)).toContain('Keep 20 minutes')
    expect(go({ 5: [-2, -2, -2, -2], 20: [-3, -3, -3, -3], 60: [-4, -4, 50, 50] }).recommended).toBe(5)
  })

  it('judges nothing on few trades, few days or no history', () => {
    expect(go({ 20: [-3], 60: [1] }).verdict).toBe('few')
    expect(go({ 20: [-3, -3], 60: [1, 1] }, 20, DAYS.slice(0, 2)).verdict).toBe('few')
    const none = go({ 20: [], 60: [] }, 20, [])
    expect(none).toMatchObject({ verdict: 'none', recommended: 20, rows: [] })
    expect(holdWords(none)).toContain('Run a 20-day test')
  })
})
