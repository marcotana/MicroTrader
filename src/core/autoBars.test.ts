import { describe, expect, it } from 'vitest'
import { MinuteBars } from './autoBars'
import type { Bar } from './types'

const T0 = Date.parse('2026-12-01T15:00:00Z') // 10:00 am ET
const b5 = (sec: number, c: number, v = 10, o = c): Bar => ({ t: T0 + sec * 1000, o, h: Math.max(o, c), l: Math.min(o, c), c, v })

describe('1-minute bars from 5-second bars', () => {
  it('closes a minute when the next one starts', () => {
    const m = new MinuteBars()
    for (let i = 0; i < 12; i++) expect(m.push(b5(i * 5, 10 + i * 0.01))).toBeNull()
    const done = m.push(b5(60, 11))
    expect(done).toEqual({ t: T0, o: 10, h: 10 + 11 * 0.01, l: 10, c: 10 + 11 * 0.01, v: 120 })
    expect(m.bars()).toEqual([done])
  })

  it('makes no bar up for a minute without trades', () => {
    const m = new MinuteBars()
    m.push(b5(55, 10))
    const done = m.push(b5(120, 12))
    expect(done?.t).toBe(T0)
    expect(m.push(b5(180, 13))?.t).toBe(T0 + 120_000)
    expect(m.bars().map((b) => b.t)).toEqual([T0, T0 + 120_000])
  })

  it('continues seeded history without repeating its last minute', () => {
    const m = new MinuteBars()
    m.seed([
      { t: T0 - 60_000, o: 9, h: 9.5, l: 8.9, c: 9.4, v: 500 },
      { t: T0, o: 9.4, h: 9.6, l: 9.3, c: 9.5, v: 300 },
    ])
    m.push(b5(30, 9.8))
    const done = m.push(b5(60, 9.9))
    expect(done).toEqual({ t: T0, o: 9.4, h: 9.8, l: 9.3, c: 9.8, v: 310 })
    expect(m.bars().map((b) => b.t)).toEqual([T0 - 60_000, T0])
  })

  it('keeps at most 400 bars', () => {
    const m = new MinuteBars()
    m.seed(Array.from({ length: 450 }, (_, i) => ({ t: T0 - (450 - i) * 60_000, o: 1, h: 1, l: 1, c: 1, v: 1 })))
    expect(m.bars()).toHaveLength(400)
  })
})
