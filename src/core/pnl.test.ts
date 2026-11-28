import { describe, expect, it } from 'vitest'
import { estCommission, openPnl, rangeStart, summarize, tradeResult, type Fill } from './pnl'

let n = 0
const fill = (side: 'BUY' | 'SELL', shares: number, price: number, commission: number | null = null, at = 1000 + n): Fill => ({ execId: `e${++n}`, tradeId: 't1', side, shares, price, at, commission })

describe('P&L of a trade', () => {
  it('a round trip books P&L after commissions', () => {
    const r = tradeResult([fill('BUY', 50, 10, 1), fill('SELL', 50, 11)])
    expect(r).toMatchObject({ bought: 50, sold: 50, entryPrice: 10, exitPrice: 11, commission: 2 })
    expect(r.realized).toBeCloseTo(48)
  })

  it('a partial entry counts only the shares bought', () => {
    const r = tradeResult([fill('BUY', 30, 10, 1), fill('SELL', 20, 12, 1), fill('SELL', 10, 13, 1)])
    expect(r.bought).toBe(30)
    expect(r.sold).toBe(30)
    expect(r.exitPrice).toBeCloseTo((20 * 12 + 10 * 13) / 30)
    expect(r.realized).toBeCloseTo(20 * 12 + 10 * 13 - 30 * 10 - 3)
  })

  it('an open trade has no realized P&L, and open P&L uses the market price', () => {
    const r = tradeResult([fill('BUY', 10, 20, null)])
    expect(r.realized).toBeNull()
    expect(openPnl(r, 21)).toBeCloseTo(10 - 1)
    expect(openPnl(r, null)).toBeNull()
  })

  it('estimates IBKR fixed commissions', () => {
    expect(estCommission(50)).toBe(1)
    expect(estCommission(1000)).toBe(5)
  })
})

describe('P&L per bot', () => {
  it('a closed trade with no fills is unknown, not zero', () => {
    expect(summarize([{ bot: 'a', status: 'closed', result: tradeResult([]), marketPrice: null }])).toEqual({
      a: { booked: 0, open: 0, total: 0, closed: 0, wins: 0, unknown: 1, openTrades: 0, unpriced: 0 },
    })
  })

  it('summarize adds booked, open and wins per bot', () => {
    const win = tradeResult([fill('BUY', 10, 10, 1), fill('SELL', 10, 12, 1)]) // +18
    const loss = tradeResult([fill('BUY', 10, 10, 1), fill('SELL', 10, 9, 1)]) // −12
    const open = tradeResult([fill('BUY', 10, 10, 1)])
    expect(
      summarize([
        { bot: 'a', status: 'closed', result: win, marketPrice: null },
        { bot: 'a', status: 'open', result: open, marketPrice: 11 }, // +9
        { bot: 'b', status: 'closed', result: loss, marketPrice: null },
      ]),
    ).toEqual({
      a: { booked: 18, open: 9, total: 27, closed: 1, wins: 1, unknown: 0, openTrades: 1, unpriced: 0 },
      b: { booked: -12, open: 0, total: -12, closed: 1, wins: 0, unknown: 0, openTrades: 0, unpriced: 0 },
    })
  })
})

describe('P&L with incomplete or odd fills', () => {
  it('an exit larger than the entry seen is not booked', () => {
    expect(tradeResult([fill('BUY', 30, 10, 1), fill('SELL', 50, 11, 1)]).realized).toBeNull()
  })

  it('an oversell (stop and exit both filled) is not booked', () => {
    expect(tradeResult([fill('BUY', 50, 10, 1), fill('SELL', 50, 10, 1), fill('SELL', 50, 10, 1)]).realized).toBeNull()
  })

  it('an IBKR execution correction replaces the first report', () => {
    const r = tradeResult([
      { ...fill('BUY', 50, 10, 1), execId: '0000e0d5.6575a3b4.01.01' },
      { ...fill('BUY', 50, 10, 1), execId: '0000e0d5.6575a3b4.01.02' },
      fill('SELL', 50, 11, 1),
    ])
    expect(r.bought).toBe(50)
    expect(r.realized).toBeCloseTo(48)
  })

  it('estimates the commission per side, not per partial fill', () => {
    const r = tradeResult([fill('BUY', 10, 10), fill('BUY', 10, 10), fill('BUY', 10, 10), fill('SELL', 30, 11)])
    expect(r.commission).toBe(2)
  })

  it('a trade marked cancelled that has fills counts as closed', () => {
    const loss = tradeResult([fill('BUY', 10, 10, 1), fill('SELL', 10, 9, 1)])
    expect(summarize([{ bot: 'a', status: 'cancelled', result: loss, marketPrice: null }]).a).toMatchObject({ booked: -12, closed: 1, unknown: 0 })
    expect(summarize([{ bot: 'a', status: 'cancelled', result: tradeResult([]), marketPrice: null }]).a).toMatchObject({ closed: 0, unknown: 0 })
  })

  it('an open trade held without a market price is counted as unpriced', () => {
    const open = tradeResult([fill('BUY', 10, 10, 1)])
    expect(summarize([{ bot: 'a', status: 'open', result: open, marketPrice: null }]).a).toMatchObject({ open: 0, unpriced: 1 })
    expect(summarize([{ bot: 'a', status: 'open', result: tradeResult([]), marketPrice: null }]).a).toMatchObject({ unpriced: 0 })
  })
})

describe('chart ranges', () => {
  const TUE_11 = Date.parse('2026-12-01T16:00:00Z') // 11 am EST
  it('1D starts at 9:30 ET today', () => expect(rangeStart('1D', TUE_11, null)).toBe(Date.parse('2026-12-01T14:30:00Z')))
  it('1D on a Saturday starts at Friday 9:30 ET', () => expect(rangeStart('1D', Date.parse('2026-12-05T16:00:00Z'), null)).toBe(Date.parse('2026-12-04T14:30:00Z')))
  it('1D before the open starts at the last session', () => expect(rangeStart('1D', Date.parse('2026-12-01T13:00:00Z'), null)).toBe(Date.parse('2026-11-30T14:30:00Z')))
  it('1W and 1M go back 7 and 30 days', () => {
    expect(rangeStart('1W', TUE_11, null)).toBe(TUE_11 - 7 * 864e5)
    expect(rangeStart('1M', TUE_11, null)).toBe(TUE_11 - 30 * 864e5)
  })
  it('All starts at the first point, or a day back with none', () => {
    expect(rangeStart('All', TUE_11, 5)).toBe(5)
    expect(rangeStart('All', TUE_11, null)).toBe(TUE_11 - 864e5)
  })
})
