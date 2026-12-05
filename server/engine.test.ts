import { describe, expect, it, vi } from 'vitest'
import { rsi2Dip } from '../src/core/bots.ts'
import { sizeShares } from '../src/core/risk.ts'
import { NO_CAPS, type BotSettings, type LossRule } from '../src/core/settings.ts'
import type { DailyScan, Group } from '../src/core/groups.ts'
import type { Bar, Timeframe } from '../src/core/types.ts'
import { openDb, type TradeRow } from './db.ts'
import { bracketRequest, createEngine as realEngine, dailyListsDue, marketClock, nextScanAt, scanSlot } from './engine.ts'
import type { Ib, IbExecution } from './ib.ts'

/** The engine with the original 30 and 40 symbol limits, which most tests here were written against. */
function createEngine(...a: Parameters<typeof realEngine>) {
  const e = realEngine(...a)
  e.saveSettings({ ...e.getSettings(), scanLimits: { intraday: 30, swing: 40 } }, { check: false })
  return e
}
/** Just enough of the TWS connection for the engine. */
function fakeIb(o: { connected?: boolean; scan?: (s: DailyScan) => Promise<string[]>; bars?: (s: string, tf: Timeframe, duration?: string) => Promise<Bar[]> } = {}) {
  return {
    state: { status: o.connected ? 'connected' : 'off', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 },
    scan: o.scan ?? (async () => { throw new Error('not connected') }),
    bars: o.bars ?? (async () => { throw new Error('no TWS bars in tests') }),
    price: async () => null,
  } as unknown as Ib
}
const AT_936 = Date.parse('2026-12-01T14:36:00Z') // 9:36 am EST, a Tuesday

describe('engine: groups', () => {
  it('seeds daily groups, index placeholders and My watchlist on a new database', () => {
    const db = openDb(':memory:')
    createEngine(db, fakeIb())
    const ids = db.listGroups().map((g) => g.id)
    expect(ids).toEqual(expect.arrayContaining(['mine', 'd-gappers', 'd-gainers', 'd-volume', 'sp500', 'sp400', 'sp600', 'sp500-energy']))
    expect(db.getGroup('mine')?.symbols).toContain('SOUN')
    expect(db.getGroup('sp500')?.note).toBe('Not downloaded yet')
  })

  it('moves an old watchlist into My watchlist once', () => {
    const db = openDb(':memory:')
    db.putSetting('settings', { watchlist: ['RXRX', 'SOUN'], bots: { orb: { enabled: true, symbols: ['RXRX', 'SOUN'] } } })
    const e = createEngine(db, fakeIb())
    expect(db.getGroup('mine')?.symbols).toEqual(['RXRX', 'SOUN'])
    expect(e.getSettings().bots.orb.groups).toEqual(['mine'])
    expect(db.getSetting<Record<string, unknown>>('settings')).not.toHaveProperty('watchlist')
    db.putGroup({ ...db.getGroup('mine')!, symbols: ['IONQ'] })
    createEngine(db, fakeIb())
    expect(db.getGroup('mine')?.symbols).toEqual(['IONQ']) // a restart doesn't overwrite the owner's edits
  })

  it('rebuilds daily groups from the TWS scanner and keeps each day', async () => {
    const db = openDb(':memory:')
    const asked: DailyScan[] = []
    const e = createEngine(db, fakeIb({ connected: true, scan: async (s) => (asked.push(s), ['aaa', 'BBB', 'bad symbol!']) }))
    await e.rebuildDaily(AT_936)
    expect(asked.map((s) => s.scanCode).sort()).toEqual(['HOT_BY_VOLUME', 'HOT_BY_VOLUME', 'HOT_BY_VOLUME', 'TOP_OPEN_PERC_GAIN', 'TOP_PERC_GAIN'])
    expect(db.getGroup('d-gainers')).toMatchObject({ symbols: ['AAA', 'BBB'], refreshedAt: AT_936, note: null })
    expect(db.dailyList('d-gainers', '2026-12-01')).toEqual(['AAA', 'BBB'])
  })

  it('builds the two auto lists, saves them by day and ignores wash-sale blocks for them', async () => {
    const db = openDb(':memory:')
    // PENA lost money on an approval trade yesterday: blocked for approval lists, not for auto ones.
    db.addTrade({ id: 'ab000001-0000-4000-8000-000000000000', symbol: 'PENA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 10, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: AT_936 - 2 * 864e5, day: '2026-11-29', status: 'closed', exitNote: null, closedAt: AT_936 - 864e5, timeExitSent: false, account: '', mode: 'approval' })
    db.addFill({ execId: 'w1', tradeId: 'ab000001-0000-4000-8000-000000000000', side: 'BUY', shares: 10, price: 10, at: AT_936 - 2 * 864e5, commission: 1 })
    db.addFill({ execId: 'w2', tradeId: 'ab000001-0000-4000-8000-000000000000', side: 'SELL', shares: 10, price: 9, at: AT_936 - 864e5, commission: 1 })
    const asked: DailyScan[] = []
    const e = createEngine(db, fakeIb({ connected: true, scan: async (s) => (asked.push(s), s.belowPrice <= 5 ? ['PENA', 'PENB'] : s.belowPrice <= 30 ? ['MIDA'] : ['PENA', 'XYZ']) }))
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true })
    await e.rebuildDaily(AT_936)
    expect(asked).toEqual(expect.arrayContaining([
      { scanCode: 'HOT_BY_VOLUME', abovePrice: 1, belowPrice: 5, aboveVolume: 2_000_000, rows: 10 },
      { scanCode: 'HOT_BY_VOLUME', abovePrice: 10, belowPrice: 30, aboveVolume: 1_000_000, rows: 10 },
    ]))
    expect(db.autoListsOn('2026-12-01')).toEqual({ 'a-penny': ['PENA', 'PENB'], 'a-mid': ['MIDA'] })
    expect(db.getGroup('d-volume')?.symbols).toEqual(['XYZ'])
    expect(db.getGroup('a-penny')).toMatchObject({ kind: 'daily', name: 'Auto: busy $1 to $5' })
    expect(db.getGroup('a-mid')).toMatchObject({ kind: 'daily', name: 'Auto: busy $10 to $30' })
  })

  it('keeps the last daily list when TWS is not connected', async () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    db.putGroup({ ...db.getGroup('d-gainers')!, symbols: ['OLD'], refreshedAt: Date.parse('2026-11-30T15:00:00Z') })
    await e.rebuildDaily(AT_936)
    const g = db.getGroup('d-gainers')!
    expect(g.symbols).toEqual(['OLD'])
    expect(g.note).toMatch(/TWS scanner unavailable.*showing the list from 2026-11-30/)
  })

  it('keeps the last daily list when the scanner returns nothing', async () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb({ connected: true, scan: async () => [] }))
    db.putGroup({ ...db.getGroup('d-volume')!, symbols: ['OLD'], refreshedAt: Date.parse('2026-11-30T15:00:00Z') })
    await e.rebuildDaily(AT_936)
    expect(db.getGroup('d-volume')?.symbols).toEqual(['OLD'])
  })
})

