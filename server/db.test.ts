import { describe, expect, it } from 'vitest'
import type { Group } from '../src/core/groups.ts'
import { openDb, type ProposalRow } from './db.ts'

const daily: Group = {
  id: 'd-gainers',
  name: 'Top % gainers',
  kind: 'daily',
  symbols: ['AAA', 'BBB'],
  refreshedAt: 123,
  note: 'from the scanner',
  scan: { scanCode: 'TOP_PERC_GAIN', abovePrice: 2, belowPrice: 200, aboveVolume: 500_000, rows: 15 },
}
const proposal = (id: string, expiresAt: number): ProposalRow => ({
  id, createdAt: 0, expiresAt, symbol: 'SOUN', bot: 'orb', style: 'intraday', barT: 0, entry: 10, stop: 9, target: 12, shares: 1,
  why: [], source: 'test', status: 'open', note: null, decidedAt: null,
})

describe('db', () => {
  it('stores groups with every field', () => {
    const db = openDb(':memory:')
    db.putGroup(daily)
    db.putGroup({ ...daily, id: 'mine', name: 'My watchlist', kind: 'custom', scan: null, refreshedAt: null, note: null })
    expect(db.getGroup('d-gainers')).toEqual(daily)
    expect(db.listGroups().map((g) => g.id).sort()).toEqual(['d-gainers', 'mine'])
    db.putGroup({ ...daily, symbols: ['CCC'] })
    expect(db.getGroup('d-gainers')?.symbols).toEqual(['CCC'])
    db.deleteGroup('mine')
    expect(db.getGroup('mine')).toBeNull()
  })

  it('keeps each day of a daily list', () => {
    const db = openDb(':memory:')
    db.putDailyList('d-gainers', '2026-12-01', ['AAA'])
    expect(db.dailyList('d-gainers', '2026-12-01')).toEqual(['AAA'])
    expect(db.dailyList('d-gainers', '2026-12-02')).toBeNull()
  })

  it('expires proposals at their own deadline', () => {
    const db = openDb(':memory:')
    db.addProposal(proposal('a', 1000))
    expect(db.expireProposals(999)).toBe(0)
    expect(db.getProposal('a')?.expiresAt).toBe(1000)
    expect(db.expireProposals(1001)).toBe(1)
    expect(db.getProposal('a')?.status).toBe('expired')
  })
})
