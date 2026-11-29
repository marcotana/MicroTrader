import { createHash } from 'node:crypto'
import { et } from '../src/core/indicators.ts'
import {
  OUTLOOKS,
  OUTLOOK_LABEL,
  badNews,
  marketScore,
  moreCareful,
  parseRss,
  scoreHeadline,
  suggestOutlook,
  type CryptoMood,
  type Headline,
  type NewsGate,
  type Outlook,
} from '../src/core/news.ts'
import type { Settings } from '../src/core/settings.ts'
import type { Db } from './db.ts'
import { yahooSymbol } from './yahoo.ts'

/**
 * Reads free headlines (Yahoo's RSS feed, one stock per read) and the crypto mood, keeps them 14 days, and holds the
 * outlook dial. Scores are worked out when read, with the rules as they are then, so editing a rule rescores
 * everything. The dial moves only when the owner sets it, or toward caution when the owner turned that on.
 */

export interface OutlookState {
  level: Outlook
  at: number
  by: 'owner' | 'app'
}

/** Most stock feeds read per round; the rest are read on later rounds. */
export const NEWS_BATCH = 40
const KEEP_MS = 14 * 864e5
const EVERY_MS = 15 * 60_000
const FROM_MIN = 7 * 60
const UNTIL_MIN = 16 * 60 + 30
const MARKET_FEED = '^GSPC,^DJI,^IXIC'
const NO_MOOD: CryptoMood = { fng: null, btc24h: null, eth24h: null, trending: [] }
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'application/rss+xml, application/xml, text/xml, */*' }

export const feedUrl = (symbols: string) => `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbols)}&region=US&lang=en-US`

