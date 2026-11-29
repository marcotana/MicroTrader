import { describe, expect, it } from 'vitest'
import { sizeShares } from '../src/core/risk.ts'
import { DEFAULT_NEWS, type Headline, type NewsGate } from '../src/core/news.ts'
import type { BotSettings, Settings } from '../src/core/settings.ts'
import type { Group } from '../src/core/groups.ts'
import type { Bar } from '../src/core/types.ts'
import { openDb } from './db.ts'
import { createEngine } from './engine.ts'
import { NEWS_BATCH, createNews, feedUrl } from './news.ts'
import type { Ib } from './ib.ts'

const NOW = Date.parse('2026-12-01T15:00:00Z') // 10 am ET, a Tuesday
const rss = (items: { title: string; link: string; at?: number }[]) =>
  `<rss><channel>${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${new Date(i.at ?? NOW - 3600e3).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`

/** A fetch that answers each feed from a table; crypto sources answer with a fixed mood. */
function fakeFetch(feeds: Record<string, string>, asked: string[] = []) {
  return (async (url: string) => {
    const u = String(url)
    asked.push(u)
    const ok = (body: string) => new Response(body, { status: 200 })
    if (u.includes('alternative.me')) return ok(JSON.stringify({ data: [{ value: '20' }] }))
    if (u.includes('simple/price')) return ok(JSON.stringify({ bitcoin: { usd_24h_change: -6 }, ethereum: { usd_24h_change: -2 } }))
    if (u.includes('trending')) return ok(JSON.stringify({ coins: [{ item: { symbol: 'DRV' } }] }))
    const s = decodeURIComponent(new URL(u).searchParams.get('s') ?? '')
    if (s in feeds) return ok(feeds[s])
    return new Response('<html>nope</html>', { status: 503 })
  }) as unknown as typeof fetch
}

function setup(o: { feeds?: Record<string, string>; held?: string[]; scanned?: string[]; news?: Partial<Settings['news']> } = {}) {
  const db = openDb(':memory:')
  const settings = { news: { ...DEFAULT_NEWS, movers: ['NVDA'], ...o.news } } as Settings
  const asked: string[] = []
  const news = createNews(db, { settings: () => settings, watched: () => ({ held: o.held ?? [], scanned: o.scanned ?? [] }) }, { fetch: fakeFetch(o.feeds ?? {}, asked), pace: 0 })
  return { db, news, asked, settings }
}

