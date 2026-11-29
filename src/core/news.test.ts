import { describe, expect, it } from 'vitest'
import { DEFAULT_LIMITS } from './types'
import { DEFAULT_NEWS, badNews, cleanNews, cryptoScore, marketScore, moreCareful, outlookLimits, parseRss, scoreHeadline, suggestOutlook, type Headline, type NewsRule } from './news'

const NOW = Date.UTC(2026, 11, 1, 15)
const rule = (words: string, weight: number, market = false, id = words.slice(0, 8).replace(/\W/g, '') || 'r'): NewsRule => ({ id, words, weight, market })
const h = (o: Partial<Headline>): Headline => ({ id: 'x', at: NOW - 3600e3, symbol: 'AAA', title: '', link: 'https://x/1', source: 'Yahoo', score: 0, matched: [], market: false, ...o })

describe('scoreHeadline', () => {
  const rules = [rule('downgrade|downgraded', -2), rule('beats estimates', 2), rule('Fed|Federal Reserve', 0, true), rule('rate hike', -2, true)]

  it('matches whole words in any case, each rule once', () => {
    expect(scoreHeadline('Analyst DOWNGRADED AAA; another downgrade follows', rules)).toEqual({ score: -2, matched: ['downgrade|downgraded'], market: false })
    // "downgrades" is not a listed form, and "Fedex" is not "Fed".
    expect(scoreHeadline('Fedex downgrades outlook', rules)).toEqual({ score: 0, matched: [], market: false })
  })

  it('a market rule makes the headline market-wide, even at weight 0', () => {
    expect(scoreHeadline('Fed signals a rate hike in March', rules)).toEqual({ score: -2, matched: ['Fed|Federal Reserve', 'rate hike'], market: true })
  })

  it('reads rule words as text, not as a pattern', () => {
    expect(scoreHeadline('S&P 500 (SPX) falls', [rule('S&P 500 (SPX)', -1)]).score).toBe(-1)
  })
})

describe('parseRss', () => {
  it('reads items with CDATA, entities and dates, and skips items without a title, link or date', () => {
    const xml = `<?xml version="1.0"?><rss><channel><title>Feed</title>
      <item><title><![CDATA[AAA beats estimates & raises guidance]]></title><link>https://finance.yahoo.com/a?.tsrc=rss</link><pubDate>Tue, 01 Dec 2026 14:00:00 +0000</pubDate></item>
      <item><title>Q&amp;A: what&#39;s next for &quot;BBB&quot;</title><link>https://www.tikr.com/b</link><pubDate>Tue, 01 Dec 2026 13:00:00 +0000</pubDate><source url="x">TIKR</source></item>
      <item><title>No date</title><link>https://x/c</link></item>
      <item><link>https://x/d</link><pubDate>Tue, 01 Dec 2026 13:00:00 +0000</pubDate></item>
    </channel></rss>`
    expect(parseRss(xml)).toEqual([
      { title: 'AAA beats estimates & raises guidance', link: 'https://finance.yahoo.com/a?.tsrc=rss', at: Date.UTC(2026, 11, 1, 14), source: 'finance.yahoo.com' },
      { title: `Q&A: what's next for "BBB"`, link: 'https://www.tikr.com/b', at: Date.UTC(2026, 11, 1, 13), source: 'TIKR' },
    ])
  })

  it('returns nothing for a page that is not a feed', () => {
    expect(parseRss('<html><body>Too many requests</body></html>')).toEqual([])
  })
})

