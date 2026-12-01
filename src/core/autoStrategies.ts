import { AUTO_STRATEGY_INFO, type AutoStrategyId } from './auto'
import { atr, cached, closes, dayStart, ema, rsi, sessionVwap } from './indicators'
import type { Bar, BotParam } from './types'

export type { AutoStrategyId } from './auto'

/** What an auto-bot buys at: the last close, a stop under it and a target over it. */
export interface AutoSignal {
  entry: number
  stop: number
  target: number
  why: string[]
}

export interface AutoStrategy {
  id: AutoStrategyId
  name: string
  params: BotParam[]
  defaults: Record<string, number>
  /** A signal on bar i (1-minute bars, oldest first), or null. Looks only at bars up to i. */
  evaluate(bars: Bar[], i: number, p: Record<string, number>): AutoSignal | null
}

const VOL_BARS = 20
const TICK = 0.01
const money = (n: number) => `$${n.toFixed(2)}`

// Keys carry an `a:` prefix so they never share a memo entry with the approval bots' indicators.
const vwap = (b: Bar[]) => cached(b, 'a:vwap', () => sessionVwap(b))
const ema9 = (b: Bar[]) => cached(b, 'a:ema9', () => ema(closes(b), 9))
const ema20 = (b: Bar[]) => cached(b, 'a:ema20', () => ema(closes(b), 20))
const rsi2 = (b: Bar[]) => cached(b, 'a:rsi2', () => rsi(closes(b), 2))
const atr14 = (b: Bar[]) => cached(b, 'a:atr14', () => atr(b, 14))

/** Bar i's volume as a multiple of the 20 bars before it; NaN without 20 bars of history. */
function volRatio(bars: Bar[], i: number): number {
  if (i < VOL_BARS) return NaN
  let sum = 0
  for (let j = i - VOL_BARS; j < i; j++) sum += bars[j].v
  return sum > 0 ? bars[i].v / (sum / VOL_BARS) : NaN
}

/** A long signal at the close with the stop given, or null when the stop is not under the entry. */
function long(entry: number, stop: number, target: number, why: string[]): AutoSignal | null {
  return stop > 0 && stop < entry && target > entry ? { entry, stop, target, why } : null
}

function vwapReclaim(bars: Bar[], i: number, p: Record<string, number>): AutoSignal | null {
  const vr = volRatio(bars, i)
  if (!(vr >= p.volMult)) return null
  const vw = vwap(bars)
  const c = bars[i].c
  if (!(c > vw[i] && bars[i - 1].c <= vw[i - 1])) return null
  const from = Math.max(dayStart(bars, i), i - p.lookback)
  let dipLow = Infinity
  for (let j = from; j < i; j++) if (bars[j].l < vw[j]) dipLow = Math.min(dipLow, bars[j].l)
  if (!Number.isFinite(dipLow)) return null
  const stop = dipLow - TICK
  return long(c, stop, c + p.rr * (c - stop), [`Closed back above VWAP (${money(vw[i])}) on ${vr.toFixed(1)}× volume`, `Dipped to ${money(dipLow)} within ${p.lookback} bars`])
}

function microBreakout(bars: Bar[], i: number, p: Record<string, number>): AutoSignal | null {
  const vr = volRatio(bars, i)
  if (!(vr >= p.volMult) || i < p.range) return null
  let high = -Infinity
  for (let j = i - p.range; j < i; j++) high = Math.max(high, bars[j].h)
  const c = bars[i].c
  if (!(c > high && c > vwap(bars)[i] && ema9(bars)[i] > ema20(bars)[i])) return null
  const stop = bars[i].l - TICK
  return long(c, stop, c + p.rr * (c - stop), [`Closed above the ${p.range}-bar high (${money(high)}) on ${vr.toFixed(1)}× volume`, 'Above VWAP, 9-bar EMA over the 20-bar'])
}

function dipUptrend(bars: Bar[], i: number, p: Record<string, number>): AutoSignal | null {
  if (i < VOL_BARS) return null
  const r = rsi2(bars)
  const e20 = ema20(bars)
  const c = bars[i].c
  // "Rising" compares with 3 bars back: the dip bar itself usually pulls the EMA down a little.
  if (!(r[i] < p.rsiMax && r[i - 1] >= p.rsiMax && c > vwap(bars)[i] && e20[i] > e20[i - 3])) return null
  const stop = c - p.atrMult * atr14(bars)[i]
  return long(c, stop, Math.max(ema9(bars)[i], c + (c - stop)), [`2-bar RSI ${r[i].toFixed(0)}, under ${p.rsiMax}`, 'Above VWAP, 20-bar EMA rising'])
}

const EVALUATE: Record<AutoStrategyId, AutoStrategy['evaluate']> = { vwapReclaim, microBreakout, dipUptrend }

export const AUTO_STRATEGIES: AutoStrategy[] = AUTO_STRATEGY_INFO.map((s) => ({ id: s.id, name: s.name, params: s.params, defaults: s.defaults, evaluate: EVALUATE[s.id] }))
export const autoStrategy = (id: string) => AUTO_STRATEGIES.find((s) => s.id === id)
