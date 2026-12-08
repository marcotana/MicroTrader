import { describe, expect, it } from 'vitest'
import type { Group } from '../src/core/groups.ts'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS, openDb, type ProposalRow, type TradeRow } from './db.ts'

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
    expect(db.getGroup('d-gainers')).toEqual({ ...daily, top: null })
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
  it('migration 4 keeps existing trades, with an empty account', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    const path = join(dir, 'microtrader.db')
    const old = new DatabaseSync(path)
    old.exec(`${MIGRATIONS.slice(0, 3).join(' ')} PRAGMA user_version = 3;`)
    old.exec(`INSERT INTO trades (id, symbol, bot, strategy, style, shares, lim, stop, target, order_ids, opened_at, day, status)
              VALUES ('t1', 'AAA', 'rsi2', 'rsi2', 'swing', 5, 10, 9, 12, '[]', 1, '2026-11-27', 'open');`)
    old.close()
    const db = openDb(path)
    expect(db.listTrades()[0]).toMatchObject({ id: 't1', account: '' })
    db.close()
  })

  const trade = (id: string, account = 'DU1'): TradeRow => ({
    id, symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 5, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: 1,
    day: '2026-12-01', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account, mode: 'approval',
  })

  it('fills are stored once', () => {
    const db = openDb(':memory:')
    const f = { execId: 'x1', tradeId: 't1', side: 'BUY' as const, shares: 5, price: 10, at: 1, commission: 1 }
    expect(db.addFill(f)).toBe(true)
    expect(db.addFill(f)).toBe(false)
    expect(db.fillsFor(['t1', 't2']).get('t1')).toEqual([f])
    expect(db.fillsFor(['t2']).get('t2')).toBeUndefined()
  })

  it("a fill stored before its commission report gets the commission later", () => {
    const db = openDb(':memory:')
    const f = { execId: 'x1', tradeId: 't1', side: 'BUY' as const, shares: 5, price: 10, at: 1, commission: null }
    expect(db.addFill(f)).toBe(true)
    expect(db.addFill({ ...f, commission: 0.35 })).toBe(false)
    expect(db.addFill({ ...f, commission: 9 })).toBe(false)
    expect(db.fillsFor(['t1']).get('t1')?.[0].commission).toBe(0.35)
  })

  it('finds a trade by its order reference', () => {
    const db = openDb(':memory:')
    db.addTrade(trade('ab12cd34-0000-4000-8000-000000000000'))
    expect(db.tradeByRef('ab12cd34')?.id).toBe('ab12cd34-0000-4000-8000-000000000000')
    expect(db.tradeByRef('ffffffff')).toBeUndefined()
    db.addTrade(trade('ab12cd34-1111-4000-8000-000000000000'))
    expect(db.tradeByRef('ab12cd34')).toBeUndefined() // two match: neither is trusted
  })

  it("keeps a trade's reasons", () => {
    const db = openDb(':memory:')
    db.addTrade({ ...trade('t1'), why: ['A', 'B'] })
    db.addTrade(trade('t2'))
    const why = () => Object.fromEntries(db.listTrades().map((t) => [t.id, t.why]))
    expect(why()).toEqual({ t1: ['A', 'B'], t2: [] })
    db.updateTrade('t1', { status: 'closed' })
    expect(why().t1).toEqual(['A', 'B'])
  })

  it("copies a proposal's reasons onto its trade", () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    const path = join(dir, 'microtrader.db')
    const old = new DatabaseSync(path)
    const before = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN why'))
    expect(before).toBeGreaterThan(0)
    old.exec(`${MIGRATIONS.slice(0, before).join(' ')} PRAGMA user_version = ${before};`)
    old.exec(`INSERT INTO proposals (id, created_at, expires_at, symbol, bot, strategy, style, bar_t, entry, stop, target, shares, why, source, status)
              VALUES ('p1', 1, 2, 'AAA', 'rsi2', 'rsi2', 'swing', 1, 10, 9, 12, 5, '["Above its 200-day average"]', 'test', 'approved');
              INSERT INTO trades (id, symbol, bot, strategy, style, shares, lim, stop, target, order_ids, opened_at, day, status)
              VALUES ('p1', 'AAA', 'rsi2', 'rsi2', 'swing', 5, 10, 9, 12, '[]', 1, '2026-12-01', 'open'),
                     ('t2', 'BBB', 'rsi2', 'rsi2', 'swing', 5, 10, 9, 12, '[]', 2, '2026-12-01', 'open');`)
    old.close()
    const db = openDb(path)
    expect(Object.fromEntries(db.listTrades().map((t) => [t.id, t.why]))).toEqual({ p1: ['Above its 200-day average'], t2: [] })
    db.close()
  })

  it('counts the trades of a day, leaving out cancelled ones that never filled', () => {
    const db = openDb(':memory:')
    db.addTrade(trade('t-open'))
    db.addTrade({ ...trade('t-working'), status: 'working' })
    db.addTrade({ ...trade('t-never'), status: 'cancelled' })
    db.addTrade({ ...trade('t-part'), status: 'cancelled' })
    db.addTrade({ ...trade('t-other-day'), day: '2026-11-30' })
    db.addFill({ execId: 'x1', tradeId: 't-part', side: 'BUY', shares: 2, price: 10, at: 1, commission: null })
    expect(db.tradesOn('2026-12-01')).toBe(3)
  })

  it('keeps P&L points per account', () => {
    const db = openDb(':memory:')
    expect(db.lastAccount()).toBeNull()
    db.addTrade(trade('t1', 'DU1'))
    expect(db.lastAccount()).toBe('DU1')
    db.addPnlPoint('DU1', 20, { a: 2 }, { a: 'A' })
    db.addPnlPoint('DU1', 10, { a: 1 }, { a: 'A' })
    db.addPnlPoint('U2', 30, { b: 5 }, { b: 'B' })
    expect(db.pnlPoints('DU1', 0)).toEqual([
      { at: 10, byBot: { a: 1 }, names: { a: 'A' } },
      { at: 20, byBot: { a: 2 }, names: { a: 'A' } },
    ])
    expect(db.pnlPoints('DU1', 15).map((p) => p.at)).toEqual([20])
    expect(db.lastAccount()).toBe('U2')
  })
})

