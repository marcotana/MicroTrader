import { describe, expect, it } from 'vitest'
import { openingRangeBreakout, rsi2Dip, trendPullback, vwapReclaim } from './bots'
import { gapAndGo, momentum } from './bots-more'
import { PROFILES, STRATEGIES, startingBot, strategyById, strategyParams } from './strategies'
import type { Bar } from './types'

describe('strategies', () => {
  it('every preset value is a known parameter within its range', () => {
    for (const s of STRATEGIES)
      for (const profile of PROFILES)
        for (const [key, v] of Object.entries(s.presets?.[profile] ?? {})) {
          const q = s.params.find((x) => x.key === key)
          expect(q, `${s.id}.${profile}.${key}`).toBeDefined()
          expect(v, `${s.id}.${profile}.${key}`).toBeGreaterThanOrEqual(q!.min)
          expect(v, `${s.id}.${profile}.${key}`).toBeLessThanOrEqual(q!.max)
        }
  })

  it("startingBot applies the style's numbers and risk", () => {
    expect(startingBot(rsi2Dip, 'conservative')).toEqual({ params: { ...rsi2Dip.defaults, trendFilter: 1, rsiMax: 5, atrStop: 3 }, riskMult: 0.5 })
    expect(startingBot(rsi2Dip, 'balanced')).toEqual({ params: rsi2Dip.defaults, riskMult: 1 })
  })

  it('strategy ids are unique and each suggests a style', () => {
    expect(new Set(STRATEGIES.map((s) => s.id)).size).toBe(STRATEGIES.length)
    for (const s of STRATEGIES) expect(PROFILES).toContain(s.suggests)
    expect(strategyById('rsi2')).toBe(rsi2Dip)
  })
})


describe('reversal exits', () => {
  const OPEN = Date.parse('2026-12-01T14:30:00Z') // 9:30 am ET
  /** 5-minute bars from the open with these closes (high/low 0.05 around them, even volume). */
  const day = (cs: number[]): Bar[] => cs.map((c, i) => ({ t: OPEN + i * 300e3, o: c, h: c + 0.05, l: c - 0.05, c, v: 1000 }))

  it('ORB: back inside the opening range', () => {
    const b = day([10, 10.5, 11, 10.8, 10.6, 10.9, 11.5, 11.4, 10.7])
    const p = strategyParams(openingRangeBreakout, {})
    expect(openingRangeBreakout.reversalAt!(b, 7, p, 11.5)).toBeNull()
    expect(openingRangeBreakout.reversalAt!(b, 8, p, 11.5)).toBe('Back inside the opening range')
  })

  it('VWAP, momentum and gap-and-go: closed back below VWAP', () => {
    const b = day([10, 10, 10, 10, 10.4, 9.6])
    for (const s of [vwapReclaim, momentum, gapAndGo]) {
      const p = strategyParams(s, {})
      expect(s.reversalAt!(b, 4, p, 10.4), s.id).toBeNull()
      expect(s.reversalAt!(b, 5, p, 10.4), s.id).toBe('Closed back below VWAP')
    }
  })

  it('trend pullback: closed below the slow EMA', () => {
    const b = day([...Array.from({ length: 30 }, (_, i) => 10 + i * 0.1), 10])
    const p = strategyParams(trendPullback, {})
    expect(trendPullback.reversalAt!(b, 29, p, 12.9)).toBeNull()
    expect(trendPullback.reversalAt!(b, 30, p, 12.9)).toBe('Closed below the slow EMA')
  })

  it('only intraday strategies have a reversal exit', () => {
    expect(STRATEGIES.filter((s) => s.reversalAt).map((s) => s.id).sort()).toEqual(['gapgo', 'momentum', 'orb', 'pullback', 'vwap'])
  })
})
