import { describe, expect, it } from 'vitest'
import { cleanSettings, type Settings } from '../src/core/settings.ts'
import type { Bar } from '../src/core/types.ts'
import { createAuto, setAutoLive, updateAuto } from './auto.ts'
import { openDb, type TradeRow } from './db.ts'
import type { Bracket, Ib } from './ib.ts'

/** New York time on Tuesday 1 December 2026 (EST). */
const ET = (h: number, m = 0, s = 0) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`)
const DAY = '2026-12-01'
const MID = 'a-microbreakout-mid'
const PENNY = 'a-microbreakout-penny'

type Quote = { bid: number | null; ask: number | null; last: number | null }
function fakeTws() {
  const sent: Bracket[] = []
  const sold: [string, number, string][] = []
  const cancelled: number[] = []
  const streamed: string[] = []
  const unsubscribed: string[] = []
  const modified: [number[], number][] = []
  /** Symbol → the error callback of its latest stream, to play TWS refusing the data. */
  const failStream = new Map<string, (e: Error) => void>()
  /** Symbols whose next stream TWS refuses at once, inside the subscribe call. */
  const refuseNow = new Set<string>()
  let next = 1
  const ib = {
    state: { status: 'connected', account: 'DU1', paper: true, positions: [] as unknown[], orders: [] as unknown[], netLiq: 50_000, dayPnl: 0 },
    stream: (symbol: string, on: { error: (e: Error) => void }) => {
      streamed.push(symbol)
      failStream.set(symbol, on.error)
      if (refuseNow.delete(symbol)) on.error(new Error('No market data permissions'))
      return () => unsubscribed.push(symbol)
    },
    history1m: async () => [] as Bar[],
    placeBracket: async (b: Bracket) => (sent.push(b), [next++, next++, next++]),
    sellMarket: async (s: string, n: number, ref: string) => (sold.push([s, n, ref]), next++),
    cancel: (id: number) => void cancelled.push(id),
    modifyChildren: async (ids: number[], shares: number) => void modified.push([ids, shares]),
  }
  return Object.assign(ib as unknown as Ib, { sent, sold, cancelled, streamed, unsubscribed, modified, failStream, refuseNow })
}

function setup(o: { bots?: string[]; on?: boolean; tweak?: (s: Settings) => void; dayPnl?: number; lists?: Record<string, string[]> } = {}) {
  const db = openDb(':memory:')
  const ib = fakeTws()
  let settings = cleanSettings({})
  settings.auto.on = o.on ?? true
  for (const id of o.bots ?? [MID]) settings.auto.bots[id].enabled = true
  o.tweak?.(settings)
  for (const [list, symbols] of Object.entries(o.lists ?? { 'a-mid': ['AAA'] })) db.saveAutoList(DAY, list, symbols)
  const clock = { t: ET(10) }
  const engine = {
    getSettings: () => settings,
    saveSettings: (s: unknown) => (settings = s as Settings),
    poolDayPnl: () => o.dayPnl ?? 0,
    groupMap: () => new Map(),
  }
  const auto = createAuto(db, ib, engine, { now: () => clock.t })
  return { db, ib, auto, clock, settings: () => settings }
}

/**
 * A gentle climb for 25 minutes from `h:m`, then a breakout minute on 2.5 times the volume, finished by the first bar
 * of the next minute. Each minute is one 5-second bar. Leaves the clock 2 s after the breakout minute closed.
 */
function breakout(s: ReturnType<typeof setup>, symbol = 'AAA', h = 10, m = 0, quote: Quote = { bid: 10.39, ask: 10.4, last: 10.4 }) {
  const start = ET(h, m)
  for (let i = 0; i < 25; i++) {
    const c = 10 + i * 0.01
    s.clock.t = start + i * 60_000 + 1000
    s.auto.onBar5(symbol, { t: start + i * 60_000, o: c, h: c + 0.02, l: c - 0.02, c, v: 100 })
  }
  s.clock.t = start + 25 * 60_000 + 1000
  s.auto.onBar5(symbol, { t: start + 25 * 60_000, o: 10.3, h: 10.42, l: 10.25, c: 10.4, v: 250 })
  s.clock.t = start + 26 * 60_000 + 1000
  s.auto.onBar5(symbol, { t: start + 26 * 60_000, o: 10.4, h: 10.41, l: 10.39, c: 10.4, v: 20 })
  s.auto.onQuote(symbol, quote)
  s.clock.t = start + 26 * 60_000 + 2500
}

let k = 0
const tid = () => `${(++k + 0xb00).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
function autoTrade(db: ReturnType<typeof openDb>, o: Partial<TradeRow>): TradeRow {
  const t: TradeRow = { id: tid(), symbol: 'ZZZ', bot: MID, strategy: 'microBreakout', style: 'intraday', shares: 100, limit: 10, stop: 9.8, target: 10.3, orderIds: [91, 92, 93], openedAt: ET(10), day: DAY, status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: 'DU1', mode: 'auto', ...o }
  db.addTrade(t)
  return t
}
const held = (symbol: string, shares: number) => ({ symbol, shares, avgCost: 10, marketPrice: 10, marketValue: shares * 10, unrealized: 0 })

describe('auto engine: entries', () => {
  it('an enabled bot with a qualifying minute on a paper account sends one bracket', async () => {
    const s = setup()
    await s.auto.tick()
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toHaveLength(1)
    const b = s.ib.sent[0]
    expect(b).toMatchObject({ symbol: 'AAA', swing: false, stop: 10.24, target: 10.64 })
    expect(b.ref).toMatch(/^mt:auto:[0-9a-f]{8}$/)
    expect(b.limit).toBe(10.41) // ask + 1 cent (0.1% is under a cent)
    expect(b.shares).toBe(88) // $15 risk / $0.17, from the limit to the stop
    const [t] = s.db.activeTrades('auto')
    expect(t).toMatchObject({ symbol: 'AAA', bot: MID, mode: 'auto', style: 'intraday', status: 'working', shares: 88 })
    expect(b.ref).toBe(`mt:auto:${t.id.slice(0, 8)}`)
    expect(s.auto.status().feed[0].msg).toMatch(/^PAPER/)
    await s.auto.tick()
    expect(s.ib.sent).toHaveLength(1) // a minute is evaluated once
  })

  it('nothing is sent while auto-bots are off', async () => {
    const s = setup({ on: false })
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    expect(s.auto.status().state).toBe('off')
  })

  it('off and not connected says why', async () => {
    const s = setup({ on: false })
    ;(s.ib.state as { status: string }).status = 'off'
    await s.auto.tick()
    expect(s.auto.status()).toMatchObject({ state: 'off', reason: 'Not connected to TWS.' })
  })

  it('nothing is sent when the gate fails: live, delayed data, after 3:45, kill switch', async () => {
    const live = setup()
    ;(live.ib.state as { paper: boolean }).paper = false
    breakout(live)
    await live.auto.tick()
    expect(live.ib.sent).toEqual([])
    expect(live.auto.status()).toMatchObject({ state: 'paused', reason: expect.stringMatching(/live/i) })

    const delayed = setup()
    breakout(delayed, 'AAA', 10, 0, { bid: null, ask: null, last: null })
    await delayed.auto.tick()
    expect(delayed.ib.sent).toEqual([])
    expect(delayed.auto.status().reason).toMatch(/real-time/)

    const late = setup()
    breakout(late, 'AAA', 15, 20) // breakout minute 3:45, read at 3:46
    await late.auto.tick()
    expect(late.ib.sent).toEqual([])

    const halted = setup({ tweak: (x) => void (x.halted = true) })
    breakout(halted)
    await halted.auto.tick()
    expect(halted.ib.sent).toEqual([])
  })

  it('one entry per symbol per minute, even when two bots fire', async () => {
    const s = setup({ bots: [MID, PENNY], lists: { 'a-mid': ['AAA'], 'a-penny': ['AAA'] } })
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toHaveLength(1)
  })

  it('a setup that cannot clear fees is counted, not sent', async () => {
    const s = setup({ tweak: (x) => void (x.auto.limits.minNet = 100) })
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    expect(s.auto.status().skipped.fees).toBe(1)
  })

  it('20 trades in the last hour pause new entries', async () => {
    const s = setup()
    for (let i = 0; i < 20; i++) autoTrade(s.db, { symbol: `S${i}`, status: 'cancelled', openedAt: ET(10, 5), closedAt: ET(10, 6) })
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    expect(s.auto.status().skipped.limits).toBe(1)
  })

  it('a losing close pauses that symbol for 15 minutes', async () => {
    const recent = setup()
    const t = autoTrade(recent.db, { symbol: 'AAA', status: 'closed', closedAt: ET(10, 20) })
    recent.db.addFill({ execId: 'b1', tradeId: t.id, side: 'BUY', shares: 100, price: 10, at: ET(10, 10), commission: 1 })
    recent.db.addFill({ execId: 's1', tradeId: t.id, side: 'SELL', shares: 100, price: 9.8, at: ET(10, 20), commission: 1 })
    breakout(recent) // read at 10:26
    await recent.auto.tick()
    expect(recent.ib.sent).toEqual([])

    const older = setup()
    const u = autoTrade(older.db, { symbol: 'AAA', status: 'closed', closedAt: ET(10, 5) })
    older.db.addFill({ execId: 'b2', tradeId: u.id, side: 'BUY', shares: 100, price: 10, at: ET(10, 1), commission: 1 })
    older.db.addFill({ execId: 's2', tradeId: u.id, side: 'SELL', shares: 100, price: 9.8, at: ET(10, 5), commission: 1 })
    breakout(older)
    await older.auto.tick()
    expect(older.ib.sent).toHaveLength(1)
  })
})

describe('auto engine: exits and stops', () => {
  it('the daily loss stop sells once and stays off', async () => {
    const s = setup({ dayPnl: -150, lists: { 'a-mid': ['AAA'] } })
    autoTrade(s.db, { symbol: 'BBB' })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    s.clock.t = ET(11)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([['BBB', 100, expect.stringMatching(/^mt:auto:[0-9a-f]{8}:close$/)]])
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(1)
    expect(s.auto.status()).toMatchObject({ state: 'paused', reason: expect.stringMatching(/daily loss stop/) })
    breakout(s, 'AAA', 11, 0)
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    // A restart the same day remembers it.
    const again = createAuto(s.db, s.ib, { getSettings: s.settings, saveSettings: s.settings, poolDayPnl: () => 0, groupMap: () => new Map() }, { now: () => ET(11, 30) })
    await again.tick()
    expect(again.status().reason).toMatch(/daily loss stop/)
  })

  it('the time stop sells at market after the hold limit', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', openedAt: ET(10) })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    s.clock.t = ET(10, 19)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([])
    s.clock.t = ET(10, 20, 30)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([['BBB', 100, `mt:auto:${t.id.slice(0, 8)}:close`]])
    expect(s.ib.cancelled).toEqual(expect.arrayContaining([92, 93]))
    expect(s.db.activeTrades('auto')[0]).toMatchObject({ timeExitSent: true })
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(1)
  })

  it('sells an open auto trade at 3:55', async () => {
    const s = setup({ tweak: (x) => void (x.auto.limits.holdMin = 60) })
    autoTrade(s.db, { symbol: 'BBB', openedAt: ET(15, 30) })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    s.clock.t = ET(15, 55, 5)
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(1)
  })

  it('a close that never sent its sell (the server stopped mid-close) is sold again once the market is open', async () => {
    const s = setup()
    // Marked closing yesterday at 3:55, no sell order: the server ended before sending it.
    autoTrade(s.db, { symbol: 'BBB', day: '2026-11-30', openedAt: ET(15, 40) - 86_400_000, timeExitSent: true, exitNote: 'Closed at 3:55 pm (auto-bot)' })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    s.clock.t = ET(9, 0)
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(0) // not before the open
    s.clock.t = ET(9, 30, 5)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([['BBB', 100, expect.stringMatching(/:close$/)]])
    await s.auto.tick()
    s.clock.t += 60_000
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(1) // a sell just sent may be filling while the position still shows
  })

  it('a close whose sell is working, or whose shares are gone, is not sold again', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', timeExitSent: true, exitSentAt: ET(9, 0), exitNote: 'Closed from the app' })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    ;(s.ib.state as { orders: unknown[] }).orders = [{ symbol: 'BBB', action: 'SELL', status: 'Submitted', ref: `mt:auto:${t.id.slice(0, 8)}:close` }]
    s.clock.t = ET(10)
    await s.auto.tick()
    ;(s.ib.state as { orders: unknown[] }).orders = []
    ;(s.ib.state as { positions: unknown[] }).positions = []
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(0)
  })

  it('stopAll sells every auto position and cancels auto entries', async () => {
    const s = setup()
    autoTrade(s.db, { symbol: 'BBB' })
    autoTrade(s.db, { symbol: 'CCC', status: 'working', orderIds: [71, 72, 73] })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    expect(await s.auto.stopAll('Stopped from the Auto tab')).toBe(1)
    expect(s.ib.sold.map((x) => x[0])).toEqual(['BBB'])
    expect(s.ib.cancelled).toEqual(expect.arrayContaining([71]))
  })
})

