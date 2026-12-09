import { randomBytes, randomUUID } from 'node:crypto'
import { strategyById, strategyParams } from '../src/core/strategies.ts'
import { CLOSE_MIN, OPEN_MIN, et, sessionVwap } from '../src/core/indicators.ts'
import { checkOrder, proposalExpiry, sizeShares } from '../src/core/risk.ts'
import { DAILY_SEEDS, INDEX_SOURCES, isAutoList, SECTORS, TOP_SIZES, checkBudget, cleanSymbols, intradayLoad, rankByDollarVolume, resolveUniverse, sectorGroupId, type DailyScan, type Group, type TopSpec, type Universe } from '../src/core/groups.ts'
import { MARKET_SYMBOL, MY_WATCHLIST, START_WATCHLIST, botName, cleanSettings, migrateLegacy, type BotSettings, type Settings } from '../src/core/settings.ts'
import { emptyPnl, summarize, tradeResult, type BotPnl, type TradeResult } from '../src/core/pnl.ts'
import { BRACKET_FILLED } from '../src/core/tradeWhy.ts'
import { WINDOW_LABEL, capUses, inMarket, spentSince, washBlocks, windowEnd, windowKey, windowLoss, windowStart, type CapUse, type LimitTrade } from '../src/core/limits.ts'
import type { LossRule, LossWindow } from '../src/core/settings.ts'
import type { ProposalRow, TradeMode, TradeRow } from './db.ts'
import { OUTLOOK_LABEL, outlookLimits, type NewsGate } from '../src/core/news.ts'

/** A loss rule as it stands now. */
export interface RuleView {
  rule: LossRule
  /** P&L in the rule's window; negative is a loss */
  loss: number
  reached: boolean
  /** When the window ends and the pause lifts */
  lifts: number
  leftOut: number
  unpriced: number
  /** It already sold this window */
  sold: boolean
}
/**
 * The bracket an approved proposal sends: the entry limit a little above the proposal's price so it fills in a moving
 * market, and a trailing stop of the starting risk when the bot trails.
 */
export function bracketRequest(p: { id: string; symbol: string; shares: number; entry: number; stop: number; target: number; style: string }, bs: Pick<BotSettings, 'trailing'> | undefined, entryBufferPct: number): Bracket {
  const limit = Math.round(p.entry * (1 + entryBufferPct / 100) * 100) / 100
  const trail = bs?.trailing ? Math.round((p.entry - p.stop) * 100) / 100 : undefined
  return { symbol: p.symbol, shares: p.shares, limit, stop: p.stop, target: p.target, swing: p.style === 'swing', ref: `mt:${p.id.slice(0, 8)}`, ...(trail ? { trail } : {}) }
}
/**
 * Per loss rule, for its current window: whether it sold, was logged, and was reached (`reached` latches until the
 * window ends; `sig` is the rule as it was then, so editing the rule lifts it).
 */
type RuleState = Record<string, { key: string; sold: boolean; logged: boolean; cancelled: boolean; reached?: boolean; sig?: string }>
const ruleSig = (r: LossRule) => JSON.stringify({ ...r, on: true })
import type { Bar, Strategy, Timeframe } from '../src/core/types.ts'
import type { Db } from './db.ts'
import type { Bracket, Ib, IbExecution, IbOrder } from './ib.ts'
import { downloadIndexGroups } from './indexes.ts'
import { portfolioRows, type PortfolioRow } from '../src/core/portfolio.ts'
import { completed, mergeBars, withDividends, yahooBars, yahooDividends, type Dividend } from './yahoo.ts'

/**
 * The bots' runtime: scans the watchlist, turns signals into proposals, sends an approved proposal as a bracket order
 * after the guard passes it, keeps trades in step with TWS, and closes intraday trades at 3:55 pm ET. It never sends
 * an entry on its own: every entry is a proposal you approve.
 */

export interface MarketClock {
  open: boolean
  /** ET minute of day */
  min: number
  day: string
  label: string
}
export function marketClock(now = Date.now()): MarketClock {
  const e = et(now)
  const open = e.dow >= 1 && e.dow <= 5 && e.min >= OPEN_MIN && e.min < CLOSE_MIN
  const hh = Math.floor(e.min / 60)
  const label = `${((hh + 11) % 12) + 1}:${String(e.min % 60).padStart(2, '0')} ${hh < 12 ? 'am' : 'pm'} ET`
  return { open, min: e.min, day: e.day, label }
}
/** The scan slot a minute of the ET day falls in, counted from the 9:30 open in steps of `every` minutes. */
export const scanSlot = (min: number, every: number) => Math.floor((min - OPEN_MIN) / every)
/** A slot's key as the tick records it once scanned: the day, the interval and the slot. */
const slotKey = (day: string, every: number, slot: number) => `${day}:${every}:${slot}`
/**
 * When the scanner next runs, epoch ms: 15 seconds into the next slot (this one when it hasn't run yet, `done` being
 * the last scanned slot's key), or into the next weekday's open when no slot is left today. Holidays aren't known.
 */
export function nextScanAt(now: number, every: number, done: string): number {
  const c = marketClock(now)
  const at = (days: number, min: number) => now - (now % 60_000) + (days * 1440 + min - c.min) * 60_000 + 15_000
  if (c.open) {
    const slot = scanSlot(c.min, every)
    if (slotKey(c.day, every, slot) !== done) return at(0, OPEN_MIN + slot * every)
    const next = OPEN_MIN + (slot + 1) * every
    if (next < CLOSE_MIN) return at(0, next)
  }
  const dow = et(now).dow
  let days = dow >= 1 && dow <= 5 && c.min < OPEN_MIN ? 0 : 1
  while ((dow + days) % 7 === 0 || (dow + days) % 7 === 6) days++
  return at(days, OPEN_MIN)
}
const TIME_EXIT_MIN = 15 * 60 + 55
/** Swing trades whose exit rule fired, or that reached their holding limit, are sold from 3:50 pm ET. */
const SWING_EXIT_MIN = 15 * 60 + 50
/** Swing bots are read near the close, so their daily bar is nearly final. */
const SWING_FROM_MIN = 15 * 60 + 30
/** Daily groups are rebuilt from the TWS scanner at these ET minutes: once the opening gaps are known, then mid-morning. */
const DAILY_AT = [9 * 60 + 35, 10 * 60 + 30]
/**
 * The daily-lists slot to build now (`day:slot`), or null. A slot is built once; one that comes due while TWS is off
 * waits for the connection (a restart before TWS reconnects would otherwise use it up and leave the day without lists).
 */
export function dailyListsDue(clock: { open: boolean; min: number; day: string }, done: string, connected: boolean): string | null {
  const due = DAILY_AT.filter((m) => clock.min >= m).length
  const key = `${clock.day}:${due}`
  return clock.open && due && connected && done !== key ? key : null
}
/** Swing shortlists are built from 6:00 am ET until the 3:30 pm check, once per trading day. */
const SHORTLIST_FROM_MIN = 6 * 60
/** Index lists older than this are downloaded again. */
const INDEX_MAX_AGE_MS = 30 * 864e5

/** Per trading day, the symbols each swing bot with a big group reads near the close, closest to a setup first. */
export interface Shortlist {
  day: string
  /** `key`: the universe the entry was built from; an entry whose bot now watches something else is ignored. */
  byBot: Record<string, { from: number; key: string; symbols: string[] }>
}
/** A bot's shortlist is skipped for the day when more than this share of its symbols couldn't be read. */
const SHORTLIST_MAX_FAILED = 0.1
/** Minimum wait between shortlist attempts, so a rate-limited Yahoo isn't asked again every tick. */
const SHORTLIST_RETRY_MS = 15 * 60_000
/** A scan slower than this (the next one is due 5 minutes after it started) is logged once a day. */
const SCAN_SLOW_MS = 4 * 60_000
/** How long a new entry may go unlisted in TWS (held for a confirmation, say) before the trade is given up. */
const ENTRY_GRACE_MS = 10 * 60_000
/** A trade marked cancelled this recently is reopened if its entry turns out to have filled. */
const REOPEN_WITHIN_MS = 3 * 864e5
/** An open trade with no shares held while its own stop or target still works this long was sold by hand in TWS. */
const ORPHAN_MS = 15_000
/** The exit note of a trade sold by hand in TWS; its unreferenced sell fills are recorded against it. */
export const SOLD_IN_TWS = 'Sold in TWS (outside the app)'
/**
 * How long an open trade may hold shares with no stop or target working before it is flagged (TWS cancels open orders
 * when a stock is halted or delisted), and how long a trade's shares may be gone with no sale before it is closed as such.
 */
const UNPROTECTED_MS = 60_000
/** The exit note of a trade whose shares left the account with no sale: a merger, a delisting, another corporate action. */
export const LEFT_WITHOUT_SALE = 'Shares left the account with no sale recorded (a merger or other corporate action?)'
/** How long after a trade's shares left a stock that appears without a buy is taken as its likely successor. */
const SUCCESSOR_WITHIN_MS = 7 * 864e5
const isWorking = (status: string) => !/Filled|Cancel|Inactive/i.test(status)
const fail = (status: number, message: string) => Object.assign(new Error(message), { status })
const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

/**
 * Adds the groups every database needs (My watchlist, the daily lists, the index lists) without touching ones that
 * exist, and moves a watchlist saved before groups existed into My watchlist. Returns the settings to start from.
 */
function seedGroups(db: Db): unknown {
  const have = new Set(db.listGroups().map((g) => g.id))
  const put = (g: Group) => have.has(g.id) || db.putGroup(g)
  const { raw, watchlist } = migrateLegacy(db.getSetting('settings'))
  put({ id: MY_WATCHLIST, name: 'My watchlist', kind: 'custom', symbols: watchlist ?? [...START_WATCHLIST], refreshedAt: null, note: null, scan: null })
  if (watchlist) db.putSetting('settings', cleanSettings(raw))
  DAILY_SEEDS.forEach(put)
  const placeholder = (id: string, name: string): Group => ({ id, name, kind: 'index', symbols: [], refreshedAt: null, note: 'Not downloaded yet', scan: null })
  for (const src of INDEX_SOURCES) {
    put(placeholder(src.id, src.name))
    if (src.id === 'sp500') for (const s of SECTORS) put(placeholder(sectorGroupId(s), `${src.name} · ${s}`))
  }
  return raw
}

