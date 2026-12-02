import { describe, expect, it } from 'vitest'
import { bracketOrders, ibEndTime, ocaExitOrders, parseExecTime, pricePositions, realtimeQuote, type IbPosition } from './ib.ts'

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


describe('bracket orders', () => {
  const b = { symbol: 'AAA', shares: 10, limit: 10.02, stop: 9.5, target: 11, swing: false, ref: 'mt:ab12cd34' }
  it('a plain bracket has a stop-market child', () => {
    const [, , stop] = bracketOrders(b, 100, 'DU1')
    expect(stop).toMatchObject({ orderType: 'STP', auxPrice: 9.5, parentId: 100, transmit: true })
  })
  it('with a trail, the stop child trails by that amount from the stop', () => {
    const [parent, take, stop] = bracketOrders({ ...b, trail: 0.5 }, 100, 'DU1')
    expect(parent).toMatchObject({ action: 'BUY', orderType: 'LMT', lmtPrice: 10.02, transmit: false })
    expect(take).toMatchObject({ action: 'SELL', orderType: 'LMT', lmtPrice: 11, parentId: 100 })
    expect(stop).toMatchObject({ action: 'SELL', orderType: 'TRAIL', auxPrice: 0.5, trailStopPrice: 9.5, parentId: 100, transmit: true })
  })
})

describe('TWS: real-time quotes for auto-bots', () => {
  const ticks = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), { value: v }]))
  it('reads bid, ask and last from real-time ticks', () => {
    expect(realtimeQuote(ticks({ 1: 9.99, 2: 10, 4: 10 }))).toEqual({ bid: 9.99, ask: 10, last: 10 })
    expect(realtimeQuote(ticks({ 1: 9.99 }))).toEqual({ bid: 9.99, ask: null, last: null })
  })
  it('ignores delayed ticks and the -1 TWS sends for no price', () => {
    expect(realtimeQuote(ticks({ 66: 9.99, 67: 10, 68: 10 }))).toEqual({ bid: null, ask: null, last: null })
    expect(realtimeQuote(ticks({ 1: -1, 2: 0, 4: 10 }))).toEqual({ bid: null, ask: null, last: 10 })
  })
})

describe('a stop and target on shares you hold', () => {
  it('two sells, one cancels the other, good until cancelled, under your reference', () => {
    const [stop, take] = ocaExitOrders({ symbol: 'AAA', shares: 50, stop: 9, target: 12, ref: 'mt:own:AAA' }, 200, 'DU1')
    expect(stop).toMatchObject({ action: 'SELL', orderType: 'STP', auxPrice: 9, totalQuantity: 50, tif: 'GTC', orderRef: 'mt:own:AAA', ocaGroup: 'mt-own-200', ocaType: 1, transmit: true, account: 'DU1' })
    expect(take).toMatchObject({ action: 'SELL', orderType: 'LMT', lmtPrice: 12, totalQuantity: 50, tif: 'GTC', orderRef: 'mt:own:AAA', ocaGroup: 'mt-own-200', ocaType: 1, transmit: true })
  })
})

describe('ibEndTime', () => {
  it('is the UTC time as TWS takes it for historical data: yyyymmdd-hh:mm:ss', () => {
    expect(ibEndTime(Date.parse('2026-12-02T16:00:00Z'))).toBe('20261202-16:00:00')
    expect(ibEndTime(Date.parse('2026-11-25T09:05:07.999Z'))).toBe('20261125-09:05:07')
  })
})
