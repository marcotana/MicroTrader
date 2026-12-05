import { describe, expect, it } from 'vitest'
import { autoBlocks, autoGate, cleanAuto, defaultAuto, effectiveLists, entryCheck, liveReady, roundTrip, sideFee, spreadMax } from './auto'
import { cleanSettings } from './settings'

describe('auto-bots: fees', () => {
  it('fixed fees: per share, $1 minimum, 1% cap', () => {
    const f = { plan: 'fixed' as const, extraPerShare: 0 }
    expect(sideFee(100, 20, f)).toBe(1) // 0.50 → minimum 1
    expect(sideFee(1000, 20, f)).toBe(5)
    expect(sideFee(1000, 0.5, f)).toBe(5) // 1% of $500
    expect(sideFee(50, 1, f)).toBe(0.5) // cap 1% of $50 under the $1 minimum
  })

  it('tiered fees and the extra charge', () => {
    expect(sideFee(100, 20, { plan: 'tiered', extraPerShare: 0 })).toBe(0.35)
    expect(sideFee(100, 20, { plan: 'fixed', extraPerShare: 0.002 })).toBeCloseTo(1.2)
    expect(roundTrip(100, 20, 20.15, { plan: 'fixed', extraPerShare: 0.002 })).toBeCloseTo(2.4)
  })
})

describe('auto-bots: the check before an entry', () => {
  it('sends only what clears fees and spread', () => {
    const a = defaultAuto()
    const ok = entryCheck({ entry: 20, stop: 19.9, target: 20.15, bid: 19.99, ask: 20, list: 'a-mid' }, 5000, a, 1)
    expect(ok).toMatchObject({ ok: true, reason: null, shares: 100 }) // risk $15 / $0.10 = 150, cut to $2,000 → 100
    expect(ok.net).toBeCloseTo(11.6)
    expect(entryCheck({ entry: 20, stop: 19.9, target: 20.03, bid: 19.99, ask: 20, list: 'a-mid' }, 5000, a, 1).reason).toBe('fees')
    expect(entryCheck({ entry: 20, stop: 19.9, target: 20.5, bid: 19.9, ask: 20, list: 'a-mid' }, 5000, a, 1).reason).toBe('spread')
    expect(entryCheck({ entry: 20, stop: 19.9, target: 20.5, bid: 19.99, ask: 20, list: 'a-mid' }, 10, a, 1).reason).toBe('size')
  })

  it('a cheap stock may have a wider spread; its bots trade half size', () => {
    const a = defaultAuto()
    const s = { entry: 2, stop: 1.96, target: 2.1, bid: 1.99, ask: 2, list: 'a-penny' as const }
    expect(entryCheck(s, 5000, a, 0.5)).toMatchObject({ ok: true, shares: 187 }) // $7.50 / $0.04
    expect(entryCheck({ ...s, bid: 1.97 }, 5000, a, 0.5).reason).toBe('spread') // 1.5%
  })
})

describe('auto-bots: limits and the gate', () => {
  it('limits block new entries', () => {
    const l = defaultAuto().limits
    const st = { tradesLastHour: 0, tradesToday: 0, open: 0, inPositions: 0, dayPnl: 0, stoppedToday: false }
    expect(autoBlocks(st, l)).toEqual([])
    expect(autoBlocks({ ...st, tradesLastHour: 20 }, l)[0]).toMatch(/20 trades in the last hour/)
    expect(autoBlocks({ ...st, tradesToday: 100 }, l)[0]).toMatch(/100 trades today/)
    expect(autoBlocks({ ...st, open: 3 }, l)[0]).toMatch(/3 positions open/)
    expect(autoBlocks({ ...st, inPositions: 5000 }, l)[0]).toMatch(/\$5,000/)
    expect(autoBlocks({ ...st, dayPnl: -100 }, l)[0]).toMatch(/daily loss stop/)
    expect(autoBlocks({ ...st, stoppedToday: true }, l)[0]).toMatch(/daily loss stop/)
  })

  it('the gate: paper yes, live only when unlocked twice and over $25,000, never late or delayed', () => {
    const g = { paper: true, liveUnlocked: false, autoLive: false, netLiq: 10_000, halted: false, connected: true, realtime: true, etMin: 10 * 60, weekday: true }
    expect(autoGate(g)).toBeNull()
    expect(autoGate({ ...g, paper: false })).toMatch(/live/i)
    expect(autoGate({ ...g, paper: false, liveUnlocked: true })).toMatch(/live/i)
    expect(autoGate({ ...g, paper: false, liveUnlocked: true, autoLive: true })).toMatch(/\$25,000/)
    expect(autoGate({ ...g, paper: false, liveUnlocked: true, autoLive: true, netLiq: 30_000 })).toBeNull()
    expect(autoGate({ ...g, connected: false })).toMatch(/TWS/)
    expect(autoGate({ ...g, realtime: false })).toMatch(/real-time/)
    expect(autoGate({ ...g, paper: true, realtime: false })).toMatch(/Paper Trading Account.*share real-time market data/)
    expect(autoGate({ ...g, paper: false, liveUnlocked: true, autoLive: true, netLiq: 30_000, realtime: false })).not.toMatch(/Paper Trading/)
    expect(autoGate({ ...g, etMin: 15 * 60 + 45 })).toMatch(/3:45/)
    expect(autoGate({ ...g, etMin: 9 * 60 + 33 })).toMatch(/9:35/)
    expect(autoGate({ ...g, weekday: false })).toMatch(/9:35/)
    expect(autoGate({ ...g, halted: true })).toMatch(/kill switch/i)
  })

  it('live readiness needs a fresh positive backtest and 5 positive paper days', () => {
    const now = Date.parse('2026-12-01T15:00:00Z')
    expect(liveReady({ backtest: { at: now - 864e5, net: 50 }, paperDays: 5, paperNet: 20 }, now)).toBeNull()
    expect(liveReady({ backtest: null, paperDays: 5, paperNet: 20 }, now)).toMatch(/backtest/)
    expect(liveReady({ backtest: { at: now - 31 * 864e5, net: 50 }, paperDays: 5, paperNet: 20 }, now)).toMatch(/30 days/)
    expect(liveReady({ backtest: { at: now, net: -1 }, paperDays: 5, paperNet: 20 }, now)).toMatch(/lost money/)
    expect(liveReady({ backtest: { at: now, net: 50 }, paperDays: 4, paperNet: 20 }, now)).toMatch(/5 trading days/)
    expect(liveReady({ backtest: { at: now, net: 50 }, paperDays: 6, paperNet: -3 }, now)).toMatch(/paper/)
  })
})

