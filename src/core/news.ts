import { cleanSymbols } from './groups'
import type { Limits } from './types'

/**
 * Headlines into signals: rules of words with weights the owner edits, a market score from the last day's market-wide
 * headlines and the crypto mood, the outlook it suggests, and which stocks have bad news. No network here.
 */

/** Words or phrases (alternatives split by "|", whole words, any case) and what a headline matching them adds. */
export interface NewsRule {
  id: string
  words: string
  /** −5 to +5 */
  weight: number
  /** A matching headline counts toward the market score */
  market: boolean
}

export type Outlook = 'bullish' | 'neutral' | 'cautious' | 'riskoff'
export const OUTLOOKS: Outlook[] = ['bullish', 'neutral', 'cautious', 'riskoff']
export const OUTLOOK_LABEL: Record<Outlook, string> = { bullish: 'Bullish', neutral: 'Neutral', cautious: 'Cautious', riskoff: 'Risk-off' }

export interface NewsSettings {
  rules: NewsRule[]
  /** Stocks whose headlines count as market-wide (mega-cap leaders) */
  movers: string[]
  /** A stock with a headline scoring this or lower in the last day is skipped */
  badScore: number
  /** Under Cautious, the per-trade risk and the largest position are multiplied by this */
  cautiousScale: number
  /** Lower the dial by itself when the news suggests more caution (never raise it) */
  autoCaution: boolean
  /** How much the crypto mood counts in the market score; 0 = not at all */
  cryptoWeight: number
  /** Market score at or over `bullish`: Bullish; over `cautious`: Neutral; over `riskoff`: Cautious; else Risk-off */
  thresholds: { bullish: number; cautious: number; riskoff: number }
}

export const MAX_NEWS_RULES = 60

