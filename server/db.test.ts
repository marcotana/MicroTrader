import { describe, expect, it } from 'vitest'
import type { Group } from '../src/core/groups.ts'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS, openDb, type ProposalRow } from './db.ts'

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
  id, createdAt: 0, expiresAt, symbol: 'SOUN', bot: 'orb', strategy: 'orb', style: 'intraday', barT: 0, entry: 10, stop: 9, target: 12, shares: 1,
  why: [], source: 'test', status: 'open', note: null, decidedAt: null,
})

describe('db', () => {
  it('gives old rows their bot as the strategy, after backing the file up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    const path = join(dir, 'microtrader.db')
    const old = new DatabaseSync(path)
    old.exec(`${MIGRATIONS[0]} ${MIGRATIONS[1]} PRAGMA user_version = 2;`)
    old.exec(`INSERT INTO proposals (id, created_at, symbol, bot, style, bar_t, entry, stop, target, shares, why, source, status, expires_at)
              VALUES ('p1', 1, 'AAA', 'rsi2', 'swing', 1, 10, 9, 12, 5, '[]', 'test', 'open', 2);
              INSERT INTO trades (id, symbol, bot, style, shares, lim, stop, target, order_ids, opened_at, day, status)
              VALUES ('t1', 'AAA', 'rsi2', 'swing', 5, 10, 9, 12, '[]', 1, '2026-11-27', 'open');`)
    old.close()
    const db = openDb(path)
    expect(db.getProposal('p1')?.strategy).toBe('rsi2')
    expect(db.listTrades()[0].strategy).toBe('rsi2')
    db.close()
    const backups = readdirSync(dir).filter((f) => /^backup-\d{4}-\d{2}-\d{2}-v2\.db$/.test(f))
    expect(backups).toHaveLength(1)
    expect(existsSync(join(dir, backups[0]))).toBe(true)
  })

  it('does not back up a new database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    openDb(join(dir, 'microtrader.db')).close()
    expect(readdirSync(dir).filter((f) => f.startsWith('backup-'))).toEqual([])
  })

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
