import { describe, expect, it } from 'vitest'
import { rsi2Dip } from './bots'
import { PROFILES, STRATEGIES, startingBot, strategyById } from './strategies'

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
