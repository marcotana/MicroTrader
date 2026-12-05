/**
 * Auto-bots: bots that buy and sell on their own, on 1-minute bars from real-time TWS data, for small gains that must
 * clear IBKR's fees and the bid-ask spread. They have their own settings, limits and P&L, apart from the approval bots.
 * Shared by the server and the page: settings and their cleaning, the fee model, the check before each entry, the
 * limits, and the gate that decides whether they may trade at all.
 */
import { cleanSymbols } from './groups'
import type { BotParam } from './types'

export type AutoStrategyId = 'vwapReclaim' | 'microBreakout' | 'dipUptrend'
/** The two daily lists rebuilt from the TWS scanner: busy $1 to $5 stocks and busy $10 to $30 stocks. */
export type ScannerListId = 'a-penny' | 'a-mid'
export const AUTO_LISTS: ScannerListId[] = ['a-penny', 'a-mid']
/** The lists an auto-bot can trade: the two scanner lists, and your own auto list. */
export type AutoListId = ScannerListId | 'a-mine'
export const ALL_AUTO_LISTS: AutoListId[] = [...AUTO_LISTS, 'a-mine']
export const AUTO_LIST_LABEL: Record<AutoListId, string> = { 'a-penny': 'busy $1 to $5', 'a-mid': 'busy $10 to $30', 'a-mine': 'your auto list' }
/** Widest spread an entry accepts on a scanner list, as a share of the mid price. */
export const AUTO_SPREAD_MAX: Record<ScannerListId, number> = { 'a-penny': 0.01, 'a-mid': 0.0015 }
/** The widest spread for a list; your own list takes the $1 to $5 limit under $5 and the $10 to $30 limit from $5. */
export const spreadMax = (list: AutoListId, price: number) => AUTO_SPREAD_MAX[list === 'a-mine' ? (price < 5 ? 'a-penny' : 'a-mid') : list]
/** Most symbols in your auto list, and pinned or blocked on one scanner list. */
export const AUTO_LIST_MAX = 20

export interface AutoStrategyInfo {
  id: AutoStrategyId
  name: string
  summary: string
  params: BotParam[]
  defaults: Record<string, number>
}
const p = (key: string, label: string, min: number, max: number, step: number, hint: string): BotParam => ({ key, label, min, max, step, hint })
export const AUTO_STRATEGY_INFO: AutoStrategyInfo[] = [
  {
    id: 'vwapReclaim',
    name: 'VWAP reclaim',
    summary: 'Buys when a stock that dipped under VWAP closes back above it on heavy volume. Stop under the dip.',
    params: [p('lookback', 'Dip within, bars', 3, 30, 1, 'How recently the price was under VWAP'), p('volMult', 'Volume, × average', 1, 5, 0.1, 'The reclaim bar against the 20-bar average'), p('rr', 'Target, × risk', 0.5, 5, 0.1, 'Target distance as a multiple of the stop distance')],
    defaults: { lookback: 10, volMult: 1.5, rr: 1.5 },
  },
  {
    id: 'microBreakout',
    name: 'Micro breakout',
    summary: 'Buys a close above the last 15 minutes’ high on heavy volume, above VWAP, with the short trend up. Stop under the bar.',
    params: [p('range', 'Breakout of the last, bars', 5, 60, 1, 'The high it must close above'), p('volMult', 'Volume, × average', 1, 5, 0.1, 'The breakout bar against the 20-bar average'), p('rr', 'Target, × risk', 0.5, 5, 0.1, 'Target distance as a multiple of the stop distance')],
    defaults: { range: 15, volMult: 2, rr: 1.5 },
  },
  {
    id: 'dipUptrend',
    name: 'Dip in an uptrend',
    summary: 'Buys a sharp 1–2 minute dip (2-bar RSI very low) while the stock holds above VWAP and its 20-bar average rises.',
    params: [p('rsiMax', '2-bar RSI under', 2, 30, 1, 'How oversold the dip must be'), p('atrMult', 'Stop, × ATR', 0.5, 4, 0.1, 'Stop distance in 14-bar ATRs')],
    defaults: { rsiMax: 10, atrMult: 1.5 },
  },
]
export const autoStrategyInfo = (id: string) => AUTO_STRATEGY_INFO.find((s) => s.id === id)