describe('auto engine: streams', () => {
  it("streams today's list symbols and the held ones, at most 20, held first", async () => {
    const list = Array.from({ length: 25 }, (_, i) => `L${String(i).padStart(2, '0')}`)
    const s = setup({ lists: { 'a-mid': list } })
    autoTrade(s.db, { symbol: 'HELD1' })
    autoTrade(s.db, { symbol: 'HELD2', status: 'working' })
    await s.auto.tick()
    expect(s.ib.streamed).toHaveLength(20)
    expect(s.ib.streamed.slice(0, 2).sort()).toEqual(['HELD1', 'HELD2'])
    expect(s.auto.status().symbols).toHaveLength(20)
  })

  it('a dropped symbol is unsubscribed; a new one subscribed', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA', 'BBB'] } })
    await s.auto.tick()
    s.db.saveAutoList(DAY, 'a-mid', ['BBB', 'CCC'])
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['AAA', 'BBB', 'CCC'])
    expect(s.ib.unsubscribed).toEqual(['AAA'])
  })

  it('resubscribes once after a reconnect', async () => {
    const s = setup()
    await s.auto.tick()
    ;(s.ib.state as { status: string }).status = 'off'
    await s.auto.tick()
    ;(s.ib.state as { status: string }).status = 'connected'
    await s.auto.tick()
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['AAA', 'AAA'])
  })

  it('a stream TWS refuses is ended and asked for again, waiting longer after each refusal', async () => {
    const s = setup()
    await s.auto.tick()
    s.ib.failStream.get('AAA')!(new Error('competing live session'))
    s.ib.failStream.get('AAA')!(new Error('competing live session')) // the bars and the quote line both fail
    expect(s.ib.unsubscribed).toEqual(['AAA'])
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['AAA']) // not straight away
    s.clock.t += 30_000
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['AAA', 'AAA'])
    s.ib.failStream.get('AAA')!(new Error('competing live session'))
    s.clock.t += 30_000
    await s.auto.tick()
    expect(s.ib.streamed).toHaveLength(2) // the second wait is longer
    s.clock.t += 30_000
    await s.auto.tick()
    expect(s.ib.streamed).toHaveLength(3)
  })

  it('a stream refused inside the subscribe call is ended too, and the wait starts over once data flows', async () => {
    const s = setup()
    s.ib.refuseNow.add('AAA')
    await s.auto.tick()
    expect(s.ib.unsubscribed).toEqual(['AAA'])
    s.clock.t += 30_000
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['AAA', 'AAA'])
    s.auto.onQuote('AAA', { bid: 10, ask: 10.01, last: 10 })
    s.ib.failStream.get('AAA')!(new Error('competing live session'))
    s.clock.t += 30_000
    await s.auto.tick()
    expect(s.ib.streamed).toHaveLength(3)
  })

  it('picks up open auto trades after a restart', async () => {
    const s = setup({ on: false, lists: {} })
    autoTrade(s.db, { symbol: 'BBB' })
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['BBB'])
  })
})

