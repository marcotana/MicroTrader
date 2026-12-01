import { describe, expect, it } from 'vitest'
import { atr, ema, et, rsi, sessionVwap, sma } from './indicators'
import { checkOrder, proposalExpiry, sizeShares, type GuardInput } from './risk'
import { backtest } from './backtest'
import { openingRangeBreakout, reboundSwing, rsi2Dip, vwapReclaim } from './bots'
import { DEFAULT_LIMITS, type Bar } from './types'
import { MY_WATCHLIST, botName, cleanSettings, defaultSettings, migrateLegacy } from './settings'

/** 5-minute bars for one ET session starting 9:30 (14:30 UTC in winter), from closes; tight highs/lows. */
function session(day: string, closes: number[], vols?: number[], start = '14:30'): Bar[] {
  const t0 = Date.parse(`${day}T${start}:00Z`)
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c
    return { t: t0 + i * 300_000, o, h: Math.max(o, c) + 0.01, l: Math.min(o, c) - 0.01, c, v: vols?.[i] ?? 1000 }
  })
}

describe('indicators', () => {
  it('reads Eastern time, averages and RSI', () => {
    expect(et(Date.parse('2026-12-01T14:30:00Z'))).toMatchObject({ day: '2026-12-01', min: 570, dow: 2 })
    expect(et(Date.parse('2026-07-01T13:30:00Z')).min).toBe(570) // summer: EDT
    expect(sma([1, 2, 3, 4], 2).slice(1)).toEqual([1.5, 2.5, 3.5])
    expect(ema([1, 1, 1, 4], 3)[3]).toBeCloseTo(2.5)
    expect(rsi([5, 4, 3, 2, 1], 2)[4]).toBe(0)
    expect(rsi([1, 2, 3, 4, 5], 2)[4]).toBe(100)
    const bars = session('2026-12-01', [10, 11, 12])
    expect(atr(bars, 2)[1]).toBeGreaterThan(0)
    // VWAP restarts each day.
    const two = [...session('2026-12-01', [10, 10]), ...session('2026-12-02', [20, 20])]
    expect(sessionVwap(two)[2]).toBeCloseTo(20, 1)
  })
})

describe('sizing and the order guard', () => {
  it('gives swing proposals until 3:58 pm ET', () => {
    const at = Date.parse('2026-12-01T20:35:00Z') // 3:35 pm EST
    expect(proposalExpiry('swing', at, 10)).toBe(Date.parse('2026-12-01T20:58:00Z'))
    expect(proposalExpiry('swing', Date.parse('2026-07-01T19:35:00Z'), 10)).toBe(Date.parse('2026-07-01T19:58:00Z')) // EDT
    expect(proposalExpiry('intraday', at, 10)).toBe(at + 600_000)
    const late = Date.parse('2026-12-01T21:00:00Z')
    expect(proposalExpiry('swing', late, 10)).toBe(late + 600_000)
  })

  it('sizes by risk, capped by the position limit', () => {
    expect(sizeShares(10, 9, DEFAULT_LIMITS)).toBe(150) // $150 risk / $1
    expect(sizeShares(10, 9.9, DEFAULT_LIMITS)).toBe(200) // capped at $2,000
    expect(sizeShares(10, 10, DEFAULT_LIMITS)).toBe(0)
  })

  const ok: GuardInput = { symbol: 'SOUN', entry: 10, stop: 9, shares: 150, style: 'intraday', createdAt: 0, expiresAt: 600_000, now: 60_000, lastPrice: 10.02, paper: true, liveUnlocked: false, halted: false, dayPnl: 0, exposure: 0, tradesToday: 0, openSymbols: [], netLiq: 50_000, dayTrades5d: 0 }
  it('passes a proposal inside every limit', () => {
    expect(checkOrder(ok, DEFAULT_LIMITS)).toEqual({ ok: true, blocks: [], warnings: [] })
  })
  it('blocks live accounts, the kill switch, limits and stale prices', () => {
    const b = (g: Partial<GuardInput>) => checkOrder({ ...ok, ...g }, DEFAULT_LIMITS).blocks.join(' | ')
    expect(b({ paper: false })).toMatch(/live trading is locked/)
    expect(checkOrder({ ...ok, paper: false, liveUnlocked: true }, DEFAULT_LIMITS).ok).toBe(true)
    expect(b({ halted: true })).toMatch(/kill switch/)
    expect(b({ shares: 250 })).toMatch(/over the \$2,000 limit/)
    expect(b({ exposure: 5000 })).toMatch(/over the \$6,000 total/)
    expect(b({ dayPnl: -300 })).toMatch(/daily stop/)
    expect(b({ tradesToday: 6 })).toMatch(/6 trades today/)
    expect(b({ openSymbols: ['SOUN'] })).toMatch(/already a position/)
    expect(b({ now: 11 * 60_000 })).toMatch(/minutes old/)
    expect(checkOrder({ ...ok, style: 'swing', now: 20 * 60_000, expiresAt: 30 * 60_000 }, DEFAULT_LIMITS).ok).toBe(true)
    const made = Date.parse('2026-12-01T20:35:00Z')
    expect(b({ style: 'swing', createdAt: made, expiresAt: proposalExpiry('swing', made, 10), now: Date.parse('2026-12-01T20:59:00Z') })).toMatch(/expired at 3:58 pm ET/)
    expect(b({ lastPrice: 10.1 })).toMatch(/moved 1.00%/)
    expect(b({ netLiq: 10_000, dayTrades5d: 3 })).toMatch(/Pattern-day-trader/)
    expect(checkOrder({ ...ok, netLiq: 10_000, dayTrades5d: 1 }, DEFAULT_LIMITS).warnings[0]).toMatch(/Day trade 2 of 3/)
  })
})

