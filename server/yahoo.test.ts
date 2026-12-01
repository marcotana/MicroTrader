import { describe, expect, it } from 'vitest'
import type { Bar } from '../src/core/types.ts'
import { withDividends, yahooBars } from './yahoo.ts'

const day = (d: string, c = 10): Bar => ({ t: Date.parse(`${d}T14:30:00Z`), o: c, h: c, l: c, c, v: 1 })

describe('dividends', () => {
  it('puts a dividend on its day, or on the next bar after a holiday', () => {
    const bars = [day('2026-12-21'), day('2026-12-22'), day('2026-12-24'), day('2026-12-28')]
    const out = withDividends(bars, [
      { t: Date.parse('2026-12-22T14:30:00Z'), amount: 0.3 },
      { t: Date.parse('2026-12-25T14:30:00Z'), amount: 0.2 },
    ])
    expect(out.map((b) => b.div)).toEqual([undefined, 0.3, undefined, 0.2])
    expect(withDividends(out, [{ t: Date.parse('2026-12-22T14:30:00Z'), amount: 0.3 }]).map((b) => b.div)).toEqual([undefined, 0.3, undefined, undefined])
  })

  it('reads dividends with Yahoo daily bars', async () => {
    const ts = Date.parse('2026-12-22T14:30:00Z') / 1000
    const body = { chart: { result: [{ timestamp: [ts], indicators: { quote: [{ open: [10], high: [11], low: [9], close: [10.5], volume: [100] }] }, events: { dividends: { [ts]: { amount: 0.25, date: ts } } } }] } }
    let url = ''
    const f = (async (u: string) => ((url = u), new Response(JSON.stringify(body)))) as unknown as typeof fetch
    const bars = await yahooBars('KO', '1d', f)
    expect(url).toMatch(/events=div/)
    expect(bars[0].div).toBe(0.25)
  })

  it('asks Yahoo for a longer range when the backtest wants one', async () => {
    const urls: string[] = []
    const body = { chart: { result: [{ timestamp: [1], indicators: { quote: [{ open: [1], high: [1], low: [1], close: [1], volume: [1] }] } }] } }
    const f = (async (u: string) => (urls.push(u), new Response(JSON.stringify(body)))) as unknown as typeof fetch
    await yahooBars('KO', '1d', f, '5y')
    await yahooBars('KO', '5m', f)
    expect(urls[0]).toMatch(/interval=1d&range=5y/)
    expect(urls[1]).toMatch(/interval=5m&range=60d/)
  })
})

describe('a stock with less history than asked for', () => {
  const body = { chart: { result: [{ timestamp: [1], indicators: { quote: [{ open: [1], high: [1], low: [1], close: [1], volume: [1] }] } }] } }
  /** Yahoo refuses (422) any range longer than the stock has traded, as it did for VYLR, listed a month before. */
  const listedFor = (ok: string[]) => {
    const urls: string[] = []
    const f = (async (u: string) => {
      urls.push(u)
      const range = /range=(\w+)/.exec(u)![1]
      return ok.includes(range) ? new Response(JSON.stringify(body)) : new Response('', { status: 422 })
    }) as unknown as typeof fetch
    return { f, urls }
  }

  it('asks again for a shorter stretch when Yahoo answers 422', async () => {
    const { f, urls } = listedFor(['1mo', '5d'])
    expect(await yahooBars('VYLR', '5m', f)).toHaveLength(1)
    expect(urls.map((u) => /range=(\w+)/.exec(u)![1])).toEqual(['60d', '1mo'])
    const d = listedFor(['6mo', '1mo'])
    expect(await yahooBars('VYLR', '1d', d.f)).toHaveLength(1)
    expect(d.urls.map((u) => /range=(\w+)/.exec(u)![1])).toEqual(['2y', '1y', '6mo'])
  })

  it('still fails with the status when no stretch works, or on another error', async () => {
    await expect(yahooBars('NOPE', '5m', listedFor([]).f)).rejects.toThrow('Yahoo answered 422 for NOPE')
    const urls: string[] = []
    const f = (async (u: string) => (urls.push(u), new Response('', { status: 429 }))) as unknown as typeof fetch
    await expect(yahooBars('AAA', '5m', f)).rejects.toThrow('Yahoo answered 429 for AAA')
    expect(urls).toHaveLength(1)
  })
})
