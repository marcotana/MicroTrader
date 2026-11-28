import { describe, expect, it } from 'vitest'
import type { DailyScan } from '../src/core/groups.ts'
import { openDb } from './db.ts'
import { createEngine } from './engine.ts'
import type { Ib } from './ib.ts'

/** Just enough of the TWS connection for the engine. */
function fakeIb(o: { connected?: boolean; scan?: (s: DailyScan) => Promise<string[]> } = {}) {
  return {
    state: { status: o.connected ? 'connected' : 'off', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 },
    scan: o.scan ?? (async () => { throw new Error('not connected') }),
    bars: async () => { throw new Error('no TWS bars in tests') },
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
    expect(asked.map((s) => s.scanCode).sort()).toEqual(['HOT_BY_VOLUME', 'TOP_OPEN_PERC_GAIN', 'TOP_PERC_GAIN'])
    expect(db.getGroup('d-gainers')).toMatchObject({ symbols: ['AAA', 'BBB'], refreshedAt: AT_936, note: null })
    expect(db.dailyList('d-gainers', '2026-12-01')).toEqual(['AAA', 'BBB'])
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
