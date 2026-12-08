import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Group } from '../src/core/groups.ts'
import { et } from '../src/core/indicators.ts'
import type { Fill } from '../src/core/pnl.ts'
import type { Outlook } from '../src/core/news.ts'
import type { BtStats } from '../src/core/backtest.ts'
import type { AutoTestDetail, AutoTestRow } from '../src/core/autoBacktest.ts'
import type { Bar } from '../src/core/types.ts'

/** Settings, groups, proposals, trades and the activity log, in data/microtrader.db (not in git). */

export interface ProposalRow {
  id: string
  createdAt: number
  /** It can't be approved after this, epoch ms */
  expiresAt: number
  symbol: string
  /** The bot instance (settings.bots key) */
  bot: string
  /** The strategy that bot ran, kept for history after the bot is deleted */
  strategy: string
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
  /**
   * A buy (a bot's entry: a bracket order) or a sell (a bot's exit rule fired on shares you bought outside the app:
   * sold at market once you approve). Buy when not given.
   */
  kind?: 'buy' | 'sell'
}

export interface TradeRow {
  id: string
  symbol: string
  bot: string
  strategy: string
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
  /** When a swing exit was sent, epoch ms; kept in time_exit_sent, where 1 means sent at an unknown time */
  exitSentAt?: number | null
  /** IBKR account the trade was placed in; '' for trades from before accounts were recorded */
  account: string
  /** Who opened it: an approved proposal, or an auto-bot with no approval step. Each has its own limits. */
  mode: TradeMode
  /** Why the bot bought: the signal's plain-language reasons, saved when the order was placed. Read back as [] when none were. */
  why?: string[]
}
export type TradeMode = 'approval' | 'auto'

/** An auto-bot's latest 1-minute backtest, the one the live gate reads. */
export interface AutoBacktestRow {
  bot: string
  at: number
  net: number
  gross: number
  fees: number
  trades: number
  wins: number
  worstDay: number
  fallbackDays: number
}

export const MIGRATIONS = [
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
  `CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, symbols TEXT NOT NULL, refreshed_at INTEGER, note TEXT, scan TEXT);
   CREATE TABLE daily_lists (group_id TEXT NOT NULL, day TEXT NOT NULL, symbols TEXT NOT NULL, PRIMARY KEY (group_id, day));
   ALTER TABLE proposals ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
   UPDATE proposals SET expires_at = created_at + 600000;`,
  `ALTER TABLE proposals ADD COLUMN strategy TEXT NOT NULL DEFAULT '';
   UPDATE proposals SET strategy = bot;
   ALTER TABLE trades ADD COLUMN strategy TEXT NOT NULL DEFAULT '';
   UPDATE trades SET strategy = bot;`,
  `CREATE TABLE fills (exec_id TEXT PRIMARY KEY, trade_id TEXT NOT NULL, side TEXT NOT NULL, shares REAL NOT NULL, price REAL NOT NULL, at INTEGER NOT NULL, commission REAL);
   CREATE INDEX fills_trade ON fills (trade_id);
   ALTER TABLE trades ADD COLUMN account TEXT NOT NULL DEFAULT '';
   CREATE TABLE pnl_points (account TEXT NOT NULL, at INTEGER NOT NULL, by_bot TEXT NOT NULL, names TEXT NOT NULL, PRIMARY KEY (account, at));`,
  `ALTER TABLE groups ADD COLUMN top TEXT;`,
  `CREATE TABLE news (id TEXT PRIMARY KEY, at INTEGER NOT NULL, symbol TEXT, title TEXT NOT NULL, link TEXT NOT NULL, source TEXT NOT NULL, fetched_at INTEGER NOT NULL);
   CREATE INDEX news_at ON news (at);
   CREATE TABLE outlook_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, by TEXT NOT NULL, score REAL, note TEXT);
   CREATE TABLE backtests (id TEXT PRIMARY KEY, at INTEGER NOT NULL, bot TEXT NOT NULL, strategy TEXT NOT NULL, period TEXT NOT NULL, from_t INTEGER NOT NULL, to_t INTEGER NOT NULL, params TEXT NOT NULL, overall TEXT NOT NULL, symbols INTEGER NOT NULL);
   CREATE INDEX backtests_at ON backtests (at);
   CREATE TABLE advice (id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL);`,
  `ALTER TABLE trades ADD COLUMN mode TEXT NOT NULL DEFAULT 'approval';
   CREATE TABLE auto_lists (day TEXT NOT NULL, list TEXT NOT NULL, symbols TEXT NOT NULL, PRIMARY KEY (day, list));
   CREATE TABLE auto_backtests (bot TEXT PRIMARY KEY, at INTEGER NOT NULL, net REAL NOT NULL, gross REAL NOT NULL, fees REAL NOT NULL, trades INTEGER NOT NULL, wins INTEGER NOT NULL, worst_day REAL NOT NULL, fallback_days INTEGER NOT NULL);`,
  `ALTER TABLE proposals ADD COLUMN kind TEXT NOT NULL DEFAULT 'buy';`,
  `CREATE TABLE auto_bars (symbol TEXT NOT NULL, day TEXT NOT NULL, bars TEXT NOT NULL, PRIMARY KEY (symbol, day));
   CREATE TABLE auto_tests (id TEXT PRIMARY KEY, batch TEXT NOT NULL, at INTEGER NOT NULL, row TEXT NOT NULL, detail TEXT NOT NULL);
   CREATE INDEX auto_tests_at ON auto_tests (at);`,
  `ALTER TABLE trades ADD COLUMN why TEXT NOT NULL DEFAULT '[]';
   UPDATE trades SET why = (SELECT p.why FROM proposals p WHERE p.id = trades.id) WHERE id IN (SELECT id FROM proposals);`,
]