/** `pace`: milliseconds between Yahoo requests while building shortlists (tests pass 0). */
export function createEngine(
  db: Db,
  ib: Ib,
  opts: {
    fetchBars?: (symbol: string, tf: Timeframe, f?: typeof fetch, range?: string) => Promise<Bar[]>
    fetchDividends?: typeof yahooDividends
    pace?: number
    /** The outlook dial and bad news (server/news.ts); without it they have no effect */
    gate?: () => NewsGate
  } = {},
) {
  const knownGroups = () => new Set(db.listGroups().map((g) => g.id))
  const stored = seedGroups(db)
  let settings: Settings = cleanSettings(stored, knownGroups())
  // Settings from before bot instances are saved once in the new shape, so the starter bots are added only once.
  if (stored && (stored as { version?: number }).version !== 2) db.putSetting('settings', settings)
  const status = { lastScan: 0, scanning: false, lastError: null as string | null, sources: {} as Record<string, string> }
  const cache = new Map<string, { at: number; bars: Bar[]; source: string }>()

  const getSettings = () => settings
  const groupMap = () => new Map(db.listGroups().map((g) => [g.id, g]))
  /** The bots whose strategy is known, in settings order, each with its strategy as `bot`. */
  const instances = (s: Settings): { id: string; bs: BotSettings; bot: Strategy }[] =>
    Object.entries(s.bots).flatMap(([id, bs]) => {
      const bot = strategyById(bs.strategy)
      return bot ? [{ id, bs, bot }] : []
    })
  // ---- Spending caps and wash-sale blocks
  const usd = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
  const date = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })
  /**
   * The account's trades of one pool with their results and TWS prices, for caps, rules and wash-sale blocks. Approval
   * trades by default: approval limits, loss rules and wash-sale blocks never count auto-bot trades.
   */
  function limitTrades(account = pnlAccount(), mode: TradeMode = 'approval'): LimitTrade[] {
    const trades = db.allTrades().filter((t) => t.mode === mode && (!account || t.account === account || t.account === ''))
    const fills = db.fillsFor(trades.map((t) => t.id))
    const price = (sym: string) => ib.state.positions.find((p) => p.symbol === sym)?.marketPrice ?? null
    return trades.map((t) => {
      const f = fills.get(t.id) ?? []
      return { id: t.id, symbol: t.symbol, bot: t.bot, status: t.status, shares: t.shares, limit: t.limit, openedAt: t.openedAt, closedAt: t.closedAt, result: tradeResult(f), marketPrice: price(t.symbol), fills: f }
    })
  }
  /** Stocks no bot may buy now because of the wash-sale rule; empty while the option is off. */
  function blockedSymbols(now = Date.now(), trades?: LimitTrade[]): Map<string, { until: number; soldAt: number }> {
    return settings.avoidWashSales ? washBlocks(trades ?? limitTrades(), now) : new Map()
  }
  const WINDOWS: LossWindow[] = ['day', 'week', 'month']
  const CAP_WORD: Record<LossWindow, string> = { day: 'daily', week: 'weekly', month: 'monthly' }
  /**
   * The room a bot has under the all-bots and its own caps, and why an entry costing `cost` can't be sent. `room` is the
   * smallest number of dollars left under any money cap (Infinity with none set).
   */
  function capCheck(botId: string, cost: number, now: number, trades: LimitTrade[]): { room: number; blocks: string[] } {
    const blocks: string[] = []
    let room = Infinity
    const name = settings.bots[botId]?.name ?? botId
    const mine = trades.filter((t) => t.bot === botId)
    const caps = settings.bots[botId]?.caps
    const money = (who: string, w: LossWindow, cap: number | null, list: LimitTrade[]) => {
      if (cap == null) return
      const left = cap - spentSince(list, windowStart(w, now))
      room = Math.min(room, left)
      if (cost > left + 0.01) blocks.push(`${who} would spend ${usd(cost)} ${WINDOW_LABEL[w]}; its ${CAP_WORD[w]} cap is ${usd(cap)} (${usd(Math.max(0, left))} left).`)
    }
    const l = settings.limits
    money('All bots', 'day', l.newPerDay, trades)
    money('All bots', 'week', l.newPerWeek, trades)
    money('All bots', 'month', l.newPerMonth, trades)
    if (caps) {
      for (const w of WINDOWS) money(name, w, caps[w === 'day' ? 'perDay' : w === 'week' ? 'perWeek' : 'perMonth'], mine)
      if (caps.budget != null) {
        const held = inMarket(mine)
        room = Math.min(room, caps.budget - held)
        if (held + cost > caps.budget + 0.01) blocks.push(`${name}'s budget is ${usd(caps.budget)}; ${usd(held)} is in the market and this needs ${usd(cost)}.`)
      }
      const open = mine.filter((t) => t.status === 'working' || t.status === 'open').length
      if (caps.maxOpen != null && open >= caps.maxOpen) blocks.push(`${name} already has ${open} open trades (cap ${caps.maxOpen}).`)
      // A cancelled trade that never bought anything doesn't count, as for the all-bots trades-per-day limit.
      const today = mine.filter((t) => t.openedAt >= windowStart('day', now) && !(t.status === 'cancelled' && !t.result.bought)).length
      if (caps.maxTradesDay != null && today >= caps.maxTradesDay) blocks.push(`${name} already made ${today} trades today (cap ${caps.maxTradesDay}).`)
    }
    return { room, blocks }
  }
  const washReason = (symbol: string, b: { until: number; soldAt: number }) => `Buying ${symbol} now would be a wash sale: it was sold at a loss on ${date(b.soldAt)}; buys resume ${date(b.until)}.`
  // ---- Loss rules
  const inScope = (r: LossRule, t: { bot: string; symbol: string }) => r.scope === 'all' || (r.scope === 'bot' ? t.bot === r.target : t.symbol === r.target)
  const scopeName = (r: LossRule) => (r.scope === 'all' ? 'All bots' : r.scope === 'bot' ? (settings.bots[r.target]?.name ?? r.target) : r.target)
  const ruleReason = (v: RuleView) => `Loss limit reached: ${scopeName(v.rule)} lost ${usd(-v.loss)} ${WINDOW_LABEL[v.rule.window]} (limit ${usd(v.rule.maxLoss)}). New trades resume ${date(v.lifts)}.`
  /** The stock's last daily close before `from` (the price a trade held over the window start is counted from). */
  async function closeBefore(symbol: string, from: number): Promise<number | null> {
    try {
      const b = (await bars(symbol, '1d', 6 * 3600_000)).bars
      for (let i = b.length - 1; i >= 0; i--) if (b[i].t < from) return b[i].c
    } catch {
      /* unknown: the trade is left out and the rule says so */
    }
    return null
  }
  let lastRules: RuleView[] = []
  /** Each rule's loss in its window now. */
  async function ruleViews(now: number, rules: LossRule[] = settings.lossRules, trades: LimitTrade[] = limitTrades()): Promise<RuleView[]> {
    const state = db.getSetting<RuleState>('ruleState') ?? {}
    const out: RuleView[] = []
    for (const rule of rules) {
      const from = windowStart(rule.window, now)
      const mine = trades.filter((t) => inScope(rule, t))
      const refs = new Map<string, number | null>()
      if (rule.count === 'window')
        for (const t of mine) {
          const live = t.status === 'open' || (t.result.exitedAt ?? t.closedAt ?? 0) >= from
          if (live && t.result.enteredAt != null && t.result.enteredAt < from && !refs.has(t.symbol)) refs.set(t.symbol, await closeBefore(t.symbol, from))
        }
      const w = windowLoss(mine, from, rule.count, (s) => refs.get(s) ?? null)
      const st = state[rule.id]?.key === windowKey(rule.window, now) ? state[rule.id] : undefined
      // Once reached, a rule stays reached for the rest of its window, even if prices recover.
      const latched = !!st?.reached && st.sig === ruleSig(rule)
      out.push({ rule, loss: w.pnl, reached: rule.on && (w.pnl <= -rule.maxLoss || latched), lifts: windowEnd(rule.window, now), leftOut: w.leftOut, unpriced: w.unpriced, sold: !!st?.sold })
    }
    return out
  }
  const accountOk = (t: TradeRow, account = pnlAccount()) => !account || t.account === account || t.account === ''
  const activeIn = (r: LossRule) => db.activeTrades('approval').filter((t) => accountOk(t) && inScope(r, t))
  /** A trade's order reference: `mt:` and its id's first 8 characters, with `auto:` between for auto-bot trades. */
  const refOf = (t: Pick<TradeRow, 'id' | 'mode'>) => `mt:${t.mode === 'auto' ? 'auto:' : ''}${t.id.slice(0, 8)}`
  const cancelAll = (ids: number[]) => {
    for (const id of ids) {
      try {
        ib.cancel(id)
      } catch {
        /* already done */
      }
    }
  }
  /**
   * What each trade would sell now: the shares it bought and still holds (its order size before fills are recorded),
   * never more than the account holds, less any market sell already working for the symbol (an exit sent earlier).
   * Shares bought outside the app stay.
   */
  function sharesToSell(trades: TradeRow[]): Map<string, number> {
    const fills = db.fillsFor(trades.map((t) => t.id))
    const left = new Map(ib.state.positions.filter((p) => p.shares > 0).map((p) => [p.symbol, p.shares]))
    for (const o of ib.state.orders)
      if (o.action === 'SELL' && o.type === 'MKT' && !/Filled|Cancel|Inactive/i.test(o.status)) left.set(o.symbol, (left.get(o.symbol) ?? 0) - Math.max(0, o.qty - o.filled))
    const out = new Map<string, number>()
    for (const t of trades) {
      const r = tradeResult(fills.get(t.id) ?? [])
      const own = r.bought ? r.bought - r.sold : t.shares
      const n = Math.min(left.get(t.symbol) ?? 0, own)
      if (n <= 0) continue
      left.set(t.symbol, (left.get(t.symbol) ?? 0) - n)
      out.set(t.id, n)
    }
    return out
  }
  /**
   * Sells what each trade holds at market under its own order reference (so the fills are recorded), cancelling that
   * trade's orders just before. `who` names the caller in the log; with `note` each sold trade is marked as exited, so
   * no other exit sells it again. Flatten (`cancelIdle`) also cancels the orders of trades with nothing to sell.
   */
  async function sellTrades(trades: TradeRow[], o: { who: string; note?: string; cancelIdle?: boolean; now?: number }): Promise<string[]> {
    const plan = sharesToSell(trades)
    const sold: string[] = []
    for (const t of trades) {
      const n = plan.get(t.id)
      if (!n) {
        if (o.cancelIdle) cancelAll(t.orderIds)
        continue
      }
      cancelAll(t.orderIds)
      try {
        await ib.sellMarket(t.symbol, n, `${refOf(t)}:close`)
        sold.push(`${n} ${t.symbol}`)
        if (o.note) db.updateTrade(t.id, { timeExitSent: true, exitSentAt: o.now ?? Date.now(), exitNote: o.note })
      } catch (e) {
        log('error', `${o.who}: selling ${t.symbol} failed (${(e as Error).message}). Its stop and target are cancelled: sell it by hand${o.who === 'Flatten' ? '' : ' or press Flatten'}.`)
      }
    }
    return sold
  }
  /**
   * Every tick: a reached rule is logged once, cancels the unfilled entries in its scope once, and with "also sell"
   * sells the trades it covers once per window, during regular hours only. Its pause on new trades lifts with the window.
   */
  let checkingRules = false
  /** Entries whose buy order a reached rule already cancelled (the stop and target stay, in case it filled meanwhile). */
  const entryCancelled = new Set<string>()
  async function checkRules(now = Date.now()): Promise<RuleView[]> {
    // One check at a time: an overlapping tick could otherwise sell the same trades again.
    if (checkingRules) return lastRules
    checkingRules = true
    try {
      return await checkRulesNow(now)
    } finally {
      checkingRules = false
    }
  }
  async function checkRulesNow(now: number): Promise<RuleView[]> {
    const views = await ruleViews(now)
    lastRules = views
    const state = db.getSetting<RuleState>('ruleState') ?? {}
    const connected = ib.state.status === 'connected'
    const open = marketClock(now).open
    let changed = false
    const due: RuleView[] = []
    for (const v of views) {
      // Turning a rule off lifts its pause.
      if (!v.rule.on && state[v.rule.id]?.reached) {
        state[v.rule.id].reached = false
        changed = true
      }
      if (!v.reached) continue
      const key = windowKey(v.rule.window, now)
      const st = state[v.rule.id]?.key === key ? state[v.rule.id] : { key, sold: false, logged: false, cancelled: false }
      state[v.rule.id] = st
      if (!st.reached || st.sig !== ruleSig(v.rule)) Object.assign(st, { reached: true, sig: ruleSig(v.rule) })
      changed = true
      if (!st.logged) {
        st.logged = true
        log('warn', ruleReason(v))
      }
      // Every check while reached: cancel the buy order of entries in scope, once each. Their stop and target stay.
      if (connected) {
        const working = activeIn(v.rule).filter((t) => t.status === 'working' && t.orderIds.length && !entryCancelled.has(t.id))
        for (const t of working) {
          entryCancelled.add(t.id)
          cancelAll([t.orderIds[0]])
        }
        if (working.length) log('order', `Loss limit: cancelled the unfilled entries in ${working.map((t) => t.symbol).join(', ')}`)
      }
      if (v.rule.sell && connected && open && !st.sold) due.push(v)
    }
    if (due.length) {
      // Every rule due to sell, together: each trade is sold once even when several rules cover it.
      const trades = [...new Map(due.flatMap((v) => activeIn(v.rule)).filter((t) => t.status === 'open' && !t.timeExitSent).map((t) => [t.id, t])).values()]
      // Nothing to sell yet (positions not loaded, say): the window isn't used up; try again next check.
      if (sharesToSell(trades).size) {
        // Saved before sending: a restart or a failed send never sells twice in a window.
        for (const v of due) state[v.rule.id].sold = true
        db.putSetting('ruleState', state)
        const names = due.map((v) => `"${scopeName(v.rule)} ${WINDOW_LABEL[v.rule.window]}"`).join(', ')
        const sold = await sellTrades(trades, { who: 'Loss limit', note: `Loss limit ${names} reached: sold at market`, now })
        log('order', `Loss limit ${names} reached: sold ${sold.join(', ') || 'nothing'} at market`)
      }
    }
    if (changed) db.putSetting('ruleState', state)
    return views
  }
  /**
   * Saves settings from the page. A rule with "also sell" that is added, changed or turned on while already reached
   * would sell at the next tick: it needs `confirmSell`, so the owner sees what would be sold first.
   */
  async function updateSettings(next: unknown, o: { confirmSell?: boolean } = {}) {
    // The auto settings change only through PUT /api/auto and the auto live switch, which check them.
    next = { ...(next && typeof next === 'object' ? next : {}), auto: settings.auto }
    if (!o.confirmSell) {
      const raw = next && typeof next === 'object' ? (next as Record<string, unknown>) : {}
      const clean = cleanSettings({ ...raw, version: 2, bots: raw.bots ?? settings.bots }, knownGroups())
      const before = new Map(settings.lossRules.map((r) => [r.id, JSON.stringify(r)]))
      const touched = clean.lossRules.filter((r) => r.on && r.sell && before.get(r.id) !== JSON.stringify(r))
      if (touched.length) {
        const views = await ruleViews(Date.now(), touched)
        const openIn = (vs: RuleView[]) => [...new Set(vs.flatMap((v) => activeIn(v.rule).filter((t) => t.status === 'open').map((t) => t.symbol)))]
        const symbols = openIn(views.filter((v) => v.reached))
        if (symbols.length) throw fail(409, `This rule is already reached: it would sell ${symbols.join(', ')} now. Save again to confirm.`)
        // A loss that can't be worked out now (no prices yet, TWS off, a starting price missing) may already be over.
        const unsure = views.filter((v) => v.unpriced || v.leftOut)
        const maybe = openIn(unsure)
        if (maybe.length) {
          const u = unsure.reduce((a, v) => a + v.unpriced, 0)
          const l = unsure.reduce((a, v) => a + v.leftOut, 0)
          const why = [...(u ? [`${u} open trade${u === 1 ? '' : 's'} not priced yet`] : []), ...(l ? [`${l} trade${l === 1 ? '' : 's'} left out`] : [])].join(', ')
          throw fail(409, `This rule's loss can't be checked now (${why}): if it is already reached, it would sell ${maybe.join(', ')} at the next check. Save again to confirm.`)
        }
      }
    }
    return saveSettings(next)
  }

  /** How much of every cap is used, and which stocks the wash-sale rule blocks, for the Dashboard. */
  function limitsView(now = Date.now()): { all: CapUse[]; bots: Record<string, CapUse[]>; rules: RuleView[]; wash: { symbol: string; until: number }[] } {
    const trades = limitTrades()
    const bots: Record<string, CapUse[]> = {}
    for (const [id, bs] of Object.entries(settings.bots)) {
      const mine = trades.filter((t) => t.bot === id)
      const uses = capUses(mine, bs.caps, now)
      if (bs.caps.budget != null) uses.unshift({ label: 'in the market', used: Math.round(inMarket(mine) * 100) / 100, cap: bs.caps.budget, lifts: null })
      if (uses.length) bots[id] = uses
    }
    const wash = [...blockedSymbols(now, trades)].map(([symbol, b]) => ({ symbol, until: b.until })).sort((a, b) => a.symbol.localeCompare(b.symbol))
    const l = settings.limits
    return { all: capUses(trades, { perDay: l.newPerDay, perWeek: l.newPerWeek, perMonth: l.newPerMonth }, now), bots, rules: lastRules, wash }
  }

  const intradayUniverses = (s: Settings): Universe[] => instances(s).filter(({ bs, bot }) => bot.style === 'intraday' && bs.enabled).map(({ bs }) => bs)
  /**
   * Saves settings. Refused when the intraday bots would scan more than the budget; the kill switch and the live lock
   * pass `check: false`, because they must never fail.
   */
  function saveSettings(next: unknown, { check = true } = {}) {
    const raw = next && typeof next === 'object' ? (next as Record<string, unknown>) : {}
    // A save that doesn't send bots (the scanner switch, say) keeps them.
    // Likewise the auto settings: a save without them keeps them.
    const clean = cleanSettings({ ...raw, version: 2, bots: raw.bots ?? settings.bots, auto: raw.auto ?? settings.auto }, knownGroups())
    if (check) refuseOverBudget(intradayUniverses(clean), groupMap(), clean.scanLimits.intraday)
    const gone = Object.keys(settings.bots).filter((id) => !(id in clean.bots))
    for (const t of db.activeTrades())
      if (gone.includes(t.bot)) throw fail(409, `${settings.bots[t.bot].name} has an open trade in ${t.symbol}. Delete it once that trade closes.`)
    for (const id of gone) db.rejectOpenProposals(id, 'Bot deleted')
    settings = clean
    db.putSetting('settings', settings)
    return settings
  }
  /**
   * Throws when a change leaves the intraday bots over the budget. A load already over it (an index refresh grew a
   * group) doesn't block changes that keep or lower it, so the scanner switch and risk limits always save.
   */
  function refuseOverBudget(universes: Universe[], groups: ReadonlyMap<string, Group>, limit: number) {
    const over = checkBudget(universes, groups, limit)
    if (over && intradayLoad(universes, groups) > intradayLoad(intradayUniverses(settings), groupMap())) throw fail(400, over)
  }
  const log = (level: 'info' | 'warn' | 'error' | 'order', msg: string) => db.log(level, msg)

  /** ET day of each symbol and timeframe's last full TWS read; later reads that day ask only for the newest bars. */
  const fullRead = new Map<string, string>()
  /**
   * Bars from TWS when connected, else Yahoo; cached briefly so one scan reads each symbol once. After the first TWS
   * read of the day only the last hour (5-minute) or week (daily) is asked for and merged in, so each request is small.
   */
  async function bars(symbol: string, tf: Timeframe, maxAgeMs = 50_000, o: { dividends?: boolean } = {}): Promise<{ bars: Bar[]; source: string }> {
    // Bars with dividends merged in are cached apart, so an income bot never gets bars read without them.
    const withDivs = !!o.dividends && tf === '1d'
    const key = `${symbol}:${tf}${withDivs ? ':div' : ''}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < maxAgeMs) return hit
    let out: { bars: Bar[]; source: string } | null = null
    if (ib.state.status === 'connected') {
      try {
        const day = et(Date.now()).day
        if (hit?.source === 'IBKR' && fullRead.get(key) === day) {
          const tail = await ib.bars(symbol, tf, tf === '5m' ? '3600 S' : '5 D')
          // The newest bars must overlap the cached ones; after a pause longer than the tail, bars in between would be missing.
          if (tail.length && hit.bars.length && tail[0].t <= hit.bars[hit.bars.length - 1].t) out = { bars: mergeBars(hit.bars, tail), source: 'IBKR' }
        }
        if (!out) {
          out = { bars: await ib.bars(symbol, tf), source: 'IBKR' }
          fullRead.set(key, day)
        }
      } catch (e) {
        log('warn', `IBKR bars for ${symbol} failed (${(e as Error).message}); using Yahoo`)
      }
    }
    out ??= { bars: await (opts.fetchBars ?? yahooBars)(symbol, tf), source: 'Yahoo (unofficial, may lag)' }
    if (withDivs && out.source === 'IBKR') out = { ...out, bars: withDividends(out.bars, await dividends(symbol)) }
    cache.set(key, { at: Date.now(), ...out })
    status.sources[symbol] = out.source
    return out
  }

  /**
   * Bars for a backtest over `days`: what the scanner reads when that covers it (10 days of 5-minute bars, a year of
   * daily bars), else Yahoo's longer history (60 days of 5-minute bars; 5 or 10 years of daily bars, for warm-up).
   */
  async function historyBars(symbol: string, tf: Timeframe, days: number, o: { dividends?: boolean } = {}): Promise<{ bars: Bar[]; source: string }> {
    if (tf === '5m' ? days <= 10 : days <= 365) return bars(symbol, tf, 10 * 60_000, o)
    // Longer swing periods read 3 to 5 extra years, so a 200-day average is ready on the period's first day.
    const range = tf === '5m' ? '60d' : days <= 730 ? '5y' : '10y'
    const b = await (opts.fetchBars ?? yahooBars)(symbol, tf, fetch, range)
    return { bars: b, source: 'Yahoo (unofficial, may lag)' }
  }

  const divCache = new Map<string, { day: string; divs: Dividend[] }>()
  const divFailLogged = new Set<string>()
  /** A symbol's dividends from Yahoo, read once a day. A failure is logged once a day and thrown, so the symbol is skipped. */
  async function dividends(symbol: string): Promise<Dividend[]> {
    const day = et(Date.now()).day
    const hit = divCache.get(symbol)
    if (hit?.day === day) return hit.divs
    try {
      const divs = await (opts.fetchDividends ?? yahooDividends)(symbol)
      divCache.set(symbol, { day, divs })
      return divs
    } catch (e) {
      const msg = `Dividends for ${symbol} couldn't be read (${(e as Error).message}); income bots skip it`
      if (!divFailLogged.has(`${day}:${symbol}`)) {
        divFailLogged.add(`${day}:${symbol}`)
        log('warn', msg)
      }
      throw new Error(msg)
    }
  }

  /** Whether QQQ closed above its session VWAP on the bar starting at each time. */
  async function marketGauge(): Promise<Map<number, boolean>> {
    const { bars: q } = await bars(MARKET_SYMBOL, '5m')
    const vw = sessionVwap(q)
    return new Map(q.map((b, i) => [b.t, b.c > vw[i]]))
  }

  let cutLogged = ''
  let slowLogged = ''
  /**
   * The symbols intraday bots may scan: all of them while within the budget. Over it (a daily list grew, say), the
   * first ones by name, logged once a day, so TWS's pacing limit is never broken.
   */
  function intradayAllowed(day: string, blocked: ReadonlyMap<string, unknown> = new Map()): Set<string> {
    const groups = groupMap()
    // Blocked stocks are left out before the limit is applied, so the room goes to stocks that can be bought.
    const all = [...new Set(intradayUniverses(settings).flatMap((u) => resolveUniverse(u, groups)))].filter((x) => !blocked.has(x)).sort()
    const limit = settings.scanLimits.intraday
    if (all.length > limit && cutLogged !== day) {
      cutLogged = day
      log('warn', `Intraday scan cut to ${limit} of ${all.length} symbols`)
    }
    return new Set(all.slice(0, limit))
  }

  const shortlist = (): Shortlist | null => db.getSetting<Shortlist>('shortlist') ?? null
  /** Today's shortlist entry for a bot, if it was built from the universe the bot watches now. */
  function currentEntry(botId: string, uni: string[], day: string) {
    const sl = shortlist()
    const e = sl?.day === day ? sl.byBot[botId] : undefined
    return e && e.key === uni.join(',') ? e : undefined
  }
  /** Whether some enabled swing bot watches more than the swing limit and has no current entry today. */
  function needsShortlist(day: string) {
    const groups = groupMap()
    return instances(settings).some(({ id, bs, bot: b }) => {
      if (b.style !== 'swing' || !bs?.enabled) return false
      const uni = resolveUniverse(bs, groups)
      return uni.length > settings.scanLimits.swing && !currentEntry(id, uni, day)
    })
  }
  const noShortlistLogged = new Set<string>()
  let swingCutLogged = ''
  /**
   * What each swing bot reads near the close: today's shortlist when it has one, else its whole universe. All swing
   * bots together read at most SWING_CAP symbols, best-ranked first.
   */
  function swingCandidates(day: string, blocked: ReadonlyMap<string, unknown> = new Map()): Map<string, string[]> {
    const groups = groupMap()
    const SWING_CAP = settings.scanLimits.swing
    const per = new Map<string, string[]>()
    for (const { id, bs, bot } of instances(settings)) {
      if (bot.style !== 'swing' || !bs?.enabled) continue
      const all = resolveUniverse(bs, groups)
      const listed = all.length > SWING_CAP ? currentEntry(id, all, day) : undefined
      const uni = all.filter((x) => !blocked.has(x))
      if (listed) per.set(id, listed.symbols.filter((x) => !blocked.has(x)))
      else {
        if (uni.length > SWING_CAP && !noShortlistLogged.has(`${day}:${id}`)) {
          noShortlistLogged.add(`${day}:${id}`)
          log('warn', `No current shortlist for ${bs.name} (not built yet today, or its groups changed); scanning the first ${SWING_CAP} of ${uni.length} by name`)
        }
        per.set(id, uni.slice(0, SWING_CAP))
      }
    }
    const best = new Map<string, number>()
    for (const list of per.values()) list.forEach((x, i) => best.set(x, Math.min(best.get(x) ?? Infinity, i)))
    if (best.size > SWING_CAP && swingCutLogged !== day) {
      swingCutLogged = day
      log('warn', `Swing scan cut to ${SWING_CAP} of ${best.size} symbols`)
    }
    const keep = new Set([...best].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, SWING_CAP).map(([x]) => x))
    for (const [id, list] of per) per.set(id, list.filter((x) => keep.has(x)))
    return per
  }

  // Daily bars from Yahoo, read once per symbol per day and shared by the swing shortlist and the most-traded groups.
  // Failed reads aren't kept, so a later attempt reads them again.
  const dayReads = new Map<string, Bar[]>()
  let readsDay = ''
  let reads = 0
  async function dayRead(symbol: string, day: string): Promise<Bar[] | null> {
    if (readsDay !== day) {
      dayReads.clear()
      readsDay = day
    }
    const hit = dayReads.get(symbol)
    if (hit) return hit
    const pace = opts.pace ?? 1500
    if (reads++ && pace) await new Promise((r) => setTimeout(r, pace))
    const b = await (opts.fetchBars ?? yahooBars)(symbol, '1d').catch(() => null)
    if (b) dayReads.set(symbol, b)
    return b
  }

  let topBuilding = false
  let topTried = 0
  const needsTop = (day: string) => db.listGroups().some((g) => g.kind === 'top' && (!g.refreshedAt || et(g.refreshedAt).day !== day))
  /** Rebuilds each most-traded group from its index's members; a group keeps its last list when too many reads fail. */
  async function rebuildTop(now = Date.now()) {
    if (topBuilding) return
    topBuilding = true
    topTried = now
    try {
      const day = marketClock(now).day
      const groups = groupMap()
      const blocked = blockedSymbols(now)
      for (const g of groups.values()) {
        if (g.kind !== 'top' || !g.top) continue
        const index = groups.get(g.top.index)
        const members = index?.symbols ?? []
        const bars = new Map<string, Bar[] | null>()
        let failed = 0
        for (const s of members) {
          const b = await dayRead(s, day)
          if (!b) failed++
          bars.set(s, b)
        }
        if (!members.length || failed > members.length * 0.2) {
          const reason = members.length ? `${failed} of ${members.length} stocks could not be read from Yahoo` : `the ${index?.name ?? g.top.index} list isn't downloaded yet`
          const since = g.refreshedAt ? `showing the list from ${et(g.refreshedAt).day}` : 'no list yet'
          db.putGroup({ ...g, note: `Rebuild failed ${day}: ${reason}; ${since}` })
          log('warn', `${g.name}: ${reason}; kept the previous list`)
          continue
        }
        db.putGroup({ ...g, symbols: rankByDollarVolume(bars, g.top.n, blocked), refreshedAt: now, note: null })
      }
    } finally {
      topBuilding = false
    }
  }

  let building = false
  let shortlistTried = 0
  /**
   * Stage 1 for swing bots watching more than SWING_CAP symbols: reads each symbol's completed daily bars from Yahoo
   * (paced, so the free endpoint isn't hammered and TWS's limit is left to the intraday bots) and keeps the symbols
   * within reach of a setup, closest first.
   */
  async function buildShortlist(now = Date.now()) {
    if (building) return
    building = true
    shortlistTried = now
    try {
      const groups = groupMap()
      const fetchBars = opts.fetchBars ?? yahooBars
      const pace = opts.pace ?? 1500
      const read = new Map<string, Bar[] | null>()
      const day = marketClock(now).day
      const SWING_CAP = settings.scanLimits.swing
      const prev = shortlist()
      // Entries from earlier today stay unless rebuilt, so one bot's failed read doesn't drop another's list.
      const byBot: Shortlist['byBot'] = prev?.day === day ? { ...prev.byBot } : {}
      for (const { id, bs, bot } of instances(settings)) {
        if (bot.style !== 'swing' || !bs?.enabled) continue
        const uni = resolveUniverse(bs, groups)
        if (uni.length <= SWING_CAP) continue
        const key = uni.join(',')
        if (byBot[id]?.key === key) continue
        delete byBot[id]
        const p = strategyParams(bot, bs.params)
        const scored: [string, number][] = []
        let failed = 0
        const blocked = blockedSymbols(now)
        for (const symbol of uni) {
          // Only stocks that can be bought are ranked, so every candidate is one the bot may trade.
          if (blocked.has(symbol)) continue
          const b = await dayRead(symbol, day)
          if (!b) failed++
          if (!b || b.length < 31) continue
          const score = bot.nearSetup ? bot.nearSetup(b, b.length - 1, p) : 0
          if (score != null) scored.push([symbol, score])
        }
        if (failed > uni.length * SHORTLIST_MAX_FAILED) {
          log('warn', `Swing shortlist for ${bs.name}: ${failed} of ${uni.length} symbols could not be read from Yahoo; trying again later`)
          continue
        }
        if (failed) log('warn', `Swing shortlist for ${bs.name}: ${failed} of ${uni.length} symbols could not be read from Yahoo and were skipped`)
        scored.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        byBot[id] = { from: uni.length, key, symbols: scored.map(([x]) => x) }
      }
      db.putSetting('shortlist', { day, byBot } satisfies Shortlist)
      const n = Object.values(byBot).map((v) => `${v.symbols.length} of ${v.from}`)
      if (n.length) log('info', `Swing shortlist ready: ${n.join(', ')}`)
    } finally {
      building = false
    }
  }

  // ---------------------------------------------------------------- groups the owner edits
  const groupName = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : null)
  function createGroup(b: { name?: unknown; symbols?: unknown; kind?: unknown; index?: unknown; n?: unknown }): Group {
    if (b.kind === 'top') {
      const src = INDEX_SOURCES.find((s) => s.id === b.index)
      if (!src || !TOP_SIZES.includes(b.n as TopSpec['n'])) throw fail(400, 'Pick the S&P 500, 400 or 600 and 25, 50 or 100 stocks.')
      const id = `t-${src.id}-${b.n}`
      if (db.getGroup(id)) throw fail(409, 'That group already exists.')
      const top = { index: src.id as TopSpec['index'], n: b.n as TopSpec['n'] }
      const g: Group = { id, name: `${b.n} most traded of ${src.name}`, kind: 'top', symbols: [], refreshedAt: null, note: 'Not built yet: it is built each weekday from 6:00 am ET, or press Rebuild now on the Groups tab.', scan: null, top }
      db.putGroup(g)
      return g
    }
    const g: Group = { id: `c-${randomBytes(4).toString('hex')}`, name: groupName(b.name) ?? 'New group', kind: 'custom', symbols: cleanSymbols(b.symbols), refreshedAt: null, note: null, scan: null }
    db.putGroup(g)
    return g
  }
  /** Custom groups change name and symbols, daily lists name and filters, index lists only their name. */
  function updateGroup(id: string, b: { name?: unknown; symbols?: unknown; scan?: unknown }): Group {
    const g = db.getGroup(id)
    if (!g) throw fail(404, 'No such group')
    const next: Group = { ...g, name: groupName(b.name) ?? g.name }
    if (b.symbols !== undefined) {
      if (g.kind !== 'custom') throw fail(400, `${g.name} can't be edited: it's ${g.kind === 'index' ? 'an index list' : 'rebuilt from the TWS scanner every morning'}. Make your own group from it instead.`)
      next.symbols = cleanSymbols(b.symbols)
    }
    if (b.scan !== undefined) {
      if (g.kind !== 'daily' || !g.scan) throw fail(400, 'Only daily lists have scanner filters.')
      const sc = (b.scan ?? {}) as Partial<DailyScan>
      next.scan = {
        scanCode: g.scan.scanCode,
        abovePrice: clamp(sc.abovePrice, 0, 10_000, g.scan.abovePrice),
        belowPrice: clamp(sc.belowPrice, 0, 100_000, g.scan.belowPrice),
        aboveVolume: Math.round(clamp(sc.aboveVolume, 0, 1e9, g.scan.aboveVolume)),
        rows: Math.round(clamp(sc.rows, 5, 50, g.scan.rows)),
      }
    }
    const groups = groupMap()
    groups.set(id, next)
    refuseOverBudget(intradayUniverses(settings), groups, settings.scanLimits.intraday)
    db.putGroup(next)
    return next
  }
  function deleteGroup(id: string) {
    const g = db.getGroup(id)
    if (!g) throw fail(404, 'No such group')
    if (g.kind !== 'custom' && g.kind !== 'top') throw fail(400, 'Only your own groups can be deleted.')
    const users = instances(settings).filter(({ bs }) => bs.groups.includes(id)).map(({ bs }) => bs.name)
    if (users.length) throw fail(409, `${users.join(', ')} ${users.length === 1 ? 'watches' : 'watch'} ${g.name}. Take it off ${users.length === 1 ? 'that bot' : 'those bots'} first.`)
    db.deleteGroup(id)
  }
  /** Downloads the index lists again; a list that fails keeps its last version and says why. */
  async function refreshIndexes(now = Date.now()) {
    const r = await downloadIndexGroups(groupMap(), fetch, now)
    for (const g of r.groups) db.putGroup(g)
    for (const e of r.errors) log('warn', `Index list refresh failed: ${e}`)
    return r
  }
  async function refreshGroup(id: string) {
    const g = db.getGroup(id)
    if (!g) throw fail(404, 'No such group')
    if (g.kind === 'index') await refreshIndexes()
    else if (g.kind === 'daily') await rebuildDaily()
    else if (g.kind === 'top') {
      // Hundreds of paced Yahoo reads take many minutes: answer now and build in the background.
      if (!topBuilding) {
        const members = (g.top && db.getGroup(g.top.index)?.symbols.length) || 0
        const min = Math.max(1, Math.round((members * ((opts.pace ?? 1500) + 300)) / 60_000))
        db.putGroup({ ...g, note: `Rebuilding now: reading ${members} stocks from Yahoo takes about ${min} minute${min === 1 ? '' : 's'}. Reload this tab to see it.` })
        void rebuildTop().catch((e) => log('error', `Most-traded rebuild failed: ${(e as Error).message}`))
      }
    } else throw fail(400, 'Your own groups change only when you edit them.')
    return db.getGroup(id)
  }

  /** One pass over every enabled bot and symbol. `force` reads swing bots outside the last half hour too. */
  async function scan(force = false): Promise<number> {
    if (status.scanning) return 0
    status.scanning = true
    const now = Date.now()
    const clock = marketClock(now)
    let made = 0
    const seen = new Set<string>()
    try {
      const busy = new Set([...db.activeTrades().map((t) => t.symbol), ...ib.state.positions.map((p) => p.symbol)])
      const gauge = await marketGauge().catch(() => new Map<number, boolean>())
      const trades = limitTrades()
      const blocked = blockedSymbols(now, trades)
      const intraday = intradayAllowed(clock.day, blocked)
      const swing = swingCandidates(clock.day, blocked)
      const reached = (await ruleViews(now, settings.lossRules, trades)).filter((v) => v.reached)
      const g = opts.gate?.()
      const level = g?.outlook ?? 'neutral'
      const once = (key: string, msg: string) => {
        if (allBlockedLogged.has(`${clock.day}:${key}`)) return
        allBlockedLogged.add(`${clock.day}:${key}`)
        log('warn', msg)
      }
      if (level === 'riskoff') {
        once('riskoff', 'The outlook is Risk-off: no new proposals. Open trades keep their stops and targets.')
        status.lastScan = now
        return 0
      }
      for (const { id, bs, bot } of instances(settings)) {
        if (!bs?.enabled) continue
        if (level === 'cautious' && bs.profile === 'aggressive') {
          once(`cautious:${id}`, `${bs.name} is paused: it is styled Aggressive and the outlook is Cautious.`)
          continue
        }
        if (reached.some((v) => v.rule.scope === 'all' || (v.rule.scope === 'bot' && v.rule.target === id))) continue
        if (bot.style === 'intraday' && !clock.open && !force) continue
        if (bot.style === 'swing' && !force && !(clock.open && clock.min >= SWING_FROM_MIN)) continue
        const p = strategyParams(bot, bs.params)
        const caps = capCheck(id, 0, now, trades)
        // Count caps (open trades, trades today) stop the bot for now, said once a day; money caps shrink each proposal below.
        if (caps.blocks.length) {
          const k = `${clock.day}:${id}:${caps.blocks.join(' ')}`
          if (!allBlockedLogged.has(k)) {
            allBlockedLogged.add(k)
            log('warn', `${bs.name} is paused: ${caps.blocks.join(' ')}`)
          }
          continue
        }
        const watched = resolveUniverse(bs, groupMap())
        if (watched.length && watched.every((x) => blocked.has(x))) {
          if (!allBlockedLogged.has(`${clock.day}:${id}`)) {
            allBlockedLogged.add(`${clock.day}:${id}`)
            log('warn', `${bs.name}: every stock it watches is blocked by the wash-sale rule`)
          }
          continue
        }
        const symbols = bot.style === 'swing' ? (swing.get(id) ?? []) : watched.filter((x) => intraday.has(x))
        for (const symbol of symbols) {
          if (busy.has(symbol) || reached.some((v) => v.rule.scope === 'symbol' && v.rule.target === symbol)) continue
          const bad = g?.bad.get(symbol)
          if (bad) {
            once(`bad:${symbol}`, `${symbol} is skipped today: bad news, "${bad.title}" (score ${bad.score}).`)
            continue
          }
          seen.add(symbol)
          try {
            const got = await bars(symbol, bot.timeframe, undefined, { dividends: bot.needsDividends })
            const list = completed(got.bars, bot.timeframe, now)
            const i = list.length - 1
            if (i < 30) continue
            // An intraday signal must come from the bar that just closed, today.
            if (bot.style === 'intraday' && (et(list[i].t).day !== clock.day || now - list[i].t > 12 * 60_000)) continue
            const sig = bot.evaluate(list, i, p, { marketOk: gauge.get(list[i].t) })
            if (!sig || db.hasProposal(id, symbol, list[i].t)) continue
            const sized = sizeShares(sig.entry, sig.stop, outlookLimits(level, { ...settings.limits, riskPerTrade: settings.limits.riskPerTrade * bs.riskMult }, settings.news))
            // Made smaller to fit the room left under the spending caps, at the price the entry would be sent at.
            const shares = Math.min(sized, Math.floor(caps.room / (sig.entry * (1 + settings.entryBufferPct / 100))))
            if (shares < 1) {
              if (!noRoomLogged.has(`${clock.day}:${id}`)) {
                noRoomLogged.add(`${clock.day}:${id}`)
                log('warn', `${bs.name}: no room left under its caps today`)
              }
              continue
            }
            db.addProposal({ id: randomUUID(), createdAt: now, expiresAt: proposalExpiry(bot.style, now, settings.limits.proposalTtlMin), symbol, bot: id, strategy: bot.id, style: bot.style, barT: list[i].t, entry: sig.entry, stop: sig.stop, target: sig.target, shares, why: sig.why, source: got.source, status: 'open', note: null, decidedAt: null })
            log('info', `${bs.name}: ${symbol} at $${sig.entry.toFixed(2)}, stop $${sig.stop.toFixed(2)}, target $${sig.target.toFixed(2)}, ${shares} shares`)
            made++
          } catch (e) {
            status.lastError = `${symbol}: ${(e as Error).message}`
          }
        }
      }
      status.lastScan = now
      const took = Date.now() - now
      if (took > SCAN_SLOW_MS && slowLogged !== clock.day) {
        slowLogged = clock.day
        log('warn', `A scan took ${(took / 60_000).toFixed(1)} min for ${seen.size} symbols; lower the scan limits in Settings if this keeps happening.`)
      }
      if (made === 0 && status.lastError) log('warn', `Scan finished with errors: ${status.lastError}`)
      else status.lastError = null
    } finally {
      status.scanning = false
    }
    return made
  }

  /**
   * Money in the market for the approval limits: every position except those held only by auto-bot trades, plus working
   * buys that aren't auto-bot orders. Positions bought outside the app still count.
   */
  function exposure() {
    const active = db.activeTrades()
    const approvalSyms = new Set(active.filter((t) => t.mode === 'approval').map((t) => t.symbol))
    const autoOnly = new Set(active.filter((t) => t.mode === 'auto' && !approvalSyms.has(t.symbol)).map((t) => t.symbol))
    const pos = ib.state.positions.filter((p) => !autoOnly.has(p.symbol)).reduce((a, p) => a + Math.abs(p.marketValue ?? p.shares * p.avgCost), 0)
    const working = ib.state.orders
      .filter((o) => o.action === 'BUY' && !o.parentId && !/Filled|Cancel/i.test(o.status) && !String(o.ref ?? '').startsWith('mt:auto:'))
      .reduce((a, o) => a + (o.qty - o.filled) * (o.limit ?? 0), 0)
    return pos + working
  }
  /** One pool's P&L today: trades closed today at their realized result, open ones at the TWS market price. */
  function poolDayPnl(mode: TradeMode, now = Date.now()): number {
    return Math.round(windowLoss(limitTrades(pnlAccount(), mode), windowStart('day', now), 'whole', () => null).pnl * 100) / 100
  }

  const allBlockedLogged = new Set<string>()
  const noRoomLogged = new Set<string>()
  let approving: Promise<unknown> = Promise.resolve()
  /** One approval at a time, so two proposals for one symbol can't both pass the one-trade-per-symbol guard. */
  function approve(id: string): Promise<{ ok: boolean; blocks: string[]; warnings: string[] }> {
    const run = approving.then(() => approveNow(id))
    approving = run.catch(() => undefined)
    return run
  }

  async function approveNow(id: string): Promise<{ ok: boolean; blocks: string[]; warnings: string[] }> {
    const p = db.getProposal(id)
    if (!p) return { ok: false, blocks: ['No such proposal'], warnings: [] }
    if (p.status !== 'open') return { ok: false, blocks: [`This proposal is ${p.status}.`], warnings: [] }
    if (ib.state.status !== 'connected') return { ok: false, blocks: ['Not connected to TWS. Start TWS (paper) and press Connect.'], warnings: [] }
    if (p.kind === 'sell') return approveSell(p)
    const now = Date.now()
    const clock = marketClock(now)
    const lastPrice = await ib.price(p.symbol).catch(() => null)
    const fiveDaysAgo = new Date(now - 7 * 864e5).toISOString().slice(0, 10)
    const openSymbols = [...new Set([...ib.state.positions.map((x) => x.symbol), ...ib.state.orders.filter((o) => !/Filled|Cancel/i.test(o.status)).map((o) => o.symbol), ...db.activeTrades().map((t) => t.symbol)])]
    const g = checkOrder(
      {
        symbol: p.symbol,
        entry: p.entry,
        stop: p.stop,
        shares: p.shares,
        style: p.style,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        now,
        lastPrice,
        paper: ib.state.paper,
        liveUnlocked: settings.liveUnlocked,
        halted: settings.halted,
        dayPnl: poolDayPnl('approval', now),
        exposure: exposure(),
        tradesToday: db.tradesOn(clock.day),
        openSymbols,
        netLiq: ib.state.netLiq,
        dayTrades5d: db.dayTradesSince(fiveDaysAgo),
      },
      settings.limits,
    )
    if (!clock.open) g.blocks.push('The market is closed; orders are sent during regular hours only.')
    const trades = limitTrades()
    const cost = p.shares * Math.round(p.entry * (1 + settings.entryBufferPct / 100) * 100) / 100
    g.blocks.push(...capCheck(p.bot, cost, now, trades).blocks)
    const wash = blockedSymbols(now, trades).get(p.symbol)
    if (wash) g.blocks.push(washReason(p.symbol, wash))
    for (const v of await ruleViews(now, settings.lossRules, trades)) if (v.reached && inScope(v.rule, p)) g.blocks.push(ruleReason(v))
    g.blocks.push(...newsBlocks(p))
    if (g.blocks.length) {
      log('warn', `Blocked ${p.symbol} (${p.bot}): ${g.blocks.join(' ')}`)
      return { ok: false, blocks: g.blocks, warnings: g.warnings }
    }
    const req = bracketRequest(p, settings.bots[p.bot], settings.entryBufferPct)
    const limit = req.limit
    try {
      const orderIds = await ib.placeBracket(req)
      db.addTrade({ id: p.id, symbol: p.symbol, bot: p.bot, strategy: p.strategy, style: p.style, shares: p.shares, limit, stop: p.stop, target: p.target, orderIds, openedAt: now, day: clock.day, status: 'working', exitNote: null, closedAt: null, timeExitSent: false, account: ib.state.account ?? '', mode: 'approval', why: p.why })
      db.decideProposal(id, 'approved', `Bracket sent: buy ${p.shares} at ≤ $${limit.toFixed(2)}`)
      log('order', `${ib.state.paper ? 'PAPER' : 'LIVE'} buy ${p.shares} ${p.symbol} limit $${limit.toFixed(2)}, stop $${p.stop.toFixed(2)}, target $${p.target.toFixed(2)} (orders ${orderIds.join(', ')})`)
      return { ok: true, blocks: [], warnings: g.warnings }
    } catch (e) {
      db.decideProposal(id, 'failed', (e as Error).message)
      log('error', `Order for ${p.symbol} failed: ${(e as Error).message}`)
      return { ok: false, blocks: [(e as Error).message], warnings: g.warnings }
    }
  }

  /** What the outlook dial and bad news say about approving a proposal. */
  function newsBlocks(p: { bot: string; symbol: string; entry: number; stop: number; shares: number }): string[] {
    const n = opts.gate?.()
    if (!n) return []
    const out: string[] = []
    const bs = settings.bots[p.bot]
    if (n.outlook === 'riskoff') out.push('The outlook is Risk-off: no new trades. Change it on the News tab to approve.')
    if (n.outlook === 'cautious') {
      if (bs?.profile === 'aggressive') out.push(`The outlook is Cautious and ${bs.name} is styled Aggressive.`)
      const allowed = sizeShares(p.entry, p.stop, outlookLimits('cautious', { ...settings.limits, riskPerTrade: settings.limits.riskPerTrade * (bs?.riskMult ?? 1) }, settings.news))
      if (p.shares > allowed) out.push(`The outlook is ${OUTLOOK_LABEL.cautious}: ${p.shares} shares is over the ${allowed} allowed now. Reject this one and wait for a new proposal.`)
    }
    const bad = n.bad.get(p.symbol)
    if (bad) out.push(`Bad news for ${p.symbol}: "${bad.title}" (${bad.source}, score ${bad.score}).`)
    return out
  }

  /** The stocks the news should cover: held and working ones first, then what the enabled bots scan. */
  function watchedSymbols(): { held: string[]; scanned: string[] } {
    const day = marketClock().day
    const held = [...new Set([...db.activeTrades().map((t) => t.symbol), ...ib.state.positions.map((x) => x.symbol)])]
    const scanned = [...new Set([...intradayAllowed(day), ...[...swingCandidates(day).values()].flat()])]
    return { held, scanned }
  }

  function reject(id: string) {
    const p = db.getProposal(id)
    if (p?.status === 'open') db.decideProposal(id, 'rejected', null)
  }
  /** Skip all: skips these proposals if still open (the ones on the page, not any that arrived since). */
  function rejectMany(ids: string[]): number {
    let n = 0
    for (const id of ids) {
      if (db.getProposal(id)?.status !== 'open') continue
      db.decideProposal(id, 'rejected', 'Skipped with Skip all')
      n++
    }
    return n
  }

  const inactiveWarned = new Set<string>()
  /** Trade id → when it was first seen open with no shares held and its own orders still working. */
  const orphanSince = new Map<string, number>()
  /** Trades warned about once: no shares listed and no sale on record. */
  const noSaleWarned = new Set<string>()
  /** Today's executions as last read from TWS, and when; the sold-outside-the-app check reads them. */
  let execsSeen: { at: number; list: IbExecution[] } | null = null
  let execsReading = false
  function readExecs() {
    if (execsReading || ib.state.status !== 'connected') return
    execsReading = true
    const at = Date.now()
    ib.executions()
      .then((list) => void (execsSeen = { at, list }))
      .catch(() => {})
      .finally(() => (execsReading = false))
  }
  /**
   * Trades follow TWS: a position means open; no position and no orders left means closed or cancelled.
   * A new entry is not given up just because TWS hasn't listed its orders yet: TWS can hold an order (an order
   * confirmation, a precaution) and send it later. And a trade marked cancelled is reopened when its entry fills after all.
   * Returns how many trades it closed.
   */
  function syncTrades(now = Date.now()): number {
    // Until TWS has sent positions and orders, "no position" means "not sent yet": closing trades on it would be wrong.
    if (ib.state.status !== 'connected' || ib.state.synced === false) return 0
    let closed = 0
    const heldNow = noteAppeared(now)
    reopenFilled(now)
    for (const t of db.activeTrades()) {
      // The auto engine follows its own entries (filled, partly filled or cancelled after 30 s).
      if (t.mode === 'auto' && t.status === 'working') continue
      const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
      const mine = ib.state.orders.filter((o) => t.orderIds.includes(o.orderId))
      const live = mine.some((o) => !/Filled|Cancel|Inactive/i.test(o.status))
      checkProtected(t, !!held, now)
      if (held) {
        goneSince.delete(t.id)
        noSaleWarned.delete(t.id)
      }
      // Sold by hand in TWS: the shares are gone but the stop and target still work, and would sell shares that aren't
      // there. A short wait first, since a filled stop or target can show before its partner's cancel does.
      if (t.status === 'open' && !held && live && !t.timeExitSent && t.exitNote !== SOLD_IN_TWS) {
        const since = orphanSince.get(t.id) ?? now
        orphanSince.set(t.id, since)
        if (now - since < ORPHAN_MS) continue
        // Shares leave by a sale, so a sale must be on record. TWS's position list alone has been wrong (3 Dec: a
        // library bug, then held stocks missing for a while), and cancelling on it left held shares unprotected.
        if (!execsSeen || execsSeen.at < since) {
          readExecs()
          continue
        }
        if (!execsSeen.list.some((x) => x.symbol === t.symbol && x.side === 'SELL' && x.at >= t.openedAt)) {
          if (!noSaleWarned.has(t.id)) {
            noSaleWarned.add(t.id)
            log('warn', `${t.symbol}: TWS lists no shares, but has no sale of ${t.symbol} on record, so the trade's stop and target are left working. If you sold it on an earlier day, cancel them in TWS.`)
          }
          continue
        }
        orphanSince.delete(t.id)
        const working = mine.filter((o) => !/Filled|Cancel|Inactive/i.test(o.status)).map((o) => o.orderId)
        cancelAll(working)
        db.updateTrade(t.id, { exitNote: SOLD_IN_TWS })
        log('warn', `${t.symbol}: TWS shows no shares but the trade's stop and target were still working, so it was sold outside the app. They were cancelled; the trade closes once TWS confirms, and the sell is recorded against it.`)
        continue
      }
      if (held || !live) orphanSince.delete(t.id)
      if (t.status === 'working' && !held && !live) {
        const entry = mine.find((o) => o.orderId === t.orderIds[0])
        if (entry && /Inactive/i.test(entry.status)) {
          if (!inactiveWarned.has(t.id)) {
            inactiveWarned.add(t.id)
            log('warn', `TWS lists the ${t.symbol} order as Inactive, so it is not working yet. Check TWS: an order confirmation or a setting may be holding it.`)
          }
          continue
        }
        // Not listed yet: wait, unless TWS said it was cancelled.
        if (!(entry && /Cancel/i.test(entry.status)) && now - t.openedAt < ENTRY_GRACE_MS) continue
      }
      // A filled swing exit closes its trade even when more shares of the symbol are held (bought outside the app).
      const exited = t.timeExitSent && ib.state.orders.some((o) => o.ref === `${refOf(t)}:exit` && o.action === 'SELL' && /^Filled/i.test(o.status))
      if (exited) {
        db.updateTrade(t.id, { status: 'closed', closedAt: Date.now() })
        closed++
        log('order', `${t.symbol} swing exit filled; trade closed`)
      } else if (held && t.status === 'working') {
        db.updateTrade(t.id, { status: 'open' })
        log('order', `${t.symbol} entry filled`)
      } else if (!held && !live) {
        const status = t.status === 'open' ? 'closed' : 'cancelled'
        let note = t.exitNote ?? (status === 'closed' ? BRACKET_FILLED : 'Entry never filled')
        // Gone with nothing sold: a merger or a delisting took the shares. A short wait first, for a fill on its way.
        if (status === 'closed' && t.exitNote == null && !soldAny(t, mine)) {
          const since = goneSince.get(t.id) ?? now
          goneSince.set(t.id, since)
          if (now - since < UNPROTECTED_MS) continue
          goneSince.delete(t.id)
          note = LEFT_WITHOUT_SALE
          const w = corpWatch()
          w.gone.push({ id: t.id, symbol: t.symbol, at: now })
          db.putSetting(CORP_WATCH, w)
          log('warn', `${t.symbol}: the trade's shares left the account with no sale recorded, so it is closed with its P&L unknown. A merger or delisting does this; the cash or the new stock arrives from IB.`)
        }
        db.updateTrade(t.id, { status, closedAt: Date.now(), exitNote: note })
        if (status === 'closed') closed++
        log('order', `${t.symbol} trade ${status}`)
      }
    }
    linkSuccessors(heldNow, now)
    syncOwnGuard()
    return closed
  }

  // ---- Halts, delistings and mergers: TWS cancels open orders on a halted stock, and a merger swaps the shares.
  /** Trade id → when it was first seen holding shares with no stop or target working. */
  const unprotectedSince = new Map<string, number>()
  /** Trade id → when its shares were first seen gone with no sale. */
  const goneSince = new Map<string, number>()
  /** The symbols held at the last sync; null until the first one after a start. */
  let prevHeld: Set<string> | null = null
  const CORP_WATCH = 'corporateWatch'
  type CorpWatch = { gone: { id: string; symbol: string; at: number }[]; appeared: { symbol: string; at: number }[] }
  const corpWatch = (): CorpWatch => db.getSetting<CorpWatch>(CORP_WATCH) ?? { gone: [], appeared: [] }

  /** Whether a trade sold anything: a sell of its own filled in TWS, or a sell fill recorded against it. */
  function soldAny(t: TradeRow, mine: IbOrder[]) {
    const ref = refOf(t)
    if (mine.some((o) => o.action === 'SELL' && (/Filled/i.test(o.status) || o.filled > 0))) return true
    if (ib.state.orders.some((o) => o.action === 'SELL' && (o.ref ?? '').startsWith(ref) && (/Filled/i.test(o.status) || o.filled > 0))) return true
    return (db.fillsFor([t.id]).get(t.id) ?? []).some((f) => f.side === 'SELL')
  }

  /** An open trade holding shares with no sell of its own working is flagged after a minute, with one warning. */
  function checkProtected(t: TradeRow, held: boolean, now: number) {
    const ref = refOf(t)
    const watch = t.status === 'open' && held && !t.timeExitSent && t.exitNote !== SOLD_IN_TWS && t.orderIds.length > 1
    const guarded = ib.state.orders.some((o) => o.symbol === t.symbol && o.action === 'SELL' && isWorking(o.status) && (t.orderIds.includes(o.orderId) || (o.ref ?? '').startsWith(ref)))
    if (!watch || guarded) {
      unprotectedSince.delete(t.id)
      return
    }
    const since = unprotectedSince.get(t.id)
    if (since == null) unprotectedSince.set(t.id, now)
    else if (now - since >= UNPROTECTED_MS && since > 0) {
      unprotectedSince.set(t.id, -1) // flagged and warned
      log('warn', `${t.symbol}: the trade holds shares but has no stop or target working any more. TWS cancels open orders when a stock is halted or delisted, or a corporate action is pending. Protect it again from the Portfolio when it trades.`)
    }
  }

  /** Open trades flagged as holding shares with no stop or target working. */
  function unprotected() {
    return db
      .activeTrades()
      .filter((t) => unprotectedSince.get(t.id) === -1)
      .map((t) => ({ id: t.id, symbol: t.symbol, label: nameOf(t.bot, t.mode), shares: t.shares, stop: t.stop, target: t.target }))
  }

  /** Symbols held now; ones that weren't at the last sync are noted as appeared, for linking a merger's new stock. */
  function noteAppeared(now: number): Set<string> {
    const heldNow = new Set(ib.state.positions.filter((p) => p.shares > 0).map((p) => p.symbol))
    if (prevHeld) {
      const fresh = [...heldNow].filter((x) => !prevHeld!.has(x))
      if (fresh.length) {
        const w = corpWatch()
        w.appeared.push(...fresh.map((symbol) => ({ symbol, at: now })))
        db.putSetting(CORP_WATCH, w)
      }
    }
    prevHeld = heldNow
    return heldNow
  }

  /**
   * A trade whose shares left with no sale, and a stock that appeared without a buy within a week of it (or a day
   * before): most likely the merger's new stock. The trade's note names it; the stock itself shows as yours.
   */
  function linkSuccessors(heldNow: Set<string>, now: number) {
    const w = corpWatch()
    if (!w.gone.length && !w.appeared.length) return
    const active = new Set(db.activeTrades().map((t) => t.symbol))
    const bought = (symbol: string) => ib.state.orders.some((o) => o.symbol === symbol && o.action === 'BUY' && (o.filled > 0 || /Filled/i.test(o.status)))
    let changed = false
    for (const g of [...w.gone]) {
      const found = [...new Set(w.appeared.filter((a) => a.symbol !== g.symbol && a.at >= g.at - 864e5 && a.at <= g.at + SUCCESSOR_WITHIN_MS && heldNow.has(a.symbol) && !active.has(a.symbol) && !bought(a.symbol)).map((a) => a.symbol))]
      if (!found.length) continue
      const names = found.join(' or ')
      db.updateTrade(g.id, { exitNote: `${LEFT_WITHOUT_SALE} Likely became ${names}.` })
      log('info', `${g.symbol} likely became ${names} (a merger?): its shares left with no sale and ${found.join(', ')} appeared without a buy. It shows as yours in the Portfolio.`)
      w.gone = w.gone.filter((x) => x !== g)
      changed = true
    }
    const n = w.gone.length + w.appeared.length
    w.gone = w.gone.filter((g) => now - g.at <= SUCCESSOR_WITHIN_MS)
    w.appeared = w.appeared.filter((a) => now - a.at <= SUCCESSOR_WITHIN_MS + 864e5)
    if (changed || w.gone.length + w.appeared.length !== n) db.putSetting(CORP_WATCH, w)
  }

  /** A trade marked cancelled in the last 3 days whose shares are held and whose own orders are still working, or whose entry fill was recorded. */
  function reopenFilled(now: number) {
    const active = new Set(db.activeTrades().map((t) => t.symbol))
    // Auto trades are settled by the auto engine, which reads the entry's final fill.
    const recent = db.allTrades().filter((t) => t.status === 'cancelled' && t.mode !== 'auto' && (t.closedAt ?? 0) > now - REOPEN_WITHIN_MS && !active.has(t.symbol))
    if (!recent.length) return
    const fills = db.fillsFor(recent.map((t) => t.id))
    for (const t of recent) {
      if (!ib.state.positions.some((p) => p.symbol === t.symbol && p.shares > 0)) continue
      const live = ib.state.orders.some((o) => t.orderIds.includes(o.orderId) && !/Filled|Cancel|Inactive/i.test(o.status))
      const bought = (fills.get(t.id) ?? []).some((f) => f.side === 'BUY')
      if (!live && !bought) continue
      db.updateTrade(t.id, { status: 'open', closedAt: null, exitNote: null })
      active.add(t.symbol)
      log('order', `${t.symbol} entry filled after the trade was marked cancelled; trade reopened`)
    }
  }

  // ---- Fills and P&L
  const APP_REF = /^mt:(?:auto:)?([0-9a-f-]{8})(:exit|:close)?$/
  let fillsWarnedAt = 0
  /** Stores today's executions of the app's orders (matched to trades by order reference); returns how many were new. */
  async function recordFills(): Promise<number> {
    if (ib.state.status !== 'connected') return 0
    let execs
    let readAt = 0
    try {
      readAt = Date.now()
      execs = await ib.executions()
    } catch (e) {
      if (Date.now() - fillsWarnedAt > 3600_000) {
        fillsWarnedAt = Date.now()
        log('warn', `Fills couldn't be read from TWS (${(e as Error).message}); trying again`)
      }
      return 0
    }
    execsSeen = { at: readAt, list: execs }
    let added = 0
    for (const x of execs) {
      const m = APP_REF.exec(x.orderRef)
      const t = m && db.tradeByRef(m[1])
      if (!t) continue
      if (db.addFill({ execId: x.execId, tradeId: t.id, side: x.side, shares: x.shares, price: x.price, at: x.at, commission: x.commission })) added++
    }
    added += recordHandSells(execs)
    return added
  }

  /**
   * Sells made by hand in TWS carry no app reference. For a trade the sync found sold that way, unreferenced sells of
   * its symbol made after it opened are recorded against it, oldest first, up to the shares it still had.
   */
  function recordHandSells(execs: IbExecution[]): number {
    const trades = db.allTrades().filter((t) => t.exitNote === SOLD_IN_TWS && t.openedAt > Date.now() - REOPEN_WITHIN_MS)
    if (!trades.length) return 0
    const fills = db.fillsFor(trades.map((t) => t.id))
    // Anything the app sent (its trades' orders, sells of your own shares) carries an mt: reference.
    const loose = execs.filter((x) => x.side === 'SELL' && !x.orderRef.startsWith('mt:')).sort((a, b) => a.at - b.at)
    let added = 0
    for (const t of trades) {
      const r = tradeResult(fills.get(t.id) ?? [])
      let left = (r.bought || t.shares) - r.sold
      for (const x of loose) {
        if (left <= 0) break
        if (x.symbol !== t.symbol || x.at < t.openedAt || x.shares > left) continue
        if (db.addFill({ execId: x.execId, tradeId: t.id, side: 'SELL', shares: x.shares, price: x.price, at: x.at, commission: x.commission })) {
          added++
          left -= x.shares
        }
      }
    }
    return added
  }

  /** The account whose results are shown: the connected one, else the last one seen. */
  const pnlAccount = () => (ib.state.status === 'connected' && ib.state.account ? ib.state.account : db.lastAccount())
  /**
   * Each bot's P&L in one account. Trades from before accounts were recorded count for every account. A bot no longer
   * in settings keeps the name it had in the newest saved P&L point.
   */
  function pnl(account = pnlAccount(), mode: TradeMode = 'approval'): { account: string | null; byBot: Record<string, BotPnl & { name: string }>; total: BotPnl; trades: Record<string, TradeResult> } {
    const trades = db.allTrades().filter((t) => t.mode === mode && (!account || t.account === account || t.account === ''))
    const fills = db.fillsFor(trades.map((t) => t.id))
    const results = new Map(trades.map((t) => [t.id, tradeResult(fills.get(t.id) ?? [])]))
    const price = (sym: string) => ib.state.positions.find((p) => p.symbol === sym)?.marketPrice ?? null
    const sums = summarize(trades.map((t) => ({ bot: t.bot, status: t.status, result: results.get(t.id)!, marketPrice: price(t.symbol) })))
    const old = account ? db.pnlPointBefore(account, Infinity)?.names : undefined
    const strategyOf = new Map(trades.map((t) => [t.bot, t.strategy]))
    const nameOf = (id: string) => settings.bots[id]?.name ?? old?.[id] ?? (strategyOf.has(id) ? 'Deleted bot' : botName(settings, id))
    const byBot = Object.fromEntries(Object.entries(sums).map(([id, b]) => [id, { ...b, name: nameOf(id) }]))
    const total = emptyPnl()
    for (const b of Object.values(sums)) for (const k of Object.keys(total) as (keyof BotPnl)[]) total[k] += b[k]
    const shown = new Set(db.listTrades().map((t) => t.id))
    return { account, byBot, total, trades: Object.fromEntries([...results].filter(([id]) => shown.has(id))) }
  }

  let pnlSlot: string | null = null
  let pnlClosed: string | null = null
  /** Saves each bot's P&L every 5 minutes while the market is open, and once after the close on a weekday. */
  function snapshotPnl(now = Date.now()) {
    const clock = marketClock(now)
    const dow = et(now).dow
    const slot = `${clock.day}:${Math.floor(clock.min / 5)}`
    const due = clock.open ? pnlSlot !== slot : dow >= 1 && dow <= 5 && clock.min >= CLOSE_MIN && pnlClosed !== clock.day
    if (!due) return
    const v = pnl()
    // An open trade without a market price (TWS off, or no portfolio update yet) would save a false dip.
    if (!v.account || v.total.unpriced) return
    if (clock.open) pnlSlot = slot
    else pnlClosed = clock.day
    db.addPnlPoint(v.account, now, Object.fromEntries(Object.entries(v.byBot).map(([id, b]) => [id, Math.round(b.total * 100) / 100])), Object.fromEntries(Object.entries(v.byBot).map(([id, b]) => [id, b.name])))
  }

  /**
   * 3:55 pm ET: intraday trades are closed at market and their unfilled orders cancelled, part of the plan you approved.
   * Auto-bot trades are closed by the auto engine.
   */
  async function timeExits(now = Date.now()) {
    const clock = marketClock(now)
    if (!clock.open || clock.min < TIME_EXIT_MIN || ib.state.status !== 'connected' || ib.state.synced === false) return
    for (const t of db.activeTrades()) {
      // Auto trades have one owner for their exits, the auto engine, so they are never sold twice.
      if (t.style !== 'intraday' || t.mode === 'auto' || t.timeExitSent) continue
      for (const id of t.orderIds) {
        try {
          ib.cancel(id)
        } catch {
          /* already done */
        }
      }
      const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
      if (held) await ib.sellMarket(t.symbol, Math.min(held.shares, t.shares), `${refOf(t)}:close`)
      db.updateTrade(t.id, { timeExitSent: true, exitNote: 'Closed at 3:55 pm (intraday)' })
      log('order', `3:55 pm exit: ${t.symbol}${held ? `, sold ${Math.min(held.shares, t.shares)} at market` : ', entry cancelled'}`)
    }
  }

  let exiting = false
  const exitChecked = new Set<string>()
  const exitResent = new Set<string>()
  const exitWarned = new Set<string>()
  /**
   * 3:50 pm ET: a swing trade held since an earlier day is sold at market when its strategy's exit rule fires on today's
   * bar, or once it has been held its most days, the same rules the backtest uses. Its stop and target are cancelled
   * first. Runs whatever the kill switch, scanner or bot switch say: these are exits from trades already approved.
   * An exit that didn't fill (still held on a later day, no sell order working) is sent again, once a day.
   */
  async function swingExits(now = Date.now()) {
    const clock = marketClock(now)
    if (exiting || !clock.open || clock.min < SWING_EXIT_MIN || ib.state.status !== 'connected') return
    exiting = true
    try {
      for (const t of db.activeTrades()) {
        if (t.style !== 'swing' || t.status !== 'open' || t.day === clock.day) continue
        const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
        const ref = `${refOf(t)}:exit`
        const key = `${clock.day}:${t.id}`
        if (t.timeExitSent) {
          const selling = ib.state.orders.some((o) => o.symbol === t.symbol && o.action === 'SELL' && !/Filled|Cancel/i.test(o.status))
          // Only on a later day than the exit was sent: until then a sell may be filling while the position still shows.
          const sentToday = t.exitSentAt != null && et(t.exitSentAt).day === clock.day
          if (held && !selling && !sentToday && !exitResent.has(key)) {
            exitResent.add(key)
            log('error', `Swing exit for ${t.symbol} didn't fill; selling again`)
            await ib.sellMarket(t.symbol, Math.min(held.shares, t.shares), ref).catch((e) => log('error', `Swing exit for ${t.symbol} failed: ${(e as Error).message}`))
          }
          continue
        }
        if (!held || exitChecked.has(key)) continue
        exitChecked.add(key)
        const bs = settings.bots[t.bot]
        const strat = strategyById(bs?.strategy ?? t.strategy)
        if (!strat) continue
        const p = strategyParams(strat, bs?.params)
        let list: Bar[]
        try {
          // Without dividends: no exit rule reads them, and an exit must not wait on Yahoo's dividend data.
          list = (await bars(t.symbol, '1d', 50_000)).bars
        } catch (e) {
          exitChecked.delete(key) // try again on the next tick
          warnOnce(key, `Swing exit check for ${t.symbol} couldn't read bars (${(e as Error).message}); trying again`)
          continue
        }
        const i = list.length - 1
        if (i < 0 || et(list[i].t).day !== clock.day) {
          exitChecked.delete(key)
          warnOnce(key, `Swing exit check for ${t.symbol} skipped: the latest daily bar is from ${i < 0 ? 'nowhere' : et(list[i].t).day}; trying again`)
          continue
        }
        const k = list.findIndex((b) => et(b.t).day === t.day)
        if (k < 0) {
          warnOnce(key, `Swing exit check for ${t.symbol} skipped: no daily bar for the entry day ${t.day}`)
          continue
        }
        const maxHold = strat.maxHold?.(p) ?? Infinity
        const why = strat.exitAt?.(list, i, p, t.limit) ?? (i - k >= maxHold ? `Held ${maxHold} days` : null)
        if (!why) continue
        for (const id of t.orderIds) {
          try {
            ib.cancel(id)
          } catch {
            /* already done */
          }
        }
        const n = Math.min(held.shares, t.shares)
        try {
          await ib.sellMarket(t.symbol, n, ref)
        } catch (e) {
          exitChecked.delete(key)
          log('error', `Swing exit for ${t.symbol} failed (${(e as Error).message}); its stop and target are cancelled, trying again`)
          continue
        }
        db.updateTrade(t.id, { timeExitSent: true, exitSentAt: now, exitNote: why })
        log('order', `Swing exit: ${t.symbol}, ${why}, sold ${n} at market`)
      }
    } finally {
      exiting = false
    }
  }
  function warnOnce(key: string, msg: string) {
    if (exitWarned.has(key)) return
    exitWarned.add(key)
    log('warn', msg)
  }

  /**
   * Kill switch: no new orders, the scanner off, and every entry that hasn't filled cancelled. Positions keep their
   * stops and targets (cancelling those would leave them unprotected); Flatten sells them.
   */
  function halt() {
    saveSettings({ ...settings, halted: true, scanner: false }, { check: false })
    let n = 0
    if (ib.state.status === 'connected')
      for (const o of ib.state.orders)
        if (o.action === 'BUY' && !o.parentId && !/Filled|Cancel/i.test(o.status)) {
          ib.cancel(o.orderId)
          n++
        }
    log('warn', `KILL SWITCH: trading halted, scanner off, ${n} unfilled entr${n === 1 ? 'y' : 'ies'} cancelled. Stops on open positions stay.`)
  }
  function resume() {
    saveSettings({ ...settings, halted: false }, { check: false })
    log('info', 'Trading resumed')
  }
  /**
   * Sells the shares each bot trade holds, at market, after cancelling its orders. Each sell carries its trade's order
   * reference, so its fills are recorded; shares of the symbol bought outside the app stay.
   */
  async function flatten() {
    if (ib.state.status !== 'connected') throw new Error('Not connected to TWS')
    // Flatten means everything stops: the auto-bots are switched off first so they don't buy again.
    if (settings.auto.on) {
      saveSettings({ ...settings, auto: { ...settings.auto, on: false } }, { check: false })
      log('warn', 'Flatten: auto-bots switched off')
    }
    for (const s of await sellTrades(db.activeTrades(), { who: 'Flatten', cancelIdle: true })) log('order', `Flatten: sold ${s} at market`)
  }

  /**
   * Closes one approval trade from the app: cancels its orders and sells the shares it holds at market under its own
   * reference, so the sell is recorded against it.
   */
  async function closeOne(id: string): Promise<{ sold: number }> {
    if (ib.state.status !== 'connected') throw fail(409, 'Not connected to TWS')
    if (ib.state.synced === false) throw fail(409, 'TWS has not sent positions and orders yet; try again in a moment')
    const t = db.activeTrades('approval').find((x) => x.id === id)
    if (!t) throw fail(404, 'No open or working trade with that id')
    const n = sharesToSell([t]).get(t.id) ?? 0
    cancelAll(t.orderIds)
    db.updateTrade(t.id, { timeExitSent: true, exitSentAt: Date.now(), exitNote: 'Closed from the app' })
    if (n > 0)
      try {
        await ib.sellMarket(t.symbol, n, `${refOf(t)}:close`)
      } catch (e) {
        throw fail(502, `Selling ${t.symbol} failed (${(e as Error).message}). Its stop and target are cancelled: sell it in TWS.`)
      }
    log('order', `Closed from the app: ${t.symbol}${n > 0 ? `, sold ${n} at market` : ', orders cancelled (no shares held)'}`)
    return { sold: n }
  }

  // ---- Your own stocks: shares held beyond the app's open trades (bought outside the app)
  const OWN_WATCH = 'ownWatch'
  const nameOf = (bot: string, mode: 'approval' | 'auto') => (mode === 'auto' ? (settings.auto.bots[bot]?.name ?? bot) : botName(settings, bot))
  /** Each position split between the app's open trades and your own shares, with its working orders. */
  function portfolio(): PortfolioRow[] {
    return portfolioRows(ib.state.positions, ib.state.orders, db.activeTrades(), nameOf)
  }
  const ownShares = (symbol: string) => portfolio().find((r) => r.symbol === symbol)?.yours ?? 0
  /** Your stocks a bot watches: symbol to bot id. */
  const ownWatch = () => db.getSetting<Record<string, string>>(OWN_WATCH) ?? {}
  function setOwnWatch(symbol: string, bot: string | null) {
    const sym = cleanSymbols([symbol])[0]
    if (!sym) throw fail(400, 'Not a stock symbol')
    const next = Object.fromEntries(Object.entries(ownWatch()).filter(([k]) => k !== sym))
    if (bot != null) {
      const b = settings.bots[bot]
      if (!b) throw fail(400, 'No such bot')
      if (!strategyById(b.strategy)?.exitAt) throw fail(400, `${b.name} has no exit rule to watch a stock with; pick a swing bot`)
      next[sym] = bot
    }
    db.putSetting(OWN_WATCH, next)
    log('info', bot == null ? `Your ${sym}: no longer watched` : `Your ${sym}: watched by ${settings.bots[bot].name}; it proposes a sale when its exit rule fires`)
  }

  /**
   * From 3:50 pm ET: each watched stock of yours is run through its bot's exit rule on today's daily bar, with your
   * average cost as the entry. When it fires, a sell proposal is made (once a day), open until the close. Nothing is
   * sold until you approve it.
   */
  async function ownExits(now = Date.now()) {
    const clock = marketClock(now)
    if (!clock.open || clock.min < SWING_EXIT_MIN || ib.state.status !== 'connected' || ib.state.synced === false) return
    for (const [symbol, botId] of Object.entries(ownWatch())) {
      const b = settings.bots[botId]
      const strat = b && strategyById(b.strategy)
      const row = portfolio().find((r) => r.symbol === symbol)
      if (!strat?.exitAt || !row || row.yours <= 0) continue
      let list: Bar[]
      try {
        list = (await bars(symbol, '1d', 50_000)).bars
      } catch (e) {
        log('warn', `Exit check for your ${symbol} couldn't read bars (${(e as Error).message})`)
        continue
      }
      const i = list.length - 1
      if (i < 0 || et(list[i].t).day !== clock.day || db.hasProposal(botId, symbol, list[i].t)) continue
      const why = strat.exitAt(list, i, strategyParams(strat, b.params), row.avgCost)
      if (!why) continue
      db.addProposal({
        id: randomUUID(), createdAt: now, expiresAt: now - (now % 60_000) + (CLOSE_MIN - clock.min) * 60_000, symbol, bot: botId, strategy: b.strategy, style: 'swing', barT: list[i].t,
        entry: list[i].c, stop: 0, target: 0, shares: row.yours, why: [why, `${b.name}'s exit rule, on ${row.yours} shares you bought outside the app (average cost $${row.avgCost.toFixed(2)})`],
        source: 'your stocks', status: 'open', note: null, decidedAt: null, kind: 'sell',
      })
      log('info', `${b.name} proposes selling your ${row.yours} ${symbol}: ${why}`)
    }
  }

  /**
   * A sell proposal on your own shares: sold at market under your own reference, at most the shares you still hold.
   * The kill switch and the approval limits don't apply: a sale only lowers risk.
   */
  async function approveSell(p: ProposalRow): Promise<{ ok: boolean; blocks: string[]; warnings: string[] }> {
    const now = Date.now()
    const blocks: string[] = []
    if (now > p.expiresAt) blocks.push('This proposal has expired; its bot proposes again on a later day if the rule still holds.')
    if (!marketClock(now).open) blocks.push('The market is closed; orders are sent during regular hours only.')
    if (ib.state.synced === false) blocks.push('TWS has not sent positions yet; try again in a moment.')
    const n = Math.min(p.shares, ownShares(p.symbol))
    if (n <= 0) blocks.push(`You no longer hold ${p.symbol} outside the app.`)
    if (blocks.length) return { ok: false, blocks, warnings: [] }
    try {
      await ib.sellMarket(p.symbol, n, `mt:own:${p.id.slice(0, 8)}`)
      db.decideProposal(p.id, 'approved', `Sold ${n} at market`)
      log('order', `${ib.state.paper ? 'PAPER' : 'LIVE'} sell ${n} ${p.symbol} (yours) at market, approved`)
      return { ok: true, blocks: [], warnings: n < p.shares ? [`You hold ${n} now, so ${n} were sold.`] : [] }
    } catch (e) {
      db.decideProposal(p.id, 'failed', (e as Error).message)
      return { ok: false, blocks: [(e as Error).message], warnings: [] }
    }
  }

  /** A stop and a target (one cancels the other, good until cancelled) on shares of yours, placed from the app. */
  async function protectOwn(o: { symbol: string; shares: number; stop: number; target: number }): Promise<{ orderIds: number[] }> {
    if (ib.state.status !== 'connected') throw fail(409, 'Not connected to TWS')
    if (ib.state.synced === false) throw fail(409, 'TWS has not sent positions yet; try again in a moment')
    const row = portfolio().find((r) => r.symbol === o.symbol)
    const yours = row?.yours ?? 0
    const shares = Math.floor(o.shares)
    if (!(shares >= 1 && shares <= yours)) throw fail(400, `Pick 1 to ${yours} shares: you hold ${yours} shares of yours in ${o.symbol}`)
    const price = row?.price ?? (await ib.price(o.symbol).catch(() => null))
    if (price == null) throw fail(409, `No price for ${o.symbol} yet; try again in a moment`)
    const stop = Math.round(o.stop * 100) / 100
    const target = Math.round(o.target * 100) / 100
    if (!(stop > 0 && stop < price)) throw fail(400, `The stop must be below the price ($${price.toFixed(2)})`)
    if (!(target > price)) throw fail(400, `The target must be above the price ($${price.toFixed(2)})`)
    const orderIds = await ib.placeOcaExit({ symbol: o.symbol, shares, stop, target, ref: `mt:own:${o.symbol}` })
    log('order', `${ib.state.paper ? 'PAPER' : 'LIVE'} your ${o.symbol}: stop $${stop.toFixed(2)} and target $${target.toFixed(2)} on ${shares} shares (orders ${orderIds.join(', ')})`)
    return { orderIds }
  }

  /**
   * A new stop and target (one cancels the other, good until cancelled) for an open trade whose own were cancelled by
   * TWS (a halt, a delisting): under the trade's reference, so their fills are recorded against it. With no price (a
   * halted stock) only the stop below the target is checked; TWS checks the rest.
   */
  async function protectTrade(id: string, o: { stop: number; target: number }): Promise<{ orderIds: number[] }> {
    if (ib.state.status !== 'connected') throw fail(409, 'Not connected to TWS')
    if (ib.state.synced === false) throw fail(409, 'TWS has not sent positions yet; try again in a moment')
    const t = db.activeTrades().find((x) => x.id === id && x.status === 'open')
    if (!t) throw fail(404, 'No open trade with that id')
    const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
    if (!held) throw fail(409, `TWS shows no ${t.symbol} shares`)
    const shares = Math.min(held.shares, t.shares)
    const stop = Math.round(o.stop * 100) / 100
    const target = Math.round(o.target * 100) / 100
    if (!(stop > 0 && target > stop)) throw fail(400, 'The stop must be above 0 and below the target')
    const price = held.marketPrice
    if (price != null && !(stop < price)) throw fail(400, `The stop must be below the price ($${price.toFixed(2)})`)
    if (price != null && !(target > price)) throw fail(400, `The target must be above the price ($${price.toFixed(2)})`)
    const [stopId, takeId] = await ib.placeOcaExit({ symbol: t.symbol, shares, stop, target, ref: refOf(t) })
    db.updateTrade(t.id, { orderIds: [t.orderIds[0] ?? 0, takeId, stopId], stop, target })
    unprotectedSince.delete(t.id)
    log('order', `${ib.state.paper ? 'PAPER' : 'LIVE'} ${t.symbol}: stop $${stop.toFixed(2)} and target $${target.toFixed(2)} placed again on ${shares} shares (orders ${stopId}, ${takeId})`)
    return { orderIds: [stopId, takeId] }
  }

  // Your shares: the sells of yours last seen working on each stock, so their loss (a halt, a delisting) is noticed.
  const OWN_GUARD = 'ownGuard'
  const ownGuard = () => db.getSetting<Record<string, number[]>>(OWN_GUARD) ?? {}
  /** Orders of yours cancelled from the app: their end is expected. */
  const ownCancelled = new Set<number>()
  function syncOwnGuard() {
    const g = ownGuard()
    const next: Record<string, number[]> = {}
    for (const r of portfolio()) {
      if (r.yours <= 0) continue
      const ids = r.orders.filter((o) => o.owner === 'yours' && o.action === 'SELL' && !ownCancelled.has(o.orderId)).map((o) => o.orderId)
      if (ids.length) next[r.symbol] = ids
      else if (g[r.symbol]?.length) {
        const before = g[r.symbol].filter((id) => !ownCancelled.has(id))
        const filled = ib.state.orders.some((o) => before.includes(o.orderId) && (/Filled/i.test(o.status) || o.filled > 0))
        if (before.length && !filled) next[r.symbol] = before
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(g)) db.putSetting(OWN_GUARD, next)
  }
  /** Stocks of yours whose stop or target stopped working without filling or being cancelled from the app. */
  function ownUnprotected(): string[] {
    const g = ownGuard()
    return portfolio()
      .filter((r) => r.yours > 0 && g[r.symbol]?.length && !r.orders.some((o) => o.owner === 'yours' && o.action === 'SELL'))
      .map((r) => r.symbol)
  }
  function dismissOwn(symbol: string) {
    const g = ownGuard()
    if (!(symbol in g)) return
    delete g[symbol]
    db.putSetting(OWN_GUARD, g)
  }

  /** Cancels a working order of yours (placed in TWS or from the app); the app's trade orders close with their trade. */
  function cancelOwnOrder(orderId: number) {
    const o = ib.state.orders.find((x) => x.orderId === orderId && !/Filled|Cancel|Inactive/i.test(x.status))
    if (!o) throw fail(404, 'No working order with that id')
    if (APP_REF.test(o.ref ?? '')) throw fail(409, "That is an app's order: close its trade instead (Trades, Close)")
    ownCancelled.add(orderId)
    ib.cancel(orderId)
    log('order', `Cancelled your order ${orderId} (${o.action} ${o.qty} ${o.symbol})`)
  }

  /** Rebuilds every daily group from the TWS scanner; a group keeps its last list when the scanner can't answer. */
  async function rebuildDaily(now = Date.now()) {
    const clock = marketClock(now)
    for (const g of db.listGroups()) {
      if (g.kind !== 'daily' || !g.scan) continue
      let symbols: string[] = []
      let reason = 'TWS is not connected'
      if (ib.state.status === 'connected') {
        try {
          // Extra rows, so stocks the wash-sale rule blocks are replaced by the next ones and the list keeps its size.
          // The auto lists skip that: wash-sale blocks don't apply to auto-bots.
          const auto = isAutoList(g.id)
          const blocked = auto ? new Map() : blockedSymbols(now)
          symbols = cleanSymbols(await ib.scan({ ...g.scan, rows: g.scan.rows + (auto ? 0 : 10) }))
            .filter((x) => !blocked.has(x))
            .slice(0, g.scan.rows)
          if (!symbols.length) reason = 'the scanner returned no stocks'
        } catch (e) {
          reason = (e as Error).message
        }
      }
      if (symbols.length) {
        db.putGroup({ ...g, symbols, refreshedAt: now, note: null })
        db.putDailyList(g.id, clock.day, symbols)
        if (isAutoList(g.id)) db.saveAutoList(clock.day, g.id, symbols)
      } else {
        const since = g.refreshedAt ? `showing the list from ${et(g.refreshedAt).day}` : 'no list yet'
        db.putGroup({ ...g, note: `TWS scanner unavailable at ${clock.label} (${reason}); ${since}` })
        log('warn', `${g.name}: ${reason}; kept the previous list`)
      }
    }
  }

  const reversed = new Set<string>()
  /**
   * After each intraday scan: an open intraday trade whose bot has "Sell when the setup fails" on is sold at market,
   * under its exit reference, when its strategy says the setup failed on the bar that just closed. Once per trade.
   */
  async function reversalExits(now = Date.now()) {
    if (ib.state.status !== 'connected' || !marketClock(now).open) return
    for (const t of db.activeTrades()) {
      if (t.style !== 'intraday' || t.status !== 'open' || t.timeExitSent || reversed.has(t.id)) continue
      const bs = settings.bots[t.bot]
      const strat = strategyById(t.strategy)
      if (!bs?.exitOnReversal || !strat?.reversalAt) continue
      try {
        const list = completed((await bars(t.symbol, '5m')).bars, '5m', now)
        const i = list.length - 1
        // Only a bar that started after the entry, today.
        if (i < 1 || list[i].t < t.openedAt || et(list[i].t).day !== et(now).day) continue
        const why = strat.reversalAt(list, i, strategyParams(strat, bs.params), t.limit)
        if (!why) continue
        reversed.add(t.id)
        for (const id of t.orderIds) {
          try {
            ib.cancel(id)
          } catch {
            /* already done */
          }
        }
        const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
        const n = held ? Math.min(held.shares, t.shares) : 0
        if (n) await ib.sellMarket(t.symbol, n, `${refOf(t)}:exit`)
        db.updateTrade(t.id, { timeExitSent: true, exitNote: why })
        log('order', `${bs.name}: ${t.symbol} ${why.toLowerCase()}; ${n ? `sold ${n} at market` : 'nothing held'}`)
      } catch (e) {
        log('error', `Setup check for ${t.symbol} failed: ${(e as Error).message}`)
      }
    }
  }

  /** The key of the last slot the scanner ran in (see nextScanAt). */
  let lastScanSlot = ''
  let lastExitSlot = -1
  let dailyDone = ''
  let indexTried = ''
  /** Every 20 s: expire stale proposals, follow TWS, time exits, and scan just after a bar closes, at the chosen interval. */
  let fillsReadAt = 0
  async function tick() {
    db.expireProposals(Date.now())
    const closedNow = syncTrades()
    await timeExits().catch((e) => log('error', `Time exit failed: ${(e as Error).message}`))
    await swingExits().catch((e) => log('error', `Swing exits failed: ${(e as Error).message}`))
    await ownExits().catch((e) => log('error', `Exit checks on your stocks failed: ${(e as Error).message}`))
    if (ib.state.status === 'connected' && (closedNow || Date.now() - fillsReadAt >= 60_000)) {
      fillsReadAt = Date.now()
      await recordFills()
    }
    await checkRules().catch((e) => log('error', `Loss limits couldn't be checked: ${(e as Error).message}`))
    snapshotPnl()
    const clock = marketClock()
    const slot = Math.floor(clock.min / 5)
    const secs = new Date().getSeconds()
    const dow = et(Date.now()).dow
    if (dow >= 1 && dow <= 5 && clock.min >= SHORTLIST_FROM_MIN && clock.min < SWING_FROM_MIN && !building && Date.now() - shortlistTried > SHORTLIST_RETRY_MS && needsShortlist(clock.day))
      void buildShortlist().catch((e) => log('error', `Swing shortlist failed: ${(e as Error).message}`))
    if (dow >= 1 && dow <= 5 && clock.min >= SHORTLIST_FROM_MIN && !topBuilding && Date.now() - topTried > SHORTLIST_RETRY_MS && needsTop(clock.day))
      void rebuildTop().catch((e) => log('error', `Most-traded groups failed: ${(e as Error).message}`))
    if (indexTried !== clock.day && db.listGroups().some((g) => g.kind === 'index' && (!g.refreshedAt || Date.now() - g.refreshedAt > INDEX_MAX_AGE_MS))) {
      indexTried = clock.day
      void refreshIndexes().catch((e) => log('error', `Index list refresh failed: ${(e as Error).message}`))
    }
    const dueDaily = dailyListsDue(clock, dailyDone, ib.state.status === 'connected' && ib.state.synced !== false)
    if (dueDaily) {
      dailyDone = dueDaily
      await rebuildDaily().catch((e) => log('error', `Daily lists failed: ${(e as Error).message}`))
    }
    const scanKey = slotKey(clock.day, settings.scanEveryMin, scanSlot(clock.min, settings.scanEveryMin))
    if (settings.scanner && !settings.halted && clock.open && scanKey !== lastScanSlot && secs >= 15) {
      lastScanSlot = scanKey
      await scan().catch((e) => log('error', `Scan failed: ${(e as Error).message}`))
    }
    // Like the other exits, "Sell when the setup fails" runs whatever the scanner and kill switch say.
    if (clock.open && slot !== lastExitSlot && secs >= 15) {
      lastExitSlot = slot
      await reversalExits().catch((e) => log('error', `Setup checks failed: ${(e as Error).message}`))
    }
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const start = () => (timer ??= setInterval(() => void tick(), 20_000))
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = null
  }
  /** When the scanner next runs on its own, epoch ms; null while it is off or trading is halted. */
  const nextScan = (now = Date.now()) => (settings.scanner && !settings.halted ? nextScanAt(now, settings.scanEveryMin, lastScanSlot) : null)

  /** The slow list builds running now, for the header. */
  const working = () => ({ shortlist: building, topGroups: topBuilding })

  return { working, portfolio, unprotected, protectTrade, ownUnprotected, dismissOwn, ownShares, ownWatch, setOwnWatch, ownExits, protectOwn, cancelOwnOrder, closeOne, nextScan, poolDayPnl, timeExits, watchedSymbols, historyBars, reversalExits, rebuildTop, checkRules, updateSettings, limitsView, blockedSymbols, recordFills, pnl, snapshotPnl, swingExits, getSettings, saveSettings, groupMap, shortlist, buildShortlist, createGroup, updateGroup, deleteGroup, refreshGroup, status, bars, scan, rebuildDaily, approve, reject, rejectMany, halt, resume, flatten, syncTrades, tick, start, stop }
}
export type Engine = ReturnType<typeof createEngine>
