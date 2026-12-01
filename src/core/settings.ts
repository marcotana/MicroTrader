import { cleanAuto, defaultAuto, type AutoSettings } from './auto'
import { BOTS } from './bots'
import { DEFAULT_SCAN_LIMITS, INTRADAY_BUDGET, MAX_SCAN_LIMIT, SWING_CAP, cleanSymbols, type Universe } from './groups'
import { PROFILES, STRATEGIES, startingBot, strategyById, strategyParams, type Profile } from './strategies'
import { DEFAULT_LIMITS, type Limits } from './types'
import { cleanNews, type NewsSettings } from './news'

export { MARKET_SYMBOL } from './groups'

/**
 * One of the owner's bots: an instance of a strategy with its own name, style label, numbers, risk and what it watches
 * (its groups, plus extra symbols, minus excluded ones). Keyed by id in Settings.bots; the first five keep their
 * strategy's id, so older proposals and trades still point at them.
 */
export interface BotSettings extends Universe {
  name: string
  strategy: string
  profile: Profile
  enabled: boolean
  params: Record<string, number>
  /** Share of the per-trade risk limit this bot uses, 0.25 to 1 */
  riskMult: number
  /** This bot's own spending caps; null = no cap of its own */
  caps: BotCaps
  /** The stop trails the price by the trade's starting risk */
  trailing: boolean
  /** Intraday: sell when the strategy says its setup failed */
  exitOnReversal: boolean
}

export interface BotCaps {
  /** Most this bot has in the market at once, at cost, dollars */
  budget: number | null
  /** Most new money a calendar day / week / month (ET), dollars */
  perDay: number | null
  perWeek: number | null
  perMonth: number | null
  maxOpen: number | null
  maxTradesDay: number | null
}
export const NO_CAPS: BotCaps = { budget: null, perDay: null, perWeek: null, perMonth: null, maxOpen: null, maxTradesDay: null }

export type LossWindow = 'day' | 'week' | 'month'
/** A loss limit, as in CryptoTrade: who it covers, over which calendar window, how much may be lost, and what it does. */
export interface LossRule {
  id: string
  on: boolean
  scope: 'all' | 'bot' | 'symbol'
  /** Bot id, symbol, or '' for all */
  target: string
  window: LossWindow
  maxLoss: number
  /** Also sell the trades it covers when reached */
  sell: boolean
  /** 'window': only the gain or loss since the window started; 'whole': the whole trade's P&L */
  count: 'window' | 'whole'
}
export const MAX_RULES = 30

export interface Settings {
  /** 2 = bots are instances of strategies */
  version: 2
  limits: Limits
  bots: Record<string, BotSettings>
  /** TWS socket: 7497 paper, 7496 live */
  port: number
  clientId: number
  /** Live orders stay blocked until this is on */
  liveUnlocked: boolean
  /** Kill switch: no new orders */
  halted: boolean
  /** Scan the watchlist during market hours */
  scanner: boolean
  /** Minutes between scans while the market is open, one of SCAN_EVERY */
  scanEveryMin: number
  /** The entry limit is placed this far above the proposal's price, percent, so it fills in a moving market */
  entryBufferPct: number
  /** Most symbols all intraday bots together read every 5 minutes, and all swing bots together near the close */
  scanLimits: { intraday: number; swing: number }
  lossRules: LossRule[]
  /** No bot buys a stock for 31 days after an app trade in it closed at a loss */
  avoidWashSales: boolean
  /** News rules and how the outlook dial behaves (the dial itself is kept apart, like the kill switch) */
  news: NewsSettings
  /** Auto-bots: their own switch, limits, fee model and bots */
  auto: AutoSettings
}

/**
 * The first "My watchlist" group: your three (RXRX, SOUN, SERV) plus four liquid, high-beta names popular with retail
 * traders that tend to move with them (IONQ, RKLB, ACHR, BBAI). QQQ is the market gauge, not traded.
 */