type Raw = Record<string, unknown>
const prop = (r: Raw): ProposalRow => ({
  id: String(r.id),
  createdAt: Number(r.created_at),
  expiresAt: Number(r.expires_at),
  symbol: String(r.symbol),
  bot: String(r.bot),
  strategy: String(r.strategy),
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
  kind: r.kind === 'sell' ? 'sell' : 'buy',
})
const group = (r: Raw): Group => ({
  id: String(r.id),
  name: String(r.name),
  kind: r.kind as Group['kind'],
  symbols: JSON.parse(String(r.symbols)),
  refreshedAt: r.refreshed_at == null ? null : Number(r.refreshed_at),
  note: (r.note as string) ?? null,
  scan: r.scan == null ? null : JSON.parse(String(r.scan)),
  top: r.top == null ? null : JSON.parse(String(r.top)),
})
const trade = (r: Raw): TradeRow => ({
  id: String(r.id),
  symbol: String(r.symbol),
  bot: String(r.bot),
  strategy: String(r.strategy),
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
  exitSentAt: Number(r.time_exit_sent) > 1 ? Number(r.time_exit_sent) : null,
  account: String(r.account ?? ''),
  mode: r.mode === 'auto' ? 'auto' : 'approval',
  why: JSON.parse(String(r.why ?? '[]')),
})
/** A headline as read: `symbol` is the stock whose feed it came from, null for the market feed. Scored when read back. */
export interface NewsRow {
  id: string
  at: number
  symbol: string | null
  title: string
  link: string
  source: string
  fetchedAt: number
}
export interface OutlookEntry {
  at: number
  level: Outlook
  /** 'owner', or 'app' when it moved toward caution on its own */
  by: 'owner' | 'app'
  score: number | null
  note: string | null
}
/** A backtest run kept for the advisor: its period, the numbers it ran with and the overall result. */
export interface BacktestRecord {
  id: string
  at: number
  bot: string
  strategy: string
  period: string
  from: number
  to: number
  params: Record<string, number>
  overall: BtStats
  symbols: number
}