describe('db: news, outlook, backtests and advice', () => {
  it('stores a headline once and drops old ones', () => {
    const db = openDb(':memory:')
    const n = { id: 'h1', at: 1000, symbol: 'AAA', title: 'AAA upgraded', link: 'https://x/1', source: 'x', fetchedAt: 2000 }
    expect(db.addNews(n)).toBe(true)
    expect(db.addNews({ ...n, title: 'changed' })).toBe(false)
    db.addNews({ ...n, id: 'h2', at: 5000, symbol: null })
    expect(db.newsSince(0).map((x) => x.id)).toEqual(['h2', 'h1'])
    db.pruneNews(3000)
    expect(db.newsSince(0)).toEqual([{ ...n, id: 'h2', at: 5000, symbol: null }])
  })

  it('keeps the outlook history newest first, and backtests and advice', () => {
    const db = openDb(':memory:')
    db.addOutlook({ at: 1, level: 'neutral', by: 'owner', score: null, note: null })
    db.addOutlook({ at: 2, level: 'cautious', by: 'app', score: -5, note: 'news' })
    expect(db.outlookLog().map((e) => e.level)).toEqual(['cautious', 'neutral'])
    const overall = { trades: 3, winRate: 0.5, avgR: 0.1, expectancy: 2, total: 6, profitFactor: 1.2, maxDrawdown: 4, avgHoldBars: 3, from: 1, to: 2 }
    db.addBacktest({ id: 'b1', at: 10, bot: 'orb', strategy: 'orb', period: '10d', from: 1, to: 2, params: { a: 1 }, overall, symbols: 7 })
    expect(db.listBacktests()).toEqual([{ id: 'b1', at: 10, bot: 'orb', strategy: 'orb', period: '10d', from: 1, to: 2, params: { a: 1 }, overall, symbols: 7 }])
    db.putAdvice('a1', 5, { id: 'a1', text: 'x' })
    db.putAdvice('a2', 6, { id: 'a2', text: 'y' })
    expect(db.listAdvice<{ id: string }>().map((a) => a.id)).toEqual(['a2', 'a1'])
    expect(db.getAdvice<{ text: string }>('a1')?.text).toBe('x')
  })

})

