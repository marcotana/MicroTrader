import { describe, expect, it } from 'vitest'
import { adviceWindows } from '../src/core/backtest.ts'
import type { Group } from '../src/core/groups.ts'
import type { Bar } from '../src/core/types.ts'
import { openDb } from './db.ts'
import { createEngine } from './engine.ts'
import type { Ib } from './ib.ts'
import { loadBotData, runOn } from './backtests.ts'

const fakeIb = () => ({ state: { status: 'off', positions: [], orders: [], paper: true }, scan: async () => [], bars: async () => { throw new Error('no TWS') }, price: async () => null }) as unknown as Ib
const custom = (id: string, symbols: string[]): Group => ({ id, name: id, kind: 'custom', symbols, refreshedAt: null, note: null, scan: null })
/** Daily bars up to now, dipping for five days every 30 days, so the RSI(2) bot trades now and then. */
function daily(n: number): Bar[] {
  const end = Date.now()
  return Array.from({ length: n }, (_, i) => {
    const k = i % 30
    const c = k >= 25 ? 30 - (k - 24) * 2 : 30 + k * 0.1
    return { t: end - (n - i) * 864e5, o: c, h: c + 0.5, l: c - 0.5, c, v: 1e6 }
  })
}

describe('shared backtests', () => {
  it('reads the bars once and runs two versions of a bot on them, counting only entries in the window', async () => {
    const db = openDb(':memory:')
    db.putGroup(custom('c-x', ['AAA', 'BBB']))
    const reads: string[] = []
    const e = createEngine(db, fakeIb(), { fetchBars: async (s) => (reads.push(s), daily(1200)) })
    const s = e.getSettings()
    const bs = { ...s.bots.rsi2, groups: ['c-x'] }
    const data = await loadBotData(e, s, bs, 1825)
    expect(reads.sort()).toEqual(['AAA', 'BBB'])
    const w = { from: Date.now() - 900 * 864e5, to: Date.now() - 300 * 864e5 }
    const a = runOn(data, s, bs, w)
    const b = runOn(data, s, { ...bs, riskMult: 0.5 }, w)
    expect(reads).toHaveLength(2)
    expect(a.overall.trades).toBeGreaterThan(0)
    expect(b.overall.trades).toBe(a.overall.trades)
    for (const r of a.rows) for (const t of r.trades) expect(t.entryT >= w.from && t.entryT < w.to).toBe(true)
  })

  it('the advisor tunes on the newest stretch and tests on the one before it', () => {
    const now = Date.parse('2026-12-01T17:00:00Z')
    expect(adviceWindows('intraday', now)).toEqual({ days: 60, tune: { from: now - 10 * 864e5, to: now }, test: { from: now - 60 * 864e5, to: now - 10 * 864e5 } })
    expect(adviceWindows('swing', now)).toEqual({ days: 1825, tune: { from: now - 730 * 864e5, to: now }, test: { from: now - 1825 * 864e5, to: now - 730 * 864e5 } })
  })
})