describe('auto engine: entry follow-up', () => {
  const entry = (filled: number, status = 'Submitted') => ({ orderId: 91, parentId: 0, symbol: 'BBB', action: 'BUY', type: 'LMT', qty: 100, limit: 10, stop: null, status, filled, avgFill: filled ? 10 : null, ref: 'mt:auto:x' })

  it('a filled entry opens its trade', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', status: 'working', openedAt: ET(10) })
    ;(s.ib.state as { orders: unknown[] }).orders = [entry(100, 'Filled')]
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    s.clock.t = ET(10, 0, 5)
    await s.auto.tick()
    expect(s.ib.cancelled).toEqual([])
    expect(s.db.listTrades().find((x) => x.id === t.id)).toMatchObject({ status: 'open', shares: 100 })
  })
})

describe('auto engine: backtest', () => {
  it('replays 20 weekdays of 1-minute history, one paced request at a time, and stores the result', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    s.db.saveAutoList('2026-11-30', 'a-mid', ['BBB'])
    const asked: [string, number][] = []
    ;(s.ib as unknown as { history1mWeek: (sym: string, end: number) => Promise<Bar[]> }).history1mWeek = async (sym, end) => (asked.push([sym, end]), [])
    const waits: number[] = []
    s.clock.t = ET(17)
    const r = await s.auto.backtest(MID, { wait: async (ms) => void waits.push(ms) })
    // BBB is on the list only on Nov 30, so only that week is asked for.
    expect(asked.map((x) => x[0]).sort()).toEqual(['AAA', 'AAA', 'AAA', 'AAA', 'AAA', 'BBB']) // 20 weekdays reach 4 weeks back
    expect(waits).toHaveLength(asked.length - 1)
    expect(waits.every((w) => w >= 10_000)).toBe(true)
    expect(r).toMatchObject({ bot: MID, trades: 0, net: 0, fallbackDays: 19 }) // only Nov 30 had a saved list
    expect(s.db.autoBacktest(MID)).toEqual(r)
  })

  it('fails with the reason when TWS answers no history at all, storing nothing', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    ;(s.ib as unknown as { history1mWeek: () => Promise<Bar[]> }).history1mWeek = async () => {
      throw new Error('Error validating request: end date/time format')
    }
    s.clock.t = ET(17)
    await expect(s.auto.backtest(MID, { wait: async () => {} })).rejects.toThrow('TWS sent no 1-minute history (5 of 5 requests failed: Error validating request: end date/time format)')
    expect(s.db.autoBacktest(MID)).toBeUndefined()
    expect(s.auto.backtestErrors()[MID]).toMatchObject({ at: ET(17), msg: expect.stringContaining('TWS sent no 1-minute history') })
    ;(s.ib as unknown as { history1mWeek: () => Promise<Bar[]> }).history1mWeek = async () => []
    await s.auto.backtest(MID, { wait: async () => {} })
    expect(s.auto.backtestErrors()[MID]).toBeUndefined()
  })

  it('notes how many history requests failed when only some did', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    let k = 0
    ;(s.ib as unknown as { history1mWeek: () => Promise<Bar[]> }).history1mWeek = async () => {
      if (k++ === 0) throw new Error('pacing violation')
      return []
    }
    s.clock.t = ET(17)
    await s.auto.backtest(MID, { wait: async () => {} })
    expect(s.db.listLog(50).map((l) => l.msg).find((m) => m.startsWith('Auto: Test of'))).toMatch(/1 of 5 history requests failed \(pacing violation\)/)
  })

  it('one backtest at a time', async () => {
    const s = setup()
    ;(s.ib as unknown as { history1mWeek: () => Promise<Bar[]> }).history1mWeek = async () => []
    let release = () => {}
    const gate = new Promise<void>((res) => (release = res))
    const first = s.auto.backtest(MID, { wait: () => gate })
    await expect(s.auto.backtest(MID)).rejects.toThrow(/already running/)
    release()
    await first
  })
})