export const START_WATCHLIST = ['RXRX', 'SOUN', 'SERV', 'IONQ', 'RKLB', 'ACHR', 'BBAI']
/** The id of the "My watchlist" group, which every bot watches to begin with. */
export const MY_WATCHLIST = 'mine'

/** The starter bots for the newer strategies, added turned off; aggressive ones watch a fresh daily list. */
export const STARTER_BOTS: Record<string, Pick<BotSettings, 'groups'>> = {
  momentum: { groups: ['d-volume'] },
  gapgo: { groups: ['d-gappers'] },
  sma50pull: { groups: ['sp500'] },
  trend200: { groups: ['sp500'] },
  dividend: { groups: ['sp500'] },
}
/** The scan intervals offered, in minutes: whole 5-minute bars, so each scan reads a bar that just closed. */
export const SCAN_EVERY = [5, 10, 15, 30, 60]
/** Most bots kept; past this, the newest are dropped. */
export const MAX_BOTS = 30
const BOT_ID = /^[a-z0-9-]{1,40}$/

/** One of the first five bots as it starts: on, watching My watchlist, at the strategy's defaults and full risk. */
const firstBot = (id: string): BotSettings => {
  const s = strategyById(id)!
  return { name: s.name, strategy: id, profile: s.suggests, enabled: true, groups: [MY_WATCHLIST], extra: [], exclude: [], params: { ...s.defaults }, riskMult: 1, caps: { ...NO_CAPS }, trailing: false, exitOnReversal: false }
}
/** A starter bot for a newer strategy: off, with its style's numbers and risk. */
const starterBot = (id: string): BotSettings => {
  const s = strategyById(id)!
  return { name: s.name, strategy: id, profile: s.suggests, enabled: false, groups: [...STARTER_BOTS[id].groups], extra: [], exclude: [], ...startingBot(s, s.suggests), caps: { ...NO_CAPS }, trailing: false, exitOnReversal: false }
}

export function defaultSettings(): Settings {
  return {
    version: 2,
    limits: { ...DEFAULT_LIMITS },
    bots: Object.fromEntries([...BOTS.map((b) => [b.id, firstBot(b.id)]), ...Object.keys(STARTER_BOTS).map((id) => [id, starterBot(id)])]),
    port: 7497,
    clientId: 17,
    liveUnlocked: false,
    halted: false,
    scanner: false,
    scanEveryMin: 5,
    entryBufferPct: 0.2,
    scanLimits: { ...DEFAULT_SCAN_LIMITS },
    lossRules: [],
    avoidWashSales: false,
    news: cleanNews(undefined),
    auto: defaultAuto(),
  }
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
/** An optional cap: a positive number kept in range, anything else no cap. */
const cap = (v: unknown, lo: number, hi: number, round = false): number | null => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null
  const n = Math.min(hi, Math.max(lo, v))
  return round ? Math.round(n) : n
}
function cleanCaps(v: unknown): BotCaps {
  const c = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof BotCaps, unknown>>
  return {
    budget: cap(c.budget, 1, 1_000_000),
    perDay: cap(c.perDay, 1, 1_000_000),
    perWeek: cap(c.perWeek, 1, 1_000_000),
    perMonth: cap(c.perMonth, 1, 1_000_000),
    maxOpen: cap(c.maxOpen, 1, 50, true),
    maxTradesDay: cap(c.maxTradesDay, 1, 50, true),
  }
}
const WINDOWS: LossWindow[] = ['day', 'week', 'month']
function cleanRules(v: unknown, bots: Record<string, BotSettings>): LossRule[] {
  const out: LossRule[] = []
  for (const r of Array.isArray(v) ? v : []) {
    if (out.length >= MAX_RULES || !r || typeof r !== 'object') break
    const x = r as Partial<Record<keyof LossRule, unknown>>
    if (typeof x.id !== 'string' || !/^[a-z0-9-]{1,40}$/i.test(x.id) || out.some((o) => o.id === x.id)) continue
    let target = ''
    if (x.scope === 'bot') {
      if (typeof x.target !== 'string' || !bots[x.target]) continue
      target = x.target
    } else if (x.scope === 'symbol') {
      target = cleanSymbols([x.target])[0] ?? ''
      if (!target) continue
    } else if (x.scope !== 'all') continue
    out.push({
      id: x.id,
      on: x.on !== false,
      scope: x.scope,
      target,
      window: WINDOWS.includes(x.window as LossWindow) ? (x.window as LossWindow) : 'day',
      maxLoss: clamp(x.maxLoss, 1, 100_000, 100),
      sell: x.sell === true,
      count: x.count === 'whole' ? 'whole' : 'window',
    })
  }
  return out
}