const custom = (id: string, symbols: string[]): Group => ({ id, name: id, kind: 'custom', symbols, refreshedAt: null, note: null, scan: null })
const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`)
const OFF = { enabled: false, groups: [], extra: [], exclude: [] }
/** Only the named bots on, each watching what's given. */
function only(e: ReturnType<typeof createEngine>, bots: Record<string, Partial<BotSettings>>) {
  const s = e.getSettings()
  e.saveSettings({ ...s, bots: Object.fromEntries(Object.keys(s.bots).map((id) => [id, bots[id] ? { ...OFF, ...s.bots[id], groups: [], extra: [], exclude: [], ...bots[id], enabled: true } : { ...s.bots[id], ...OFF }])) })
}
/** Daily bars: a steady uptrend, or one that ends in five down closes. */
const dailyBars = (dip: boolean): Bar[] => {
  const t0 = Date.parse('2026-06-01T14:30:00Z')
  const c = Array.from({ length: 60 }, (_, i) => 20 + i * 0.1).concat(dip ? [25, 24, 23, 22, 21] : [26.1, 26.2, 26.3, 26.4, 26.5])
  return c.map((v, i) => ({ t: t0 + i * 864e5, o: v, h: v + 0.2, l: v - 0.2, c: v, v: 1e6 }))
}
function recorder(pick: (s: string) => Bar[] = () => []) {
  const asked: string[] = []
  const fetchBars = async (s: string, _tf: Timeframe) => (asked.push(s), pick(s))
  return { asked, fetchBars }
}

describe('engine: scanning groups', () => {
  it('scans what an intraday bot watches, minus excluded symbols', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-a', ['AAA', 'BBB']))
    const r = recorder()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { orb: { groups: ['c-a'], exclude: ['BBB'] } })
    await e.scan(true)
    expect(new Set(r.asked)).toEqual(new Set(['QQQ', 'AAA']))
  })

  it('reads only the shortlist of a swing bot watching a big group', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 60)))
    const r = recorder()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-big'] } })
    const five = many('X', 5)
    db.putSetting('shortlist', { day: marketClock().day, byBot: { rsi2: { from: 60, key: many('X', 60).join(','), symbols: five } } })
    await e.scan(true)
    expect(r.asked.filter((s) => s !== 'QQQ').sort()).toEqual(five)
  })

  it('reads at most 40 symbols for all swing bots together', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-a', many('A', 45)))
    db.putGroup(custom('c-b', many('B', 45)))
    const r = recorder()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-a'] }, rebound: { groups: ['c-b'] } })
    db.putSetting('shortlist', { day: marketClock().day, byBot: { rsi2: { from: 45, key: many('A', 45).join(','), symbols: many('A', 35) }, rebound: { from: 45, key: many('B', 45).join(','), symbols: many('B', 35) } } })
    await e.scan(true)
    expect(new Set(r.asked.filter((s) => s !== 'QQQ')).size).toBe(40)
  })

  it('logs when swing bots together are cut to 40', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-a', many('A', 30)))
    db.putGroup(custom('c-b', many('B', 30)))
    const r = recorder()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-a'] }, rebound: { groups: ['c-b'] } })
    await e.scan(true)
    expect(db.listLog().map((l) => l.msg)).toContain('Swing scan cut to 40 of 60 symbols')
  })

  it('ignores a shortlist built for a different universe', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 60)))
    db.putGroup(custom('c-small', ['AAA', 'BBB']))
    const r = recorder()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-small'] } })
    db.putSetting('shortlist', { day: marketClock().day, byBot: { rsi2: { from: 60, key: many('X', 60).join(','), symbols: many('X', 5) } } })
    await e.scan(true)
    expect(r.asked.filter((s) => s !== 'QQQ').sort()).toEqual(['AAA', 'BBB'])
  })

  it('leaves a bot out of the shortlist when Yahoo fails for many of its symbols', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('S', 45)))
    const e = createEngine(db, fakeIb(), { fetchBars: async () => { throw new Error('429') }, pace: 0 })
    only(e, { rsi2: { groups: ['c-big'] } })
    await e.buildShortlist(Date.parse('2026-12-01T12:00:00Z'))
    expect(e.shortlist()?.byBot.rsi2).toBeUndefined()
    expect(db.listLog().map((l) => l.msg)).toContain('Swing shortlist for Oversold snap-back (RSI 2): 45 of 45 symbols could not be read from Yahoo; trying again later')
  })

  it('shortlists the symbols near a setup before the open', async () => {
    const db = openDb(':memory:')
    const symbols = many('S', 45)
    db.putGroup(custom('c-big', symbols))
    const r = recorder((s) => dailyBars(s === symbols[3] || s === symbols[7]))
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars, pace: 0 })
    only(e, { rsi2: { groups: ['c-big'] } })
    await e.buildShortlist(Date.parse('2026-12-01T12:00:00Z')) // 7:00 am EST
    expect(e.shortlist()?.byBot.rsi2).toEqual({ from: 45, key: symbols.join(','), symbols: [symbols[3], symbols[7]].sort() })
    expect(db.getSetting('shortlist')).toMatchObject({ day: '2026-12-01' })
  })

  it('scores RSI-2 dips as near and steady uptrends as not', () => {
    const up = dailyBars(false)
    const dip = dailyBars(true)
    expect(rsi2Dip.nearSetup!(up, up.length - 1, rsi2Dip.defaults)).toBeNull()
    expect(rsi2Dip.nearSetup!(dip, dip.length - 1, rsi2Dip.defaults)).toBeLessThanOrEqual(25)
  })
})

describe('engine: bot instances', () => {
  const dip = () => recorder((s) => (s === 'AAA' ? dailyBars(true) : []))

  it("sizes a bot's proposals with its risk multiplier", async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    const r = dip()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-x'], riskMult: 0.5 } })
    await e.scan(true)
    const [p] = db.listProposals()
    expect(p).toMatchObject({ bot: 'rsi2', strategy: 'rsi2', symbol: 'AAA' })
    const l = e.getSettings().limits
    expect(p.shares).toBe(sizeShares(p.entry, p.stop, { riskPerTrade: l.riskPerTrade * 0.5, maxPosition: l.maxPosition }))
  })

  it('two bots on one strategy each propose', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    const r = dip()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    const s = e.getSettings()
    const mine = (name: string): BotSettings => ({ ...s.bots.rsi2, name, enabled: true, groups: ['c-x'] })
    e.saveSettings({ ...s, bots: { a: mine('Dip A'), b: mine('Dip B') } })
    await e.scan(true)
    expect(db.listProposals().map((p) => [p.bot, p.strategy]).sort()).toEqual([['a', 'rsi2'], ['b', 'rsi2']])
  })

  it('refuses to delete a bot with an open trade', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    db.addTrade({ id: 't1', symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 5, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: 1, day: '2026-11-27', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval' })
    const { rsi2: _gone, ...rest } = e.getSettings().bots
    expect(() => e.saveSettings({ ...e.getSettings(), bots: rest })).toThrow(/Oversold snap-back \(RSI 2\) has an open trade in AAA/)
    expect(e.getSettings().bots.rsi2).toBeDefined()
  })

  it('deleting a bot rejects its open proposals', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    db.addProposal({ id: 'p1', createdAt: 1, expiresAt: Date.now() + 6e5, symbol: 'AAA', bot: 'vwap', strategy: 'vwap', style: 'intraday', barT: 1, entry: 10, stop: 9, target: 12, shares: 5, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
    const { vwap: _gone, ...rest } = e.getSettings().bots
    e.saveSettings({ ...e.getSettings(), bots: rest })
    expect(db.getProposal('p1')).toMatchObject({ status: 'rejected', note: 'Bot deleted' })
  })

  it('skip all skips the open proposals shown, and only those', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    const add = (id: string, status: 'open' | 'approved' = 'open') => db.addProposal({ id, createdAt: 1, expiresAt: Date.now() + 6e5, symbol: id.toUpperCase(), bot: 'vwap', strategy: 'vwap', style: 'intraday', barT: 1, entry: 10, stop: 9, target: 12, shares: 5, why: [], source: 'test', status, note: null, decidedAt: null })
    add('p1')
    add('p2')
    add('p3', 'approved')
    add('p4') // came after the page was drawn
    expect(e.rejectMany(['p1', 'p2', 'p3', 'nope'])).toBe(2)
    expect(['p1', 'p2', 'p3', 'p4'].map((id) => db.getProposal(id)?.status)).toEqual(['rejected', 'rejected', 'approved', 'open'])
  })

  it('a save without bots keeps them', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    const { bots: _b, ...rest } = e.getSettings()
    e.saveSettings({ ...rest, scanner: true })
    expect(Object.keys(e.getSettings().bots)).toContain('orb')
  })

  it('saves upgraded settings at startup so starter bots are added once', () => {
    const db = openDb(':memory:')
    db.putSetting('settings', { bots: { orb: { enabled: true, groups: ['mine'], extra: [], exclude: [], params: {} } } })
    createEngine(db, fakeIb())
    expect(db.getSetting<{ version: number }>('settings')?.version).toBe(2)
  })
})

describe('engine: approvals', () => {
  it('approves only one of two proposals for the same symbol sent at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-12-01T16:00:00Z')) // 11 am EST, a Tuesday
    try {
      const db = openDb(':memory:')
      const sent: string[] = []
      const ib = {
        state: { status: 'connected', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 },
        price: async () => 10,
        placeBracket: async (b: { ref: string }) => (await new Promise((r) => setTimeout(r, 20)), sent.push(b.ref), [1, 2, 3]),
      } as unknown as Ib
      const e = realEngine(db, ib)
      const prop = (id: string, bot: string) => db.addProposal({ id, createdAt: Date.now(), expiresAt: Date.now() + 600_000, symbol: 'AAA', bot, strategy: 'rsi2', style: 'swing', barT: 0, entry: 10, stop: 9.5, target: 11, shares: 10, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
      prop('p-aaaaaaaa', 'a')
      prop('p-bbbbbbbb', 'b')
      const r = await Promise.all([e.approve('p-aaaaaaaa'), e.approve('p-bbbbbbbb')])
      expect(r.map((x) => x.ok)).toEqual([true, false])
      expect(r[1].blocks.join(' ')).toMatch(/already a position or working order in AAA/)
      expect(sent).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('engine: dividends', () => {
  it("an income bot skips a symbol whose dividends can't be read", async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    const e = realEngine(db, fakeIb({ connected: true, bars: async () => dailyBars(true) }), { fetchDividends: async () => { throw new Error('Yahoo answered 429') } })
    only(e, { dividend: { groups: ['c-x'] } })
    await e.scan(true)
    expect(db.listProposals()).toEqual([])
    expect(db.listLog().map((l) => l.msg).join(' ')).toMatch(/Dividends for AAA couldn't be read \(Yahoo answered 429\)/)
  })

  it('keeps bars with and without dividends apart in the cache', async () => {
    const db = openDb(':memory:')
    let asked = 0
    const e = realEngine(db, fakeIb({ connected: true, bars: async () => dailyBars(false) }), { fetchDividends: async () => (asked++, [{ t: dailyBars(false)[3].t, amount: 0.5 }]) })
    await e.bars('AAA', '1d')
    expect((await e.bars('AAA', '1d', 50_000, { dividends: true })).bars[3].div).toBe(0.5)
    expect(asked).toBe(1)
  })
})

describe('engine: swing exits', () => {
  const AT_351 = Date.parse('2026-12-03T20:51:00Z') // 3:51 pm EST, a Thursday
  /** Daily bars ending on `end`, one a day. */
  const daysTo = (end: string, closes: number[]): Bar[] => closes.map((c, k) => ({ t: Date.parse(`${end}T14:30:00Z`) - (closes.length - 1 - k) * 864e5, o: c, h: c + 0.2, l: c - 0.2, c, v: 1e6 }))
  const swingTrade = (day: string, f: Partial<TradeRow> = {}): TradeRow => ({ id: 'tr-123456789', symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 50, limit: 10, stop: 8, target: 14, orderIds: [11, 12, 13], openedAt: 1, day, status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval', ...f })
  function exitIb(bars: Bar[], o: { connected?: boolean; slow?: number } = {}) {
    const calls = { cancel: [] as number[], sell: [] as [string, number, string][] }
    const ib = {
      state: { status: o.connected === false ? 'off' : 'connected', positions: [{ symbol: 'AAA', shares: 40, avgCost: 10 }], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 },
      scan: async () => [],
      bars: async () => (o.slow ? await new Promise((r) => setTimeout(r, o.slow)) : null, bars),
      price: async () => null,
      cancel: (id: number) => calls.cancel.push(id),
      sellMarket: async (sym: string, n: number, ref: string) => void calls.sell.push([sym, n, ref]),
    } as unknown as Ib
    return { ib, calls }
  }
  const up = daysTo('2026-12-03', [...Array(29).fill(10), 11]) // last close above the 5-day average
  const down = daysTo('2026-12-03', Array.from({ length: 30 }, (_, k) => 20 - k * 0.1))

  it('sells a swing trade whose exit rule fired', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(up)
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-12-02'))
    await e.swingExits(AT_351)
    expect(calls.cancel).toEqual([11, 12, 13])
    expect(calls.sell).toEqual([['AAA', 40, 'mt:tr-12345:exit']])
    expect(db.listTrades()[0]).toMatchObject({ timeExitSent: true, exitNote: 'Closed above the 5-day average' })
  })

  it('sells after the holding limit', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(down)
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-11-23'))
    await e.swingExits(AT_351)
    expect(calls.sell).toHaveLength(1)
    expect(db.listTrades()[0].exitNote).toBe('Held 7 days')
  })

  it('leaves a trade opened today alone, and does nothing without TWS', async () => {
    const db = openDb(':memory:')
    const a = exitIb(up)
    db.addTrade(swingTrade('2026-12-03'))
    await realEngine(db, a.ib).swingExits(AT_351)
    expect(a.calls.sell).toEqual([])
    const db2 = openDb(':memory:')
    const b = exitIb(up, { connected: false })
    db2.addTrade(swingTrade('2026-12-02'))
    await realEngine(db2, b.ib).swingExits(AT_351)
    expect(b.calls.sell).toEqual([])
  })

  it('sells once when two checks overlap', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(up, { slow: 30 })
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-12-02'))
    await Promise.all([e.swingExits(AT_351), e.swingExits(AT_351), e.swingExits(AT_351 + 20_000)])
    expect(calls.sell).toHaveLength(1)
  })

  it("resends an exit that didn't fill, once a day", async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(up)
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-11-30', { timeExitSent: true, exitNote: 'Closed above the 5-day average' }))
    await e.swingExits(AT_351)
    await e.swingExits(AT_351 + 60_000)
    expect(calls.sell).toEqual([['AAA', 40, 'mt:tr-12345:exit']])
    expect(db.listLog().map((l) => l.msg)).toContain("Swing exit for AAA didn't fill; selling again")
  })

  it('never resends on the day the exit was sent, even after a restart', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(up)
    db.addTrade(swingTrade('2026-12-02'))
    await realEngine(db, ib).swingExits(AT_351)
    await realEngine(db, ib).swingExits(AT_351 + 20_000) // same position still listed, no sell order seen yet
    expect(calls.sell).toHaveLength(1)
  })

  it('closes the trade when its exit order fills, even with more shares still held', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(up)
    ib.state.positions = [{ symbol: 'AAA', shares: 140, avgCost: 10 } as Ib['state']['positions'][number]]
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-12-02'))
    await e.swingExits(AT_351)
    ib.state.orders = [{ orderId: 99, symbol: 'AAA', action: 'SELL', status: 'Filled', qty: 50, filled: 50, ref: 'mt:tr-12345:exit' } as Ib['state']['orders'][number]]
    e.syncTrades()
    expect(db.listTrades()[0]).toMatchObject({ status: 'closed', exitNote: 'Closed above the 5-day average' })
    await e.swingExits(AT_351 + 864e5)
    expect(calls.sell).toHaveLength(1)
  })

  it("an income bot's exit runs while dividends can't be read", async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(daysTo('2026-12-03', [...Array(29).fill(10), 11]))
    const e = realEngine(db, ib, { fetchDividends: async () => { throw new Error('Yahoo down') } })
    db.addTrade(swingTrade('2026-12-02', { bot: 'dividend', strategy: 'dividend' }))
    await e.swingExits(AT_351)
    expect(calls.sell).toEqual([['AAA', 40, 'mt:tr-12345:exit']])
  })

  it('skips when the latest daily bar is not today', async () => {
    const db = openDb(':memory:')
    const { ib, calls } = exitIb(daysTo('2026-12-02', [...Array(29).fill(10), 11]))
    const e = realEngine(db, ib)
    db.addTrade(swingTrade('2026-11-30'))
    await e.swingExits(AT_351)
    expect(calls.sell).toEqual([])
    expect(db.listLog().map((l) => l.msg).join(' ')).toMatch(/Swing exit check for AAA skipped: the latest daily bar is from 2026-12-02/)
  })
})

describe('engine: P&L', () => {
  const ID = 'ab12cd34-0000-4000-8000-000000000000'
  const tr = (f: Partial<TradeRow> = {}): TradeRow => ({ id: ID, symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 50, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: 1, day: '2026-12-01', status: 'closed', exitNote: null, closedAt: 2, timeExitSent: false, account: 'DU1', mode: 'approval', ...f })
  const ex = (execId: string, orderRef: string, side: 'BUY' | 'SELL', price: number, commission: number | null = 1): IbExecution => ({ execId, orderRef, symbol: 'AAA', side, shares: 50, price, at: 5, commission })
  function pnlIb(execs: IbExecution[] = [], account = 'DU1', connected = true, positions: unknown[] = []) {
    const sold: [string, number, string][] = []
    return {
      state: { status: connected ? 'connected' : 'off', account, positions, orders: [], paper: true, dayPnl: 0, netLiq: 50_000 },
      executions: async () => execs,
      cancel: () => {},
      sellMarket: async (s: string, n: number, ref: string) => (sold.push([s, n, ref]), 1),
      sold,
    } as unknown as Ib & { sold: [string, number, string][] }
  }
  const at = (h: number, m: number, s = 0) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`)
  const held = (shares: number, marketPrice: number | null) => ({ symbol: 'AAA', shares, avgCost: 10, marketPrice, marketValue: null, unrealized: null })

  it('values an open trade at the TWS market price', async () => {
    const db = openDb(':memory:')
    db.addTrade(tr({ status: 'open', closedAt: null }))
    const e = realEngine(db, pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10)], 'DU1', true, [held(50, 12)]))
    await e.recordFills()
    expect(e.pnl().byBot.rsi2).toMatchObject({ open: 99, unpriced: 0 })
  })

  it("saves no point while an open trade has no market price", async () => {
    const db = openDb(':memory:')
    db.addTrade(tr({ status: 'open', closedAt: null }))
    const ib = pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10)])
    const e = realEngine(db, ib)
    await e.recordFills()
    e.snapshotPnl(at(10, 1))
    expect(db.pnlPoints('DU1', 0)).toEqual([])
    ;(ib.state as { positions: unknown[] }).positions = [held(50, 12)]
    e.snapshotPnl(at(10, 6))
    expect(db.pnlPoints('DU1', 0).map((p) => p.byBot)).toEqual([{ rsi2: 99 }])
  })

  it('Flatten sells each trade with its own order reference, so its fills are recorded', async () => {
    const db = openDb(':memory:')
    db.addTrade(tr({ status: 'open', closedAt: null, shares: 50 }))
    const ib = pnlIb([], 'DU1', true, [held(80, 12)])
    const e = realEngine(db, ib)
    await e.flatten()
    expect(ib.sold).toEqual([['AAA', 50, 'mt:ab12cd34:close']])
  })

  it("records a trade's fills from its order references", async () => {
    const db = openDb(':memory:')
    db.addTrade(tr())
    const e = realEngine(db, pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10), ex('x2', 'mt:ab12cd34:exit', 'SELL', 11)]))
    expect(await e.recordFills()).toBe(2)
    expect(e.pnl().byBot.rsi2).toMatchObject({ booked: 48, closed: 1, wins: 1, unknown: 0 })
    expect(e.pnl().total.booked).toBe(48)
  })

  it("ignores executions that aren't the app's and stores each once", async () => {
    const db = openDb(':memory:')
    db.addTrade(tr())
    const e = realEngine(db, pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10), ex('x2', 'mt:ab12cd34:close', 'SELL', 11), ex('x3', '', 'BUY', 5), ex('x4', 'other:1', 'BUY', 5), ex('x5', 'mt:ffffffff', 'BUY', 5)]))
    expect(await e.recordFills()).toBe(2)
    expect(await e.recordFills()).toBe(0)
    expect(db.fillsFor([ID]).get(ID)).toHaveLength(2)
  })

  it('a closed trade with no fills counts as unknown', () => {
    const db = openDb(':memory:')
    db.addTrade(tr())
    expect(realEngine(db, pnlIb()).pnl().byBot.rsi2).toMatchObject({ booked: 0, closed: 0, unknown: 1 })
  })

  it("counts only the connected account's trades", async () => {
    const db = openDb(':memory:')
    db.addTrade(tr())
    db.addTrade(tr({ id: 'cd34ef56-0000-4000-8000-000000000000', account: 'U2' }))
    const e = realEngine(db, pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10), ex('x2', 'mt:ab12cd34:exit', 'SELL', 11), ex('x3', 'mt:cd34ef56', 'BUY', 10), ex('x4', 'mt:cd34ef56:exit', 'SELL', 20)]))
    await e.recordFills()
    expect(e.pnl()).toMatchObject({ account: 'DU1', total: { booked: 48, closed: 1 } })
  })

  it("shows the last account's history when TWS is off", () => {
    const db = openDb(':memory:')
    db.addPnlPoint('DU1', 1, {}, {})
    expect(realEngine(db, pnlIb([], 'DU1', false)).pnl().account).toBe('DU1')
  })

  it("keeps a deleted bot's name from the history", () => {
    const db = openDb(':memory:')
    db.addTrade(tr({ bot: 'b-1' }))
    db.addPnlPoint('DU1', 1, { 'b-1': 0 }, { 'b-1': 'Steady payers' })
    const e = realEngine(db, pnlIb())
    expect(e.getSettings().bots['b-1']).toBeUndefined()
    expect(e.pnl().byBot['b-1'].name).toBe('Steady payers')
  })

  it('saves a point every 5 minutes and one after the close', async () => {
    const db = openDb(':memory:')
    db.addTrade(tr())
    const e = realEngine(db, pnlIb([ex('x1', 'mt:ab12cd34', 'BUY', 10), ex('x2', 'mt:ab12cd34:exit', 'SELL', 11)]))
    await e.recordFills()
    for (const t of [at(10, 1), at(10, 3), at(10, 6), at(16, 0, 30), at(16, 5)]) e.snapshotPnl(t)
    const pts = db.pnlPoints('DU1', 0)
    expect(pts.map((p) => p.at)).toEqual([at(10, 1), at(10, 6), at(16, 0, 30)])
    expect(pts[0]).toMatchObject({ byBot: { rsi2: 48 }, names: { rsi2: 'Oversold snap-back (RSI 2)' } })
  })
})