type History = (sym: string, end: number) => Promise<Bar[]>
const history = (s: ReturnType<typeof setup>, f: History) => ((s.ib as unknown as { history1mWeek: History }).history1mWeek = f)
const OWN = { mode: 'own', list: [] }
const NOV30 = '2026-11-30'

describe('auto engine: test batches', () => {
  it('runs every bot over every period, reads each symbol-week once, and keeps the bars by day', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'], 'a-penny': ['PPP'] } })
    const asked: string[] = []
    const bar = { t: ET(10) - 864e5, o: 10, h: 10.1, l: 9.9, c: 10, v: 500 }
    history(s, async (sym, end) => (asked.push(`${sym}@${(ET(17) - end) / 864e5 / 7}`), sym === 'AAA' && end === ET(17) ? [bar] : []))
    s.clock.t = ET(17)
    const rows = await s.auto.runTests({ bots: [MID, PENNY], symbols: OWN, periods: [1, 20] }, { wait: async () => {} })
    expect(asked.sort()).toEqual(['AAA@0', 'AAA@1', 'AAA@2', 'AAA@3', 'AAA@4', 'PPP@0', 'PPP@1', 'PPP@2', 'PPP@3', 'PPP@4'])
    expect(rows.map((r) => [r.bot, r.period, r.counts])).toEqual([[MID, 1, false], [MID, 20, true], [PENNY, 1, false], [PENNY, 20, true]])
    expect(new Set(rows.map((r) => r.batch)).size).toBe(1)
    expect(rows[0]).toMatchObject({ from: NOV30, to: NOV30, mode: 'own', symbols: 1, draft: false, budget: s.settings().auto.limits.maxTotal, missing: 0 })
    expect(rows[1].from < rows[1].to).toBe(true)
    expect(s.db.autoBars('AAA', NOV30)).toEqual([bar])
    expect(s.db.autoBars('AAA', '2026-11-27')).toEqual([]) // asked for, none came: not asked again
    expect(s.db.autoBacktest(MID)).toMatchObject({ trades: 0, fallbackDays: 20 })
    expect(s.db.listAutoTests().map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort())
    const detail = s.db.autoTestDetail(rows[0].id)!
    expect(detail).toMatchObject({ tradeList: [], days: [], universe: [['AAA', NOV30]] })
    expect(detail.holds!.map((h) => [h.holdMin, h.trades, h.current])).toEqual([[5, 0, false], [10, 0, false], [15, 0, false], [20, 0, true], [30, 0, false], [45, 0, false], [60, 0, false]])
    expect(s.auto.testProgress()).toBeNull()
  })

  it('a second run uses the kept bars and asks TWS for nothing', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    const asked: string[] = []
    history(s, async (sym) => (asked.push(sym), []))
    s.clock.t = ET(17)
    await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [5] }, { wait: async () => {} })
    expect(asked).toHaveLength(2) // Nov 24 to 30 spans two weeks back from Tuesday
    const waits: number[] = []
    await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [1, 3, 5] }, { wait: async (ms) => void waits.push(ms) })
    expect(asked).toHaveLength(2)
    expect(waits).toEqual([])
  })

  it('symbols instead of or as well as the list, for every day', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    const asked: string[] = []
    history(s, async (sym) => (asked.push(sym), []))
    s.clock.t = ET(17)
    const [r] = await s.auto.runTests({ bots: [MID], symbols: { mode: 'instead', list: ['zzz', 'bad sym', 'ZZZ'] }, periods: [1] }, { wait: async () => {} })
    expect(asked).toEqual(['ZZZ'])
    expect(r).toMatchObject({ mode: 'instead', extra: ['ZZZ'], symbols: 1, counts: false })
    const [p] = await s.auto.runTests({ bots: [MID], symbols: { mode: 'plus', list: ['YYY'] }, periods: [1] }, { wait: async () => {} })
    expect(asked.slice(1).sort()).toEqual(['AAA', 'YYY'])
    expect(p).toMatchObject({ mode: 'plus', symbols: 2 })
  })

  it("unsaved numbers run as an extra row, kept in range, and never count towards going live", async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    history(s, async () => [])
    s.clock.t = ET(17)
    const rows = await s.auto.runTests({ bots: [], draft: { bot: MID, params: { range: 999, volMult: 2 } }, symbols: OWN, periods: [20] }, { wait: async () => {} })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ bot: MID, draft: true, counts: false, params: { range: 60, volMult: 2 } })
    expect(s.db.autoBacktest(MID)).toBeUndefined()
  })

  it('says what is missing from the request', () => {
    const s = setup()
    const err = (spec: unknown) => {
      try {
        s.auto.checkTests(spec)
        return null
      } catch (e) {
        return [(e as { status?: number }).status, (e as Error).message]
      }
    }
    expect(err({ bots: [], symbols: OWN, periods: [1] })).toEqual([400, 'Pick at least one bot to test'])
    expect(err({ bots: ['nope'], symbols: OWN, periods: [1] })).toEqual([400, 'Unknown auto-bot: nope'])
    expect(err({ bots: [MID], symbols: OWN, periods: [2, 40] })).toEqual([400, 'Pick at least one period'])
    expect(err({ bots: [MID], symbols: { mode: 'instead', list: [] }, periods: [1] })).toEqual([400, 'Type the symbols to test'])
    expect(err({ bots: [MID], symbols: { mode: 'x' }, periods: [1] })).toEqual([400, 'Pick where the symbols come from'])
    expect(s.auto.checkTests({ bots: [MID, MID], symbols: OWN, periods: [20, 1, 1] })).toEqual({ bots: [MID], draft: null, symbols: { mode: 'own', list: [] }, periods: [1, 20] })
  })

  it('a failed batch is shown until one succeeds, and nothing is stored', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    history(s, async () => {
      throw new Error('No market data permissions')
    })
    s.clock.t = ET(17)
    await expect(s.auto.runTests({ bots: [MID], symbols: OWN, periods: [1] }, { wait: async () => {} })).rejects.toThrow('TWS sent no 1-minute history (1 of 1 requests failed: No market data permissions)')
    expect(s.auto.testError()).toMatchObject({ at: ET(17), msg: expect.stringContaining('No market data permissions') })
    expect(s.db.listAutoTests()).toEqual([])
    history(s, async () => [])
    await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [1] }, { wait: async () => {} })
    expect(s.auto.testError()).toBeNull()
  })
})