export interface AutoBot {
  name: string
  strategy: AutoStrategyId
  list: AutoListId
  enabled: boolean
  params: Record<string, number>
  /** Risk per trade is multiplied by this (the $1 to $5 bots start at half) */
  sizeMult: number
}
export interface AutoLimits {
  /** Most money in auto positions at once */
  maxTotal: number
  maxPosition: number
  riskPerTrade: number
  /** Realized + unrealized, after fees; reached, auto-bots sell everything and stop for the day */
  dailyLoss: number
  perHour: number
  perDay: number
  maxOpen: number
  /** Minutes a symbol is left alone after a losing auto trade */
  pauseMin: number
  /** Smallest profit after fees and spread a trade must aim for */
  minNet: number
  /** Minutes a position may be held before it is sold at market */
  holdMin: number
}
export interface AutoFees {
  plan: 'fixed' | 'tiered'
  /** Exchange and regulatory fees on top, per share per side */
  extraPerShare: number
}
/** Your changes to the lists: your own auto list, and symbols always added to (pin) or kept off (block) a scanner list. */
export interface AutoLists {
  mine: string[]
  pin: Record<ScannerListId, string[]>
  block: Record<ScannerListId, string[]>
}
export interface AutoSettings {
  on: boolean
  /** Auto-bots may trade a live account (also needs the general live unlock) */
  live: boolean
  fees: AutoFees
  limits: AutoLimits
  bots: Record<string, AutoBot>
  lists: AutoLists
}

const LIMIT_RANGES: Record<keyof AutoLimits, [number, number, number, boolean]> = {
  maxTotal: [100, 100_000, 5000, false],
  maxPosition: [50, 50_000, 2000, false],
  riskPerTrade: [1, 1000, 15, false],
  dailyLoss: [10, 10_000, 100, false],
  perHour: [1, 100, 20, true],
  perDay: [1, 500, 100, true],
  maxOpen: [1, 10, 3, true],
  pauseMin: [0, 120, 15, true],
  minNet: [0.5, 100, 1, false],
  holdMin: [1, 60, 20, true],
}
export const AUTO_LIMIT_RANGES = LIMIT_RANGES