describe('auto-bots: settings', () => {
  it('defaults, ranges, six bots off', () => {
    const a = cleanAuto({ limits: { maxOpen: 99, minNet: 0.1 }, live: 'yes' })
    expect(a.limits.maxOpen).toBe(10)
    expect(a.limits.minNet).toBe(0.5)
    expect(a.live).toBe(false)
    expect(a.on).toBe(false)
    const bots = Object.values(defaultAuto().bots)
    expect(bots).toHaveLength(6)
    expect(bots.every((b) => !b.enabled)).toBe(true)
    expect(bots.filter((b) => b.list === 'a-penny').every((b) => b.sizeMult === 0.5)).toBe(true)
    expect(defaultAuto().limits).toMatchObject({ maxTotal: 5000, maxPosition: 2000, riskPerTrade: 15, dailyLoss: 100, perHour: 20, perDay: 100, maxOpen: 3, pauseMin: 15, minNet: 1, holdMin: 20 })
    expect(cleanSettings({}).auto.on).toBe(false)
  })

  it('keeps saved bots, drops broken ones', () => {
    const d = defaultAuto()
    const id = Object.keys(d.bots)[0]
    const a = cleanAuto({ ...d, bots: { [id]: { ...d.bots[id], enabled: true, params: { rr: 99 } }, bad: { strategy: 'nope' } } })
    expect(Object.keys(a.bots)).toEqual([id])
    expect(a.bots[id].enabled).toBe(true)
    expect(a.bots[id].params.rr).toBeLessThanOrEqual(5)
  })
})

describe('auto-bots: lists you edit', () => {
  it('cleans pins, blocks and your own list: upper case, valid symbols, no repeats, at most 20', () => {
    const many = Array.from({ length: 30 }, (_, i) => `S${String.fromCharCode(65 + (i % 26))}${i >= 26 ? 'X' : ''}`)
    const a = cleanAuto({ lists: { mine: [' sofi', 'SOFI', 'bad 1', 'PLTR'], pin: { 'a-penny': ['open'], 'a-mid': many, 'zzz': ['X'] }, block: { 'a-mid': ['hood'] } } })
    expect(a.lists.mine).toEqual(['SOFI', 'PLTR'])
    expect(a.lists.pin).toEqual({ 'a-penny': ['OPEN'], 'a-mid': many.slice(0, 20) })
    expect(a.lists.block).toEqual({ 'a-penny': [], 'a-mid': ['HOOD'] })
    expect(cleanAuto({}).lists).toEqual({ mine: [], pin: { 'a-penny': [], 'a-mid': [] }, block: { 'a-penny': [], 'a-mid': [] } })
  })

  it('a bot can point at your own list; an unknown list is dropped', () => {
    const d = defaultAuto()
    const id = 'a-microbreakout-mid'
    expect(cleanAuto({ ...d, bots: { [id]: { ...d.bots[id], list: 'a-mine' } } }).bots[id].list).toBe('a-mine')
    expect(cleanAuto({ ...d, bots: { [id]: { ...d.bots[id], list: 'nope' } } }).bots[id]).toBeUndefined()
  })

  it('pins come first, blocks are removed (a block beats a pin), your list is your list', () => {
    const lists = { mine: ['SOFI'], pin: { 'a-penny': ['OPEN', 'BAD'], 'a-mid': [] }, block: { 'a-penny': ['BAD', 'XYZ'], 'a-mid': ['HOOD'] } }
    expect(effectiveLists({ 'a-penny': ['XYZ', 'ABC', 'OPEN'], 'a-mid': ['HOOD', 'RIOT'] }, lists)).toEqual({ 'a-penny': ['OPEN', 'ABC'], 'a-mid': ['RIOT'], 'a-mine': ['SOFI'] })
    expect(effectiveLists({}, lists)).toEqual({ 'a-penny': ['OPEN'], 'a-mid': [], 'a-mine': ['SOFI'] })
  })

  it("your list's spread limit follows the price: the $1 to $5 rule under $5, the $10 to $30 rule from $5", () => {
    expect(spreadMax('a-mine', 3)).toBe(spreadMax('a-penny', 3))
    expect(spreadMax('a-mine', 50)).toBe(spreadMax('a-mid', 50))
    expect(spreadMax('a-penny', 50)).toBe(0.01)
    const a = defaultAuto()
    // A 0.5% spread on a $20 stock is too wide on your list, as on the $10 to $30 list.
    expect(entryCheck({ entry: 20, stop: 19.9, target: 20.5, bid: 19.9, ask: 20, list: 'a-mine' }, 5000, a, 1).reason).toBe('spread')
  })
})