describe('engine: scan limits', () => {
  const bar = (t: number, c: number): Bar => ({ t, o: c, h: c, l: c, c, v: 1 })

  it('reads the full history once a day, then only the latest bars', async () => {
    const asked: (string | undefined)[] = []
    const db = openDb(':memory:')
    const e = realEngine(db, fakeIb({ connected: true, bars: async (_s, _tf, d) => (asked.push(d), d ? [bar(2, 2.5), bar(3, 3)] : [bar(1, 1), bar(2, 2)]) }))
    expect((await e.bars('AAA', '5m', 0)).bars.map((b) => b.c)).toEqual([1, 2])
    expect((await e.bars('AAA', '5m', 0)).bars.map((b) => b.c)).toEqual([1, 2.5, 3])
    expect(asked).toEqual([undefined, '3600 S'])
  })

  it('reads the full history again when the newest bars leave a gap', async () => {
    const asked: (string | undefined)[] = []
    const db = openDb(':memory:')
    const e = realEngine(db, fakeIb({ connected: true, bars: async (_s, _tf, d) => (asked.push(d), d ? [bar(50, 5)] : [bar(1, 1), bar(2, 2)]) }))
    await e.bars('AAA', '5m', 0)
    expect((await e.bars('AAA', '5m', 0)).bars.map((b) => b.c)).toEqual([1, 2])
    expect(asked).toEqual([undefined, '3600 S', undefined])
  })

  it('uses the intraday limit from settings', () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 60)))
    const e = realEngine(db, fakeIb())
    const s = e.getSettings()
    expect(s.scanLimits).toEqual({ intraday: 100, swing: 100 })
    const bots = { ...s.bots, orb: { ...s.bots.orb, groups: ['c-big'] } }
    expect(() => e.saveSettings({ ...s, scanLimits: { intraday: 50, swing: 100 }, bots })).toThrow(/limit is 50/)
    expect(() => e.saveSettings({ ...s, bots })).not.toThrow()
  })

  it('swing bots scan a whole group within the swing limit, with no shortlist', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 60)))
    const r = recorder()
    const e = realEngine(db, fakeIb(), { fetchBars: r.fetchBars, pace: 0 })
    only(e, { rsi2: { groups: ['c-big'] } })
    await e.buildShortlist()
    expect(e.shortlist()?.byBot.rsi2).toBeUndefined()
    r.asked.length = 0
    await e.scan(true)
    expect(new Set(r.asked.filter((s) => s !== 'QQQ')).size).toBe(60)
  })
})

describe('engine: editing groups', () => {
  it('refuses to delete a group a bot watches, naming the bot', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    expect(() => e.deleteGroup('mine')).toThrow(/Opening-range breakout/)
    const g = e.createGroup({ name: 'Spare', symbols: ['soun'] })
    expect(g).toMatchObject({ kind: 'custom', symbols: ['SOUN'] })
    expect(g.id).toMatch(/^c-[0-9a-f]{8}$/)
    e.deleteGroup(g.id)
    expect(db.getGroup(g.id)).toBeNull()
  })

  it('refuses a group edit that puts intraday bots over 30 symbols', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    expect(() => e.updateGroup('mine', { symbols: many('M', 31) })).toThrow(/31 symbols; the limit is 30/)
    expect(db.getGroup('mine')?.symbols).toContain('SOUN')
  })

  it('refuses settings that put intraday bots over 30 symbols', () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 31)))
    const e = createEngine(db, fakeIb())
    const s = e.getSettings()
    expect(() => e.saveSettings({ ...s, bots: { ...s.bots, orb: { ...s.bots.orb, groups: ['c-big'] } } })).toThrow(/limit is 30/)
  })

  it('lets changes through that lower an intraday load already over 30', () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-big', many('X', 20)))
    const e = createEngine(db, fakeIb())
    only(e, { orb: { groups: ['mine', 'c-big'] } }) // 7 + 20
    db.putGroup(custom('c-big', many('X', 25))) // grew outside the editor, like an index refresh: 32
    const s = e.getSettings()
    expect(() => e.saveSettings({ ...s, scanner: false })).not.toThrow()
    expect(() => e.updateGroup('mine', { name: 'Renamed' })).not.toThrow()
    expect(() => e.updateGroup('mine', { symbols: db.getGroup('mine')!.symbols.slice(1) })).not.toThrow()
    expect(() => e.updateGroup('mine', { symbols: [...db.getGroup('mine')!.symbols, 'NEWA', 'NEWB'] })).toThrow(/limit is 30/)
  })

  it('lets only custom groups change their symbols', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    expect(() => e.updateGroup('sp500', { symbols: ['AAA'] })).toThrow(/can't be edited/)
    expect(() => e.deleteGroup('d-gainers')).toThrow(/Only your own groups/)
    expect(e.updateGroup('d-gainers', { scan: { scanCode: 'TOP_PERC_GAIN', abovePrice: 5, belowPrice: 50, aboveVolume: 1e6, rows: 60 } }).scan?.rows).toBe(50)
  })
})