describe('db: auto-bot trades, lists and backtests', () => {
  const trade = (id: string): TradeRow => ({
    id, symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', shares: 5, limit: 10, stop: 9, target: 12, orderIds: [], openedAt: 1,
    day: '2026-12-01', status: 'open', exitNote: null, closedAt: null, timeExitSent: false, account: 'DU1', mode: 'approval',
  })

  it('migration 7 keeps existing trades as approval trades', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    const path = join(dir, 'microtrader.db')
    const old = new DatabaseSync(path)
    old.exec(`${MIGRATIONS.slice(0, 6).join(' ')} PRAGMA user_version = 6;`)
    old.exec(`INSERT INTO trades (id, symbol, bot, strategy, style, shares, lim, stop, target, order_ids, opened_at, day, status)
              VALUES ('t1', 'AAA', 'rsi2', 'rsi2', 'swing', 5, 10, 9, 12, '[]', 1, '2026-11-27', 'open');`)
    old.close()
    const db = openDb(path)
    expect(db.listTrades()[0]).toMatchObject({ id: 't1', mode: 'approval' })
    expect(readdirSync(dir).filter((f) => /^backup-.*-v6\.db$/.test(f))).toHaveLength(1)
    db.close()
  })

  it('approval limits leave auto trades out; activeTrades filters by mode', () => {
    const db = openDb(':memory:')
    db.addTrade({ ...trade('t-appr'), style: 'intraday', status: 'closed' })
    db.addTrade({ ...trade('t-auto1'), style: 'intraday', status: 'closed', mode: 'auto' })
    db.addTrade({ ...trade('t-auto2'), style: 'intraday', mode: 'auto' })
    expect(db.tradesOn('2026-12-01')).toBe(1)
    expect(db.tradesOn('2026-12-01', 'auto')).toBe(2)
    expect(db.dayTradesSince('2026-11-25')).toBe(1)
    expect(db.dayTradesSince('2026-11-25', 'auto')).toBe(1)
    expect(db.activeTrades().map((t) => t.id)).toEqual(['t-auto2'])
    expect(db.activeTrades('approval')).toEqual([])
    expect(db.activeTrades('auto').map((t) => t.mode)).toEqual(['auto'])
  })

  it('auto lists and auto backtest results round-trip', () => {
    const db = openDb(':memory:')
    expect(db.autoListsOn('2026-12-01')).toEqual({})
    db.saveAutoList('2026-12-01', 'a-penny', ['AAA', 'BBB'])
    db.saveAutoList('2026-12-01', 'a-mid', ['CCC'])
    db.saveAutoList('2026-12-01', 'a-mid', ['DDD'])
    db.saveAutoList('2026-11-30', 'a-mid', ['OLD'])
    expect(db.autoListsOn('2026-12-01')).toEqual({ 'a-penny': ['AAA', 'BBB'], 'a-mid': ['DDD'] })
    expect(db.autoBacktest('a-x')).toBeUndefined()
    const r = { bot: 'a-x', at: 5, net: 12.5, gross: 20, fees: 7.5, trades: 9, wins: 5, worstDay: -4, fallbackDays: 1 }
    db.putAutoBacktest(r)
    db.putAutoBacktest({ ...r, at: 6, net: -1 })
    expect(db.autoBacktest('a-x')).toEqual({ ...r, at: 6, net: -1 })
  })
})

describe('db: sell proposals for your own stocks', () => {
  it('a proposal is a buy unless it says sell', () => {
    const db = openDb(':memory:')
    db.addProposal(proposal('b', 1000))
    db.addProposal({ ...proposal('s', 1000), kind: 'sell' })
    expect(db.getProposal('b')?.kind).toBe('buy')
    expect(db.getProposal('s')?.kind).toBe('sell')
  })

  it('migration 8 keeps existing proposals as buys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-db-'))
    const path = join(dir, 'microtrader.db')
    const old = new DatabaseSync(path)
    old.exec(`${MIGRATIONS.slice(0, 7).join(' ')} PRAGMA user_version = 7;`)
    old.exec(`INSERT INTO proposals (id, created_at, expires_at, symbol, bot, strategy, style, bar_t, entry, stop, target, shares, why, source, status)
              VALUES ('p1', 1, 2, 'AAA', 'rsi2', 'rsi2', 'swing', 0, 10, 9, 12, 5, '[]', 'test', 'open');`)
    old.close()
    const db = openDb(path)
    expect(db.getProposal('p1')?.kind).toBe('buy')
    db.close()
  })
})
