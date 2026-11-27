import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Settings, proposals, trades and the activity log, in data/microtrader.db (not in git). */

export interface ProposalRow {
  id: string
  createdAt: number
  symbol: string
  bot: string
  style: 'intraday' | 'swing'
  /** Start of the bar the signal came from */
  barT: number
  entry: number
  stop: number
  target: number
  shares: number
  why: string[]
  source: string
  status: 'open' | 'approved' | 'rejected' | 'expired' | 'blocked' | 'failed'
  note: string | null
  decidedAt: number | null
}

export interface TradeRow {
  id: string
  symbol: string
  bot: string
  style: 'intraday' | 'swing'
  shares: number
  limit: number
  stop: number
  target: number
  orderIds: number[]
  openedAt: number
  day: string
  status: 'working' | 'open' | 'closed' | 'cancelled'
  exitNote: string | null
  closedAt: number | null
  timeExitSent: boolean
}

const MIGRATIONS = [
  `CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
   CREATE TABLE proposals (
     id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, symbol TEXT NOT NULL, bot TEXT NOT NULL, style TEXT NOT NULL,
     bar_t INTEGER NOT NULL, entry REAL NOT NULL, stop REAL NOT NULL, target REAL NOT NULL, shares INTEGER NOT NULL,
     why TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, note TEXT, decided_at INTEGER);
   CREATE INDEX proposals_key ON proposals (bot, symbol, bar_t);
   CREATE TABLE trades (
     id TEXT PRIMARY KEY, symbol TEXT NOT NULL, bot TEXT NOT NULL, style TEXT NOT NULL, shares INTEGER NOT NULL,
     lim REAL NOT NULL, stop REAL NOT NULL, target REAL NOT NULL, order_ids TEXT NOT NULL, opened_at INTEGER NOT NULL,
     day TEXT NOT NULL, status TEXT NOT NULL, exit_note TEXT, closed_at INTEGER, time_exit_sent INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL);`,
]

type Raw = Record<string, unknown>
const prop = (r: Raw): ProposalRow => ({
  id: String(r.id),
  createdAt: Number(r.created_at),
  symbol: String(r.symbol),
  bot: String(r.bot),
  style: r.style as ProposalRow['style'],
  barT: Number(r.bar_t),
  entry: Number(r.entry),
  stop: Number(r.stop),
  target: Number(r.target),
  shares: Number(r.shares),
  why: JSON.parse(String(r.why)),
  source: String(r.source),
  status: r.status as ProposalRow['status'],
  note: (r.note as string) ?? null,
  decidedAt: r.decided_at == null ? null : Number(r.decided_at),
})
const trade = (r: Raw): TradeRow => ({
  id: String(r.id),
  symbol: String(r.symbol),
  bot: String(r.bot),
  style: r.style as TradeRow['style'],
  shares: Number(r.shares),
  limit: Number(r.lim),
  stop: Number(r.stop),
  target: Number(r.target),
  orderIds: JSON.parse(String(r.order_ids)),
  openedAt: Number(r.opened_at),
  day: String(r.day),
  status: r.status as TradeRow['status'],
  exitNote: (r.exit_note as string) ?? null,
  closedAt: r.closed_at == null ? null : Number(r.closed_at),
  timeExitSent: !!r.time_exit_sent,
})

