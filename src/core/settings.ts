import { BOTS, botParams } from './bots'
import { DEFAULT_LIMITS, type Limits } from './types'

export interface BotSettings {
  enabled: boolean
  /** Symbols this bot watches (a subset of the watchlist) */
  symbols: string[]
  params: Record<string, number>
}

export interface Settings {
  limits: Limits
  watchlist: string[]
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
 * The starting watchlist: your three (RXRX, SOUN, SERV) plus four liquid, high-beta names popular with retail traders
 * that tend to move with them (IONQ, RKLB, ACHR, BBAI). QQQ is the market gauge, not traded.
 */
export const START_WATCHLIST = ['RXRX', 'SOUN', 'SERV', 'IONQ', 'RKLB', 'ACHR', 'BBAI']
export const MARKET_SYMBOL = 'QQQ'

export function defaultSettings(): Settings {
  return {
    limits: { ...DEFAULT_LIMITS },
    watchlist: [...START_WATCHLIST],
    bots: Object.fromEntries(BOTS.map((b) => [b.id, { enabled: true, symbols: [...START_WATCHLIST], params: { ...b.defaults } }])),
    port: 7497,
    clientId: 17,
    liveUnlocked: false,
    halted: false,
    scanner: false,
    entryBufferPct: 0.2,
  }
}

const SYMBOL = /^[A-Z][A-Z.]{0,5}$/
const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

/** Settings as stored or sent, made safe: unknown keys dropped, numbers kept in range, symbols checked. */
export function cleanSettings(raw: unknown): Settings {
  const d = defaultSettings()
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>
  const l = (r.limits ?? {}) as Partial<Limits>
  const watchlist = Array.isArray(r.watchlist) ? [...new Set(r.watchlist.map((s) => String(s).trim().toUpperCase()).filter((s) => SYMBOL.test(s)))].slice(0, 30) : d.watchlist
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
    watchlist,
    bots: Object.fromEntries(
      BOTS.map((b) => {
        const s = r.bots?.[b.id]
        return [b.id, { enabled: typeof s?.enabled === 'boolean' ? s.enabled : true, symbols: Array.isArray(s?.symbols) ? s.symbols.filter((x) => watchlist.includes(x)) : [...watchlist], params: botParams(b, s?.params) }]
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
