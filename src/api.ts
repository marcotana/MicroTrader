import type { PortfolioRow } from './core/portfolio'
import { reactive } from 'vue'
import type { BtPeriod, BtStats, BtTrade } from './core/backtest'
import type { Group } from './core/groups'
import type { LossRule, Settings } from './core/settings'
import type { BotPnl, TradeResult } from './core/pnl'
import type { CryptoMood, Headline, Outlook } from './core/news'
import type { Suggestion } from './core/advice'
import type { HoldAdvice } from './core/holdAdvice'
import type { BgTask } from './core/tasks'

export type { Group }

export interface Proposal {
  id: string
  createdAt: number
  symbol: string
  bot: string
  strategy: string
  style: 'intraday' | 'swing'
  entry: number
  stop: number
  target: number
  shares: number
  why: string[]
  source: string
  status: string
  note: string | null
  /** buy: a bot's entry; sell: a bot's exit rule fired on shares you bought outside the app */
  kind: 'buy' | 'sell'
}
export interface Trade {
  id: string
  symbol: string
  bot: string
  strategy: string
  style: string
  shares: number
  limit: number
  stop: number
  target: number
  openedAt: number
  status: string
  exitNote: string | null
  /** An exit (3:55 pm, a time stop, Close) has been sent */
  timeExitSent: boolean
  /** Opened by an approved proposal, or by an auto-bot */
  mode: 'approval' | 'auto'
  /** Why the bot bought: the signal's reasons, saved with the order. Empty for a trade from before they were saved. */
  why: string[]
}
export interface IbView {
  status: 'off' | 'connecting' | 'connected'
  port: number
  account: string | null
  paper: boolean
  netLiq: number | null
  cash: number | null
  dayPnl: number | null
  unrealized: number | null
  positions: { symbol: string; shares: number; avgCost: number; marketPrice: number | null; marketValue: number | null; unrealized: number | null }[]
  orders: { orderId: number; parentId: number; symbol: string; action: string; type: string; qty: number; limit: number | null; stop: number | null; status: string; filled: number; ref: string }[]
  error: string | null
}
export interface PnlView {
  /** The account shown: the connected one, else the last one seen */
  account: string | null
  byBot: Record<string, BotPnl & { name: string }>
  total: BotPnl
  /** Fill prices and P&L of the trades in the trade list */
  trades: Record<string, TradeResult>
}
export interface PnlHistory {
  account: string | null
  from: number
  to: number
  points: { at: number; byBot: Record<string, number> }[]
  names: Record<string, string>
}
/** How much of a cap is used (src/core/limits.ts). */
export interface CapUse {
  label: string
  used: number
  cap: number
  lifts: number | null
}
export interface RuleView {
  rule: LossRule
  loss: number
  reached: boolean
  lifts: number
  leftOut: number
  unpriced: number
  sold: boolean
}
export interface LimitsView {
  all: CapUse[]
  bots: Record<string, CapUse[]>
  rules: RuleView[]
  wash: { symbol: string; until: number }[]
}