export interface PnlPoint {
  at: number
  /** Each bot's total P&L at that moment */
  byBot: Record<string, number>
  /** Each bot's name at that moment, so a deleted bot keeps its name */
  names: Record<string, string>
}
const point = (r: Raw): PnlPoint => ({ at: Number(r.at), byBot: JSON.parse(String(r.by_bot)), names: JSON.parse(String(r.names)) })
const exitCol = (t: Pick<TradeRow, 'timeExitSent' | 'exitSentAt'>) => (t.timeExitSent ? (t.exitSentAt ?? 1) : 0)

export function openDb(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL;')
  const v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  // The owner's trade history: an existing file is copied before any migration touches it.
  if (path !== ':memory:' && v > 0 && v < MIGRATIONS.length) {
    const to = `${dirname(path)}/backup-${et(Date.now()).day}-v${v}.db`.replace(/\\/g, '/')
    if (!existsSync(to)) db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`)
  }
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
      db.prepare('INSERT INTO proposals (id, created_at, expires_at, symbol, bot, strategy, style, bar_t, entry, stop, target, shares, why, source, status, note, decided_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        p.id, p.createdAt, p.expiresAt, p.symbol, p.bot, p.strategy, p.style, p.barT, p.entry, p.stop, p.target, p.shares, JSON.stringify(p.why), p.source, p.status, p.note, p.decidedAt, p.kind ?? 'buy',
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
    /** A deleted bot's open proposals can't be approved any more. */
    rejectOpenProposals(bot: string, note: string) {
      db.prepare("UPDATE proposals SET status = 'rejected', note = ?, decided_at = ? WHERE bot = ? AND status = 'open'").run(note, Date.now(), bot)
    },
    /** Open proposals whose deadline has passed become expired. */
    expireProposals(now: number): number {
      return Number(db.prepare("UPDATE proposals SET status = 'expired', decided_at = ? WHERE status = 'open' AND expires_at < ?").run(now, now).changes)
    },

    listGroups(): Group[] {
      return (db.prepare('SELECT * FROM groups ORDER BY name').all() as Raw[]).map(group)
    },
    getGroup(id: string): Group | null {
      const r = db.prepare('SELECT * FROM groups WHERE id = ?').get(id) as Raw | undefined
      return r ? group(r) : null
    },
    putGroup(g: Group) {
      db.prepare('INSERT OR REPLACE INTO groups (id, name, kind, symbols, refreshed_at, note, scan, top) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        g.id, g.name, g.kind, JSON.stringify(g.symbols), g.refreshedAt, g.note, g.scan ? JSON.stringify(g.scan) : null, g.top ? JSON.stringify(g.top) : null,
      )
    },
    deleteGroup(id: string) {
      db.prepare('DELETE FROM groups WHERE id = ?').run(id)
    },
    /** One day's daily list, kept so backtests and the advisor can see what a bot was looking at. */
    putDailyList(groupId: string, day: string, symbols: string[]) {
      db.prepare('INSERT OR REPLACE INTO daily_lists (group_id, day, symbols) VALUES (?, ?, ?)').run(groupId, day, JSON.stringify(symbols))
    },
    dailyList(groupId: string, day: string): string[] | null {
      const r = db.prepare('SELECT symbols FROM daily_lists WHERE group_id = ? AND day = ?').get(groupId, day) as { symbols: string } | undefined
      return r ? JSON.parse(r.symbols) : null
    },

    addTrade(t: TradeRow) {
      db.prepare('INSERT INTO trades (id, symbol, bot, strategy, style, shares, lim, stop, target, order_ids, opened_at, day, status, exit_note, closed_at, time_exit_sent, account, mode, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        t.id, t.symbol, t.bot, t.strategy, t.style, t.shares, t.limit, t.stop, t.target, JSON.stringify(t.orderIds), t.openedAt, t.day, t.status, t.exitNote, t.closedAt, exitCol(t), t.account, t.mode, JSON.stringify(t.why ?? []),
      )
    },
    /** The trade whose id starts with an order reference's 8 characters; undefined when none or more than one match. */
    tradeByRef(prefix8: string): TradeRow | undefined {
      const rows = db.prepare("SELECT * FROM trades WHERE id LIKE ? || '%' LIMIT 2").all(prefix8.replace(/[%_]/g, '')) as Raw[]
      return rows.length === 1 ? trade(rows[0]) : undefined
    },
    /** Every trade, oldest first, for P&L. */
    allTrades(): TradeRow[] {
      return (db.prepare('SELECT * FROM trades ORDER BY opened_at').all() as Raw[]).map(trade)
    },
    /** Stores an execution once; true when it was new. */
    /** Stores a fill once; a commission report that arrives after the fill was stored fills in its commission. */
    addFill(f: Fill): boolean {
      const r = db.prepare('INSERT OR IGNORE INTO fills (exec_id, trade_id, side, shares, price, at, commission) VALUES (?, ?, ?, ?, ?, ?, ?)').run(f.execId, f.tradeId, f.side, f.shares, f.price, f.at, f.commission)
      if (Number(r.changes) > 0) return true
      if (f.commission != null) db.prepare('UPDATE fills SET commission = ? WHERE exec_id = ? AND commission IS NULL').run(f.commission, f.execId)
      return false
    },
    fillsFor(tradeIds: string[]): Map<string, Fill[]> {
      const out = new Map<string, Fill[]>()
      if (!tradeIds.length) return out
      const rows = db.prepare(`SELECT * FROM fills WHERE trade_id IN (${tradeIds.map(() => '?').join(',')}) ORDER BY at`).all(...tradeIds) as Raw[]
      for (const r of rows) {
        const f: Fill = { execId: String(r.exec_id), tradeId: String(r.trade_id), side: r.side as Fill['side'], shares: Number(r.shares), price: Number(r.price), at: Number(r.at), commission: r.commission == null ? null : Number(r.commission) }
        out.set(f.tradeId, [...(out.get(f.tradeId) ?? []), f])
      }
      return out
    },
    addPnlPoint(account: string, at: number, byBot: Record<string, number>, names: Record<string, string>) {
      db.prepare('INSERT OR REPLACE INTO pnl_points (account, at, by_bot, names) VALUES (?, ?, ?, ?)').run(account, at, JSON.stringify(byBot), JSON.stringify(names))
    },
    pnlPoints(account: string, from: number): PnlPoint[] {
      return (db.prepare('SELECT at, by_bot, names FROM pnl_points WHERE account = ? AND at >= ? ORDER BY at').all(account, from) as Raw[]).map(point)
    },
    /** The newest point before a time, so a chart's lines can start at its left edge. */
    pnlPointBefore(account: string, t: number): PnlPoint | undefined {
      const r = db.prepare('SELECT at, by_bot, names FROM pnl_points WHERE account = ? AND at < ? ORDER BY at DESC LIMIT 1').get(account, t) as Raw | undefined
      return r ? point(r) : undefined
    },
    /** The account of the newest P&L point, else of the newest trade that has one. */
    lastAccount(): string | null {
      const p = db.prepare('SELECT account FROM pnl_points ORDER BY at DESC LIMIT 1').get() as { account: string } | undefined
      if (p) return p.account
      const t = db.prepare("SELECT account FROM trades WHERE account != '' ORDER BY opened_at DESC LIMIT 1").get() as { account: string } | undefined
      return t?.account ?? null
    },
    listTrades(limit = 100): TradeRow[] {
      return (db.prepare('SELECT * FROM trades ORDER BY opened_at DESC LIMIT ?').all(limit) as Raw[]).map(trade)
    },
    /** Working and open trades; of one mode, or of both when none is given. */
    activeTrades(mode?: TradeMode): TradeRow[] {
      const rows = mode
        ? db.prepare("SELECT * FROM trades WHERE status IN ('working', 'open') AND mode = ?").all(mode)
        : db.prepare("SELECT * FROM trades WHERE status IN ('working', 'open')").all()
      return (rows as Raw[]).map(trade)
    },
    /** Trades opened on a day, for the trades-per-day limit. A cancelled trade that never bought anything doesn't count. */
    tradesOn(day: string, mode: TradeMode = 'approval'): number {
      const sql = `SELECT COUNT(*) AS n FROM trades t WHERE day = ? AND mode = ?
        AND NOT (status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.trade_id = t.id AND f.side = 'BUY'))`
      return Number((db.prepare(sql).get(day, mode) as { n: number }).n)
    },
    /** Intraday trades closed the day they opened, since a day (the pattern-day-trader count). */
    dayTradesSince(day: string, mode: TradeMode = 'approval'): number {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM trades WHERE style = 'intraday' AND status = 'closed' AND day >= ? AND mode = ?").get(day, mode) as { n: number }).n)
    },

    /** The day's auto-bot lists, rebuilt from the TWS scanner each morning. */
    saveAutoList(day: string, list: string, symbols: string[]) {
      db.prepare('INSERT OR REPLACE INTO auto_lists (day, list, symbols) VALUES (?, ?, ?)').run(day, list, JSON.stringify(symbols))
    },
    autoListsOn(day: string): Record<string, string[]> {
      const out: Record<string, string[]> = {}
      for (const r of db.prepare('SELECT list, symbols FROM auto_lists WHERE day = ?').all(day) as Raw[]) out[String(r.list)] = JSON.parse(String(r.symbols))
      return out
    },
    putAutoBacktest(r: AutoBacktestRow) {
      db.prepare('INSERT OR REPLACE INTO auto_backtests (bot, at, net, gross, fees, trades, wins, worst_day, fallback_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        r.bot, r.at, r.net, r.gross, r.fees, r.trades, r.wins, r.worstDay, r.fallbackDays,
      )
    },
    autoBacktest(bot: string): AutoBacktestRow | undefined {
      const r = db.prepare('SELECT * FROM auto_backtests WHERE bot = ?').get(bot) as Raw | undefined
      return r && { bot: String(r.bot), at: Number(r.at), net: Number(r.net), gross: Number(r.gross), fees: Number(r.fees), trades: Number(r.trades), wins: Number(r.wins), worstDay: Number(r.worst_day), fallbackDays: Number(r.fallback_days) }
    },
    /** A finished day's 1-minute bars for one symbol, kept so tests don't ask TWS again ([] when it had none). */
    putAutoBars(symbol: string, day: string, bars: Bar[]) {
      db.prepare('INSERT OR REPLACE INTO auto_bars (symbol, day, bars) VALUES (?, ?, ?)').run(symbol, day, JSON.stringify(bars))
    },
    autoBars(symbol: string, day: string): Bar[] | undefined {
      const r = db.prepare('SELECT bars FROM auto_bars WHERE symbol = ? AND day = ?').get(symbol, day) as Raw | undefined
      return r && JSON.parse(String(r.bars))
    },
    pruneAutoBars(beforeDay: string) {
      db.prepare('DELETE FROM auto_bars WHERE day < ?').run(beforeDay)
    },
    /** One run of an auto-bot test; the newest 300 are kept. */
    addAutoTest(r: AutoTestRow, detail: AutoTestDetail) {
      db.prepare('INSERT INTO auto_tests (id, batch, at, row, detail) VALUES (?, ?, ?, ?, ?)').run(r.id, r.batch, r.at, JSON.stringify(r), JSON.stringify(detail))
      db.prepare('DELETE FROM auto_tests WHERE id NOT IN (SELECT id FROM auto_tests ORDER BY at DESC LIMIT 300)').run()
    },
    /** The newest first. */
    listAutoTests(limit = 300): AutoTestRow[] {
      return (db.prepare('SELECT row FROM auto_tests ORDER BY at DESC, rowid LIMIT ?').all(limit) as Raw[]).map((r) => JSON.parse(String(r.row)))
    },
    autoTestDetail(id: string): AutoTestDetail | null {
      const r = db.prepare('SELECT detail FROM auto_tests WHERE id = ?').get(id) as Raw | undefined
      return r ? JSON.parse(String(r.detail)) : null
    },
    deleteAutoTestBatch(batch: string): number {
      return Number(db.prepare('DELETE FROM auto_tests WHERE batch = ?').run(batch).changes)
    },
    updateTrade(id: string, f: Partial<Pick<TradeRow, 'status' | 'exitNote' | 'closedAt' | 'timeExitSent' | 'exitSentAt' | 'shares' | 'orderIds' | 'stop' | 'target'>>) {
      const cur = db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as Raw | undefined
      if (!cur) return
      const t = { ...trade(cur), ...f }
      db.prepare('UPDATE trades SET status = ?, exit_note = ?, closed_at = ?, time_exit_sent = ?, shares = ?, order_ids = ?, stop = ?, target = ? WHERE id = ?').run(t.status, t.exitNote, t.closedAt, exitCol(t), t.shares, JSON.stringify(t.orderIds), t.stop, t.target, id)
    },

    /** Stores a headline once; true when it was new. Headlines older than 14 days are dropped. */
    addNews(n: NewsRow): boolean {
      const r = db.prepare('INSERT OR IGNORE INTO news (id, at, symbol, title, link, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(n.id, n.at, n.symbol, n.title, n.link, n.source, n.fetchedAt)
      return Number(r.changes) > 0
    },
    pruneNews(before: number) {
      db.prepare('DELETE FROM news WHERE at < ?').run(before)
    },
    newsSince(from: number): NewsRow[] {
      return (db.prepare('SELECT * FROM news WHERE at >= ? ORDER BY at DESC').all(from) as Raw[]).map((r) => ({
        id: String(r.id), at: Number(r.at), symbol: r.symbol == null ? null : String(r.symbol), title: String(r.title), link: String(r.link), source: String(r.source), fetchedAt: Number(r.fetched_at),
      }))
    },
    addOutlook(e: OutlookEntry) {
      db.prepare('INSERT INTO outlook_log (at, level, by, score, note) VALUES (?, ?, ?, ?, ?)').run(e.at, e.level, e.by, e.score, e.note)
    },
    /** The newest first. */
    outlookLog(limit = 50): OutlookEntry[] {
      return (db.prepare('SELECT * FROM outlook_log ORDER BY id DESC LIMIT ?').all(limit) as Raw[]).map((r) => ({
        at: Number(r.at), level: r.level as Outlook, by: r.by as OutlookEntry['by'], score: r.score == null ? null : Number(r.score), note: (r.note as string) ?? null,
      }))
    },
    addBacktest(b: BacktestRecord) {
      db.prepare('INSERT INTO backtests (id, at, bot, strategy, period, from_t, to_t, params, overall, symbols) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        b.id, b.at, b.bot, b.strategy, b.period, b.from, b.to, JSON.stringify(b.params), JSON.stringify(b.overall), b.symbols,
      )
      db.prepare('DELETE FROM backtests WHERE id NOT IN (SELECT id FROM backtests ORDER BY at DESC LIMIT 500)').run()
    },
    /** The newest first. */
    listBacktests(limit = 200): BacktestRecord[] {
      return (db.prepare('SELECT * FROM backtests ORDER BY at DESC LIMIT ?').all(limit) as Raw[]).map((r) => ({
        id: String(r.id), at: Number(r.at), bot: String(r.bot), strategy: String(r.strategy), period: String(r.period), from: Number(r.from_t), to: Number(r.to_t),
        params: JSON.parse(String(r.params)), overall: JSON.parse(String(r.overall)), symbols: Number(r.symbols),
      }))
    },
    /** One advisor answer, stored whole as JSON (see server/advisor.ts). */
    putAdvice(id: string, at: number, body: unknown) {
      db.prepare('INSERT OR REPLACE INTO advice (id, at, body) VALUES (?, ?, ?)').run(id, at, JSON.stringify(body))
    },
    /** The newest first. */
    listAdvice<T>(limit = 20): T[] {
      return (db.prepare('SELECT body FROM advice ORDER BY at DESC LIMIT ?').all(limit) as Raw[]).map((r) => JSON.parse(String(r.body)) as T)
    },
    getAdvice<T>(id: string): T | null {
      const r = db.prepare('SELECT body FROM advice WHERE id = ?').get(id) as Raw | undefined
      return r ? (JSON.parse(String(r.body)) as T) : null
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