const r = (id: string, words: string, weight: number, market = false): NewsRule => ({ id, words, weight, market })
export const DEFAULT_NEWS: NewsSettings = {
  rules: [
    r('downgrade', 'downgrade|downgrades|downgraded|cut to sell', -2),
    r('guidance-cut', 'guidance cut|cuts guidance|lowers guidance|cuts outlook|lowers outlook|slashes outlook', -3),
    r('misses', 'misses estimates|missed estimates|misses expectations|falls short of estimates', -2),
    r('sec', 'SEC probe|SEC investigation|SEC charges|SEC sues', -3),
    r('probe', 'investigation|probe|subpoena', -2),
    r('halt', 'halted|trading halt|halts trading', -3),
    r('lawsuit', 'lawsuit|sued|class action', -1),
    r('recall', 'recall|recalls', -2),
    r('bankruptcy', 'bankruptcy|bankrupt|chapter 11', -5),
    r('offering', 'public offering|stock offering|share offering|dilution', -2),
    r('plunge', 'plunge|plunges|plummets|tumbles|sinks', -1),
    r('upgrade', 'upgrade|upgrades|upgraded', 2),
    r('beats', 'beats estimates|tops estimates|beats expectations|tops expectations', 2),
    r('raises-guidance', 'raises guidance|raises outlook|boosts guidance|lifts guidance', 2),
    r('record', 'record revenue|record sales|record quarter', 1),
    r('soars', 'soars|surges|jumps|rallies', 1),
    r('fed', 'Fed|Federal Reserve|Powell|FOMC', 0, true),
    r('rate-cut', 'rate cut|rate cuts|cuts rates|lowers rates', 2, true),
    r('rate-hike', 'rate hike|rate hikes|raises rates|hikes rates', -2, true),
    r('recession', 'recession', -3, true),
    r('tariff', 'tariff|tariffs|trade war', -2, true),
    r('selloff', 'selloff|sell-off|market crash|correction', -2, true),
    r('inflation', 'hot inflation|inflation rises|inflation jumps|CPI rises', -2, true),
  ],
  movers: ['NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'META', 'TSLA'],
  badScore: -3,
  cautiousScale: 0.5,
  autoCaution: false,
  cryptoWeight: 1,
  thresholds: { bullish: 4, cautious: -4, riskoff: -10 },
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

export function cleanNews(raw: unknown): NewsSettings {
  const d = DEFAULT_NEWS
  const x = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof NewsSettings, unknown>>
  const rules: NewsRule[] = []
  if (Array.isArray(x.rules)) {
    for (const v of x.rules) {
      if (rules.length >= MAX_NEWS_RULES) break
      const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof NewsRule, unknown>>
      const words = typeof o.words === 'string' ? o.words.trim().slice(0, 120) : ''
      if (typeof o.id !== 'string' || !/^[a-z0-9-]{1,40}$/i.test(o.id) || rules.some((q) => q.id === o.id) || !words.replace(/\|/g, '').trim()) continue
      rules.push({ id: o.id, words, weight: Math.round(clamp(o.weight, -5, 5, 0)), market: o.market === true })
    }
  }
  const t = (x.thresholds && typeof x.thresholds === 'object' ? x.thresholds : {}) as Partial<NewsSettings['thresholds']>
  const cautious = Math.round(clamp(t.cautious, -50, -1, d.thresholds.cautious))
  let riskoff = Math.round(clamp(t.riskoff, -100, -2, d.thresholds.riskoff))
  if (riskoff >= cautious) riskoff = cautious - 1
  return {
    rules: Array.isArray(x.rules) ? rules : d.rules.map((q) => ({ ...q })),
    movers: Array.isArray(x.movers) ? cleanSymbols(x.movers, 20) : [...d.movers],
    badScore: Math.round(clamp(x.badScore, -20, -1, d.badScore)),
    cautiousScale: Math.round(clamp(x.cautiousScale, 0.1, 0.9, d.cautiousScale) * 100) / 100,
    autoCaution: x.autoCaution === true,
    cryptoWeight: clamp(x.cryptoWeight, 0, 3, d.cryptoWeight),
    thresholds: { bullish: Math.round(clamp(t.bullish, 1, 50, d.thresholds.bullish)), cautious, riskoff },
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const patterns = new Map<string, RegExp>()
function pattern(words: string): RegExp {
  let p = patterns.get(words)
  if (!p) {
    const alts = words.split('|').map((w) => w.trim()).filter(Boolean).map((w) => escape(w).replace(/\s+/g, '\\s+'))
    // Lookarounds instead of \b, so words that start or end with a symbol ("S&P 500 (SPX)") still match.
    p = new RegExp(`(?<![\\w])(?:${alts.join('|')})(?![\\w])`, 'i')
    patterns.set(words, p)
  }
  return p
}

/** A headline's score: the sum of the rules it matches, each rule once. */
export function scoreHeadline(title: string, rules: NewsRule[]): { score: number; matched: string[]; market: boolean } {
  let score = 0
  let market = false
  const matched: string[] = []
  for (const q of rules) {
    if (!pattern(q.words).test(title)) continue
    score += q.weight
    market ||= q.market
    matched.push(q.words)
  }
  return { score, matched, market }
}

/** A stored headline. `symbol` is the stock whose feed it came from; null for the market feed. */
export interface Headline {
  id: string
  at: number
  symbol: string | null
  title: string
  link: string
  source: string
  score: number
  matched: string[]
  /** From the market or a mover's feed, or matched a market rule */
  market: boolean
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
      e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m),
    )
    .replace(/\s+/g, ' ')
    .trim()
}
const tag = (item: string, name: string) => {
  const m = item.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? decode(m[1]) : ''
}
const host = (link: string) => {
  try {
    return new URL(link).host
  } catch {
    return ''
  }
}

/** The items of an RSS feed; an item without a title, an http link or a date is skipped. */
export function parseRss(xml: string): { title: string; link: string; at: number; source: string }[] {
  const out: { title: string; link: string; at: number; source: string }[] = []
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const title = tag(m[1], 'title')
    const link = tag(m[1], 'link')
    const at = Date.parse(tag(m[1], 'pubDate'))
    if (!title || !/^https?:\/\//.test(link) || !Number.isFinite(at)) continue
    out.push({ title, link, at, source: tag(m[1], 'source') || host(link) })
  }
  return out
}

export interface CryptoMood {
  /** Crypto Fear & Greed index, 0 (extreme fear) to 100 (extreme greed) */
  fng: number | null
  btc24h: number | null
  eth24h: number | null
  /** CoinGecko's trending coins, by symbol */
  trending: string[]
}

/** Fear under 25 and a BTC fall of more than 5% in a day each count −1, greed over 75 counts +1, times the weight. */
export function cryptoScore(m: CryptoMood, weight: number): number {
  let s = 0
  if (m.fng != null) s += m.fng < 25 ? -1 : m.fng > 75 ? 1 : 0
  if (m.btc24h != null && m.btc24h < -5) s -= 1
  return s * weight + 0 // + 0 turns −0 into 0
}

const DAY = 864e5
const ET_WEEKDAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' })
/**
 * Where "the last day" of news starts: 24 hours back, moved further back past a weekend so Friday's news still counts
 * at Monday's open. Holidays are not skipped.
 */
export function newsDayStart(now: number): number {
  let t = now - DAY
  for (let i = 0; i < 3 && /^(Sat|Sun)/.test(ET_WEEKDAY.format(t)); i++) t -= DAY
  return t
}

/** The last day's market-wide headline scores plus the crypto part. A story in several feeds counts once. */
export function marketScore(headlines: Headline[], crypto: CryptoMood, s: NewsSettings, now: number): { score: number; news: number; crypto: number } {
  const seen = new Set<string>()
  const since = newsDayStart(now)
  let news = 0
  for (const x of headlines) {
    if (!x.market || x.at < since || x.at > now + 60e3 || seen.has(x.link)) continue
    seen.add(x.link)
    news += x.score
  }
  const c = cryptoScore(crypto, s.cryptoWeight)
  return { score: news + c, news, crypto: c }
}

export function suggestOutlook(score: number, t: NewsSettings['thresholds']): Outlook {
  if (score >= t.bullish) return 'bullish'
  if (score > t.cautious) return 'neutral'
  if (score > t.riskoff) return 'cautious'
  return 'riskoff'
}

/** Whether level a is more careful than level b. */
export const moreCareful = (a: Outlook, b: Outlook) => OUTLOOKS.indexOf(a) > OUTLOOKS.indexOf(b)

/** Stocks with a headline at or under the bad score in the last day, each with its worst headline. */
export function badNews(headlines: Headline[], s: NewsSettings, now: number): Map<string, Headline> {
  const out = new Map<string, Headline>()
  const since = newsDayStart(now)
  for (const x of headlines) {
    if (!x.symbol || x.score > s.badScore || x.at < since) continue
    const was = out.get(x.symbol)
    if (!was || x.score < was.score) out.set(x.symbol, x)
  }
  return out
}

/** The limits a proposal is sized with under a level: Cautious scales the per-trade risk and the largest position. */
export function outlookLimits<L extends Pick<Limits, 'riskPerTrade' | 'maxPosition'>>(level: Outlook, limits: L, s: Pick<NewsSettings, 'cautiousScale'>): L {
  if (level !== 'cautious') return limits
  return { ...limits, riskPerTrade: limits.riskPerTrade * s.cautiousScale, maxPosition: limits.maxPosition * s.cautiousScale }
}

/** What the bots read from the news before proposing and approving. */
export interface NewsGate {
  outlook: Outlook
  /** Stocks with bad news in the last day, each with its worst headline */
  bad: Map<string, Headline>
}