describe('auto tests: storage', () => {
  it('a batch is deleted whole; bars before a day are dropped', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    history(s, async () => [])
    s.clock.t = ET(17)
    const [a] = await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [1, 3] }, { wait: async () => {} })
    const [b] = await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [1] }, { wait: async () => {} })
    expect(s.db.deleteAutoTestBatch(a.batch)).toBe(2)
    expect(s.db.listAutoTests().map((r) => r.id)).toEqual([b.id])
    s.db.pruneAutoBars(NOV30)
    expect(s.db.autoBars('AAA', '2026-11-27')).toBeUndefined()
    expect(s.db.autoBars('AAA', NOV30)).toEqual([])
  })
})

describe('auto API', () => {
  const engineOf = (s: ReturnType<typeof setup>) => ({ getSettings: s.settings, saveSettings: (x: unknown) => { const v = cleanSettings(x); Object.assign(s.settings(), v); return v }, poolDayPnl: () => 0, groupMap: () => new Map() })

  it('PUT /api/auto clamps values and ignores the live flag', () => {
    const s = setup({ on: false })
    const next = updateAuto(s.db, s.ib, engineOf(s), { on: true, live: true, limits: { maxOpen: 99, minNet: 0.01 }, fees: { plan: 'tiered' }, bots: { [MID]: { enabled: false, params: { rr: 99 } } } }, ET(10))
    expect(next.auto.on).toBe(true)
    expect(next.auto.live).toBe(false)
    expect(next.auto.limits).toMatchObject({ maxOpen: 10, minNet: 0.5, maxTotal: 5000 })
    expect(next.auto.fees.plan).toBe('tiered')
    expect(next.auto.bots[MID]).toMatchObject({ enabled: false, params: { rr: 5, range: 15 } })
  })

  it('POST /api/auto/live needs the exact confirmation', () => {
    const s = setup()
    expect(() => setAutoLive(s.db, s.ib, engineOf(s), { on: true, confirm: 'auto live' }, ET(10))).toThrow(/AUTO LIVE/)
    expect(s.settings().auto.live).toBe(false)
    try {
      setAutoLive(s.db, s.ib, engineOf(s), { on: true }, ET(10))
    } catch (e) {
      expect((e as { status?: number }).status).toBe(400)
    }
    expect(setAutoLive(s.db, s.ib, engineOf(s), { on: false }, ET(10)).auto.live).toBe(false)
  })

  it('on a live account a bot switch needs a backtest and paper days, and says what is missing', () => {
    const s = setup({ bots: [], tweak: (x) => void (x.auto.live = true) })
    ;(s.ib.state as { paper: boolean }).paper = false
    const e = engineOf(s)
    let err: unknown
    try {
      updateAuto(s.db, s.ib, e, { bots: { [MID]: { enabled: true } } }, ET(10))
    } catch (x) {
      err = x
    }
    expect(err).toMatchObject({ status: 400, message: expect.stringMatching(/backtest/) })
    expect(s.settings().auto.bots[MID].enabled).toBe(false)
    // On paper the same switch is fine.
    ;(s.ib.state as { paper: boolean }).paper = true
    expect(updateAuto(s.db, s.ib, e, { bots: { [MID]: { enabled: true } } }, ET(10)).auto.bots[MID].enabled).toBe(true)
  })
})