describe('engine: caps and wash sales', () => {
  const NAME = 'Oversold snap-back (RSI 2)'
  let k = 0
  const id8 = () => `${(++k).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
  const row = (f: Partial<TradeRow>): TradeRow => ({ id: id8(), symbol: 'ZZZ', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 10, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: Date.now(), day: marketClock().day, status: 'working', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval', ...f })
  /** A closed app trade in `symbol` that lost money a day ago. */
  function lostOn(db: ReturnType<typeof openDb>, symbol: string) {
    const t = row({ symbol, status: 'closed', openedAt: Date.now() - 2 * 864e5, closedAt: Date.now() - 864e5 })
    db.addTrade(t)
    db.addFill({ execId: `b${t.id}`, tradeId: t.id, side: 'BUY', shares: 10, price: 10, at: t.openedAt, commission: 1 })
    db.addFill({ execId: `s${t.id}`, tradeId: t.id, side: 'SELL', shares: 10, price: 9, at: t.closedAt!, commission: 1 })
  }
  const dip = () => recorder((s) => (s === 'AAA' ? dailyBars(true) : []))
  function approvalIb() {
    return { ...fakeIb({ connected: true }), state: { status: 'connected', account: 'DU1', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 }, price: async () => 20, placeBracket: async () => [1, 2, 3] } as unknown as Ib
  }
  function proposal(db: ReturnType<typeof openDb>, symbol = 'AAA', shares = 10) {
    const id = id8()
    db.addProposal({ id, createdAt: Date.now(), expiresAt: Date.now() + 600_000, symbol, bot: 'rsi2', strategy: 'rsi2', style: 'swing', barT: 1, entry: 20, stop: 19, target: 22, shares, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
    return id
  }

  it('shrinks a proposal to fit the daily cap', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    db.addTrade(row({ shares: 30, limit: 10 })) // $300 sent today
    const r = dip()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-x'] } })
    e.saveSettings({ ...e.getSettings(), limits: { ...e.getSettings().limits, newPerDay: 500 } })
    await e.scan(true)
    const [p] = db.listProposals()
    expect(p.shares).toBe(Math.floor(200 / (p.entry * 1.002)))
  })

  it('blocks approval over the bot budget with the reason', async () => {
    const db = openDb(':memory:')
    const t = row({ symbol: 'BBB', status: 'open', shares: 45 })
    db.addTrade(t)
    db.addFill({ execId: 'x1', tradeId: t.id, side: 'BUY', shares: 45, price: 20, at: t.openedAt, commission: 1 })
    const e = realEngine(db, approvalIb())
    const s = e.getSettings()
    e.saveSettings({ ...s, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, caps: { ...s.bots.rsi2.caps, budget: 1000 } } } })
    const r = await e.approve(proposal(db))
    expect(r.blocks).toContain(`${NAME}'s budget is $1,000; $900 is in the market and this needs $200.`)
  })

  it('blocks approval at the open-trade cap', async () => {
    const db = openDb(':memory:')
    db.addTrade(row({ symbol: 'BBB' }))
    const e = realEngine(db, approvalIb())
    const s = e.getSettings()
    e.saveSettings({ ...s, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, caps: { ...s.bots.rsi2.caps, maxOpen: 1 } } } })
    expect((await e.approve(proposal(db))).blocks).toContain(`${NAME} already has 1 open trades (cap 1).`)
  })

  it('a cancelled trade that never filled does not count toward the bot’s trades a day', async () => {
    // The first approval must place a trade, so the clock is in market hours.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-12-01T16:00:00Z')) // 11 am EST, a Tuesday
    try {
      const db = openDb(':memory:')
      db.addTrade(row({ symbol: 'BBB', status: 'cancelled', closedAt: Date.now() }))
      const part = row({ symbol: 'CCC', status: 'cancelled', closedAt: Date.now() })
      db.addTrade(part)
      db.addFill({ execId: 'p1', tradeId: part.id, side: 'BUY', shares: 3, price: 10, at: part.openedAt, commission: 1 })
      const e = realEngine(db, approvalIb())
      const s = e.getSettings()
      e.saveSettings({ ...s, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, caps: { ...s.bots.rsi2.caps, maxTradesDay: 2 } } } })
      expect((await e.approve(proposal(db))).blocks.filter((b) => b.includes('trades today'))).toEqual([])
      // That approval placed a trade: with the partly filled one, the bot is now at its cap.
      expect((await e.approve(proposal(db))).blocks).toContain(`${NAME} already made 2 trades today (cap 2).`)
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks approval of a wash-sale stock and names the dates', async () => {
    const db = openDb(':memory:')
    lostOn(db, 'AAA')
    const e = realEngine(db, approvalIb())
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true })
    const r = await e.approve(proposal(db))
    expect(r.blocks.find((b) => b.startsWith('Buying AAA now would be a wash sale: it was sold at a loss on '))).toMatch(/; buys resume \w{3} \d{1,2}\.$/)
  })

  it('wash-sale blocking is off by default', async () => {
    const db = openDb(':memory:')
    lostOn(db, 'AAA')
    const e = realEngine(db, approvalIb())
    expect((await e.approve(proposal(db))).blocks.some((b) => b.includes('wash sale'))).toBe(false)
  })

  it('drops blocked stocks before the intraday cut, so the room goes to others', async () => {
    const db = openDb(':memory:')
    const syms = many('X', 31)
    db.putGroup(custom('c-big', syms))
    lostOn(db, syms[0])
    const r = recorder()
    const e = realEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { orb: { groups: ['c-big'] } })
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true, scanLimits: { intraday: 30, swing: 40 } }, { check: false })
    await e.scan(true)
    const asked = new Set(r.asked.filter((s) => s !== 'QQQ'))
    expect(asked.size).toBe(30)
    expect(asked.has(syms[0])).toBe(false)
    expect(asked.has(syms[30])).toBe(true)
  })

  it('daily lists skip blocked stocks and keep their size', async () => {
    const db = openDb(':memory:')
    const asked: DailyScan[] = []
    lostOn(db, 'AAA')
    const e = createEngine(db, fakeIb({ connected: true, scan: async (s) => (asked.push(s), ['AAA', 'BBB', 'CCC', 'DDD', 'EEE']) }))
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true }, { check: false })
    const g = db.getGroup('d-gainers')!
    db.putGroup({ ...g, scan: { ...g.scan!, rows: 3 } })
    await e.rebuildDaily(AT_936)
    expect(asked.find((s) => s.scanCode === g.scan!.scanCode)?.rows).toBe(13)
    expect(db.getGroup('d-gainers')!.symbols).toEqual(['BBB', 'CCC', 'DDD'])
  })

  it('shows how much of each cap is used, and the blocked stocks', () => {
    const db = openDb(':memory:')
    db.addTrade(row({ shares: 30, limit: 10 }))
    lostOn(db, 'AAA')
    const e = realEngine(db, fakeIb())
    const s = e.getSettings()
    e.saveSettings({ ...s, avoidWashSales: true, limits: { ...s.limits, newPerDay: 500 }, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, caps: { ...s.bots.rsi2.caps, budget: 1000 } } } })
    const v = e.limitsView()
    expect(v.all).toMatchObject([{ label: 'today', used: 300, cap: 500 }])
    expect(v.bots.rsi2[0]).toMatchObject({ label: 'in the market', used: 300, cap: 1000, lifts: null })
    expect(v.wash.map((w) => w.symbol)).toEqual(['AAA'])
  })

  it('a fully blocked group scans nothing and logs once', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    lostOn(db, 'AAA')
    const r = dip()
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-x'] } })
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true })
    await e.scan(true)
    await e.scan(true)
    expect(r.asked.includes('AAA')).toBe(false)
    expect(db.listProposals()).toEqual([])
    expect(db.listLog().filter((l) => l.msg === `${NAME}: every stock it watches is blocked by the wash-sale rule`)).toHaveLength(1)
  })
})

describe('engine: loss rules', () => {
  const NAME_RE = 'Oversold snap-back \\(RSI 2\\)'
  /** New York time on Tuesday 1 December 2026 (EST). */
  const T = (h: number, m = 0, day = '2026-12-01') => Date.parse(`${day}T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
  let k = 0
  const tid = () => `${(++k + 0x100).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
  function add(db: ReturnType<typeof openDb>, o: Partial<TradeRow>, fills: ['BUY' | 'SELL', number, number, number][]) {
    const t: TradeRow = { id: tid(), symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 10, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: fills[0]?.[3] ?? Date.now(), day: '2026-12-01', status: 'closed', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval', ...o }
    db.addTrade(t)
    for (const [side, shares, price, at] of fills) db.addFill({ execId: `${t.id}${side}${at}`, tradeId: t.id, side, shares, price, at, commission: 1 })
    return t
  }
  /** A losing round trip of rsi2 in BBB, $52 after commissions, that ended at `end`. */
  const lose52 = (db: ReturnType<typeof openDb>, end: number) => add(db, { symbol: 'BBB', closedAt: end }, [['BUY', 10, 10, end - 3600e3], ['SELL', 10, 5, end]])
  function rulesIb(positions: unknown[] = []) {
    const sold: [string, number, string][] = []
    const cancelled: number[] = []
    const ib = { ...fakeIb({ connected: true }), state: { status: 'connected', account: 'DU1', positions, orders: [], paper: true, dayPnl: 0, netLiq: 50_000 }, price: async () => 20, placeBracket: async () => [1, 2, 3], cancel: (id: number) => cancelled.push(id), sellMarket: async (s: string, n: number, ref: string) => (sold.push([s, n, ref]), 1) }
    return Object.assign(ib as unknown as Ib, { sold, cancelled })
  }
  const rule = (o: Partial<LossRule> = {}): LossRule => ({ id: 'r1', on: true, scope: 'bot', target: 'rsi2', window: 'day', maxLoss: 50, sell: false, count: 'window', ...o })
  const withRules = (e: ReturnType<typeof realEngine>, rules: LossRule[]) => e.saveSettings({ ...e.getSettings(), lossRules: rules })
  const pos = (shares: number, marketPrice: number) => ({ symbol: 'AAA', shares, avgCost: 10, marketPrice, marketValue: shares * marketPrice, unrealized: 0 })

  it('a reached bot rule stops that bot proposing and blocks approval', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    lose52(db, Date.now() - 60e3)
    const r = recorder((s) => (s === 'AAA' ? dailyBars(true) : []))
    const e = createEngine(db, rulesIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-x'] } })
    withRules(e, [rule()])
    await e.scan(true)
    expect(db.listProposals()).toEqual([])
    const id = tid()
    db.addProposal({ id, createdAt: Date.now(), expiresAt: Date.now() + 600_000, symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', barT: 1, entry: 20, stop: 19, target: 22, shares: 5, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
    const res = await e.approve(id)
    expect(res.blocks.find((b) => b.startsWith('Loss limit reached:'))).toMatch(new RegExp(`^Loss limit reached: ${NAME_RE} lost \\$52 today \\(limit \\$50\\)\\. New trades resume \\w{3} \\d{1,2}\\.$`))
  })

  it('a reached rule cancels unfilled entries in its scope', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'working', orderIds: [7, 8, 9], symbol: 'CCC' }, [])
    add(db, { status: 'working', orderIds: [11], symbol: 'DDD', bot: 'orb', strategy: 'orb' }, [])
    const ib = rulesIb()
    const e = realEngine(db, ib)
    withRules(e, [rule()])
    await e.checkRules(T(10))
    // Only the entry: its stop and target stay, so a fill racing the cancel is still protected.
    expect(ib.cancelled).toEqual([7])
  })

  it('also sell sells each trade in scope with its own reference, during market hours only', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    const t = add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([pos(30, 10)])
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true })])
    await e.checkRules(T(17))
    expect(ib.sold).toEqual([])
    await e.checkRules(T(10))
    expect(ib.sold).toEqual([['AAA', 10, `mt:${t.id.slice(0, 8)}:close`]])
  })

  it('sells at most once per window across restarts', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const a = rulesIb([pos(10, 10)])
    const first = realEngine(db, a)
    withRules(first, [rule({ sell: true })])
    await first.checkRules(T(10))
    await first.checkRules(T(10, 1))
    const b = rulesIb([pos(10, 10)])
    await realEngine(db, b).checkRules(T(10, 2))
    expect(a.sold).toHaveLength(1)
    expect(b.sold).toEqual([])
  })

  it('the pause lifts when the window ends', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    const e = realEngine(db, rulesIb())
    withRules(e, [rule()])
    expect((await e.checkRules(T(10)))[0]).toMatchObject({ reached: true, loss: -52, lifts: T(0, 0, '2026-12-02') })
    expect((await e.checkRules(T(10, 0, '2026-12-02')))[0]).toMatchObject({ reached: false, loss: 0 })
  })

  it('a rule saved while reached sells only after the owner confirmed', async () => {
    const db = openDb(':memory:')
    lose52(db, Date.now() - 60e3)
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, Date.now() - 120e3]])
    const e = realEngine(db, rulesIb([pos(10, 10)]))
    const next = { ...e.getSettings(), lossRules: [rule({ sell: true })] }
    await expect(e.updateSettings(next)).rejects.toMatchObject({ status: 409, message: 'This rule is already reached: it would sell AAA now. Save again to confirm.' })
    expect(e.getSettings().lossRules).toEqual([])
    await e.updateSettings(next, { confirmSell: true })
    expect(e.getSettings().lossRules).toHaveLength(1)
  })

  it('window count does not sell a swing trade for an earlier loss', async () => {
    const db = openDb(':memory:')
    add(db, { status: 'open', shares: 50 }, [['BUY', 50, 10, T(10, 0, '2026-11-24')]])
    const closes: Bar[] = [{ t: Date.parse('2026-11-30T14:30:00Z'), o: 8, h: 8, l: 8, c: 8, v: 1 }]
    const e = realEngine(db, rulesIb([pos(50, 8)]), { fetchBars: async () => closes })
    withRules(e, [rule()])
    expect((await e.checkRules(T(10)))[0]).toMatchObject({ reached: false, loss: 0 })
    withRules(e, [rule({ count: 'whole' })])
    expect((await e.checkRules(T(10)))[0]).toMatchObject({ reached: true, loss: -101 })
  })

  const sellOrder = (symbol: string, qty: number) => ({ orderId: 500, parentId: 0, symbol, action: 'SELL', type: 'MKT', qty, limit: null, stop: null, status: 'Submitted', filled: 0 })
  const logs = (db: ReturnType<typeof openDb>) => db.listLog(500).map((l) => l.msg)

  it('two sell rules reached together sell a trade once, and mark it sold', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    const t = add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([pos(10, 10)])
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true }), rule({ id: 'r2', window: 'week', sell: true })])
    await e.checkRules(T(10))
    await e.checkRules(T(10, 1))
    expect(ib.sold).toEqual([['AAA', 10, `mt:${t.id.slice(0, 8)}:close`]])
    expect(db.activeTrades().find((x) => x.id === t.id)).toMatchObject({ timeExitSent: true, exitNote: expect.stringMatching(/^Loss limit/) })
  })

  it('a rule does not sell a trade another exit already sold, nor shares a market sell is already selling', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'open', shares: 10, timeExitSent: true }, [['BUY', 10, 10, T(9, 40)]])
    add(db, { status: 'open', shares: 10, symbol: 'CCC' }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([pos(10, 10), { ...pos(10, 10), symbol: 'CCC' }])
    ;(ib.state.orders as unknown[]).push(sellOrder('CCC', 10))
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true })])
    await e.checkRules(T(10))
    expect(ib.sold).toEqual([])
  })

  it('overlapping checks sell once', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([pos(10, 10)])
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true }), rule({ id: 'r2', scope: 'all', target: '', sell: true })])
    await Promise.all([e.checkRules(T(10)), e.checkRules(T(10))])
    expect(ib.sold).toHaveLength(1)
  })

  it('a sell rule saved while its loss cannot be priced asks first', async () => {
    const db = openDb(':memory:')
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, Date.now() - 120e3]])
    const e = realEngine(db, rulesIb([]))
    const next = { ...e.getSettings(), lossRules: [rule({ sell: true })] }
    await expect(e.updateSettings(next)).rejects.toMatchObject({ status: 409, message: "This rule's loss can't be checked now (1 open trade not priced yet): if it is already reached, it would sell AAA at the next check. Save again to confirm." })
    await e.updateSettings(next, { confirmSell: true })
    expect(e.getSettings().lossRules).toHaveLength(1)
  })

  it('a reached rule stays reached until its window ends, and keeps cancelling new entries', async () => {
    const db = openDb(':memory:')
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([pos(10, 4)])
    const e = realEngine(db, ib)
    withRules(e, [rule()])
    expect((await e.checkRules(T(10)))[0].reached).toBe(true)
    ;(ib.state.positions as { marketPrice: number }[])[0].marketPrice = 10
    add(db, { status: 'working', orderIds: [20, 21, 22], symbol: 'CCC' }, [])
    expect((await e.checkRules(T(10, 1)))[0].reached).toBe(true)
    expect(ib.cancelled).toEqual([20])
    // Editing the rule lifts it.
    withRules(e, [rule({ maxLoss: 100 })])
    expect((await e.checkRules(T(10, 2)))[0].reached).toBe(false)
  })

  it('a failed sale says which stock lost its stop, the others still sell, and nothing held does not use up the window', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'open', shares: 10 }, [['BUY', 10, 10, T(9, 40)]])
    const c = add(db, { status: 'open', shares: 10, symbol: 'CCC' }, [['BUY', 10, 10, T(9, 40)]])
    const ib = rulesIb([])
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true })])
    await e.checkRules(T(10))
    expect(ib.sold).toEqual([])
    ;(ib.state.positions as unknown[]).push(pos(10, 10), { ...pos(10, 10), symbol: 'CCC' })
    ib.sellMarket = async (s: string, n: number, ref: string) => {
      if (s === 'AAA') throw new Error('halted')
      ib.sold.push([s, n, ref])
      return 1
    }
    await e.checkRules(T(10, 1))
    expect(ib.sold).toEqual([['CCC', 10, `mt:${c.id.slice(0, 8)}:close`]])
    expect(logs(db)).toContain('Loss limit: selling AAA failed (halted). Its stop and target are cancelled: sell it by hand or press Flatten.')
  })

  it('sells only the shares the trade bought, not shares bought by hand', async () => {
    const db = openDb(':memory:')
    lose52(db, T(9, 45))
    add(db, { status: 'open', shares: 50 }, [['BUY', 20, 10, T(9, 40)]])
    const ib = rulesIb([pos(60, 10)])
    const e = realEngine(db, ib)
    withRules(e, [rule({ sell: true })])
    await e.checkRules(T(10))
    expect(ib.sold.map((x) => x[1])).toEqual([20])
  })
})


