import { AUTO_FROM_MIN, AUTO_SPREAD_MAX, AUTO_UNTIL_MIN, entryCheck, roundTrip, type AutoListId, type AutoSettings } from './auto'
import type { AutoStrategy } from './autoStrategies'
import { et } from './indicators'
import type { Bar } from './types'

export interface AutoBacktestResult {
  net: number
  gross: number
  fees: number
  trades: number
  wins: number
  /** The lowest day's net; 0 when no day traded */
  worstDay: number
}

const CLOSE_ALL_MIN = 15 * 60 + 55

/**
 * Replays one auto-bot over days of 1-minute bars (each day one symbol's bars, oldest first), one position at a time.
 * The spread is taken as half the list's spread limit: buys fill at the signal bar's close plus half of it, market
 * sells (stop, hold limit, 3:55 pm) at the price minus half of it, and the target fills at the target. When a bar
 * touches both the stop and the target, the stop is assumed. Sizes and the fee check are the live ones.
 */
export function backtestAuto(barsByDay: Bar[][], s: AutoStrategy, p: Record<string, number>, a: AutoSettings, list: AutoListId): AutoBacktestResult {
  const out: AutoBacktestResult = { net: 0, gross: 0, fees: 0, trades: 0, wins: 0, worstDay: 0 }
  let worst = Infinity
  const params = { ...s.defaults, ...p }
  for (const bars of barsByDay) {
    let dayNet = 0
    let traded = false
    for (let i = 0; i < bars.length; i++) {
      const min = et(bars[i].t).min
      if (min < AUTO_FROM_MIN || min >= AUTO_UNTIL_MIN) continue
      const sig = s.evaluate(bars, i, params)
      if (!sig) continue
      const half = (bars[i].c * AUTO_SPREAD_MAX[list]) / 4
      const buy = bars[i].c + half
      const check = entryCheck({ ...sig, bid: bars[i].c - half, ask: buy, list }, a.limits.maxTotal, a, 1)
      if (!check.ok) continue
      let sell: number | null = null
      let j = i + 1
      for (; j < bars.length; j++) {
        const b = bars[j]
        if (b.l <= sig.stop) sell = sig.stop - half
        else if (b.h >= sig.target) sell = sig.target
        else if (b.t - bars[i].t >= a.limits.holdMin * 60_000 || et(b.t).min >= CLOSE_ALL_MIN) sell = b.c - half
        if (sell != null) break
      }
      // Data ended with the trade open: sold at the last close.
      if (sell == null) {
        j = bars.length - 1
        sell = bars[j].c - half
      }
      const gross = (sell - buy) * check.shares
      const fees = roundTrip(check.shares, buy, sell, a.fees)
      out.gross += gross
      out.fees += fees
      out.net += gross - fees
      out.trades++
      if (gross - fees > 0) out.wins++
      dayNet += gross - fees
      traded = true
      i = j
    }
    if (traded) worst = Math.min(worst, dayNet)
  }
  out.worstDay = Number.isFinite(worst) ? worst : 0
  return out
}