describe('auto engine: final review fixes', () => {
  const entry = (filled: number, status = 'Submitted') => ({ orderId: 91, parentId: 0, symbol: 'BBB', action: 'BUY', type: 'LMT', qty: 100, limit: 10, stop: null, status, filled, avgFill: filled ? 10 : null, ref: 'mt:auto:x' })
  const st = (s: ReturnType<typeof setup>) => s.ib.state as { synced?: boolean; positions: unknown[]; orders: unknown[]; status: string; paper: boolean; account: string }

  it('exits wait until TWS has sent positions and orders, and never cancel the stop of a trade with nothing held', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', openedAt: ET(9, 40) })
    st(s).synced = false
    s.clock.t = ET(10, 30)
    await s.auto.tick()
    expect(s.ib.cancelled).toEqual([])
    st(s).synced = true
    await s.auto.tick()
    expect(s.ib.cancelled).toEqual([])
    expect(s.db.activeTrades('auto')[0].timeExitSent).toBe(false)
    st(s).positions = [held('BBB', 100)]
    await s.auto.tick()
    expect(s.ib.sold).toEqual([['BBB', 100, `mt:auto:${t.id.slice(0, 8)}:close`]])
  })

  it('a second stop-all, at once or right after, sells nothing more', async () => {
    const s = setup()
    autoTrade(s.db, { symbol: 'BBB' })
    st(s).positions = [held('BBB', 100)]
    await Promise.all([s.auto.stopAll('a'), s.auto.stopAll('b')])
    await s.auto.stopAll('c')
    expect(s.ib.sold).toHaveLength(1)
  })

  it('a partial fill is settled only once TWS confirms the entry is cancelled, with its final fill', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', status: 'working', openedAt: ET(10) })
    st(s).orders = [entry(40)]
    s.clock.t = ET(10, 0, 31)
    await s.auto.tick()
    expect(s.ib.cancelled).toEqual([91])
    expect(s.ib.modified).toEqual([])
    expect(s.db.listTrades().find((x) => x.id === t.id)?.status).toBe('working')
    st(s).orders = [entry(60, 'Cancelled')]
    s.clock.t = ET(10, 0, 33)
    await s.auto.tick()
    expect(s.ib.modified).toEqual([[[91, 92, 93], 60]])
    expect(s.db.listTrades().find((x) => x.id === t.id)).toMatchObject({ status: 'open', shares: 60 })
  })

  it('an unfilled entry is marked cancelled once TWS confirms it', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', status: 'working', openedAt: ET(10) })
    st(s).orders = [entry(0)]
    s.clock.t = ET(10, 0, 31)
    await s.auto.tick()
    expect(s.db.listTrades().find((x) => x.id === t.id)?.status).toBe('working')
    st(s).orders = [entry(0, 'Cancelled')]
    await s.auto.tick()
    expect(s.db.listTrades().find((x) => x.id === t.id)).toMatchObject({ status: 'cancelled', exitNote: 'Entry not filled in 30 s' })
  })

  it('when the stop and target cannot be resized, the filled shares are sold', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB', status: 'working', openedAt: ET(10) })
    ;(s.ib as unknown as { modifyChildren: () => Promise<void> }).modifyChildren = async () => {
      throw new Error('rejected')
    }
    st(s).orders = [entry(40, 'Cancelled')]
    st(s).positions = [held('BBB', 40)]
    s.clock.t = ET(10, 0, 31)
    await s.auto.tick()
    expect(s.ib.cancelled).toEqual(expect.arrayContaining([92, 93]))
    expect(s.ib.sold).toEqual([['BBB', 40, `mt:auto:${t.id.slice(0, 8)}:close`]])
  })

  it('a minute read late, or from before a reconnect, is not traded', async () => {
    const late = setup()
    await late.auto.tick()
    breakout(late)
    late.clock.t += 15_000
    await late.auto.tick()
    expect(late.ib.sent).toEqual([])

    const re = setup()
    await re.auto.tick()
    breakout(re)
    st(re).status = 'off'
    await re.auto.tick()
    st(re).status = 'connected'
    await re.auto.tick()
    expect(re.ib.sent).toEqual([])
  })

  it('on a live account, an entry needs the bot to be live-ready at the time', async () => {
    const s = setup({ tweak: (x) => void ((x.liveUnlocked = true), (x.auto.live = true)) })
    st(s).paper = false
    await s.auto.tick()
    breakout(s)
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    expect(s.auto.status().feed[0]?.msg ?? '').toMatch(/backtest/)
  })

  it('Stop all switches the auto-bots off; the daily loss stop does not', async () => {
    const s = setup()
    autoTrade(s.db, { symbol: 'BBB' })
    st(s).positions = [held('BBB', 100)]
    await s.auto.haltAll('Stopped from the Auto tab')
    expect(s.ib.sold).toHaveLength(1)
    expect(s.settings().auto.on).toBe(false)
    const d = setup({ dayPnl: -150 })
    d.clock.t = ET(11)
    await d.auto.tick()
    expect(d.settings().auto.on).toBe(true)
  })

  it('the fee check uses the order limit: an ask above the target is skipped', async () => {
    const s = setup()
    await s.auto.tick()
    breakout(s, 'AAA', 10, 0, { bid: 10.69, ask: 10.7, last: 10.7 })
    await s.auto.tick()
    expect(s.ib.sent).toEqual([])
    expect(s.auto.status().skipped.fees).toBe(1)
  })

  it("exits leave another account's trades alone", async () => {
    const s = setup()
    autoTrade(s.db, { symbol: 'BBB', account: 'U999', openedAt: ET(9, 40) })
    st(s).positions = [held('BBB', 100)]
    s.clock.t = ET(10, 30)
    await s.auto.tick()
    expect(await s.auto.stopAll('x')).toBe(0)
    expect(s.ib.sold).toEqual([])
  })
})