describe('engine: most-traded groups', () => {
  const daily = (c: number, v: number): Bar[] => Array.from({ length: 25 }, (_, i) => ({ t: Date.parse('2026-10-01T14:30:00Z') + i * 864e5, o: c, h: c, l: c, c, v }))
  const NOW = Date.parse('2026-12-01T12:00:00Z') // 7:00 am ET, Tuesday

  it('creates a most-traded group once, and builds it from Yahoo bars', async () => {
    const db = openDb(':memory:')
    const vols: Record<string, number> = { AAA: 1e5, BBB: 3e5, CCC: 2e5 }
    const e = createEngine(db, fakeIb(), { fetchBars: async (s) => daily(10, vols[s]), pace: 0 })
    db.putGroup({ ...db.getGroup('sp600')!, symbols: ['AAA', 'BBB', 'CCC'] })
    const g = e.createGroup({ kind: 'top', index: 'sp600', n: 25 })
    expect(g).toMatchObject({ id: 't-sp600-25', name: '25 most traded of S&P SmallCap 600', kind: 'top', top: { index: 'sp600', n: 25 } })
    expect(() => e.createGroup({ kind: 'top', index: 'sp600', n: 25 })).toThrow('That group already exists.')
    expect(() => e.createGroup({ kind: 'top', index: 'sp600', n: 30 })).toThrow()
    await e.rebuildTop(NOW)
    expect(db.getGroup('t-sp600-25')).toMatchObject({ symbols: ['BBB', 'CCC', 'AAA'], refreshedAt: NOW, note: null })
  })

  it('keeps the last list with a note when too many reads fail', async () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb(), { fetchBars: async () => { throw new Error('Yahoo answered 429') }, pace: 0 })
    db.putGroup({ ...db.getGroup('sp600')!, symbols: ['AAA', 'BBB', 'CCC'] })
    e.createGroup({ kind: 'top', index: 'sp600', n: 25 })
    db.putGroup({ ...db.getGroup('t-sp600-25')!, symbols: ['OLD'], refreshedAt: Date.parse('2026-11-30T12:00:00Z') })
    await e.rebuildTop(NOW)
    expect(db.getGroup('t-sp600-25')).toMatchObject({ symbols: ['OLD'], note: 'Rebuild failed 2026-12-01: 3 of 3 stocks could not be read from Yahoo; showing the list from 2026-11-30' })
  })

  it('Rebuild now answers at once with a note, and the build finishes in the background', async () => {
    const db = openDb(':memory:')
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const e = createEngine(db, fakeIb(), { fetchBars: async () => (await gate, daily(10, 1e5)), pace: 0 })
    db.putGroup({ ...db.getGroup('sp600')!, symbols: ['AAA', 'BBB'] })
    e.createGroup({ kind: 'top', index: 'sp600', n: 25 })
    const g = await e.refreshGroup('t-sp600-25')
    expect(g?.note).toBe('Rebuilding now: reading 2 stocks from Yahoo takes about 1 minute. Reload this tab to see it.')
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(db.getGroup('t-sp600-25')).toMatchObject({ symbols: ['AAA', 'BBB'], note: null })
  })

  it('a most-traded group survives a reload from the database', () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb())
    e.createGroup({ kind: 'top', index: 'sp500', n: 50 })
    expect(db.getGroup('t-sp500-50')?.top).toEqual({ index: 'sp500', n: 50 })
    expect(db.getGroup('mine')?.top ?? null).toBeNull()
  })
})