/** A bot's name: from settings, else its strategy's, else the id (a deleted bot's old trades). */
export function botName(s: Pick<Settings, 'bots'>, id: string, strategy?: string): string {
  return s.bots[id]?.name ?? (strategy ? strategyById(strategy)?.name : undefined) ?? id
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && /^[a-z0-9-]{1,40}$/.test(x)))] : [])

/**
 * Settings saved before groups existed had a `watchlist` and a `symbols` list per bot. Returns them in the new shape,
 * with the old watchlist so it can become the "My watchlist" group; `watchlist` is null when there is nothing to move.
 * A bot that watched the whole watchlist watches the group; one that watched part of it gets those as extra symbols.
 */
export function migrateLegacy(raw: unknown): { raw: unknown; watchlist: string[] | null } {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || !Array.isArray(r.watchlist)) return { raw, watchlist: null }
  const watchlist = cleanSymbols(r.watchlist)
  const all = new Set(watchlist)
  const bots: Record<string, unknown> = {}
  for (const [id, b] of Object.entries((r.bots ?? {}) as Record<string, Record<string, unknown>>)) {
    const { symbols, ...rest } = b ?? {}
    const list = cleanSymbols(symbols)
    const whole = list.length === all.size && list.every((s) => all.has(s))
    bots[id] = { ...rest, groups: whole ? [MY_WATCHLIST] : [], extra: whole ? [] : list, exclude: [] }
  }
  const { watchlist: _gone, ...next } = r
  return { raw: { ...next, bots }, watchlist }
}

/**
 * Settings as stored or sent, made safe: unknown keys dropped, numbers kept in range, symbols checked. With
 * `knownGroups`, group ids that don't exist are dropped.
 */
export function cleanSettings(raw: unknown, knownGroups?: ReadonlySet<string>): Settings {
  const d = defaultSettings()
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>
  const l = (r.limits ?? {}) as Partial<Limits>
  const bots = cleanBots(r, knownGroups)
  return {
    version: 2,
    limits: {
      maxPosition: clamp(l.maxPosition, 50, 50_000, d.limits.maxPosition),
      maxTotal: clamp(l.maxTotal, 50, 200_000, d.limits.maxTotal),
      dailyLoss: clamp(l.dailyLoss, 10, 10_000, d.limits.dailyLoss),
      riskPerTrade: clamp(l.riskPerTrade, 5, 5_000, d.limits.riskPerTrade),
      maxTradesPerDay: Math.round(clamp(l.maxTradesPerDay, 1, 50, d.limits.maxTradesPerDay)),
      proposalTtlMin: clamp(l.proposalTtlMin, 1, 120, d.limits.proposalTtlMin),
      maxDriftPct: clamp(l.maxDriftPct, 0.1, 5, d.limits.maxDriftPct),
      newPerDay: cap(l.newPerDay, 1, 1_000_000),
      newPerWeek: cap(l.newPerWeek, 1, 1_000_000),
      newPerMonth: cap(l.newPerMonth, 1, 1_000_000),
    },
    bots,
    port: r.port === 7496 || r.port === 7497 || r.port === 4001 || r.port === 4002 ? r.port : d.port,
    clientId: Math.round(clamp(r.clientId, 0, 999, d.clientId)),
    liveUnlocked: r.liveUnlocked === true,
    halted: r.halted === true,
    scanner: r.scanner === true,
    scanEveryMin: SCAN_EVERY.includes(r.scanEveryMin as number) ? (r.scanEveryMin as number) : d.scanEveryMin,
    entryBufferPct: clamp(r.entryBufferPct, 0, 2, d.entryBufferPct),
    scanLimits: {
      intraday: Math.round(clamp(r.scanLimits?.intraday, INTRADAY_BUDGET, MAX_SCAN_LIMIT, d.scanLimits.intraday)),
      swing: Math.round(clamp(r.scanLimits?.swing, SWING_CAP, MAX_SCAN_LIMIT, d.scanLimits.swing)),
    },
    lossRules: cleanRules(r.lossRules, bots),
    avoidWashSales: r.avoidWashSales === true,
    news: cleanNews(r.news),
    auto: cleanAuto(r.auto),
  }
}