describe('auto engine: closing one trade', () => {
  it('sells one auto trade at market under its own reference', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB' })
    autoTrade(s.db, { symbol: 'CCC', orderIds: [71, 72, 73] })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100), held('CCC', 100)]
    expect(await s.auto.closeOne(t.id)).toEqual({ sold: 100 })
    expect(s.ib.sold).toEqual([['BBB', 100, `mt:auto:${t.id.slice(0, 8)}:close`]])
    expect(s.ib.cancelled).toEqual([91, 92, 93])
  })

  it('with nothing held it cancels the orders; an unknown trade is refused', async () => {
    const s = setup()
    const t = autoTrade(s.db, { symbol: 'BBB' })
    expect(await s.auto.closeOne(t.id)).toEqual({ sold: 0 })
    expect(s.ib.cancelled).toEqual([91, 92, 93])
    expect(s.db.activeTrades('auto')[0]).toMatchObject({ exitNote: 'Closed from the app' })
    await expect(s.auto.closeOne('nope')).rejects.toThrow(/No open or working trade/)
  })
})

describe('auto engine: nothing to watch', () => {
  it("says so when today's auto lists are empty, instead of blaming the data", async () => {
    const s = setup({ lists: {} })
    await s.auto.tick()
    expect(s.auto.status()).toMatchObject({ state: 'paused', reason: expect.stringMatching(/auto lists/) })
    expect(s.auto.status().reason).not.toMatch(/real-time/)
  })
})

describe('auto engine: lists you edit', () => {
  it('a pinned symbol is streamed and traded; a blocked one is neither', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA', 'BBB'] }, tweak: (x) => void ((x.auto.lists.pin['a-mid'] = ['PPP']), (x.auto.lists.block['a-mid'] = ['BBB'])) })
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['PPP', 'AAA'])
    breakout(s, 'PPP')
    await s.auto.tick()
    expect(s.ib.sent.map((b) => b.symbol)).toEqual(['PPP'])
  })

  it('a bot pointed at your own list streams and trades it, and only lists an enabled bot uses are streamed', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] }, tweak: (x) => void ((x.auto.bots[MID].list = 'a-mine'), (x.auto.lists.mine = ['MMM'])) })
    await s.auto.tick()
    expect(s.ib.streamed).toEqual(['MMM'])
    breakout(s, 'MMM')
    await s.auto.tick()
    expect(s.ib.sent.map((b) => b.symbol)).toEqual(['MMM'])
  })

  it('with no auto-bot switched on, it says so', async () => {
    const s = setup({ bots: [] })
    await s.auto.tick()
    expect(s.auto.status().reason).toMatch(/No auto-bot is switched on/)
  })

  it('status shows the scanner lists and the lists as traded', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA', 'BBB'] }, tweak: (x) => void (x.auto.lists.block['a-mid'] = ['BBB']) })
    expect(s.auto.status().lists).toEqual({ scanned: { 'a-penny': [], 'a-mid': ['AAA', 'BBB'] }, traded: { 'a-penny': [], 'a-mid': ['AAA'], 'a-mine': [] } })
  })
})

describe('auto API: lists', () => {
  const engineOf = (s: ReturnType<typeof setup>) => ({ getSettings: s.settings, saveSettings: (x: unknown) => { const v = cleanSettings(x); Object.assign(s.settings(), v); return v }, poolDayPnl: () => 0, groupMap: () => new Map() })

  it('PUT /api/auto saves your list, pins and blocks, cleaned', () => {
    const s = setup()
    const next = updateAuto(s.db, s.ib, engineOf(s), { lists: { mine: ['sofi'], pin: { 'a-penny': ['open'] } } }, ET(10))
    expect(next.auto.lists).toEqual({ mine: ['SOFI'], pin: { 'a-penny': ['OPEN'], 'a-mid': [] }, block: { 'a-penny': [], 'a-mid': [] } })
  })

  it("a bot's list changes only while the bot is off", () => {
    const s = setup()
    const e = engineOf(s)
    expect(() => updateAuto(s.db, s.ib, e, { bots: { [MID]: { list: 'a-mine' } } }, ET(10))).toThrow(/Switch .* off/)
    updateAuto(s.db, s.ib, e, { bots: { [MID]: { enabled: false } } }, ET(10))
    expect(updateAuto(s.db, s.ib, e, { bots: { [MID]: { list: 'a-mine' } } }, ET(10)).auto.bots[MID].list).toBe('a-mine')
    expect(() => updateAuto(s.db, s.ib, e, { bots: { [MID]: { list: 'nope' } } }, ET(10))).toThrow(/No such list/)
    expect(s.settings().auto.bots[MID]).toBeDefined()
  })
})