export function defaultAuto(): AutoSettings {
  const bots: Record<string, AutoBot> = {}
  for (const s of AUTO_STRATEGY_INFO)
    for (const list of AUTO_LISTS)
      bots[`a-${s.id.toLowerCase()}-${list === 'a-penny' ? 'penny' : 'mid'}`] = { name: `${s.name}, ${AUTO_LIST_LABEL[list]}`, strategy: s.id, list, enabled: false, params: { ...s.defaults }, sizeMult: list === 'a-penny' ? 0.5 : 1 }
  const limits = Object.fromEntries(Object.entries(LIMIT_RANGES).map(([k, r]) => [k, r[2]])) as unknown as AutoLimits
  return { on: false, live: false, fees: { plan: 'fixed', extraPerShare: 0.002 }, limits, bots, lists: { mine: [], pin: { 'a-penny': [], 'a-mid': [] }, block: { 'a-penny': [], 'a-mid': [] } } }
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
const BOT_ID = /^[a-z0-9-]{1,40}$/

/** Auto settings as stored or sent, made safe: numbers in range, unknown strategies and lists dropped. */
export function cleanAuto(raw: unknown): AutoSettings {
  const d = defaultAuto()
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof AutoSettings, unknown>>
  const l = (r.limits && typeof r.limits === 'object' ? r.limits : {}) as Record<string, unknown>
  const limits = Object.fromEntries(
    Object.entries(LIMIT_RANGES).map(([k, [lo, hi, def, round]]) => {
      const v = clamp(l[k], lo, hi, def)
      return [k, round ? Math.round(v) : v]
    }),
  ) as unknown as AutoLimits
  const f = (r.fees && typeof r.fees === 'object' ? r.fees : {}) as Partial<Record<keyof AutoFees, unknown>>
  let bots = d.bots
  if (r.bots && typeof r.bots === 'object') {
    bots = {}
    for (const [id, v] of Object.entries(r.bots as Record<string, unknown>)) {
      const b = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof AutoBot, unknown>>
      const info = autoStrategyInfo(String(b.strategy))
      if (!BOT_ID.test(id) || !info || !ALL_AUTO_LISTS.includes(b.list as AutoListId)) continue
      const params = (b.params && typeof b.params === 'object' ? b.params : {}) as Record<string, unknown>
      bots[id] = {
        name: typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : info.name,
        strategy: info.id,
        list: b.list as AutoListId,
        enabled: b.enabled === true,
        params: Object.fromEntries(info.params.map((x) => [x.key, clamp(params[x.key], x.min, x.max, info.defaults[x.key])])),
        sizeMult: clamp(b.sizeMult, 0.1, 2, 1),
      }
    }
  }
  return {
    on: r.on === true,
    live: r.live === true,
    fees: { plan: f.plan === 'tiered' ? 'tiered' : 'fixed', extraPerShare: clamp(f.extraPerShare, 0, 0.05, d.fees.extraPerShare) },
    limits,
    bots,
    lists: cleanLists(r.lists),
  }
}

const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
function cleanLists(raw: unknown): AutoLists {
  const r = obj(raw)
  const per = (v: unknown) => Object.fromEntries(AUTO_LISTS.map((l) => [l, cleanSymbols(obj(v)[l], AUTO_LIST_MAX)])) as Record<ScannerListId, string[]>
  return { mine: cleanSymbols(r.mine, AUTO_LIST_MAX), pin: per(r.pin), block: per(r.block) }
}

/** Today's lists as the auto-bots trade them: on a scanner list pins first, then the scanner's stocks; blocks removed. */
export function effectiveLists(saved: Record<string, string[] | undefined>, l: AutoLists): Record<AutoListId, string[]> {
  const out = { 'a-mine': [...l.mine] } as Record<AutoListId, string[]>
  for (const list of AUTO_LISTS) {
    const blocked = new Set(l.block[list])
    out[list] = [...new Set([...l.pin[list], ...(saved[list] ?? [])])].filter((s) => !blocked.has(s))
  }
  return out
}

const cents = (v: number) => Math.round(v * 100) / 100
/** IBKR's commission for one side: per share with a minimum, capped at 1% of the trade's value; plus the extra charge. */
export function sideFee(shares: number, price: number, f: AutoFees): number {
  if (shares <= 0) return 0
  const [perShare, min] = f.plan === 'tiered' ? [0.0035, 0.35] : [0.005, 1]
  const commission = Math.min(Math.max(shares * perShare, min), shares * price * 0.01)
  return cents(commission) + shares * f.extraPerShare
}
/** Fees to buy at `entry` and sell at `exit`. */
export const roundTrip = (shares: number, entry: number, exit: number, f: AutoFees) => sideFee(shares, entry, f) + sideFee(shares, exit, f)

export interface EntryCheck {
  ok: boolean
  reason: 'fees' | 'spread' | 'size' | null
  shares: number
  /** Profit at the target after fees and the spread */
  net: number
}
/**
 * Whether a setup is worth sending: the spread is within the list's limit, at least 1 share fits the risk, position
 * and `room` limits, and the target's profit after round-trip fees and the spread reaches the minimum.
 */
export function entryCheck(s: { entry: number; stop: number; target: number; bid: number; ask: number; list: AutoListId }, room: number, a: AutoSettings, sizeMult: number): EntryCheck {
  const mid = (s.bid + s.ask) / 2
  const spread = s.ask - s.bid
  if (!(s.bid > 0 && s.ask >= s.bid) || spread / mid > spreadMax(s.list, mid) + 1e-12) return { ok: false, reason: 'spread', shares: 0, net: 0 }
  const risk = s.entry - s.stop
  const shares = risk > 0 ? Math.floor(Math.min((a.limits.riskPerTrade * sizeMult) / risk, a.limits.maxPosition / s.ask, room / s.ask) + 1e-9) : 0
  if (shares < 1) return { ok: false, reason: 'size', shares: 0, net: 0 }
  const net = (s.target - s.entry) * shares - roundTrip(shares, s.ask, s.target, a.fees) - spread * shares
  return net >= a.limits.minNet ? { ok: true, reason: null, shares, net } : { ok: false, reason: 'fees', shares, net }
}

export interface AutoState {
  tradesLastHour: number
  tradesToday: number
  open: number
  inPositions: number
  dayPnl: number
  stoppedToday: boolean
}
const usd0 = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
/** Why no new auto entry may be made now under the auto limits; empty when one may. */
export function autoBlocks(st: AutoState, l: AutoLimits): string[] {
  const out: string[] = []
  if (st.stoppedToday || st.dayPnl <= -l.dailyLoss) out.push(`The auto daily loss stop (${usd0(l.dailyLoss)}) was reached: auto-bots are off until tomorrow.`)
  if (st.tradesLastHour >= l.perHour) out.push(`${st.tradesLastHour} trades in the last hour (limit ${l.perHour}).`)
  if (st.tradesToday >= l.perDay) out.push(`${st.tradesToday} trades today (limit ${l.perDay}).`)
  if (st.open >= l.maxOpen) out.push(`${st.open} positions open (limit ${l.maxOpen}).`)
  if (st.inPositions >= l.maxTotal) out.push(`${usd0(st.inPositions)} in auto positions (limit ${usd0(l.maxTotal)}).`)
  return out
}

export interface GateInput {
  paper: boolean
  liveUnlocked: boolean
  autoLive: boolean
  netLiq: number | null
  halted: boolean
  connected: boolean
  realtime: boolean
  /** Minutes since midnight, New York time */
  etMin: number
  weekday: boolean
}
export const AUTO_FROM_MIN = 9 * 60 + 35
export const AUTO_UNTIL_MIN = 15 * 60 + 45
/** Null when auto-bots may open trades now; otherwise the reason, as shown on the Auto tab. */
export function autoGate(g: GateInput): string | null {
  if (g.halted) return 'Trading is halted (kill switch).'
  if (!g.connected) return 'Not connected to TWS.'
  if (!g.paper) {
    if (!g.liveUnlocked || !g.autoLive) return 'This is a live account: auto-bots stay off until live trading is unlocked in Settings and "Let auto-bots trade live" is on.'
    if (g.netLiq == null || g.netLiq < 25_000) return 'Live account under $25,000: the day-trade rule allows 3 day trades in 5 days, so auto-bots stay off.'
  }
  if (!g.realtime)
    return g.paper
      ? "No real-time data from TWS: auto-bots never trade on delayed prices. A paper account gets real-time data only from your live account's subscriptions: in IBKR's Client Portal, Settings → Paper Trading Account → share real-time market data → Yes, then log TWS out and back in. While the live account is logged in on another device, the paper login gets delayed data."
      : 'No real-time data from TWS: auto-bots never trade on delayed prices.'
  if (!g.weekday || g.etMin < AUTO_FROM_MIN) return 'Auto-bots start at 9:35 am ET, once the first lists are built.'
  if (g.etMin >= AUTO_UNTIL_MIN) return 'No new auto entries after 3:45 pm ET.'
  return null
}

/** Null when a bot may be switched on for a live account; otherwise what is missing. */
export function liveReady(b: { backtest: { at: number; net: number } | null; paperDays: number; paperNet: number }, now: number): string | null {
  if (!b.backtest) return 'Run a backtest first: live needs a backtest that made money after fees.'
  if (now - b.backtest.at > 30 * 864e5) return 'The last backtest is older than 30 days: run it again.'
  if (b.backtest.net <= 0) return 'The last backtest lost money after fees.'
  if (b.paperDays < 5) return `Live needs at least 5 trading days on paper (${b.paperDays} so far).`
  if (b.paperNet <= 0) return 'Its paper trades lost money after fees.'
  return null
}