describe('news service', () => {
  it('reads the market feed, the movers and the watched stocks, and stores each headline once', async () => {
    const { db, news, asked } = setup({
      feeds: {
        '^GSPC,^DJI,^IXIC': rss([{ title: 'Fed signals a rate hike', link: 'https://x/m1' }]),
        NVDA: rss([{ title: 'Nvidia beats estimates', link: 'https://x/n1' }]),
        AAA: rss([{ title: 'AAA downgraded by analyst', link: 'https://x/a1' }]),
      },
      held: ['AAA'],
    })
    await news.refresh(NOW)
    await news.refresh(NOW)
    expect(asked.filter((u) => u.includes('yahoo'))).toContain(feedUrl('AAA'))
    expect(db.newsSince(0)).toHaveLength(3)
    const v = news.view(NOW)
    expect(v.headlines.map((h) => [h.symbol, h.score, h.market])).toEqual(expect.arrayContaining([[null, -2, true], ['NVDA', 2, true], ['AAA', -2, false]]))
    // Market: −2 + 2 from the news, and the crypto part (fear 20, BTC −6%) −2.
    expect(v.score).toEqual({ score: -2, news: 0, crypto: -2 })
    expect(v.crypto).toEqual({ fng: 20, btc24h: -6, eth24h: -2, trending: ['DRV'] })
  })

  it('scores with the rules as they are now', async () => {
    const { news, settings } = setup({ feeds: { AAA: rss([{ title: 'AAA wins big contract', link: 'https://x/a' }]) }, held: ['AAA'] })
    await news.refresh(NOW)
    expect(news.view(NOW).headlines.find((h) => h.symbol === 'AAA')?.score).toBe(0)
    settings.news = { ...settings.news, rules: [...settings.news.rules, { id: 'contract', words: 'big contract', weight: 3, market: false }] }
    expect(news.view(NOW).headlines.find((h) => h.symbol === 'AAA')?.score).toBe(3)
  })

  it('keeps going when a feed fails, and says how many', async () => {
    const { news } = setup({ feeds: { AAA: rss([{ title: 'AAA news', link: 'https://x/a' }]) }, held: ['AAA', 'BBB'] })
    const v = await news.refresh(NOW)
    expect(v.headlines.some((h) => h.symbol === 'AAA')).toBe(true)
    expect(v.status.error).toMatch(/^3 of 4 feeds couldn't be read/)
  })

  it('reads held stocks every round and the scanned ones in turn', async () => {
    const scanned = Array.from({ length: NEWS_BATCH + 10 }, (_, i) => `S${String(i).padStart(2, '0')}`)
    const { news, asked } = setup({ held: ['HELD'], scanned })
    await news.refresh(NOW)
    const first = asked.splice(0).filter((u) => u.includes('yahoo')).map((u) => new URL(u).searchParams.get('s'))
    await news.refresh(NOW + 1)
    const second = asked.filter((u) => u.includes('yahoo')).map((u) => new URL(u).searchParams.get('s'))
    expect(first).toEqual(['^GSPC,^DJI,^IXIC', 'NVDA', 'HELD', ...scanned.slice(0, NEWS_BATCH - 1)])
    expect(second.slice(0, 3)).toEqual(['^GSPC,^DJI,^IXIC', 'NVDA', 'HELD'])
    expect(second[3]).toBe(scanned[NEWS_BATCH - 1])
  })

  it('moves the dial toward caution on its own only when allowed, and never back', async () => {
    const bad = rss([{ title: 'Recession fears spark a market crash', link: 'https://x/r' }, { title: 'Tariffs and a rate hike', link: 'https://x/t' }])
    const off = setup({ feeds: { '^GSPC,^DJI,^IXIC': bad } })
    await off.news.refresh(NOW)
    expect(off.news.view(NOW)).toMatchObject({ outlook: { level: 'neutral' }, suggested: 'riskoff' })

    const on = setup({ feeds: { '^GSPC,^DJI,^IXIC': bad }, news: { autoCaution: true } })
    await on.news.refresh(NOW)
    expect(on.news.outlook()).toMatchObject({ level: 'riskoff', by: 'app' })
    expect(on.db.outlookLog()[0]).toMatchObject({ level: 'riskoff', by: 'app' })

    const good = setup({ feeds: { '^GSPC,^DJI,^IXIC': rss([{ title: 'Stocks rally as Fed signals rate cuts; Apple upgraded', link: 'https://x/g' }]) }, news: { autoCaution: true } })
    good.news.setOutlook('cautious', 'owner', null, NOW - 1)
    await good.news.refresh(NOW)
    expect(good.news.view(NOW)).toMatchObject({ outlook: { level: 'cautious', by: 'owner' }, suggested: 'neutral' })
  })

  it('refuses an unknown level', () => {
    expect(() => setup().news.setOutlook('panic')).toThrow('Unknown outlook level')
  })

  it('lists stocks with bad news in the last day', async () => {
    const { news } = setup({ feeds: { AAA: rss([{ title: 'AAA files for bankruptcy', link: 'https://x/a' }]) }, held: ['AAA'] })
    await news.refresh(NOW)
    expect([...news.gate(NOW).bad.keys()]).toEqual(['AAA'])
    expect(news.view(NOW).bad[0]).toMatchObject({ symbol: 'AAA', headline: { title: 'AAA files for bankruptcy', score: -5 } })
  })
})

// ---- The engine obeying the dial and bad news

const custom = (id: string, symbols: string[]): Group => ({ id, name: id, kind: 'custom', symbols, refreshedAt: null, note: null, scan: null })
function fakeIb() {
  return { state: { status: 'off', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 }, scan: async () => [], bars: async () => { throw new Error('no TWS') }, price: async () => null } as unknown as Ib
}
function approvalIb() {
  return { ...fakeIb(), state: { status: 'connected', account: 'DU1', positions: [], orders: [], paper: true, dayPnl: 0, netLiq: 50_000 }, price: async () => 20, placeBracket: async () => [1, 2, 3] } as unknown as Ib
}
/** Daily bars ending in five down closes: the RSI(2) dip bot signals on them. */
const dip = (): Bar[] => {
  const t0 = Date.parse('2026-06-01T14:30:00Z')
  const c = Array.from({ length: 60 }, (_, i) => 20 + i * 0.1).concat([25, 24, 23, 22, 21])
  return c.map((v, i) => ({ t: t0 + i * 864e5, o: v, h: v + 0.2, l: v - 0.2, c: v, v: 1e6 }))
}
const headline = (symbol: string, title: string, score: number): Headline => ({ id: 'h', at: Date.now(), symbol, title, link: 'https://x', source: 'Yahoo', score, matched: [], market: false })
function engineWith(gate: NewsGate, bot: Partial<BotSettings> = {}, ib: Ib = fakeIb()) {
  const db = openDb(':memory:')
  db.putGroup(custom('c-x', ['AAA', 'BBB']))
  const e = createEngine(db, ib, { fetchBars: async (s) => (s === 'QQQ' ? [] : dip()), gate: () => gate })
  const s = e.getSettings()
  e.saveSettings({ ...s, bots: Object.fromEntries(Object.entries(s.bots).map(([id, b]) => [id, id === 'rsi2' ? { ...b, enabled: true, groups: ['c-x'], extra: [], exclude: [], ...bot } : { ...b, enabled: false }])) })
  return { db, e }
}
const NONE = new Map<string, Headline>()

describe('engine: outlook and bad news', () => {
  it('makes proposals at full size when the outlook is Neutral', async () => {
    const { db, e } = engineWith({ outlook: 'neutral', bad: NONE })
    await e.scan(true)
    expect(db.listProposals().map((p) => p.symbol).sort()).toEqual(['AAA', 'BBB'])
  })

  it('makes no proposals under Risk-off, and says so once', async () => {
    const { db, e } = engineWith({ outlook: 'riskoff', bad: NONE })
    await e.scan(true)
    await e.scan(true)
    expect(db.listProposals()).toEqual([])
    expect(db.listLog().filter((l) => l.msg.startsWith('The outlook is Risk-off'))).toHaveLength(1)
  })

  it('under Cautious pauses an Aggressive bot and halves the size of the others', async () => {
    const aggressive = engineWith({ outlook: 'cautious', bad: NONE }, { profile: 'aggressive' })
    await aggressive.e.scan(true)
    expect(aggressive.db.listProposals()).toEqual([])
    expect(aggressive.db.listLog().map((l) => l.msg)).toContain(`${aggressive.e.getSettings().bots.rsi2.name} is paused: it is styled Aggressive and the outlook is Cautious.`)

    const { db, e } = engineWith({ outlook: 'cautious', bad: NONE }, { profile: 'balanced' })
    await e.scan(true)
    const p = db.listProposals()[0]
    const l = e.getSettings().limits
    expect(p.shares).toBe(sizeShares(p.entry, p.stop, { riskPerTrade: l.riskPerTrade / 2, maxPosition: l.maxPosition / 2 }))
  })

  it('skips a stock with bad news', async () => {
    const { db, e } = engineWith({ outlook: 'neutral', bad: new Map([['AAA', headline('AAA', 'AAA files for bankruptcy', -5)]]) })
    await e.scan(true)
    expect(db.listProposals().map((p) => p.symbol)).toEqual(['BBB'])
    expect(db.listLog().map((l) => l.msg)).toContain('AAA is skipped today: bad news, "AAA files for bankruptcy" (score -5).')
  })

  it('blocks approval under Risk-off, for bad news, and over the Cautious size', async () => {
    const gate: NewsGate = { outlook: 'riskoff', bad: new Map([['AAA', headline('AAA', 'AAA halted', -3)]]) }
    const { db, e } = engineWith(gate, {}, approvalIb())
    const add = (shares: number) => {
      const id = `p-${Math.random().toString(16).slice(2, 10)}`
      db.addProposal({ id, createdAt: Date.now(), expiresAt: Date.now() + 600_000, symbol: 'AAA', bot: 'rsi2', strategy: 'rsi2', style: 'swing', barT: 1, entry: 20, stop: 19, target: 22, shares, why: [], source: 'test', status: 'open', note: null, decidedAt: null })
      return id
    }
    const r = await e.approve(add(10))
    expect(r.ok).toBe(false)
    expect(r.blocks).toEqual(expect.arrayContaining(['The outlook is Risk-off: no new trades. Change it on the News tab to approve.', 'Bad news for AAA: "AAA halted" (Yahoo, score -3).']))
    gate.outlook = 'cautious'
    gate.bad = NONE
    const big = await e.approve(add(100))
    expect(big.blocks).toContain('The outlook is Cautious: 100 shares is over the 50 allowed now. Reject this one and wait for a new proposal.')
  })
})