export interface AppState {
  settings: Settings
  ib: IbView
  clock: { open: boolean; label: string; day: string }
  scanner: { lastScan: number; scanning: boolean; lastError: string | null; sources: Record<string, string>; nextScan: number | null }
  /** Today's swing shortlists (bots watching more than 40 symbols), or null before the first one */
  shortlist: { day: string; byBot: Record<string, { from: number; key: string; symbols: string[] }> } | null
  proposals: Proposal[]
  trades: Trade[]
  log: { at: number; level: string; msg: string }[]
  pnl: PnlView
  limits: LimitsView
  /** The dial, what the news suggests and the market score (details: GET /news) */
  news: { outlook: OutlookState; suggested: Outlook; score: number }
  auto: AutoStatus
  /** Each auto-bot's P&L, like `pnl` for the approval bots */
  autoPnl: PnlView
  autoBacktests: Record<string, AutoBacktestRow>
  /** The auto-bot test batch running now, if any: reading history from TWS, then replaying each run */
  autoTesting: { batch: string; stage: 'history' | 'replay'; done: number; total: number; runs: number; label: string } | null
  /** Background work running on the server now: tests, backtests, the advisor, scans and list rebuilds */
  tasks: BgTask[]
  /** The last test batch that failed, until one succeeds */
  autoTestError: { at: number; msg: string } | null
  /** Positions split between the app's trades and your own shares, with their working orders */
  portfolio: PortfolioRow[]
  /** Your stocks a bot watches: symbol to bot id */
  ownWatch: Record<string, string>
  /** Open trades holding shares with no stop or target working (TWS cancelled them: a halt, a delisting) */
  unprotected: { id: string; symbol: string; label: string; shares: number; stop: number; target: number }[]
  /** Stocks of yours whose stop and target stopped working without filling */
  ownUnprotected: string[]
}
export interface AutoStatus {
  state: 'running' | 'paused' | 'off'
  reason: string | null
  symbols: string[]
  skipped: Record<'fees' | 'spread' | 'size' | 'limits', number>
  today: { trades: number; lastHour: number; pnl: number; open: number; inPositions: number }
  dayTrades: { used: number; left: number } | null
  feed: { at: number; msg: string }[]
  /** Today's scanner lists as built, and every list as the auto-bots trade it (pins added, blocks removed) */
  lists: { scanned: Record<'a-penny' | 'a-mid', string[]>; traded: Record<'a-penny' | 'a-mid' | 'a-mine', string[]> }
}
export interface AutoBacktestRow {
  bot: string
  at: number
  net: number
  gross: number
  fees: number
  trades: number
  wins: number
  worstDay: number
  /** Days with no saved list, replayed on today's list */
  fallbackDays: number
}
export interface OutlookState {
  level: Outlook
  at: number
  by: 'owner' | 'app'
}
export interface NewsView {
  outlook: OutlookState
  suggested: Outlook
  score: { score: number; news: number; crypto: number }
  crypto: CryptoMood
  cryptoAt: number | null
  headlines: Headline[]
  bad: { symbol: string; headline: Headline }[]
  history: { at: number; level: Outlook; by: 'owner' | 'app'; score: number | null; note: string | null }[]
  status: { refreshing: boolean; lastRefresh: number; error: string | null; read: number; added: number }
}
export type { Provider } from './core/aiProviders'
import type { Provider } from './core/aiProviders'
export interface AdviceSuggestion extends Suggestion {
  change: { who: string; what: string; from: string; to: string }
  status: 'open' | 'applied' | 'dismissed' | 'invalid'
  note: string | null
  /** `seen`: an auto-bot replay on the days the AI read, not a stretch it wasn't shown */
  test: { from: number; to: number; symbols: number; before: BtStats; after: BtStats; seen?: boolean } | null
  testNote: string | null
  decidedAt: number | null
}
export interface AdviceRecord {
  id: string
  at: number
  provider: Provider
  model: string
  summary: string
  enoughData: boolean
  unknowns: string
  dropped: number
  evidence: number
  inputTokens: number
  outputTokens: number
  suggestions: AdviceSuggestion[]
  /** The app's own answer on the auto-bots' hold limit; missing on older answers */
  hold?: HoldAdvice
}
export interface AdvisorStatus {
  provider: Provider
  model: Record<Provider, string>
  /** Whether a key is saved; the keys themselves never come back */
  keys: Record<Provider, boolean>
  running: boolean
  startedAt: number | null
  error: string | null
  history: AdviceRecord[]
}
export interface BacktestResult {
  bot: string
  params: Record<string, number>
  rows: { symbol: string; source: string; stats: BtStats; trades: BtTrade[]; error?: string }[]
  overall: BtStats
  costs: { slipPct: number; commissionPerShare: number; minCommission: number }
  /** Set when a big group was cut for the test */
  note: string | null
  period: BtPeriod
  /** Start of the period: trades entered before it aren't counted */
  from: number
  askedDays: number
  /** Calendar days the data actually covered */
  gotDays: number
}

export async function call<T = AppState>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { status: res.status })
  return data as T
}

/** Every group with its symbols. Not part of /state: the index lists hold over a thousand symbols. */
export const loadGroups = () => call<{ groups: Group[] }>('GET', '/groups').then((r) => r.groups)

/** The page's copy of the server state, refreshed every few seconds. */
export const app = reactive<{ state: AppState | null; error: string | null }>({ state: null, error: null })
export async function refresh() {
  try {
    app.state = await call('GET', '/state')
    app.error = null
  } catch (e) {
    app.error = (e as Error).message
  }
}
export const take = (s: Partial<AppState>) => {
  if (s.settings && app.state) app.state = { ...app.state, ...s } as AppState
}

export const usd = (v: number | null | undefined, d = 2) => (v == null ? '–' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`)
export const signed = (v: number | null | undefined) => (v == null ? '–' : `${v > 0 ? '+' : ''}${usd(v)}`)
export const time = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
