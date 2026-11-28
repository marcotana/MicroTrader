import { BOTS, botParams } from './bots'
import { cleanSymbols, type Universe } from './groups'
import { DEFAULT_LIMITS, type Limits } from './types'

export { MARKET_SYMBOL } from './groups'

/** What a bot watches (its groups, plus extra symbols, minus excluded ones), whether it's on, and its numbers. */
export interface BotSettings extends Universe {
  enabled: boolean
  params: Record<string, number>
}

export interface Settings {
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
  /** The entry limit is placed this far above the proposal's price, percent, so it fills in a moving market */
  entryBufferPct: number
}

/**
 * The first "My watchlist" group: your three (RXRX, SOUN, SERV) plus four liquid, high-beta names popular with retail
 * traders that tend to move with them (IONQ, RKLB, ACHR, BBAI). QQQ is the market gauge, not traded.
 */
export const START_WATCHLIST = ['RXRX', 'SOUN', 'SERV', 'IONQ', 'RKLB', 'ACHR', 'BBAI']
/** The id of the "My watchlist" group, which every bot watches to begin with. */
export const MY_WATCHLIST = 'mine'

export function defaultSettings(): Settings {
  return {
    limits: { ...DEFAULT_LIMITS },
    bots: Object.fromEntries(BOTS.map((b) => [b.id, { enabled: true, groups: [MY_WATCHLIST], extra: [], exclude: [], params: { ...b.defaults } }])),
    port: 7497,
    clientId: 17,
    liveUnlocked: false,
    halted: false,
    scanner: false,
    entryBufferPct: 0.2,
  }
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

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
  return {
    limits: {
      maxPosition: clamp(l.maxPosition, 50, 50_000, d.limits.maxPosition),
      maxTotal: clamp(l.maxTotal, 50, 200_000, d.limits.maxTotal),
      dailyLoss: clamp(l.dailyLoss, 10, 10_000, d.limits.dailyLoss),
      riskPerTrade: clamp(l.riskPerTrade, 5, 5_000, d.limits.riskPerTrade),
      maxTradesPerDay: Math.round(clamp(l.maxTradesPerDay, 1, 50, d.limits.maxTradesPerDay)),
      proposalTtlMin: clamp(l.proposalTtlMin, 1, 120, d.limits.proposalTtlMin),
      maxDriftPct: clamp(l.maxDriftPct, 0.1, 5, d.limits.maxDriftPct),
    },
    bots: Object.fromEntries(
      BOTS.map((b) => {
        const s = r.bots?.[b.id]
        const groups = s && 'groups' in s ? ids(s.groups).filter((g) => !knownGroups || knownGroups.has(g)) : s ? [] : [MY_WATCHLIST]
        return [b.id, { enabled: typeof s?.enabled === 'boolean' ? s.enabled : true, groups, extra: cleanSymbols(s?.extra, 100), exclude: cleanSymbols(s?.exclude, 100), params: botParams(b, s?.params) }]
      }),
    ),
    port: r.port === 7496 || r.port === 7497 || r.port === 4001 || r.port === 4002 ? r.port : d.port,
    clientId: Math.round(clamp(r.clientId, 0, 999, d.clientId)),
    liveUnlocked: r.liveUnlocked === true,
    halted: r.halted === true,
    scanner: r.scanner === true,
    entryBufferPct: clamp(r.entryBufferPct, 0, 2, d.entryBufferPct),
  }
}