/**
 * Bots as stored or sent. Version 2 keeps exactly the bots given (an empty list stays empty). Older settings were keyed
 * by strategy: each of the first five becomes that strategy's bot at full risk, missing ones come back at their
 * defaults, and the starter bots for the newer strategies are added once, turned off.
 */
function cleanBots(r: Partial<Settings>, knownGroups?: ReadonlySet<string>): Record<string, BotSettings> {
  const known = (g: string[]) => g.filter((x) => !knownGroups || knownGroups.has(x))
  const raw = (r.bots && typeof r.bots === 'object' ? r.bots : null) as Record<string, Partial<BotSettings> | undefined> | null
  if (r.version !== 2) {
    if (!raw) return Object.fromEntries(Object.entries(defaultSettings().bots).map(([id, b]) => [id, { ...b, groups: known(b.groups) }]))
    const out: Record<string, BotSettings> = {}
    for (const b of BOTS) {
      const s = raw[b.id]
      const base = firstBot(b.id)
      out[b.id] = cleanBot(s ? { ...s, strategy: b.id, name: base.name, profile: base.profile, riskMult: 1, groups: s && 'groups' in s ? s.groups : [] } : base, knownGroups)!
    }
    for (const id of Object.keys(STARTER_BOTS)) out[id] = { ...starterBot(id), groups: known(STARTER_BOTS[id].groups) }
    return out
  }
  const out: Record<string, BotSettings> = {}
  for (const [id, s] of Object.entries(raw ?? {})) {
    if (Object.keys(out).length >= MAX_BOTS || !BOT_ID.test(id)) continue
    const b = s && cleanBot(s, knownGroups)
    if (b) out[id] = b
  }
  return out
}

function cleanBot(s: Partial<BotSettings>, knownGroups?: ReadonlySet<string>): BotSettings | null {
  const strat = typeof s.strategy === 'string' ? strategyById(s.strategy) : undefined
  if (!strat) return null
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 40) : strat.name
  return {
    name,
    strategy: strat.id,
    profile: PROFILES.includes(s.profile as Profile) ? (s.profile as Profile) : strat.suggests,
    enabled: typeof s.enabled === 'boolean' ? s.enabled : true,
    groups: ids(s.groups).filter((g) => !knownGroups || knownGroups.has(g)),
    extra: cleanSymbols(s.extra, 100),
    exclude: cleanSymbols(s.exclude, 100),
    params: strategyParams(strat, s.params),
    riskMult: Math.round(clamp(s.riskMult, 0.25, 1, 1) * 20) / 20,
    caps: cleanCaps(s.caps),
    trailing: s.trailing === true,
    exitOnReversal: s.exitOnReversal === true,
  }
}

/** Every strategy, for pickers. */
export { STRATEGIES }
