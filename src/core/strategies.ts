import { BOTS, botParams } from './bots'
import { MORE_STRATEGIES } from './bots-more'
import type { Profile, Strategy } from './types'

export type { Profile } from './types'

/** Every strategy a bot can run: the first five, then the newer ones. */
export const STRATEGIES: Strategy[] = [...BOTS, ...MORE_STRATEGIES]
export const strategyById = (id: string) => STRATEGIES.find((s) => s.id === id)
/** A strategy's numbers: its defaults with the saved values that are still in range. */
export const strategyParams = botParams

export const PROFILES: Profile[] = ['aggressive', 'balanced', 'conservative', 'income']
export const PROFILE_LABEL: Record<Profile, string> = { aggressive: 'Aggressive', balanced: 'Balanced', conservative: 'Conservative', income: 'Income' }
/** Share of the per-trade risk limit a new bot of each style uses; conservative bots risk less. */
export const DEFAULT_RISK_MULT: Record<Profile, number> = { aggressive: 1, balanced: 1, conservative: 0.5, income: 0.75 }

/** A new bot's numbers and risk for a style: the strategy's defaults with that style's preset over them. */
export function startingBot(s: Strategy, profile: Profile): { params: Record<string, number>; riskMult: number } {
  return { params: strategyParams(s, { ...s.defaults, ...s.presets?.[profile] }), riskMult: DEFAULT_RISK_MULT[profile] }
}
