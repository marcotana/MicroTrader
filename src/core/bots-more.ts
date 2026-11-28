import type { Profile, Strategy } from './types'

/*
 * The newer strategies: momentum and gap-and-go (aggressive, intraday), a pullback to the 50-day average and a 200-day
 * trend follower (conservative, swing), and dividend payers on a pullback (income, swing). Like the first five, none
 * is known to be profitable; the Backtest page measures them and they start turned off.
 */

/** Placeholder until the rules land: never signals. */
const pending = (id: string, name: string, timeframe: Strategy['timeframe'], style: Strategy['style'], suggests: Profile): Strategy => ({
  id,
  name,
  timeframe,
  style,
  suggests,
  summary: '',
  rules: [],
  params: [],
  defaults: {},
  evaluate: () => null,
})

export const momentum = pending('momentum', 'Momentum on heavy volume', '5m', 'intraday', 'aggressive')
export const gapAndGo = pending('gapgo', 'Gap and go', '5m', 'intraday', 'aggressive')
export const sma50Pullback = pending('sma50pull', 'Pullback to the 50-day average', '1d', 'swing', 'conservative')
export const trend200 = pending('trend200', '200-day trend follower', '1d', 'swing', 'conservative')
export const dividendPullback: Strategy = { ...pending('dividend', 'Dividend payer on a pullback', '1d', 'swing', 'income'), needsDividends: true }

export const MORE_STRATEGIES: Strategy[] = [momentum, gapAndGo, sma50Pullback, trend200, dividendPullback]
