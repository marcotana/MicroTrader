import { reactive } from 'vue'
import type { BtPeriod, BtStats, BtTrade } from './core/backtest'
import type { Group } from './core/groups'
import type { LossRule, Settings } from './core/settings'
import type { BotPnl, TradeResult } from './core/pnl'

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
  orders: { orderId: number; parentId: number; symbol: string; action: string; type: string; qty: number; limit: number | null; stop: number | null; status: string; filled: number }[]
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
  scanner: { lastScan: number; scanning: boolean; lastError: string | null; sources: Record<string, string> }
  /** Today's swing shortlists (bots watching more than 40 symbols), or null before the first one */
  shortlist: { day: string; byBot: Record<string, { from: number; key: string; symbols: string[] }> } | null
  proposals: Proposal[]
  trades: Trade[]
  log: { at: number; level: string; msg: string }[]
  pnl: PnlView
  limits: LimitsView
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