describe('market score and the dial', () => {
  it('adds the last day of market-wide scores and the crypto part', () => {
    const list = [h({ market: true, score: -3 }), h({ market: true, score: 1, link: 'b' }), h({ market: false, score: -5, link: 'c' }), h({ market: true, score: -4, at: NOW - 25 * 3600e3, link: 'd' })]
    expect(marketScore(list, { fng: 10, btc24h: -6, eth24h: null, trending: [] }, DEFAULT_NEWS, NOW)).toEqual({ score: -4, news: -2, crypto: -2 })
  })

  it('counts a story that came in several feeds once', () => {
    const list = [h({ market: true, score: -3, symbol: 'NVDA' }), h({ market: true, score: -3, symbol: null })]
    expect(marketScore(list, { fng: null, btc24h: null, eth24h: null, trending: [] }, DEFAULT_NEWS, NOW).news).toBe(-3)
  })

  it('crypto: fear under 25 and a BTC fall over 5% count against, greed over 75 for, times the weight', () => {
    expect(cryptoScore({ fng: 80, btc24h: 1, eth24h: 0, trending: [] }, 2)).toBe(2)
    expect(cryptoScore({ fng: 50, btc24h: -5.5, eth24h: 0, trending: [] }, 1)).toBe(-1)
    expect(cryptoScore({ fng: 10, btc24h: -9, eth24h: 0, trending: [] }, 0)).toBe(0)
    expect(cryptoScore({ fng: null, btc24h: null, eth24h: null, trending: [] }, 1)).toBe(0)
  })

  it('suggests a level from the thresholds', () => {
    const t = DEFAULT_NEWS.thresholds
    expect([4, 3, -3, -4, -9, -10].map((x) => suggestOutlook(x, t))).toEqual(['bullish', 'neutral', 'neutral', 'cautious', 'cautious', 'riskoff'])
  })

  it('orders the levels by care', () => {
    expect(moreCareful('cautious', 'neutral')).toBe(true)
    expect(moreCareful('neutral', 'bullish')).toBe(true)
    expect(moreCareful('neutral', 'riskoff')).toBe(false)
    expect(moreCareful('neutral', 'neutral')).toBe(false)
  })

  it('Cautious scales the per-trade risk and the largest position; the other levels keep the limits', () => {
    const s = { ...DEFAULT_NEWS, cautiousScale: 0.5 }
    expect(outlookLimits('cautious', DEFAULT_LIMITS, s)).toMatchObject({ riskPerTrade: DEFAULT_LIMITS.riskPerTrade / 2, maxPosition: DEFAULT_LIMITS.maxPosition / 2, maxTotal: DEFAULT_LIMITS.maxTotal })
    expect(outlookLimits('bullish', DEFAULT_LIMITS, s)).toEqual(DEFAULT_LIMITS)
  })
})

describe('bad news', () => {
  it('a stock with a headline at or under the bad score in the last day, keeping its worst headline', () => {
    const list = [
      h({ symbol: 'AAA', score: -3, title: 'AAA downgraded' }),
      h({ symbol: 'AAA', score: -5, title: 'AAA files for bankruptcy', link: 'b' }),
      h({ symbol: 'BBB', score: -2, link: 'c' }),
      h({ symbol: 'CCC', score: -6, at: NOW - 25 * 3600e3, link: 'd' }),
      h({ symbol: null, score: -9, market: true, link: 'e' }),
    ]
    const m = badNews(list, DEFAULT_NEWS, NOW)
    expect([...m.keys()]).toEqual(['AAA'])
    expect(m.get('AAA')?.title).toBe('AAA files for bankruptcy')
  })
  it('on a Monday the last day reaches back over the weekend to Friday', () => {
    const MON = Date.UTC(2026, 10, 30, 14, 35) // Monday 9:35 am ET
    const list = [
      h({ symbol: 'FRI', score: -4, at: Date.UTC(2026, 10, 27, 22), link: 'f' }), // Friday 5 pm ET
      h({ symbol: 'THU', score: -4, at: Date.UTC(2026, 10, 26, 13), link: 't' }), // Thursday 8 am ET
      h({ symbol: null, score: -3, market: true, at: Date.UTC(2026, 10, 28, 16), link: 's' }), // Saturday
    ]
    expect([...badNews(list, DEFAULT_NEWS, MON).keys()]).toEqual(['FRI'])
    expect(marketScore(list, { fng: null, btc24h: null, eth24h: null, trending: [] }, DEFAULT_NEWS, MON).news).toBe(-3)
  })
})

describe('cleanNews', () => {
  it('keeps the defaults for nothing, and clamps and drops what is not valid', () => {
    expect(cleanNews(undefined)).toEqual(DEFAULT_NEWS)
    const c = cleanNews({
      rules: [{ id: 'a', words: '  probe ', weight: -9, market: 'yes' }, { id: 'a', words: 'dup', weight: 1 }, { id: 'b', words: '', weight: 1 }, { id: 'bad id!', words: 'x', weight: 1 }, { id: 'c', words: 'rally', weight: 1.4 }],
      movers: ['nvda', 'bad symbol!', 'AAPL'],
      badScore: 4,
      cautiousScale: 2,
      autoCaution: true,
      cryptoWeight: -1,
      thresholds: { bullish: 2, cautious: -5, riskoff: -3 },
    })
    expect(c.rules).toEqual([{ id: 'a', words: 'probe', weight: -5, market: false }, { id: 'c', words: 'rally', weight: 1, market: false }])
    expect(c.movers).toEqual(['NVDA', 'AAPL'])
    expect(c).toMatchObject({ badScore: -1, cautiousScale: 0.9, autoCaution: true, cryptoWeight: 0, thresholds: { bullish: 2, cautious: -5, riskoff: -6 } })
  })
})
