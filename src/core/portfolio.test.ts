import { describe, expect, it } from 'vitest'
import { fromPrice, gainPct, orderOwner, portfolioRows, portfolioTotals, weightPct, type PortfolioTrade } from './portfolio'

const pos = (symbol: string, shares: number, avgCost = 10, marketPrice: number | null = 11) => ({ symbol, shares, avgCost, marketPrice, marketValue: marketPrice == null ? null : shares * marketPrice, unrealized: marketPrice == null ? null : shares * (marketPrice - avgCost) })
const order = (orderId: number, symbol: string, ref: string, o: Partial<{ action: string; type: string; qty: number; limit: number | null; stop: number | null; status: string; filled: number }> = {}) => ({ orderId, parentId: 0, symbol, action: 'SELL', type: 'STP', qty: 100, limit: null, stop: 9, status: 'Submitted', filled: 0, avgFill: null, ref, ...o })
const T = (id: string, symbol: string, o: Partial<PortfolioTrade> = {}): PortfolioTrade => ({ id: `${id}-0000-4000-8000-000000000000`, symbol, bot: 'rsi2', mode: 'approval', status: 'open', shares: 100, ...o })
const names = (bot: string, mode: string) => (mode === 'auto' ? `Auto ${bot}` : `Bot ${bot}`)

describe('portfolio: who an order belongs to', () => {
  const trades = [T('aaaaaaaa', 'AAA'), T('bbbbbbbb', 'BBB', { mode: 'auto', bot: 'a-x' })]
  it('app references name their bot; your own and unreferenced orders are yours', () => {
    expect(orderOwner('mt:aaaaaaaa', trades, names)).toEqual({ owner: 'bot', label: 'Bot rsi2' })
    expect(orderOwner('mt:aaaaaaaa:exit', trades, names)).toEqual({ owner: 'bot', label: 'Bot rsi2' })
    expect(orderOwner('mt:auto:bbbbbbbb:close', trades, names)).toEqual({ owner: 'auto', label: 'Auto a-x' })
    expect(orderOwner('mt:own:AAA', trades, names)).toEqual({ owner: 'yours', label: 'Yours, placed from the app' })
    expect(orderOwner('', trades, names)).toEqual({ owner: 'yours', label: 'Yours, placed in TWS' })
    // An app reference whose trade is gone (closed long ago) still says it was the app's.
    expect(orderOwner('mt:cccccccc', trades, names)).toEqual({ owner: 'bot', label: 'A bot (trade closed)' })
    expect(orderOwner('mt:auto:cccccccc', trades, names)).toEqual({ owner: 'auto', label: 'An auto-bot (trade closed)' })
  })
})

describe('portfolio: positions', () => {
  it("splits a position between the app's open trades and your own shares, with its orders", () => {
    const rows = portfolioRows(
      [pos('AAA', 150), pos('ZZZ', 40, 5, 6), pos('BBB', 100)],
      [order(1, 'AAA', 'mt:aaaaaaaa'), order(2, 'ZZZ', 'mt:own:ZZZ', { type: 'LMT', limit: 7, stop: null }), order(3, 'QQQ', '', { action: 'BUY', type: 'LMT', limit: 5, stop: null }), order(4, 'AAA', 'mt:aaaaaaaa', { status: 'Cancelled' })],
      [T('aaaaaaaa', 'AAA', { shares: 50 }), T('bbbbbbbb', 'BBB', { mode: 'auto', bot: 'a-x' }), T('dddddddd', 'AAA', { status: 'closed' })],
      names,
    )
    expect(rows.map((r) => r.symbol)).toEqual(['AAA', 'BBB', 'ZZZ']) // biggest value first
    expect(rows[0]).toMatchObject({ shares: 150, yours: 100, parts: [{ owner: 'bot', shares: 50, label: 'Bot rsi2' }, { owner: 'yours', shares: 100, label: 'Yours' }] })
    expect(rows[0].orders.map((o) => o.orderId)).toEqual([1]) // working orders only
    expect(rows[1]).toMatchObject({ yours: 0, parts: [{ owner: 'auto', shares: 100, label: 'Auto a-x' }] })
    expect(rows[2]).toMatchObject({ yours: 40, parts: [{ owner: 'yours', shares: 40 }], orders: [{ orderId: 2, owner: 'yours' }] })
  })

  it("an app trade bigger than what's held (a partial fill, a sale in TWS) takes only what is there", () => {
    const [r] = portfolioRows([pos('AAA', 30)], [], [T('aaaaaaaa', 'AAA', { shares: 50 })], names)
    expect(r).toMatchObject({ yours: 0, parts: [{ owner: 'bot', shares: 30 }] })
  })

  it('a position with no price yet still shows, last', () => {
    const rows = portfolioRows([pos('NOP', 10, 10, null), pos('AAA', 1)], [], [], names)
    expect(rows.map((r) => [r.symbol, r.value])).toEqual([['AAA', 11], ['NOP', null]])
  })
})

describe('portfolio: percentages', () => {
  it('gain or loss on cost, per row and in total; weight of each row in the value', () => {
    const rows = portfolioRows([pos('AAA', 100, 10, 12), pos('BBB', 50, 20, 18), pos('NOP', 10, 10, null)], [], [], names)
    expect(gainPct(rows[0])).toBeCloseTo(20) // 1000 cost, +200
    expect(gainPct(rows[1])).toBeCloseTo(-10) // 1000 cost, -100
    expect(gainPct(rows[2])).toBeNull() // no price yet
    const t = portfolioTotals(rows)
    expect(t).toMatchObject({ value: 2100, cost: 2000, unrealized: 100 }) // unpriced rows left out of both
    expect(t.pct).toBeCloseTo(5)
    expect(weightPct(rows[0], t)).toBeCloseTo((1200 / 2100) * 100)
    expect(weightPct(rows[2], t)).toBeNull()
  })

  it("an order's distance from the price, signed", () => {
    expect(fromPrice(9, 10)).toBeCloseTo(-10)
    expect(fromPrice(11, 10)).toBeCloseTo(10)
    expect(fromPrice(null, 10)).toBeNull()
    expect(fromPrice(9, null)).toBeNull()
  })

  it('empty portfolio: zero totals, no percentage', () => {
    expect(portfolioTotals([])).toEqual({ value: 0, cost: 0, unrealized: 0, pct: null })
  })
})
