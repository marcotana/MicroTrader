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
})