describe('engine: reversal exits', () => {
  const T = (h: number, m = 0) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
  const ID = 'feed0001-0000-4000-8000-000000000000'
  // 9:30 to 10:20: flat at 10, a pop to 10.4 at 10:00, then a close below VWAP in the 10:20 bar.
  const fiveMin: Bar[] = Array.from({ length: 11 }, (_, i) => {
    const c = i === 6 ? 10.4 : i === 10 ? 9.6 : 10
    return { t: T(9, 30) + i * 300e3, o: c, h: c + 0.05, l: c - 0.05, c, v: 1000 }
  })
  function setup(exitOnReversal: boolean) {
    const db = openDb(':memory:')
    db.addTrade({ id: ID, symbol: 'AAA', bot: 'vwap', strategy: 'vwap', style: 'intraday', shares: 10, limit: 10.4, stop: 9.9, target: 11.4, orderIds: [5, 6, 7], openedAt: T(10, 2), day: '2026-12-01', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval' })
    const sold: [string, number, string][] = []
    const cancelled: number[] = []
    const ib = { ...fakeIb({ connected: true, bars: async () => fiveMin }), state: { status: 'connected', account: 'DU1', positions: [{ symbol: 'AAA', shares: 10, avgCost: 10.4, marketPrice: 9.6, marketValue: 96, unrealized: -8 }], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 }, cancel: (id: number) => cancelled.push(id), sellMarket: async (s: string, n: number, ref: string) => (sold.push([s, n, ref]), 1) } as unknown as Ib
    const e = realEngine(db, ib)
    const s = e.getSettings()
    e.saveSettings({ ...s, bots: { ...s.bots, vwap: { ...s.bots.vwap, exitOnReversal } } })
    return { db, e, sold, cancelled }
  }

  it('sells an intraday trade once when its setup fails, with its exit reference', async () => {
    const { db, e, sold, cancelled } = setup(true)
    await e.reversalExits(T(10, 26))
    await e.reversalExits(T(10, 31))
    expect(sold).toEqual([['AAA', 10, 'mt:feed0001:exit']])
    expect(cancelled).toEqual([5, 6, 7])
    expect(db.activeTrades()[0]).toMatchObject({ timeExitSent: true, exitNote: 'Closed back below VWAP' })
  })

  it('leaves trades alone when the bot has the exit off', async () => {
    const { e, sold } = setup(false)
    await e.reversalExits(T(10, 26))
    expect(sold).toEqual([])
  })

  it('a trailing bot sends its stop as a trailing stop of the starting risk', () => {
    const p = { id: 'feed0002-0000-4000-8000-000000000000', symbol: 'AAA', shares: 5, entry: 20, stop: 19.25, target: 22, style: 'swing' }
    expect(bracketRequest(p, { trailing: true }, 0.2)).toEqual({ symbol: 'AAA', shares: 5, limit: 20.04, stop: 19.25, target: 22, swing: true, ref: 'mt:feed0002', trail: 0.75 })
    expect(bracketRequest(p, { trailing: false }, 0.2).trail).toBeUndefined()
  })
})


describe('engine: following TWS orders', () => {
  const NOW = Date.parse('2026-11-30T17:48:44Z')
  const ID = 'cafe0001-0000-4000-8000-000000000000'
  const tr = (f: Partial<TradeRow> = {}): TradeRow => ({ id: ID, symbol: 'EMR', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 7, limit: 162.96, stop: 153.06, target: 181.77, orderIds: [1, 2, 3], openedAt: NOW - 15_000, day: '2026-11-30', status: 'working', exitNote: null, closedAt: null, timeExitSent: false, account: 'DU1', mode: 'approval', ...f })
  const order = (orderId: number, status: string) => ({ orderId, parentId: orderId === 1 ? 0 : 1, symbol: 'EMR', action: orderId === 1 ? 'BUY' : 'SELL', type: 'LMT', qty: 7, limit: null, stop: null, status, filled: 0, avgFill: null, ref: 'mt:cafe0001' })
  function setup(trade: TradeRow, orders: ReturnType<typeof order>[] = [], held = 0) {
    const db = openDb(':memory:')
    db.addTrade(trade)
    const ib = fakeIb({ connected: true })
    ib.state.orders = orders as Ib['state']['orders']
    ib.state.positions = held ? [{ symbol: 'EMR', shares: held, avgCost: 162.9, marketPrice: null, marketValue: null, unrealized: null }] : []
    return { db, ib, e: realEngine(db, ib) }
  }

  it('keeps a new trade working while TWS has not listed its orders yet', () => {
    const { db, e } = setup(tr())
    e.syncTrades(NOW)
    expect(db.listTrades()[0].status).toBe('working')
  })

  it('cancels an entry with no order and no position after 10 minutes', () => {
    const { db, e } = setup(tr({ openedAt: NOW - 11 * 60_000 }))
    e.syncTrades(NOW)
    expect(db.listTrades()[0]).toMatchObject({ status: 'cancelled', exitNote: 'Entry never filled' })
  })

  it('cancels at once when TWS reports the entry cancelled', () => {
    const { db, e } = setup(tr(), [order(1, 'Cancelled'), order(2, 'Cancelled'), order(3, 'Cancelled')])
    e.syncTrades(NOW)
    expect(db.listTrades()[0].status).toBe('cancelled')
  })

  it('an entry TWS holds as Inactive stays working, with one warning', () => {
    const { db, e } = setup(tr({ openedAt: NOW - 30 * 60_000 }), [order(1, 'Inactive'), order(2, 'Inactive'), order(3, 'Inactive')])
    e.syncTrades(NOW)
    e.syncTrades(NOW + 20_000)
    expect(db.listTrades()[0].status).toBe('working')
    expect(db.listLog().filter((l) => l.msg.includes('EMR')).map((l) => l.msg)).toEqual(['TWS lists the EMR order as Inactive, so it is not working yet. Check TWS: an order confirmation or a setting may be holding it.'])
  })

  it('reopens a trade marked cancelled once its entry fills in TWS', () => {
    const { db, e } = setup(tr({ status: 'cancelled', closedAt: NOW - 60_000, exitNote: 'Entry never filled' }), [order(1, 'Filled'), order(2, 'PreSubmitted'), order(3, 'Submitted')], 7)
    e.syncTrades(NOW)
    expect(db.listTrades()[0]).toMatchObject({ status: 'open', closedAt: null, exitNote: null })
    expect(db.listLog().map((l) => l.msg)).toContain('EMR entry filled after the trade was marked cancelled; trade reopened')
  })

  it('does not reopen a cancelled trade for shares it has no live order or fill for', () => {
    const { db, e } = setup(tr({ status: 'cancelled', closedAt: NOW - 60_000, exitNote: 'Entry never filled' }), [], 7)
    e.syncTrades(NOW)
    expect(db.listTrades()[0].status).toBe('cancelled')
  })
})

describe('engine: review fixes', () => {
  it('a bot stopped by a count cap says so once a day', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA']))
    db.addTrade({ id: 'feed0009-0000-4000-8000-000000000000', symbol: 'ZZZ', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 1, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: Date.now(), day: '2026-12-01', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'approval' })
    const r = recorder((s) => (s === 'AAA' ? dailyBars(true) : []))
    const e = createEngine(db, fakeIb(), { fetchBars: r.fetchBars })
    only(e, { rsi2: { groups: ['c-x'], caps: { ...NO_CAPS, maxOpen: 1 } } })
    await e.scan(true)
    await e.scan(true)
    const msgs = db.listLog(200).map((l) => l.msg).filter((m) => m.includes('open trades (cap 1)'))
    expect(msgs).toEqual(['Oversold snap-back (RSI 2) is paused: Oversold snap-back (RSI 2) already has 1 open trades (cap 1).'])
  })

  it('long swing backtests read extra years from Yahoo to warm up the averages', async () => {
    const ranges: (string | undefined)[] = []
    const e = createEngine(openDb(':memory:'), fakeIb(), { fetchBars: async (_s, _tf, _f, range) => (ranges.push(range), []) })
    await e.historyBars('AAA', '1d', 730)
    await e.historyBars('AAA', '1d', 1825)
    expect(ranges).toEqual(['5y', '10y'])
  })
})

describe('engine: when the next scan runs', () => {
  // December: New York is UTC-5. 2026-12-01 is a Tuesday.
  const at = (iso: string) => Date.parse(iso)
  const key = (now: number, every: number, slot: number) => `${marketClock(now).day}:${every}:${slot}`

  it('counts slots from the 9:30 open', () => {
    expect(scanSlot(9 * 60 + 30, 15)).toBe(0)
    expect(scanSlot(10 * 60 + 7, 15)).toBe(2)
    expect(scanSlot(15 * 60 + 30, 60)).toBe(6)
  })

  it('is the next slot 15 seconds in, once this one has run', () => {
    const now = at('2026-12-01T15:07:30Z') // 10:07:30 am ET
    expect(nextScanAt(now, 15, key(now, 15, 2))).toBe(at('2026-12-01T15:15:15Z'))
    expect(nextScanAt(now, 5, key(now, 5, 7))).toBe(at('2026-12-01T15:10:15Z'))
  })

  it('is this slot when it has not run yet', () => {
    const now = at('2026-12-01T15:00:05Z') // 10:00:05 am ET
    expect(nextScanAt(now, 15, key(now, 15, 1))).toBe(at('2026-12-01T15:00:15Z'))
  })

  it('is the next open when no slot is left today, skipping the weekend', () => {
    const late = at('2026-12-01T20:40:00Z') // 3:40 pm ET, hourly
    expect(nextScanAt(late, 60, key(late, 60, 6))).toBe(at('2026-12-02T14:30:15Z'))
    expect(nextScanAt(at('2026-12-01T13:00:00Z'), 5, '')).toBe(at('2026-12-01T14:30:15Z')) // 8 am, same day
    expect(nextScanAt(at('2026-12-04T22:00:00Z'), 5, '')).toBe(at('2026-12-07T14:30:15Z')) // Friday evening
    expect(nextScanAt(at('2026-12-05T15:00:00Z'), 5, '')).toBe(at('2026-12-07T14:30:15Z')) // Saturday
  })
})

describe('engine: approval and auto pools', () => {
  let k = 0
  const tid = () => `${(++k + 0xa00).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
  const T = (h: number, m = 0) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
  function add(db: ReturnType<typeof openDb>, o: Partial<TradeRow>, fills: ['BUY' | 'SELL', number, number, number][]) {
    const t: TradeRow = { id: tid(), symbol: 'AAA', bot: 'a-vwapreclaim-mid', strategy: 'vwapReclaim', style: 'intraday', shares: 100, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: fills[0]?.[3] ?? Date.now(), day: marketClock().day, status: 'closed', exitNote: null, closedAt: null, timeExitSent: false, account: '', mode: 'auto', ...o }
    db.addTrade(t)
    for (const [side, shares, price, at] of fills) db.addFill({ execId: `${t.id}${side}${at}`, tradeId: t.id, side, shares, price, at, commission: 1 })
    return t
  }
  /** An auto round trip in `symbol` that lost $502 with commissions a minute ago. */
  const autoLoss = (db: ReturnType<typeof openDb>, symbol = 'AAA') => add(db, { symbol, closedAt: Date.now() - 60e3 }, [['BUY', 100, 10, Date.now() - 120e3], ['SELL', 100, 5, Date.now() - 60e3]])
  function poolIb(positions: unknown[] = [], dayPnl = 0) {
    const sold: [string, number, string][] = []
    const ib = { ...fakeIb({ connected: true }), state: { status: 'connected', account: 'DU1', positions, orders: [], paper: true, dayPnl, netLiq: 50_000 }, price: async () => 20, placeBracket: async () => [1, 2, 3], cancel: () => {}, sellMarket: async (s: string, n: number, ref: string) => (sold.push([s, n, ref]), 1), executions: async () => [] as IbExecution[] }
    return Object.assign(ib as unknown as Ib, { sold })
  }
  const pos = (symbol: string, shares: number, marketPrice: number) => ({ symbol, shares, avgCost: 10, marketPrice, marketValue: shares * marketPrice, unrealized: 0 })
  function proposal(db: ReturnType<typeof openDb>, symbol = 'BBB') {
    const id = tid()
    db.addProposal({ id, createdAt: Date.now(), expiresAt: Date.now() + 600_000, symbol, bot: 'rsi2', strategy: 'rsi2', style: 'swing', barT: 1, entry: 20, stop: 19, target: 22, shares: 5, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
    return id
  }

  it("an auto loss of $500 today doesn't trip the approval daily stop", async () => {
    const db = openDb(':memory:')
    autoLoss(db)
    const e = realEngine(db, poolIb([], -502))
    expect(e.poolDayPnl('auto')).toBe(-502)
    expect(e.poolDayPnl('approval')).toBe(0)
    const r = await e.approve(proposal(db))
    expect(r.blocks.filter((b) => b.includes('daily stop'))).toEqual([])
  })

  it("an auto position doesn't count toward the approval money total", async () => {
    const db = openDb(':memory:')
    add(db, { symbol: 'QQQ', status: 'open' }, [['BUY', 100, 10, Date.now() - 60e3]])
    const e = realEngine(db, poolIb([pos('QQQ', 10_000, 50)]))
    const r = await e.approve(proposal(db))
    expect(r.blocks.filter((b) => b.startsWith('Open positions and orders'))).toEqual([])
  })

  it("an auto loss doesn't create a wash-sale block", async () => {
    const db = openDb(':memory:')
    autoLoss(db, 'BBB')
    const e = realEngine(db, poolIb())
    e.saveSettings({ ...e.getSettings(), avoidWashSales: true })
    expect([...e.blockedSymbols().keys()]).toEqual([])
    expect((await e.approve(proposal(db))).blocks.some((b) => b.includes('wash sale'))).toBe(false)
  })

  it("a loss rule over all bots doesn't sell auto positions", async () => {
    const db = openDb(':memory:')
    add(db, { symbol: 'BBB', bot: 'rsi2', strategy: 'rsi2', style: 'swing', mode: 'approval', shares: 10, closedAt: T(9, 45) }, [['BUY', 10, 10, T(9, 40)], ['SELL', 10, 4, T(9, 45)]])
    add(db, { status: 'open' }, [['BUY', 100, 10, T(9, 50)]])
    const ib = poolIb([pos('AAA', 100, 10)])
    const e = realEngine(db, ib)
    e.saveSettings({ ...e.getSettings(), lossRules: [{ id: 'r1', on: true, scope: 'all', target: '', window: 'day', maxLoss: 50, sell: true, count: 'window' }] })
    const views = await e.checkRules(T(10))
    expect(views[0].reached).toBe(true)
    expect(ib.sold).toEqual([])
  })

  it('Flatten sells auto positions too, with the auto reference', async () => {
    const db = openDb(':memory:')
    const t = add(db, { status: 'open' }, [['BUY', 100, 10, Date.now() - 60e3]])
    const ib = poolIb([pos('AAA', 100, 10)])
    await realEngine(db, ib).flatten()
    expect(ib.sold).toEqual([['AAA', 100, `mt:auto:${t.id.slice(0, 8)}:close`]])
  })

  it('fills with an auto reference are recorded against their trade', async () => {
    const db = openDb(':memory:')
    const t = add(db, { status: 'open' }, [])
    const ib = poolIb()
    ;(ib as unknown as { executions: () => Promise<IbExecution[]> }).executions = async () => [{ execId: 'z1', orderRef: `mt:auto:${t.id.slice(0, 8)}`, symbol: 'AAA', side: 'BUY', shares: 100, price: 10, at: 5, commission: 1 }]
    expect(await realEngine(db, ib).recordFills()).toBe(1)
    expect(db.fillsFor([t.id]).get(t.id)?.[0].execId).toBe('z1')
  })

  it('leaves working auto entries to the auto engine: no 10-minute grace, no cancel', () => {
    const db = openDb(':memory:')
    const t = add(db, { status: 'working', orderIds: [5, 6, 7], openedAt: Date.now() - 11 * 60_000 }, [])
    realEngine(db, poolIb()).syncTrades()
    expect(db.activeTrades('auto').map((x) => [x.id, x.status])).toEqual([[t.id, 'working']])
  })

  it("the engine's 3:55 exit leaves auto trades to the auto engine", async () => {
    const db = openDb(':memory:')
    add(db, { status: 'open', style: 'intraday' }, [['BUY', 100, 10, T(15, 0)]])
    const ib = poolIb([pos('AAA', 100, 10)])
    await realEngine(db, ib).timeExits(T(15, 56))
    expect(ib.sold).toEqual([])
  })

  it('trade sync and the 3:55 exit wait until TWS has sent positions and orders', async () => {
    const db = openDb(':memory:')
    const t = add(db, { status: 'open', mode: 'approval', bot: 'orb', strategy: 'orb' }, [['BUY', 100, 10, T(15, 0)]])
    const ib = poolIb([])
    ;(ib.state as { synced?: boolean }).synced = false
    const e = realEngine(db, ib)
    e.syncTrades()
    await e.timeExits(T(15, 56))
    expect(db.activeTrades().map((x) => [x.id, x.status, x.timeExitSent])).toEqual([[t.id, 'open', false]])
  })

  it('a cancelled auto trade is not reopened by the approval engine', () => {
    const db = openDb(':memory:')
    const t = add(db, { status: 'cancelled', closedAt: Date.now() - 60e3, orderIds: [5, 6, 7] }, [['BUY', 40, 10, Date.now() - 90e3]])
    realEngine(db, poolIb([pos('AAA', 40, 10)])).syncTrades()
    expect(db.listTrades().find((x) => x.id === t.id)?.status).toBe('cancelled')
  })

  it('a settings save cannot change the auto settings, and a save without them keeps them', async () => {
    const db = openDb(':memory:')
    const e = realEngine(db, poolIb())
    const s = e.getSettings()
    await e.updateSettings({ ...s, auto: { ...s.auto, on: true, live: true } })
    expect(e.getSettings().auto).toMatchObject({ on: false, live: false })
    e.saveSettings({ ...e.getSettings(), auto: { ...s.auto, on: true } })
    const { auto: _drop, ...rest } = e.getSettings()
    e.saveSettings(rest)
    expect(e.getSettings().auto.on).toBe(true)
  })

  it('Flatten switches the auto-bots off', async () => {
    const db = openDb(':memory:')
    const e = realEngine(db, poolIb())
    e.saveSettings({ ...e.getSettings(), auto: { ...e.getSettings().auto, on: true } })
    await e.flatten()
    expect(e.getSettings().auto.on).toBe(false)
  })

  const order = (orderId: number, status = 'Submitted', action = 'SELL') => ({ orderId, parentId: 5, symbol: 'AAA', action, type: 'STP', qty: 100, limit: null, stop: 9, status, filled: 0, avgFill: null, ref: '' })
  const approvalTrade = (db: ReturnType<typeof openDb>, o: Partial<TradeRow> = {}) => add(db, { status: 'open', mode: 'approval', bot: 'orb', strategy: 'orb', orderIds: [5, 6, 7], ...o }, [['BUY', 100, 10, Date.now() - 120e3]])
  function withCancels(ib: Ib) {
    const cancelled: number[] = []
    ;(ib as unknown as { cancel: (id: number) => void }).cancel = (id) => void cancelled.push(id)
    return cancelled
  }

  it('a trade sold by hand in TWS: its stop and target are cancelled and it closes as sold in TWS', async () => {
    const db = openDb(':memory:')
    const t = approvalTrade(db)
    const ib = poolIb([])
    ;(ib as unknown as { executions: () => Promise<IbExecution[]> }).executions = async () => [{ execId: 'h1', orderRef: '', symbol: 'AAA', side: 'SELL', shares: 100, price: 11, at: Date.now(), commission: 1 }]
    const cancelled = withCancels(ib)
    ;(ib.state as { orders: unknown[] }).orders = [order(6), order(7)]
    const e = realEngine(db, ib)
    const now = Date.now()
    e.syncTrades(now)
    expect(cancelled).toEqual([]) // a moment's gap between the position and the orders is normal
    e.syncTrades(now + 16_000) // reads the executions: the sale must be on record
    await new Promise((r) => setTimeout(r))
    e.syncTrades(now + 17_000)
    expect(cancelled).toEqual([6, 7])
    expect(db.activeTrades()[0]).toMatchObject({ id: t.id, status: 'open', exitNote: expect.stringMatching(/Sold in TWS/) })
    ;(ib.state as { orders: unknown[] }).orders = [order(6, 'Cancelled'), order(7, 'Cancelled')]
    e.syncTrades(now + 18_000)
    expect(db.listTrades().find((x) => x.id === t.id)).toMatchObject({ status: 'closed', exitNote: expect.stringMatching(/Sold in TWS/) })
  })

  it("a position missing from TWS's list with no sale on record keeps its stop and target", async () => {
    // 3 Dec: TWS's position list lost held stocks twice, and their stops and targets were cancelled with the shares still there
    const db = openDb(':memory:')
    const t = approvalTrade(db)
    const ib = poolIb([])
    ;(ib as unknown as { executions: () => Promise<IbExecution[]> }).executions = async () => [
      { execId: 'b1', orderRef: '', symbol: 'AAA', side: 'BUY', shares: 100, price: 10, at: Date.now(), commission: 1 },
      { execId: 's1', orderRef: '', symbol: 'ZZZ', side: 'SELL', shares: 10, price: 10, at: Date.now(), commission: 1 },
    ]
    const cancelled = withCancels(ib)
    ;(ib.state as { orders: unknown[] }).orders = [order(6), order(7)]
    const e = realEngine(db, ib)
    const now = Date.now()
    e.syncTrades(now)
    e.syncTrades(now + 16_000)
    await new Promise((r) => setTimeout(r))
    for (let s = 17; s < 300; s += 20) e.syncTrades(now + s * 1000)
    expect(cancelled).toEqual([])
    expect(db.activeTrades()[0]).toMatchObject({ id: t.id, status: 'open', exitNote: null })
  })

  it('a trade still held, or being closed by the app, is not taken for one sold by hand', () => {
    const db = openDb(':memory:')
    approvalTrade(db)
    approvalTrade(db, { symbol: 'BBB', orderIds: [15, 16, 17], timeExitSent: true })
    const ib = poolIb([pos('AAA', 100, 10)])
    const cancelled = withCancels(ib)
    ;(ib.state as { orders: unknown[] }).orders = [order(6), order(7), { ...order(16), symbol: 'BBB' }]
    const e = realEngine(db, ib)
    e.syncTrades(Date.now())
    e.syncTrades(Date.now() + 60_000)
    expect(cancelled).toEqual([])
  })

  it('a sell made by hand in TWS is recorded against the trade it closed', async () => {
    const db = openDb(':memory:')
    const t = approvalTrade(db, { status: 'closed', exitNote: 'Sold in TWS (outside the app)', closedAt: Date.now() - 30e3 })
    const ib = poolIb()
    const at = Date.now() - 60e3
    ;(ib as unknown as { executions: () => Promise<IbExecution[]> }).executions = async () => [
      { execId: 'm1', orderRef: '', symbol: 'AAA', side: 'SELL', shares: 100, price: 11, at, commission: 1 },
      { execId: 'm2', orderRef: '', symbol: 'ZZZ', side: 'SELL', shares: 100, price: 11, at, commission: 1 },
      { execId: 'm0', orderRef: '', symbol: 'AAA', side: 'SELL', shares: 50, price: 9, at: t.openedAt - 60e3, commission: 1 },
    ]
    await realEngine(db, ib).recordFills()
    expect(db.fillsFor([t.id]).get(t.id)?.map((f) => f.execId).sort()).toEqual(['m1', `${t.id}BUY${t.openedAt}`].sort())
  })

  it('closes one approval trade from the app: cancels its orders and sells it under its own reference', async () => {
    const db = openDb(':memory:')
    const t = approvalTrade(db)
    approvalTrade(db, { symbol: 'BBB', orderIds: [15, 16, 17] })
    const ib = poolIb([pos('AAA', 100, 10), pos('BBB', 100, 10)])
    const cancelled = withCancels(ib)
    const r = await realEngine(db, ib).closeOne(t.id)
    expect(r).toEqual({ sold: 100 })
    expect(ib.sold).toEqual([['AAA', 100, `mt:${t.id.slice(0, 8)}:close`]])
    expect(cancelled).toEqual([5, 6, 7])
    expect(db.activeTrades().find((x) => x.id === t.id)).toMatchObject({ timeExitSent: true, exitNote: 'Closed from the app' })
  })

  // ---- Your own stocks (bought outside the app)
  /** 20 daily bars up to `day`, rising, so the last close is above its 5-day average. */
  const rising = (day = '2026-12-01') => Array.from({ length: 20 }, (_, k) => {
    const t = Date.parse(`${day}T14:30:00Z`) - (19 - k) * 864e5
    const c = 10 + k * 0.1
    return { t, o: c, h: c + 0.1, l: c - 0.1, c, v: 1e6 }
  })
  const ownIb = (positions: unknown[], orders: unknown[] = []) => {
    const ib = poolIb(positions)
    const placed: unknown[] = []
    const cancelled: number[] = []
    ;(ib.state as { orders: unknown[] }).orders = orders
    Object.assign(ib, { placeOcaExit: async (x: unknown) => (placed.push(x), [41, 42]), cancel: (id: number) => void cancelled.push(id) })
    return Object.assign(ib, { placed, cancelled })
  }

  it("your shares are what is held beyond the app's open trades", () => {
    const db = openDb(':memory:')
    approvalTrade(db, { shares: 30 })
    const e = realEngine(db, ownIb([pos('AAA', 100, 10), pos('BBB', 5, 10)]))
    expect(e.ownShares('AAA')).toBe(70)
    expect(e.ownShares('BBB')).toBe(5)
    expect(e.ownShares('CCC')).toBe(0)
    expect(e.portfolio().map((r) => [r.symbol, r.yours])).toEqual([['AAA', 70], ['BBB', 5]])
  })

  it("a watched stock of yours gets a sell proposal when its bot's exit rule fires, once a day", async () => {
    const db = openDb(':memory:')
    const e = realEngine(db, ownIb([pos('AAA', 100, 10)]), { fetchBars: async () => rising() })
    e.setOwnWatch('AAA', 'rsi2')
    expect(e.ownWatch()).toEqual({ AAA: 'rsi2' })
    await e.ownExits(T(15, 49))
    expect(db.listProposals()).toEqual([])
    await e.ownExits(T(15, 51))
    await e.ownExits(T(15, 55))
    const ps = db.listProposals()
    expect(ps).toHaveLength(1)
    expect(ps[0]).toMatchObject({ kind: 'sell', symbol: 'AAA', bot: 'rsi2', shares: 100, status: 'open', expiresAt: T(16) })
    expect(ps[0].why.join(' ')).toMatch(/5-day average/)
  })

  it('watching needs a bot with an exit rule; none stops watching', () => {
    const db = openDb(':memory:')
    const e = realEngine(db, ownIb([pos('AAA', 100, 10)]))
    expect(() => e.setOwnWatch('AAA', 'nope')).toThrow(/No such bot/)
    expect(() => e.setOwnWatch('AAA', 'orb')).toThrow(/no exit rule/)
    e.setOwnWatch('AAA', 'rsi2')
    e.setOwnWatch('AAA', null)
    expect(e.ownWatch()).toEqual({})
  })

  it('approving a sell proposal sells your shares at market, under your own reference', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T(15, 52))
    try {
      const db = openDb(':memory:')
      const ib = ownIb([pos('AAA', 40, 10)])
      db.addProposal({ id: 'feedbeef-0000-4000-8000-000000000000', createdAt: T(15, 51), expiresAt: T(16), symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', barT: 1, entry: 12, stop: 0, target: 0, shares: 100, why: [], source: 'your stocks', status: 'open', note: null, decidedAt: null, kind: 'sell' })
      const e = realEngine(db, ib)
      e.halt() // the kill switch doesn't stop selling your own shares
      const r = await e.approve('feedbeef-0000-4000-8000-000000000000')
      expect(r).toMatchObject({ ok: true })
      expect(ib.sold).toEqual([['AAA', 40, 'mt:own:feedbeef']]) // only what you still hold
      expect(db.getProposal('feedbeef-0000-4000-8000-000000000000')?.status).toBe('approved')
      expect(db.activeTrades()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('places a stop and target on your shares, checked against the price', async () => {
    const db = openDb(':memory:')
    const ib = ownIb([pos('AAA', 100, 10)])
    const e = realEngine(db, ib)
    await expect(e.protectOwn({ symbol: 'AAA', shares: 101, stop: 9, target: 12 })).rejects.toThrow(/100 shares of yours/)
    await expect(e.protectOwn({ symbol: 'AAA', shares: 50, stop: 10.5, target: 12 })).rejects.toThrow(/below the price/)
    await expect(e.protectOwn({ symbol: 'AAA', shares: 50, stop: 9, target: 9.5 })).rejects.toThrow(/above the price/)
    expect(await e.protectOwn({ symbol: 'AAA', shares: 50, stop: 9, target: 12 })).toEqual({ orderIds: [41, 42] })
    expect(ib.placed).toEqual([{ symbol: 'AAA', shares: 50, stop: 9, target: 12, ref: 'mt:own:AAA' }])
  })

  it('cancels your own orders only; app orders are closed from their trade', () => {
    const db = openDb(':memory:')
    const ib = ownIb([], [order(31, 'Submitted'), { ...order(32), ref: 'mt:own:AAA' }, { ...order(33), ref: 'mt:aaaaaaaa' }].map((o, k) => ({ ...o, ref: k === 0 ? '' : o.ref })))
    const e = realEngine(db, ib)
    e.cancelOwnOrder(31)
    e.cancelOwnOrder(32)
    expect(() => e.cancelOwnOrder(33)).toThrow(/app's order/)
    expect(() => e.cancelOwnOrder(99)).toThrow(/No working order/)
    expect(ib.cancelled).toEqual([31, 32])
  })

  it('a sell of your own from the app is not taken for a hand sell of an app trade', async () => {
    const db = openDb(':memory:')
    const t = approvalTrade(db, { status: 'closed', exitNote: 'Sold in TWS (outside the app)', closedAt: Date.now() - 30e3 })
    const ib = poolIb()
    ;(ib as unknown as { executions: () => Promise<IbExecution[]> }).executions = async () => [{ execId: 'o1', orderRef: 'mt:own:feedbeef', symbol: 'AAA', side: 'SELL', shares: 100, price: 11, at: Date.now() - 60e3, commission: 1 }]
    await realEngine(db, ib).recordFills()
    expect(db.fillsFor([t.id]).get(t.id)?.map((f) => f.execId)).toEqual([`${t.id}BUY${t.openedAt}`])
  })
})

describe('daily lists schedule', () => {
  const at = (h: number, m: number) => h * 60 + m
  it('is due once per slot, and only while TWS is connected', () => {
    expect(dailyListsDue({ open: true, min: at(9, 30), day: 'D' }, '', true)).toBe(null)
    expect(dailyListsDue({ open: true, min: at(9, 36), day: 'D' }, '', true)).toBe('D:1')
    expect(dailyListsDue({ open: true, min: at(9, 40), day: 'D' }, 'D:1', true)).toBe(null)
    expect(dailyListsDue({ open: true, min: at(10, 31), day: 'D' }, 'D:1', true)).toBe('D:2')
    expect(dailyListsDue({ open: false, min: at(16, 30), day: 'D' }, '', true)).toBe(null)
  })

  it('a slot that came due while TWS was off runs once it connects (after a restart, say)', () => {
    expect(dailyListsDue({ open: true, min: at(14, 53), day: 'D' }, '', false)).toBe(null)
    expect(dailyListsDue({ open: true, min: at(14, 56), day: 'D' }, '', true)).toBe('D:2')
  })
})

describe('engine: halts, delistings and mergers', () => {
  const NOW = Date.parse('2026-12-02T16:00:00Z')
  const ID = 'beef0001-0000-4000-8000-000000000000'
  const tr = (f: Partial<TradeRow> = {}): TradeRow => ({ id: ID, symbol: 'TECH', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 7, limit: 50, stop: 47, target: 56, orderIds: [1, 2, 3], openedAt: NOW - 2 * 864e5, day: '2026-11-30', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: 'DU1', mode: 'approval', ...f })
  const order = (orderId: number, status: string, f: Record<string, unknown> = {}) => ({ orderId, parentId: 1, symbol: 'TECH', action: 'SELL', type: orderId === 3 ? 'STP' : 'LMT', qty: 7, limit: null, stop: null, status, filled: 0, avgFill: null, ref: 'mt:beef0001', ...f })
  const position = (symbol: string, shares: number, marketPrice: number | null = 51) => ({ symbol, shares, avgCost: 50, marketPrice, marketValue: marketPrice == null ? null : shares * marketPrice, unrealized: marketPrice == null ? null : shares * (marketPrice - 50) })
  function setup(trade: TradeRow | null, orders: unknown[], positions: unknown[]) {
    const db = openDb(':memory:')
    if (trade) db.addTrade(trade)
    const ib = fakeIb({ connected: true })
    const placed: unknown[] = []
    const cancelled: number[] = []
    Object.assign(ib.state, { account: 'DU1', synced: true, orders, positions })
    Object.assign(ib, { placeOcaExit: async (x: unknown) => (placed.push(x), [41, 42]), cancel: (id: number) => void cancelled.push(id) })
    return { db, ib, placed, cancelled, e: realEngine(db, ib) }
  }
  const warnings = (db: ReturnType<typeof openDb>) => db.listLog(200).map((l) => l.msg).filter((m) => m.includes('no stop or target'))

  it('flags an open trade whose stop and target TWS cancelled, after a minute, with one warning', () => {
    const { db, e } = setup(tr(), [order(2, 'Cancelled'), order(3, 'Cancelled')], [position('TECH', 7)])
    e.syncTrades(NOW)
    expect(e.unprotected()).toEqual([])
    e.syncTrades(NOW + 61_000)
    e.syncTrades(NOW + 120_000)
    expect(e.unprotected()).toEqual([{ id: ID, symbol: 'TECH', label: 'Oversold snap-back (RSI 2)', shares: 7, stop: 47, target: 56 }])
    expect(warnings(db)).toHaveLength(1)
    expect(db.listTrades()[0].status).toBe('open')
  })

  it('does not flag a trade whose stop and target still work, or one being sold', () => {
    const a = setup(tr(), [order(2, 'Submitted'), order(3, 'PreSubmitted')], [position('TECH', 7)])
    a.e.syncTrades(NOW)
    a.e.syncTrades(NOW + 61_000)
    expect(a.e.unprotected()).toEqual([])
    const b = setup(tr({ timeExitSent: true, exitNote: 'Held 5 days' }), [], [position('TECH', 7)])
    b.e.syncTrades(NOW)
    b.e.syncTrades(NOW + 61_000)
    expect(b.e.unprotected()).toEqual([])
  })

  it('protect again sends a stop and target under the trade reference and clears the flag', async () => {
    const { db, e, placed } = setup(tr(), [], [position('TECH', 7)])
    e.syncTrades(NOW)
    e.syncTrades(NOW + 61_000)
    await expect(e.protectTrade(ID, { stop: 52, target: 56 })).rejects.toThrow(/below the price/)
    await expect(e.protectTrade(ID, { stop: 47, target: 50 })).rejects.toThrow(/above the price/)
    expect(await e.protectTrade(ID, { stop: 47.5, target: 56 })).toEqual({ orderIds: [41, 42] })
    expect(placed).toEqual([{ symbol: 'TECH', shares: 7, stop: 47.5, target: 56, ref: 'mt:beef0001' }])
    expect(db.listTrades()[0]).toMatchObject({ orderIds: [1, 42, 41], stop: 47.5, target: 56 })
    expect(e.unprotected()).toEqual([])
  })

  it('protect again works without a price (a halted stock) as long as the stop is below the target', async () => {
    const { e } = setup(tr(), [], [position('TECH', 7, null)])
    await expect(e.protectTrade(ID, { stop: 56, target: 47 })).rejects.toThrow(/below the target/)
    expect(await e.protectTrade(ID, { stop: 47, target: 56 })).toEqual({ orderIds: [41, 42] })
  })

  it('closes a trade whose shares left with no sale, after a minute, with a note that says so', () => {
    const { db, e } = setup(tr(), [], [])
    e.syncTrades(NOW)
    expect(db.listTrades()[0].status).toBe('open')
    e.syncTrades(NOW + 61_000)
    expect(db.listTrades()[0]).toMatchObject({ status: 'closed', exitNote: 'Shares left the account with no sale recorded (a merger or other corporate action?)' })
  })

  it('a stop that filled still closes the trade at once with the usual note', () => {
    const { db, e } = setup(tr(), [order(2, 'Cancelled'), order(3, 'Filled')], [])
    e.syncTrades(NOW)
    expect(db.listTrades()[0]).toMatchObject({ status: 'closed', exitNote: 'Stop or target filled' })
  })

  it('names the symbol that appeared without a buy as the likely new stock', () => {
    const { db, ib, e } = setup(tr(), [], [position('TECH', 7), position('AAPL', 3)])
    e.syncTrades(NOW)
    ib.state.positions = [position('AAPL', 3), position('NEWCO', 4)] as Ib['state']['positions']
    e.syncTrades(NOW + 1000)
    e.syncTrades(NOW + 62_000)
    expect(db.listTrades()[0].exitNote).toBe('Shares left the account with no sale recorded (a merger or other corporate action?) Likely became NEWCO.')
    expect(db.listLog(200).map((l) => l.msg)).toContain('TECH likely became NEWCO (a merger?): its shares left with no sale and NEWCO appeared without a buy. It shows as yours in the Portfolio.')
  })

  it('links a new stock that arrives days after the old one left, but not one you bought', () => {
    const { db, ib, e } = setup(tr(), [], [position('TECH', 7)])
    e.syncTrades(NOW)
    ib.state.positions = []
    e.syncTrades(NOW + 1000)
    e.syncTrades(NOW + 62_000)
    ib.state.positions = [position('BOUGHT', 5)] as Ib['state']['positions']
    ib.state.orders = [{ ...order(9, 'Filled'), symbol: 'BOUGHT', action: 'BUY', filled: 5, ref: '' }] as Ib['state']['orders']
    e.syncTrades(NOW + 2 * 864e5)
    expect(db.listTrades()[0].exitNote).not.toMatch(/Likely/)
    ib.state.positions = [position('BOUGHT', 5), position('NEWCO', 4)] as Ib['state']['positions']
    e.syncTrades(NOW + 3 * 864e5)
    expect(db.listTrades()[0].exitNote).toMatch(/Likely became NEWCO\.$/)
  })

  it('flags your shares when the stop and target you had on them stop working; dismiss or cancel from the app clears it', () => {
    const own = (orderId: number, status: string) => order(orderId, status, { ref: 'mt:own:TECH' })
    const { ib, e } = setup(null, [own(21, 'Submitted'), own(22, 'Submitted')], [position('TECH', 7)])
    e.syncTrades(NOW)
    expect(e.ownUnprotected()).toEqual([])
    ib.state.orders = [own(21, 'Cancelled'), own(22, 'Cancelled')] as Ib['state']['orders']
    e.syncTrades(NOW + 1000)
    expect(e.ownUnprotected()).toEqual(['TECH'])
    e.dismissOwn('TECH')
    expect(e.ownUnprotected()).toEqual([])

    ib.state.orders = [own(23, 'Submitted')] as Ib['state']['orders']
    e.syncTrades(NOW + 2000)
    e.cancelOwnOrder(23)
    ib.state.orders = [own(23, 'Cancelled')] as Ib['state']['orders']
    e.syncTrades(NOW + 3000)
    expect(e.ownUnprotected()).toEqual([])
  })

  it('does not flag your shares when their stop filled', () => {
    const own = (orderId: number, status: string) => order(orderId, status, { ref: 'mt:own:TECH' })
    const { ib, e } = setup(null, [own(21, 'Submitted')], [position('TECH', 7)])
    e.syncTrades(NOW)
    ib.state.orders = [own(21, 'Filled')] as Ib['state']['orders']
    ib.state.positions = [position('TECH', 2)] as Ib['state']['positions']
    e.syncTrades(NOW + 1000)
    expect(e.ownUnprotected()).toEqual([])
  })
})
