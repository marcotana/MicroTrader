import { describe, expect, it } from 'vitest'
import { capUses, inMarket, spentSince, washBlocks, windowKey, windowLoss, windowStart, type LimitTrade } from './limits'
import { tradeResult, type Fill } from './pnl'

/** A New York time in December or late November (EST, UTC−5). */
const at = (day: string, h: number, m = 0) => Date.parse(`${day}T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
const NOW = at('2026-12-01', 12) // Tuesday noon
const TODAY = windowStart('day', NOW)

let n = 0
const fill = (side: 'BUY' | 'SELL', shares: number, price: number, time: number, commission: number | null = 1): Fill => ({ execId: `e${++n}`, tradeId: 't', side, shares, price, at: time, commission })
function trade(o: Partial<LimitTrade> & { fills?: Fill[] }): LimitTrade {
  const fills = o.fills ?? []
  return { id: `t${++n}`, symbol: 'AAA', bot: 'orb', status: 'open', shares: 10, limit: 20, openedAt: at('2026-12-01', 10), closedAt: null, marketPrice: null, ...o, fills, result: tradeResult(fills) }
}

describe('windows', () => {
  it('week starts on Monday ET', () => {
    expect(windowStart('week', at('2026-12-06', 12))).toBe(at('2026-11-30', 0)) // Sunday → previous Monday
    expect(windowStart('week', at('2026-11-30', 8))).toBe(at('2026-11-30', 0)) // Monday before the open
    expect(windowStart('month', at('2026-12-01', 0, 30))).toBe(at('2026-12-01', 0))
    expect(windowStart('day', at('2026-12-01', 18, 59))).toBe(at('2026-12-01', 0))
    expect(windowKey('day', at('2026-12-01', 18, 59))).toBe('day:2026-12-01')
    expect(windowKey('week', at('2026-12-06', 12))).toBe('week:2026-11-30')
    expect(windowKey('month', NOW)).toBe('month:2026-12')
  })

  it('month start is midnight New York time in summer too', () => {
    expect(windowStart('month', Date.parse('2026-07-15T16:00:00Z'))).toBe(Date.parse('2026-07-01T04:00:00Z'))
  })
})

describe('new money', () => {
  it('counts new money when sent, and filled shares only once done', () => {
    const trades = [
      trade({ status: 'working', shares: 10, limit: 20 }), // 200, sent
      trade({ status: 'open', fills: [fill('BUY', 5, 21, at('2026-12-01', 10))] }), // 105, filled
      trade({ status: 'cancelled' }), // never filled: 0
      trade({ status: 'closed', openedAt: at('2026-11-30', 10), fills: [fill('BUY', 100, 10, at('2026-11-30', 10))] }), // before today
    ]
    expect(spentSince(trades, TODAY)).toBe(305)
  })

  it('a partly filled cancelled entry counts its filled shares', () => {
    expect(spentSince([trade({ status: 'cancelled', fills: [fill('BUY', 3, 10, at('2026-12-01', 10))] })], TODAY)).toBe(30)
  })

  it('a filled trade whose fills are not recorded yet counts at shares × limit', () => {
    const open = trade({ status: 'open', shares: 90, limit: 10, openedAt: at('2026-12-01', 10), fills: [] })
    expect(spentSince([open], TODAY)).toBe(900)
    expect(inMarket([open])).toBe(900)
    expect(spentSince([trade({ status: 'closed', shares: 90, limit: 10, openedAt: at('2026-12-01', 10), fills: [] })], TODAY)).toBe(900)
  })

  it('in the market: working entries at their limit, open trades at cost of the shares still held', () => {
    const held = trade({ status: 'open', fills: [fill('BUY', 10, 10, at('2026-12-01', 10)), fill('SELL', 4, 11, at('2026-12-01', 11))] })
    expect(inMarket([trade({ status: 'working', shares: 10, limit: 20 }), held, trade({ status: 'closed' })])).toBe(200 + 60)
  })
})

describe('window loss', () => {
  const swing = () => trade({ status: 'open', shares: 50, openedAt: at('2026-11-24', 10), marketPrice: 8.5, fills: [fill('BUY', 50, 10, at('2026-11-24', 10))] })

  it("window count: a swing trade bought last week counts only today's move", () => {
    expect(windowLoss([swing()], TODAY, 'window', () => 9)).toEqual({ pnl: -25, leftOut: 0, unpriced: 0 })
  })

  it('whole count: the same trade counts its whole open loss', () => {
    expect(windowLoss([swing()], TODAY, 'whole', () => 9)).toEqual({ pnl: -76, leftOut: 0, unpriced: 0 })
  })

  it('a trade bought and sold today counts from its entry, with its commissions', () => {
    const t = trade({ status: 'closed', closedAt: at('2026-12-01', 11), fills: [fill('BUY', 10, 10, at('2026-12-01', 10)), fill('SELL', 10, 9, at('2026-12-01', 11))] })
    expect(windowLoss([t], TODAY, 'window', () => 100)).toEqual({ pnl: -12, leftOut: 0, unpriced: 0 })
    expect(windowLoss([t], TODAY, 'whole', () => 100)).toEqual({ pnl: -12, leftOut: 0, unpriced: 0 })
  })

  it('a trade closed before the window does not count', () => {
    const t = trade({ status: 'closed', closedAt: at('2026-11-30', 11), fills: [fill('BUY', 10, 10, at('2026-11-30', 10)), fill('SELL', 10, 5, at('2026-11-30', 11))] })
    expect(windowLoss([t], TODAY, 'window', () => 9).pnl).toBe(0)
    expect(windowLoss([t], TODAY, 'whole', () => 9).pnl).toBe(0)
  })

  it('left out and unpriced are counted, not guessed', () => {
    const noFills = trade({ status: 'closed', closedAt: at('2026-12-01', 11) })
    const noPrice = trade({ status: 'open', fills: [fill('BUY', 10, 10, at('2026-12-01', 10))] })
    const noRef = { ...swing(), marketPrice: 8 }
    expect(windowLoss([noFills, noPrice, noRef], TODAY, 'window', () => null)).toEqual({ pnl: 0, leftOut: 2, unpriced: 1 })
    expect(windowLoss([noFills, noPrice], TODAY, 'whole', () => null)).toEqual({ pnl: 0, leftOut: 1, unpriced: 1 })
  })
})

describe('wash sales', () => {
  const sold = at('2026-12-03', 10)
  it('a loss blocks the stock for 31 days; a win does not', () => {
    const loss = trade({ symbol: 'SOUN', status: 'closed', closedAt: sold, fills: [fill('BUY', 10, 10, at('2026-12-02', 10)), fill('SELL', 10, 9, sold)] })
    const win = trade({ symbol: 'IONQ', status: 'closed', closedAt: sold, fills: [fill('BUY', 10, 10, at('2026-12-02', 10)), fill('SELL', 10, 11, sold)] })
    const b = washBlocks([loss, win], at('2026-12-04', 10))
    expect(b.get('SOUN')).toEqual({ soldAt: sold, until: sold + 31 * 864e5 })
    expect(b.has('IONQ')).toBe(false)
    expect(washBlocks([loss], sold + 31 * 864e5 + 1).size).toBe(0)
  })

  it('unknown results count as a loss unless the exit was at or above the entry', () => {
    const unknown = trade({ symbol: 'RKLB', status: 'closed', closedAt: sold })
    const incompleteUp = trade({ symbol: 'ACHR', status: 'closed', closedAt: sold, fills: [fill('BUY', 30, 10, at('2026-12-02', 10)), fill('SELL', 50, 10.5, sold)] })
    const b = washBlocks([unknown, incompleteUp], at('2026-12-04', 10))
    expect(b.get('RKLB')).toEqual({ soldAt: sold, until: sold + 31 * 864e5 })
    expect(b.has('ACHR')).toBe(false)
  })
})

describe('cap uses', () => {
  it('lists only the caps that are set, with when they lift', () => {
    const trades = [trade({ status: 'working', shares: 10, limit: 20 }), trade({ status: 'open', fills: [fill('BUY', 5, 21, at('2026-12-01', 10))] })]
    expect(capUses(trades, { perDay: 1000, perWeek: null, perMonth: 5000 }, NOW)).toEqual([
      { label: 'today', used: 305, cap: 1000, lifts: at('2026-12-02', 0) },
      { label: 'this month', used: 305, cap: 5000, lifts: Date.parse('2027-01-01T05:00:00Z') },
    ])
  })
})