describe('auto engine: backup stop', () => {
  const open = (s: ReturnType<typeof setup>) => {
    const t = autoTrade(s.db, { symbol: 'BBB', openedAt: ET(10), stop: 9.8 })
    ;(s.ib.state as { positions: unknown[] }).positions = [held('BBB', 100)]
    ;(s.ib.state as { orders: unknown[] }).orders = [{ orderId: 93, symbol: 'BBB', action: 'SELL', type: 'STP', status: 'PreSubmitted', ref: `mt:auto:${t.id.slice(0, 8)}` }]
    return t
  }

  it('sells at market when the price stays under the stop and TWS has not sold', async () => {
    const s = setup()
    const t = open(s)
    s.clock.t = ET(10, 5)
    s.auto.onQuote('BBB', { bid: 9.69, ask: 9.71, last: 9.7 })
    await s.auto.tick()
    expect(s.ib.sold).toEqual([]) // TWS's own stop gets a moment to fill first
    s.clock.t = ET(10, 5, 16)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([['BBB', 100, `mt:auto:${t.id.slice(0, 8)}:close`]])
    expect(s.ib.cancelled).toEqual(expect.arrayContaining([92, 93]))
    expect(s.db.activeTrades('auto')[0].exitNote).toBe('Backup stop: TWS did not sell at $9.80')
    expect(s.db.listLog().map((l) => l.msg).join('\n')).toMatch(/BBB traded at \$9\.70, under its \$9\.80 stop.*PreSubmitted/)
    await s.auto.tick()
    expect(s.ib.sold).toHaveLength(1)
  })

  it('leaves a trade alone when the price is at the stop, came back, or is from before the buy', async () => {
    const at = setup()
    open(at)
    at.clock.t = ET(10, 5)
    at.auto.onQuote('BBB', { bid: 9.79, ask: 9.81, last: 9.8 })
    await at.auto.tick()
    at.clock.t = ET(10, 6)
    await at.auto.tick()
    expect(at.ib.sold).toEqual([])

    const back = setup()
    open(back)
    back.clock.t = ET(10, 5)
    back.auto.onQuote('BBB', { bid: 9.69, ask: 9.71, last: 9.7 })
    await back.auto.tick()
    back.clock.t = ET(10, 5, 8)
    back.auto.onQuote('BBB', { bid: 9.89, ask: 9.91, last: 9.9 })
    await back.auto.tick()
    back.clock.t = ET(10, 5, 30)
    await back.auto.tick()
    expect(back.ib.sold).toEqual([])

    const old = setup()
    old.clock.t = ET(9, 59)
    old.auto.onQuote('BBB', { bid: 9.69, ask: 9.71, last: 9.7 })
    open(old)
    old.clock.t = ET(10, 1)
    await old.auto.tick()
    old.clock.t = ET(10, 2)
    await old.auto.tick()
    expect(old.ib.sold).toEqual([])
  })

  it('uses the 5-second bars too, and does nothing once the shares are gone', async () => {
    const s = setup()
    open(s)
    s.clock.t = ET(10, 5)
    s.auto.onBar5('BBB', { t: ET(10, 4, 55), o: 9.75, h: 9.76, l: 9.7, c: 9.72, v: 500 })
    await s.auto.tick()
    ;(s.ib.state as { positions: unknown[] }).positions = [] // TWS's stop filled meanwhile
    s.clock.t = ET(10, 5, 20)
    await s.auto.tick()
    expect(s.ib.sold).toEqual([])
    expect(s.db.listLog().map((l) => l.msg).join('\n')).not.toMatch(/Backup stop/)
  })
})

describe('auto engine: kept history for replays', () => {
  it('gives a bot its kept symbol-days, oldest first, without asking TWS', async () => {
    const s = setup({ lists: { 'a-mid': ['AAA'] } })
    const bar = { t: ET(10) - 864e5, o: 10, h: 10.1, l: 9.9, c: 10, v: 500 }
    let asks = 0
    history(s, async (sym, end) => (asks++, sym === 'AAA' && end === ET(17) ? [bar] : []))
    s.clock.t = ET(17)
    expect(s.auto.keptRuns(MID)).toEqual({ runs: [], from: '', to: '', symbols: 0 })
    await s.auto.runTests({ bots: [MID], symbols: OWN, periods: [20] }, { wait: async () => {} })
    const before = asks
    expect(s.auto.keptRuns(MID)).toEqual({ runs: [{ symbol: 'AAA', day: NOV30, bars: [bar] }], from: NOV30, to: NOV30, symbols: 1 })
    expect(s.auto.keptRuns('nope')).toEqual({ runs: [], from: '', to: '', symbols: 0 })
    // The list changing afterwards doesn't move the replay: it covers what the bot's latest 20-day test covered.
    s.db.saveAutoList(DAY, 'a-mid', ['ZZZ'])
    s.db.saveAutoList(NOV30, 'a-mid', ['ZZZ'])
    expect(s.auto.keptRuns(MID).runs.map((r) => r.symbol)).toEqual(['AAA'])
    expect(s.auto.keptRuns(MID, 5).runs).toEqual([]) // another period goes by the lists, and ZZZ has no history kept
    expect(asks).toBe(before)
  })
})