describe('the bots and the backtester', () => {
  it('opening-range breakout: first close above the range on volume, stop at the range low', () => {
    // 6 opening bars around 10, then a breakout bar at 10.40 on 3× volume.
    const closes = [10, 10.1, 9.95, 10.05, 10.1, 10.0, 10.4, 10.5, 10.6]
    const vols = [1000, 1000, 1000, 1000, 1000, 1000, 3000, 1000, 1000]
    const bars = session('2026-12-01', closes, vols)
    const p = { ...openingRangeBreakout.defaults, marketFilter: 0 }
    expect(openingRangeBreakout.evaluate(bars, 5, p)).toBeNull() // still inside the range
    const sig = openingRangeBreakout.evaluate(bars, 6, p)!
    expect(sig.entry).toBe(10.4)
    expect(sig.stop).toBeGreaterThanOrEqual(9.94)
    expect(sig.target).toBeCloseTo(10.4 + 2 * (10.4 - sig.stop), 2)
    expect(sig.why[0]).toMatch(/above the first 30 minutes’ high of \$10\.11/)
    expect(openingRangeBreakout.evaluate(bars, 7, p)).toBeNull() // not the first break
    // The market filter blocks it when QQQ is below its VWAP.
    expect(openingRangeBreakout.evaluate(bars, 6, { ...p, marketFilter: 1 }, { marketOk: false })).toBeNull()
  })

  it('VWAP reclaim needs a flush first', () => {
    const closes = [10, 9.9, 9.6, 9.2, 9.0, 9.1, 9.3, 9.5, 9.6, 9.7, 9.8, 9.9, 10.2]
    const bars = [...session('2026-11-30', Array(30).fill(10)), ...session('2026-12-01', closes)]
    const p = { ...vwapReclaim.defaults, marketFilter: 0, dipAtr: 0.5, startMin: 15 }
    const hits = bars.map((_, i) => vwapReclaim.evaluate(bars, i, p)).filter(Boolean)
    expect(hits.length).toBe(1)
    expect(hits[0]!.why[0]).toMatch(/below VWAP earlier today/)
  })

  it('RSI-2 buys after a run of down closes and sells above the 5-day average', () => {
    const t0 = Date.parse('2026-01-05T14:30:00Z')
    const closes = [...Array.from({ length: 30 }, (_, i) => 20 + (i % 2 ? 0.5 : -0.5)), 19, 18, 17, 16, 17, 18, 19, 20, 20, 20]
    const bars: Bar[] = closes.map((c, i) => ({ t: t0 + i * 864e5, o: c, h: c + 0.3, l: c - 0.3, c, v: 1e6 }))
    const p = rsi2Dip.defaults
    expect(rsi2Dip.evaluate(bars, 33, p)).not.toBeNull()
    const r = backtest(rsi2Dip, bars, p, DEFAULT_LIMITS)
    expect(r.trades.length).toBeGreaterThanOrEqual(1)
    const t = r.trades[0]
    expect(t.reason).toMatch(/Closed above the 5-day average|Target/)
    expect(t.pnl).toBeGreaterThan(0)
  })

  it('reads the stop before the target in the same bar, and closes intraday trades at the day’s end', () => {
    const bars = session('2026-12-01', [10, 10, 10, 10, 10, 10, 10.4, 10.4, 10.4])
    bars[7] = { ...bars[7], h: 20, l: 1 } // both hit in one bar
    const bot = { ...openingRangeBreakout, evaluate: (_b: Bar[], i: number) => (i === 6 ? { entry: 10.4, stop: 10, target: 11, why: ['test'] } : null) }
    const [t] = backtest(bot, bars, {}, DEFAULT_LIMITS).trades
    expect(t.reason).toBe('Stop')
    expect(t.pnl).toBeLessThan(0)
    const calm = session('2026-12-01', [10, 10, 10, 10, 10, 10, 10.4, 10.45, 10.5])
    const [u] = backtest(bot, calm, {}, DEFAULT_LIMITS).trades
    expect(u.reason).toMatch(/end of the data|3:55/)
  })

  it('rebound swing waits for a deep decline and a turn on volume', () => {
    const t0 = Date.parse('2026-06-01T13:30:00Z')
    const closes = [...Array.from({ length: 40 }, () => 30), ...Array.from({ length: 22 }, (_, i) => 30 - i), 9.5, 16]
    const bars: Bar[] = closes.map((c, i) => ({ t: t0 + i * 864e5, o: c, h: c + 0.2, l: c - 0.2, c, v: i === closes.length - 1 ? 5e6 : 1e6 }))
    const sig = reboundSwing.evaluate(bars, bars.length - 1, reboundSwing.defaults)!
    expect(sig).not.toBeNull()
    expect(sig.why[0]).toMatch(/Fell \d+% from its 60-day high/)
    expect(reboundSwing.evaluate(bars, bars.length - 2, reboundSwing.defaults)).toBeNull()
  })

  it('keeps settings in range', () => {
    const s = cleanSettings({ limits: { maxPosition: -5, riskPerTrade: 150 }, bots: { orb: { extra: ['soun', 'bad symbol!', 'RXRX'] } }, port: 1234, liveUnlocked: 'yes' })
    expect(s.limits.maxPosition).toBe(50)
    expect(s.bots.orb.extra).toEqual(['SOUN', 'RXRX'])
    expect(s.port).toBe(7497)
    expect(s.liveUnlocked).toBe(false)
    expect(s.bots.orb.params.orMinutes).toBe(30)
    expect(defaultSettings().bots.orb).toMatchObject({ groups: [MY_WATCHLIST], extra: [], exclude: [] })
  })

  it('scans every 5 minutes unless another listed interval is chosen', () => {
    expect(defaultSettings().scanEveryMin).toBe(5)
    expect(cleanSettings({ scanEveryMin: 15 }).scanEveryMin).toBe(15)
    expect(cleanSettings({ scanEveryMin: 7 }).scanEveryMin).toBe(5)
    expect(cleanSettings({ scanEveryMin: '30' }).scanEveryMin).toBe(5)
  })

  it('migrates the old watchlist into My watchlist without changing what bots watch', () => {
    const old = { watchlist: ['SOUN', 'RXRX', 'IONQ'], bots: { orb: { enabled: true, symbols: ['IONQ', 'SOUN', 'RXRX'] }, rsi2: { enabled: false, symbols: ['SOUN'] } } }
    const { raw, watchlist } = migrateLegacy(old)
    expect(watchlist).toEqual(['SOUN', 'RXRX', 'IONQ'])
    const s = cleanSettings(raw)
    expect(s.bots.orb).toMatchObject({ groups: ['mine'], extra: [], exclude: [] })
    expect(s.bots.rsi2).toMatchObject({ enabled: false, groups: [], extra: ['SOUN'] })
    expect('watchlist' in s).toBe(false)
    expect(migrateLegacy(raw).watchlist).toBeNull() // a second run does nothing
  })

  it('upgrades saved bots to instances and adds the new starter bots once, turned off', () => {
    const s = cleanSettings({ bots: { orb: { enabled: false, groups: ['mine'], extra: [], exclude: [], params: { rr: 3 } } } })
    expect(s.version).toBe(2)
    expect(s.bots.orb).toMatchObject({ name: 'Opening-range breakout', strategy: 'orb', profile: 'aggressive', enabled: false, riskMult: 1, groups: ['mine'] })
    expect(s.bots.orb.params.rr).toBe(3)
    expect(s.bots.rsi2).toMatchObject({ strategy: 'rsi2', enabled: true, groups: ['mine'] })
    expect(s.bots.momentum).toMatchObject({ strategy: 'momentum', enabled: false, groups: ['d-volume'] })
    expect(s.bots.dividend).toMatchObject({ strategy: 'dividend', enabled: false, profile: 'income', riskMult: 0.75 })
  })

  it('a deleted starter bot stays deleted, and an empty list stays empty', () => {
    const s = cleanSettings({})
    const { momentum: _gone, ...rest } = s.bots
    expect(cleanSettings({ ...s, bots: rest }).bots.momentum).toBeUndefined()
    expect(cleanSettings({ ...s, bots: {} }).bots).toEqual({})
  })

  it('keeps two bots on the same strategy with their own numbers', () => {
    const base = cleanSettings({})
    const b = (rsiMax: number) => ({ ...base.bots.rsi2, name: `Dip ${rsiMax}`, params: { ...base.bots.rsi2.params, rsiMax } })
    const s = cleanSettings({ ...base, bots: { a: b(5), 'b-1a2b3c4d': b(15) } })
    expect(Object.keys(s.bots)).toEqual(['a', 'b-1a2b3c4d'])
    expect(s.bots.a).toMatchObject({ name: 'Dip 5', strategy: 'rsi2' })
    expect(s.bots['b-1a2b3c4d'].params.rsiMax).toBe(15)
  })

  it('clamps the risk multiplier and drops unknown strategies and bad ids', () => {
    const base = cleanSettings({})
    const s = cleanSettings({ ...base, bots: { hi: { ...base.bots.rsi2, riskMult: 3 }, lo: { ...base.bots.rsi2, riskMult: 0.1 }, odd: { ...base.bots.rsi2, strategy: 'nope' }, 'Bad Id': base.bots.rsi2 } })
    expect(s.bots.hi.riskMult).toBe(1)
    expect(s.bots.lo.riskMult).toBe(0.25)
    expect(Object.keys(s.bots)).toEqual(['hi', 'lo'])
  })

  it('names a bot from settings, else its strategy, else the id', () => {
    const s = cleanSettings({})
    expect(botName(s, 'orb')).toBe('Opening-range breakout')
    expect(botName(s, 'gone', 'rsi2')).toBe('Oversold snap-back (RSI 2)')
    expect(botName(s, 'gone')).toBe('gone')
  })

  it('drops unknown groups when the known set is given', () => {
    const s = cleanSettings({ bots: { orb: { groups: ['mine', 'gone'], extra: ['soun'], exclude: [] } } }, new Set(['mine']))
    expect(s.bots.orb).toMatchObject({ groups: ['mine'], extra: ['SOUN'] })
  })
})

