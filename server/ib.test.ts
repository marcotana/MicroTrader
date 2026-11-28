import { describe, expect, it } from 'vitest'
import { parseExecTime, pricePositions, type IbPosition } from './ib.ts'

describe('ib', () => {
  it('parseExecTime reads TWS execution times', () => {
    expect(parseExecTime('20261201  10:31:05 US/Eastern')).toBe(Date.parse('2026-12-01T15:31:05Z'))
    expect(parseExecTime('20260701 10:31:05 America/New_York')).toBe(Date.parse('2026-07-01T14:31:05Z'))
    expect(parseExecTime('20261201  10:31:05')).toBe(Date.parse('2026-12-01T15:31:05Z')) // no zone: ET
    expect(parseExecTime('20261201-15:31:05')).toBe(Date.parse('2026-12-01T15:31:05Z')) // UTC form
  })

  it('pricePositions adds the portfolio prices from account updates to the positions', () => {
    const pos: IbPosition[] = [
      { symbol: 'AAA', shares: 50, avgCost: 10, marketPrice: null, marketValue: null, unrealized: null },
      { symbol: 'BBB', shares: 5, avgCost: 3, marketPrice: null, marketValue: null, unrealized: null },
    ]
    const priced = pricePositions(pos, new Map([['AAA', { marketPrice: 12, marketValue: 600, unrealized: 100 }]]))
    expect(priced[0]).toMatchObject({ symbol: 'AAA', marketPrice: 12, marketValue: 600, unrealized: 100 })
    expect(priced[1]).toMatchObject({ symbol: 'BBB', marketPrice: null })
  })
})