export function openDb(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL;')
  const v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  for (let i = v; i < MIGRATIONS.length; i++) db.exec(`BEGIN; ${MIGRATIONS[i]} PRAGMA user_version = ${i + 1}; COMMIT;`)

  return {
    close: () => db.close(),
    getSetting<T>(k: string): T | undefined {
      const r = db.prepare('SELECT v FROM settings WHERE k = ?').get(k) as { v: string } | undefined
      return r ? (JSON.parse(r.v) as T) : undefined
    },
    putSetting(k: string, v: unknown) {
      db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v))
    },

    addProposal(p: ProposalRow) {
      db.prepare('INSERT INTO proposals (id, created_at, symbol, bot, style, bar_t, entry, stop, target, shares, why, source, status, note, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        p.id, p.createdAt, p.symbol, p.bot, p.style, p.barT, p.entry, p.stop, p.target, p.shares, JSON.stringify(p.why), p.source, p.status, p.note, p.decidedAt,
      )
    },
    /** Whether this bot already proposed this symbol off this bar (one proposal per signal). */
    hasProposal(bot: string, symbol: string, barT: number): boolean {
      return !!db.prepare('SELECT 1 FROM proposals WHERE bot = ? AND symbol = ? AND bar_t = ?').get(bot, symbol, barT)
    },
    getProposal(id: string): ProposalRow | null {
      const r = db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Raw | undefined
      return r ? prop(r) : null
    },
    listProposals(limit = 60): ProposalRow[] {
      return (db.prepare('SELECT * FROM proposals ORDER BY created_at DESC LIMIT ?').all(limit) as Raw[]).map(prop)
    },
    decideProposal(id: string, status: ProposalRow['status'], note: string | null) {
      db.prepare('UPDATE proposals SET status = ?, note = ?, decided_at = ? WHERE id = ?').run(status, note, Date.now(), id)
    },
    expireProposals(before: number): number {
      return Number(db.prepare("UPDATE proposals SET status = 'expired', decided_at = ? WHERE status = 'open' AND created_at < ?").run(Date.now(), before).changes)
    },

    addTrade(t: TradeRow) {
      db.prepare('INSERT INTO trades (id, symbol, bot, style, shares, lim, stop, target, order_ids, opened_at, day, status, exit_note, closed_at, time_exit_sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        t.id, t.symbol, t.bot, t.style, t.shares, t.limit, t.stop, t.target, JSON.stringify(t.orderIds), t.openedAt, t.day, t.status, t.exitNote, t.closedAt, t.timeExitSent ? 1 : 0,
      )
    },
    listTrades(limit = 100): TradeRow[] {
      return (db.prepare('SELECT * FROM trades ORDER BY opened_at DESC LIMIT ?').all(limit) as Raw[]).map(trade)
    },
    activeTrades(): TradeRow[] {
      return (db.prepare("SELECT * FROM trades WHERE status IN ('working', 'open')").all() as Raw[]).map(trade)
    },
    tradesOn(day: string): number {
      return Number((db.prepare('SELECT COUNT(*) AS n FROM trades WHERE day = ?').get(day) as { n: number }).n)
    },
    /** Intraday trades closed the day they opened, since a day (the pattern-day-trader count). */
    dayTradesSince(day: string): number {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM trades WHERE style = 'intraday' AND status = 'closed' AND day >= ?").get(day) as { n: number }).n)
    },
    updateTrade(id: string, f: Partial<Pick<TradeRow, 'status' | 'exitNote' | 'closedAt' | 'timeExitSent'>>) {
      const cur = db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as Raw | undefined
      if (!cur) return
      const t = { ...trade(cur), ...f }
      db.prepare('UPDATE trades SET status = ?, exit_note = ?, closed_at = ?, time_exit_sent = ? WHERE id = ?').run(t.status, t.exitNote, t.closedAt, t.timeExitSent ? 1 : 0, id)
    },

    log(level: 'info' | 'warn' | 'error' | 'order', msg: string) {
      db.prepare('INSERT INTO log (at, level, msg) VALUES (?, ?, ?)').run(Date.now(), level, msg.slice(0, 1000))
      db.prepare('DELETE FROM log WHERE id < (SELECT MAX(id) - 2000 FROM log)').run()
    },
    listLog(limit = 120): { at: number; level: string; msg: string }[] {
      return db.prepare('SELECT at, level, msg FROM log ORDER BY id DESC LIMIT ?').all(limit) as { at: number; level: string; msg: string }[]
    },
  }
}
export type Db = ReturnType<typeof openDb>