describe('settings: limits and rules', () => {
  it('cleans caps, toggles and rules', () => {
    const s = cleanSettings({
      version: 2,
      limits: { newPerDay: 1000, newPerWeek: -5 },
      avoidWashSales: true,
      bots: { orb: { strategy: 'orb', caps: { budget: 3000, perDay: 'x', maxOpen: 2.6 }, trailing: true } },
      lossRules: [
        { id: 'r1', on: true, scope: 'bot', target: 'orb', window: 'week', maxLoss: 200, sell: true, count: 'whole' },
        { id: 'r2', scope: 'planet', window: 'day', maxLoss: 50 },
        { id: 'r3', scope: 'symbol', target: 'soun', window: 'year', maxLoss: 0 },
        { id: 'r4', scope: 'bot', target: 'gone', window: 'day', maxLoss: 50 },
      ],
    })
    expect(s.limits).toMatchObject({ newPerDay: 1000, newPerWeek: null, newPerMonth: null })
    expect(s.avoidWashSales).toBe(true)
    expect(s.bots.orb).toMatchObject({ caps: { budget: 3000, perDay: null, maxOpen: 3, perWeek: null }, trailing: true, exitOnReversal: false })
    expect(s.lossRules).toEqual([
      { id: 'r1', on: true, scope: 'bot', target: 'orb', window: 'week', maxLoss: 200, sell: true, count: 'whole' },
      { id: 'r3', on: true, scope: 'symbol', target: 'SOUN', window: 'day', maxLoss: 1, sell: false, count: 'window' },
    ])
  })

  it('defaults: no caps, no rules, wash sales allowed', () => {
    const s = cleanSettings({})
    expect(s.limits.newPerDay).toBeNull()
    expect(s.lossRules).toEqual([])
    expect(s.avoidWashSales).toBe(false)
    expect(Object.values(s.bots).every((b) => b.caps.budget === null && !b.trailing && !b.exitOnReversal)).toBe(true)
  })
})
