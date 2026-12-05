import { describe, expect, it } from 'vitest'
import { Subject, takeLast } from 'rxjs'
import { IBApiNext } from '@stoqey/ib'
import { bracketOrders, fixPositionRemoval, ibEndTime, keepSubscribed, ocaExitOrders, parseExecTime, pricePositions, realtimeQuote, verifiedPositions, type IbPosition } from './ib.ts'

describe('verifiedPositions: a position that disappears is checked with a fresh request', () => {
  const pos = (...symbols: string[]) => symbols.map((symbol) => ({ symbol }))
  function setup() {
    const feeds: Subject<{ symbol: string }[]>[] = []
    const applied: string[][] = []
    let checks = 0
    verifiedPositions(() => (feeds.push(new Subject()), feeds[feeds.length - 1]), {
      apply: (l) => applied.push(l.map((p) => p.symbol)),
      checking: () => void checks++,
      error: () => {},
      again: (fn) => fn(),
      track: () => {},
    })
    return { feeds, applied, checks: () => checks }
  }

  it("doesn't trust a list missing positions: it asks TWS again and applies only the fresh list", async () => {
    const s = setup()
    s.feeds[0].next(pos('MSTP', 'FAST', 'LNT', 'CSX', 'PFG', 'KO', 'AMCR'))
    // @stoqey/ib 1.6.15 drops the closed position and every one listed after it (splice without a count)
    s.feeds[0].next(pos('MSTP', 'FAST'))
    expect(s.applied).toEqual([['MSTP', 'FAST', 'LNT', 'CSX', 'PFG', 'KO', 'AMCR']])
    expect(s.checks()).toBe(1)
    await Promise.resolve()
    expect(s.feeds).toHaveLength(2) // a fresh request
    s.feeds[1].next(pos('MSTP', 'FAST', 'CSX', 'PFG', 'KO', 'AMCR')) // only LNT really closed
    expect(s.applied[1]).toEqual(['MSTP', 'FAST', 'CSX', 'PFG', 'KO', 'AMCR'])
  })

  it('new positions and a confirmed close are applied as they come', async () => {
    const s = setup()
    s.feeds[0].next(pos('AAA'))
    s.feeds[0].next(pos('AAA', 'BBB'))
    expect(s.applied).toEqual([['AAA'], ['AAA', 'BBB']])
    s.feeds[0].next(pos('BBB'))
    await Promise.resolve()
    s.feeds[1].next(pos('BBB'))
    s.feeds[1].next(pos('BBB', 'CCC'))
    expect(s.applied).toEqual([['AAA'], ['AAA', 'BBB'], ['BBB'], ['BBB', 'CCC']])
    expect(s.checks()).toBe(1)
  })
})

describe('keepSubscribed: an account feed that errors', () => {
  it('reports the error and subscribes again instead of throwing, and keeps delivering', () => {
    const feeds: Subject<number>[] = []
    const got: number[] = []
    const errors: string[] = []
    const later: (() => void)[] = []
    keepSubscribed(
      () => (feeds.push(new Subject<number>()), feeds[feeds.length - 1]),
      { next: (v) => got.push(v), error: (e) => errors.push(e.message), again: (fn) => later.push(fn), track: () => {} },
    )
    feeds[0].next(1)
    // TWS routes "order 4 not found" (10147) to whichever request has id 4: rxjs would throw it with no error handler
    expect(() => feeds[0].error({ error: new Error('OrderId 4 that needs to be cancelled is not found.') })).not.toThrow()
    expect(errors).toEqual(['OrderId 4 that needs to be cancelled is not found.'])
    later.forEach((fn) => fn())
    expect(feeds).toHaveLength(2)
    feeds[1].next(2)
    expect(got).toEqual([1, 2])
  })
})

describe('keepSubscribed: a feed that completes', () => {
  it('is requested again, so a list TWS sends once (open orders) stays current', () => {
    const feeds: Subject<string[]>[] = []
    const got: string[][] = []
    const later: (() => void)[] = []
    keepSubscribed(
      () => (feeds.push(new Subject<string[]>()), feeds[feeds.length - 1].pipe(takeLast(1))),
      { next: (v) => got.push(v), error: () => {}, again: (fn) => later.push(fn), track: () => {} },
    )
    feeds[0].next(['2']) // a partial list while TWS is still sending: not used
    feeds[0].next(['2', '3'])
    expect(got).toEqual([])
    feeds[0].complete()
    expect(got).toEqual([['2', '3']])
    later.splice(0).forEach((fn) => fn())
    feeds[1].next(['2', '3', '37'])
    feeds[1].complete()
    expect(got).toEqual([['2', '3'], ['2', '3', '37']])
  })
})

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

describe('fixPositionRemoval: a position that goes to zero removes only itself', () => {
  type Pos = { contract: { conId: number; symbol: string }; pos: number }
  // The library's own handlers, run on a stand-in subscription; nothing connects.
  const setup = () => {
    const a = new IBApiNext({ host: '127.0.0.1', port: 1 })
    fixPositionRemoval(a)
    const h = a as unknown as {
      onPosition: (subs: Map<number, unknown>, account: string, contract: object, pos: number, avgCost: number) => void
      onUpdatePortfolio: (subs: Map<number, unknown>, contract: object, pos: number, mp: number, mv: number, avg: number, u: number, r: number, account: string) => void
    }
    const sub = { endEventReceived: false, instanceId: 'getAccountUpdates', lastAllValue: undefined as any, next(v: { all: unknown }) { this.lastAllValue = v.all } }
    const subs = new Map([[1, sub]])
    return { h, sub, subs }
  }
  const c = (conId: number) => ({ conId, symbol: `S${conId}` })
  const symbols = (list: Pos[]) => list.filter((p) => p.pos !== 0).map((p) => p.contract.symbol)

  it('keeps the positions listed after a zero row that TWS sends again', () => {
    const { h, sub, subs } = setup()
    ;[1, 2, 3, 4, 5].forEach((id) => h.onPosition(subs, 'DU1', c(id), id === 2 ? 0 : 10, 1))
    h.onPosition(subs, 'DU1', c(2), 0, 0)
    expect(symbols(sub.lastAllValue.get('DU1'))).toEqual(['S1', 'S3', 'S4', 'S5'])
  })

  it('does the same for the portfolio updates', () => {
    const { h, sub, subs } = setup()
    ;[1, 2, 3].forEach((id) => h.onUpdatePortfolio(subs, c(id), id === 1 ? 0 : 10, 1, 1, 1, 0, 0, 'DU1'))
    h.onUpdatePortfolio(subs, c(1), 0, 1, 0, 0, 0, 0, 'DU1')
    expect(symbols(sub.lastAllValue.portfolio.get('DU1'))).toEqual(['S2', 'S3'])
  })
})