export function createNews(
  db: Db,
  src: { settings: () => Settings; watched: () => { held: string[]; scanned: string[] } },
  opts: { fetch?: typeof fetch; pace?: number } = {},
) {
  const f = opts.fetch ?? fetch
  const status = { refreshing: false, lastRefresh: 0, error: null as string | null, read: 0, added: 0 }
  let cursor = 0

  const outlook = (): OutlookState => db.getSetting<OutlookState>('outlook') ?? { level: 'neutral', at: 0, by: 'owner' }
  const crypto = (): { at: number; mood: CryptoMood } => db.getSetting<{ at: number; mood: CryptoMood }>('crypto') ?? { at: 0, mood: NO_MOOD }

  /** The last 14 days' headlines, newest first, scored with the rules as they are now. */
  function headlines(now = Date.now()): Headline[] {
    const n = src.settings().news
    const movers = new Set(n.movers)
    return db.newsSince(now - KEEP_MS).map((r) => {
      const sc = scoreHeadline(r.title, n.rules)
      return { id: r.id, at: r.at, symbol: r.symbol, title: r.title, link: r.link, source: r.source, score: sc.score, matched: sc.matched, market: r.symbol == null || movers.has(r.symbol) || sc.market }
    })
  }

  function score(now = Date.now(), list = headlines(now)) {
    return marketScore(list, crypto().mood, src.settings().news, now)
  }

  function setOutlook(level: unknown, by: 'owner' | 'app' = 'owner', note: string | null = null, now = Date.now()): OutlookState {
    if (!OUTLOOKS.includes(level as Outlook)) throw Object.assign(new Error('Unknown outlook level'), { status: 400 })
    const was = outlook()
    const next: OutlookState = { level: level as Outlook, at: now, by }
    db.putSetting('outlook', next)
    db.addOutlook({ at: now, level: next.level, by, score: score(now).score, note })
    if (was.level !== next.level) db.log('warn', `Outlook ${OUTLOOK_LABEL[was.level]} → ${OUTLOOK_LABEL[next.level]} (${by === 'app' ? `moved by the app: ${note ?? ''}` : 'set by you'})`)
    return next
  }

  const gate = (now = Date.now()): NewsGate => ({ outlook: outlook().level, bad: badNews(headlines(now), src.settings().news, now) })

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  async function read(symbol: string | null, now: number): Promise<number> {
    const res = await f(feedUrl(symbol == null ? MARKET_FEED : yahooSymbol(symbol)), { headers: UA, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const items = parseRss(await res.text())
    let added = 0
    for (const it of items) {
      const id = createHash('sha1').update(`${symbol ?? ''}|${it.link}`).digest('hex').slice(0, 20)
      if (it.at >= now - KEEP_MS && db.addNews({ id, at: Math.min(it.at, now), symbol, title: it.title.slice(0, 400), link: it.link, source: it.source.slice(0, 80), fetchedAt: now })) added++
    }
    return added
  }

  async function json<T>(url: string): Promise<T> {
    const res = await f(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as T
  }
  async function readCrypto(now: number) {
    const mood: CryptoMood = { ...crypto().mood }
    let ok = 0
    try {
      const r = await json<{ data?: { value?: string }[] }>('https://api.alternative.me/fng/?limit=1')
      const v = Number(r.data?.[0]?.value)
      if (Number.isFinite(v)) (mood.fng = v), ok++
    } catch {
      /* kept from the last read */
    }
    try {
      const r = await json<Record<string, { usd_24h_change?: number }>>('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true')
      mood.btc24h = r.bitcoin?.usd_24h_change ?? null
      mood.eth24h = r.ethereum?.usd_24h_change ?? null
      ok++
    } catch {
      /* kept */
    }
    try {
      const r = await json<{ coins?: { item?: { symbol?: string } }[] }>('https://api.coingecko.com/api/v3/search/trending')
      mood.trending = (r.coins ?? []).map((c) => String(c.item?.symbol ?? '')).filter(Boolean).slice(0, 7)
      ok++
    } catch {
      /* kept */
    }
    if (ok) db.putSetting('crypto', { at: now, mood })
  }

  /** One round: the market feed, the movers, up to 40 stocks (held ones first, the rest in turn), and the crypto mood. */
  async function refresh(now = Date.now()) {
    if (status.refreshing) return view(now)
    status.refreshing = true
    try {
      const n = src.settings().news
      const movers = n.movers
      const w = src.watched()
      // Held stocks are read every round; the stocks the bots scan fill the rest of the batch, in turn.
      const held = [...new Set(w.held)].filter((x) => !movers.includes(x)).slice(0, NEWS_BATCH)
      const rest = [...new Set(w.scanned)].filter((x) => !movers.includes(x) && !held.includes(x))
      const room = NEWS_BATCH - held.length
      let batch = rest
      if (rest.length > room) {
        cursor %= rest.length
        batch = [...rest.slice(cursor), ...rest.slice(0, cursor)].slice(0, room)
        cursor = (cursor + room) % rest.length
      }
      const feeds: (string | null)[] = [null, ...movers, ...held, ...batch]
      let failed = 0
      let added = 0
      const errors: string[] = []
      for (const [i, sym] of feeds.entries()) {
        if (i > 0 && (opts.pace ?? 1000) > 0) await wait(opts.pace ?? 1000)
        try {
          added += await read(sym, now)
        } catch (e) {
          failed++
          if (errors.length < 3) errors.push(`${sym ?? 'market'}: ${(e as Error).message}`)
        }
      }
      await readCrypto(now)
      db.pruneNews(now - KEEP_MS)
      status.read = feeds.length - failed
      status.added = added
      status.error = failed ? `${failed} of ${feeds.length} feeds couldn't be read (${errors.join('; ')})` : null
      if (failed === feeds.length) db.log('warn', `News: no feed could be read (${errors.join('; ')})`)
      status.lastRefresh = now
      autoCaution(now)
    } finally {
      status.refreshing = false
    }
    return view(now)
  }

  /** With "Move toward caution on its own" on, a more careful suggestion is applied at once; a less careful one waits. */
  function autoCaution(now: number) {
    const n = src.settings().news
    if (!n.autoCaution) return
    const sc = score(now)
    const want = suggestOutlook(sc.score, n.thresholds)
    if (moreCareful(want, outlook().level)) setOutlook(want, 'app', `market score ${sc.score}`, now)
  }

  function view(now = Date.now()) {
    const list = headlines(now)
    const sc = score(now, list)
    const n = src.settings().news
    const c = crypto()
    return {
      outlook: outlook(),
      suggested: suggestOutlook(sc.score, n.thresholds),
      score: sc,
      crypto: c.mood,
      cryptoAt: c.at || null,
      headlines: list.filter((x) => x.at >= now - 2 * 864e5).slice(0, 300),
      bad: [...badNews(list, n, now)].map(([symbol, h]) => ({ symbol, headline: h })),
      history: db.outlookLog(30),
      status: { ...status },
    }
  }

  /** What the header and Dashboard show on every refresh. */
  function summary(now = Date.now()) {
    const sc = score(now)
    return { outlook: outlook(), suggested: suggestOutlook(sc.score, src.settings().news.thresholds), score: sc.score }
  }

  /** Every 15 minutes on weekdays, 7:00 am to 4:30 pm ET. */
  function tick(now = Date.now()) {
    const t = et(now)
    if (t.dow < 1 || t.dow > 5 || t.min < FROM_MIN || t.min > UNTIL_MIN || status.refreshing || now - status.lastRefresh < EVERY_MS) return
    void refresh(now).catch((e) => db.log('error', `News refresh failed: ${(e as Error).message}`))
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const start = () => (timer ??= setInterval(() => tick(), 60_000))
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  return { refresh, view, summary, headlines, gate, outlook, setOutlook, score, tick, start, stop, status }
}
export type News = ReturnType<typeof createNews>
