import { OPEN_MIN, atr, cached, closes, dayStart, ema, et, rsi, sessionVwap, sma } from './indicators'
import type { Bar, BotContext, Signal, Strategy } from './types'

/*
 * The starting bots. None of them is known to be profitable on these stocks: the Backtest page measures each one on
 * each symbol (commissions and slippage included) and they start on the paper account. Long only. Every number is a
 * setting.
 */

export const money = (v: number) => `$${v.toFixed(2)}`
export const cents = (v: number) => Math.round(v * 100) / 100
export const x = (v: number) => `${v.toFixed(1)}×`
export const atr14 = (bars: Bar[]) => cached(bars, 'atr14', () => atr(bars, 14))
export const vwapOf = (bars: Bar[]) => cached(bars, 'vwap', () => sessionVwap(bars))

/** Stop and target from the entry, the stop and a reward-to-risk multiple; null when the stop isn't below the entry. */
export function plan(entry: number, stop: number, rr: number, why: string[]): Signal | null {
  const s = cents(stop)
  if (!(s < entry) || !Number.isFinite(s)) return null
  const target = cents(entry + rr * (entry - s))
  return { entry: cents(entry), stop: s, target, why: [...why, `Stop ${money(s)} (risk ${money(entry - s)} a share), target ${money(target)} (${rr}× the risk)`] }
}
export const marketLine = (p: Record<string, number>, ctx?: BotContext): string | null | false => {
  if (!p.marketFilter) return null
  if (ctx?.marketOk === false) return false
  return ctx?.marketOk ? 'The market (QQQ) is above its VWAP' : null
}
/** Minutes since 9:30 ET at the close of bar i (5-minute bars). */
export const minutesIn = (bars: Bar[], i: number) => et(bars[i].t).min + 5 - OPEN_MIN

export const openingRangeBreakout: Strategy = {
  id: 'orb',
  name: 'Opening-range breakout',
  timeframe: '5m',
  style: 'intraday',
  suggests: 'aggressive',
  presets: {
    aggressive: { volMult: 1.3, rr: 2.5, lastEntry: 180 },
    conservative: { volMult: 2, atrStop: 1.5, marketFilter: 1, lastEntry: 90 },
  },
  summary: 'Buys the first break above the opening range on strong volume. Small, volatile stocks often trend for an hour or two once they clear the morning range.',
  rules: [
    'Opening range: the high and low of the first 30 minutes',
    'Buy when a 5-minute bar closes above the range high, the first time today, on volume above 1.5× the opening bars’ average',
    'Only before 11:30 ET, and only while QQQ is above its VWAP',
    'Stop at the range low or 1 ATR below the entry, whichever is closer; target 2× the risk; out by 3:55 pm',
  ],
  params: [
    { key: 'orMinutes', label: 'Opening range, minutes', min: 15, max: 60, step: 5, hint: 'Longer = fewer, cleaner breakouts' },
    { key: 'volMult', label: 'Breakout volume vs opening bars', min: 1, max: 3, step: 0.1, hint: 'Demands real buying behind the move' },
    { key: 'atrStop', label: 'Stop, ATRs below entry (at most)', min: 0.5, max: 3, step: 0.1, hint: 'The range low is used when it is closer' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'lastEntry', label: 'Last entry, minutes after the open', min: 30, max: 240, step: 15, hint: '120 = 11:30 ET' },
    { key: 'marketFilter', label: 'Only when QQQ is above its VWAP (1 = on)', min: 0, max: 1, step: 1, hint: '' },
  ],
  defaults: { orMinutes: 30, volMult: 1.5, atrStop: 1, rr: 2, lastEntry: 120, marketFilter: 1 },
  evaluate(bars, i, p, ctx) {
    const s = dayStart(bars, i)
    const k = Math.round(p.orMinutes / 5)
    const m = minutesIn(bars, i)
    if (i < s + k || m <= p.orMinutes || m > p.lastEntry) return null
    if (et(bars[s].t).min !== OPEN_MIN) return null // the day's first bar must be the open
    const or = bars.slice(s, s + k)
    const hi = Math.max(...or.map((b) => b.h))
    const lo = Math.min(...or.map((b) => b.l))
    const b = bars[i]
    if (!(b.c > hi)) return null
    for (let j = s + k; j < i; j++) if (bars[j].c > hi) return null // not the first break
    const avgVol = or.reduce((a, q) => a + q.v, 0) / k
    if (!(b.v >= p.volMult * avgVol)) return null
    const mkt = marketLine(p, ctx)
    if (mkt === false) return null
    const a = atr14(bars)[i]
    return plan(b.c, Number.isFinite(a) ? Math.max(lo, b.c - p.atrStop * a) : lo, p.rr, [
      `Closed at ${money(b.c)}, above the first ${p.orMinutes} minutes’ high of ${money(hi)}`,
      `Volume ${x(b.v / avgVol)} the opening bars’ average`,
      ...(mkt ? [mkt] : []),
    ])
  },
  reversalAt(bars, i, p) {
    const s = dayStart(bars, i)
    const k = Math.round(p.orMinutes / 5)
    if (i < s + k) return null
    const hi = Math.max(...bars.slice(s, s + k).map((b) => b.h))
    return bars[i].c < hi ? 'Back inside the opening range' : null
  },
}

export const vwapReclaim: Strategy = {
  id: 'vwap',
  suggests: 'balanced',
  presets: { aggressive: { rr: 2.5, endMin: 330 }, conservative: { dipAtr: 2, marketFilter: 1 } },
  name: 'VWAP reclaim after a flush',
  timeframe: '5m',
  style: 'intraday',
  summary: 'After a sharp drop well below VWAP, buys the first close back above it: sellers are exhausted and buyers have taken the day’s average back.',
  rules: [
    'Earlier today the price fell at least 1.5 ATR below VWAP',
    'Buy the first 5-minute close back above VWAP, between 10:00 and 2:30 ET, while QQQ is above its VWAP',
    'Stop just under the last half hour’s low; target 2× the risk; out by 3:55 pm',
  ],
  params: [
    { key: 'dipAtr', label: 'Flush depth below VWAP, ATRs', min: 0.5, max: 4, step: 0.25, hint: 'Deeper = rarer, stronger reversals' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'startMin', label: 'First entry, minutes after the open', min: 15, max: 120, step: 15, hint: '' },
    { key: 'endMin', label: 'Last entry, minutes after the open', min: 120, max: 360, step: 15, hint: '300 = 2:30 ET' },
    { key: 'marketFilter', label: 'Only when QQQ is above its VWAP (1 = on)', min: 0, max: 1, step: 1, hint: '' },
  ],
  defaults: { dipAtr: 1.5, rr: 2, startMin: 30, endMin: 300, marketFilter: 1 },
  evaluate(bars, i, p, ctx) {
    const s = dayStart(bars, i)
    const m = minutesIn(bars, i)
    if (i < 1 || i - 1 < s || m < p.startMin || m > p.endMin) return null
    const vw = vwapOf(bars)
    const a = atr14(bars)
    const b = bars[i]
    if (!(bars[i - 1].c < vw[i - 1] && b.c > vw[i])) return null
    let dip = -1
    for (let j = s; j < i; j++)
      if (bars[j].l <= vw[j] - p.dipAtr * a[j]) {
        dip = j
        break
      }
    if (dip < 0) return null
    for (let j = dip + 1; j < i; j++) if (bars[j - 1].c < vw[j - 1] && bars[j].c > vw[j]) return null // first reclaim only
    const mkt = marketLine(p, ctx)
    if (mkt === false) return null
    const low = Math.min(...bars.slice(Math.max(s, i - 5), i + 1).map((q) => q.l))
    const depth = (vw[dip] - bars[dip].l) / a[dip]
    return plan(b.c, low - 0.1 * a[i], p.rr, [`Fell ${depth.toFixed(1)} ATR below VWAP earlier today`, `Closed back above VWAP (${money(vw[i])}) at ${money(b.c)}`, ...(mkt ? [mkt] : [])])
  },
  reversalAt(bars, i) {
    return bars[i].c < vwapOf(bars)[i] ? 'Closed back below VWAP' : null
  },
}

export const trendPullback: Strategy = {
  id: 'pullback',
  suggests: 'balanced',
  presets: { aggressive: { rr: 2.5 }, conservative: { slow: 30, marketFilter: 1 } },
  name: 'Intraday trend pullback',
  timeframe: '5m',
  style: 'intraday',
  summary: 'In a stock trending up today, buys the first dip to the fast average that bounces: joining a trend at a better price instead of chasing it.',
  rules: [
    'Trend: 9-bar EMA above the 20-bar EMA, the 20 rising, the price above VWAP',
    'Buy when a bar dips to the 9 EMA and closes green above it (first touch), between 10:00 and 3:00 ET',
    'Stop under the 20 EMA; target 2× the risk; out by 3:55 pm',
  ],
  params: [
    { key: 'fast', label: 'Fast EMA, bars', min: 5, max: 15, step: 1, hint: '' },
    { key: 'slow', label: 'Slow EMA, bars', min: 15, max: 50, step: 1, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'startMin', label: 'First entry, minutes after the open', min: 15, max: 120, step: 15, hint: '' },
    { key: 'endMin', label: 'Last entry, minutes after the open', min: 120, max: 360, step: 15, hint: '330 = 3:00 ET' },
    { key: 'marketFilter', label: 'Only when QQQ is above its VWAP (1 = on)', min: 0, max: 1, step: 1, hint: '' },
  ],
  defaults: { fast: 9, slow: 20, rr: 2, startMin: 30, endMin: 330, marketFilter: 1 },
  evaluate(bars, i, p, ctx) {
    const m = minutesIn(bars, i)
    if (i < 4 || m < p.startMin || m > p.endMin) return null
    const c = closes(bars)
    const f = cached(bars, `ema${p.fast}`, () => ema(c, p.fast))
    const sl = cached(bars, `ema${p.slow}`, () => ema(c, p.slow))
    const vw = vwapOf(bars)
    const b = bars[i]
    if (!(f[i] > sl[i] && sl[i] > sl[i - 3] && b.c > vw[i])) return null
    if (!(b.l <= f[i] && b.c > f[i] && b.c > b.o)) return null
    if (bars[i - 1].l <= f[i - 1]) return null // first touch only
    const mkt = marketLine(p, ctx)
    if (mkt === false) return null
    const a = atr14(bars)[i]
    return plan(b.c, Math.min(b.l, sl[i]) - 0.2 * a, p.rr, [
      `Up-trend today: ${p.fast} EMA ${money(f[i])} over the ${p.slow} EMA ${money(sl[i])}, price above VWAP`,
      `Dipped to the ${p.fast} EMA and closed green at ${money(b.c)}`,
      ...(mkt ? [mkt] : []),
    ])
  },
  reversalAt(bars, i, p) {
    const sl = cached(bars, `ema${p.slow}`, () => ema(closes(bars), p.slow))
    return bars[i].c < sl[i] ? 'Closed below the slow EMA' : null
  },
}

export const rsi2Dip: Strategy = {
  id: 'rsi2',
  suggests: 'balanced',
  presets: { aggressive: { rsiMax: 15, rr: 2.5 }, conservative: { trendFilter: 1, rsiMax: 5, atrStop: 3 } },
  name: 'Oversold snap-back (RSI 2)',
  timeframe: '1d',
  style: 'swing',
  summary: 'Buys a stock after several hard down days in a row and sells into the first bounce. Short holds; volatile names snap back often, but not always.',
  rules: [
    'Buy near the close when the 2-day RSI is 10 or lower',
    'Sell at the first close above the 5-day average, or after 7 days',
    'Stop 2.5 ATR below the entry; a far target (2× the risk) in case of a sharp rally',
  ],
  params: [
    { key: 'rsiMax', label: 'Buy at 2-day RSI at or below', min: 2, max: 30, step: 1, hint: 'Lower = deeper, rarer dips' },
    { key: 'atrStop', label: 'Stop, ATRs below entry', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'exitSma', label: 'Sell above this day average', min: 3, max: 10, step: 1, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'hold', label: 'Most days held', min: 3, max: 15, step: 1, hint: '' },
    { key: 'trendFilter', label: 'Only above the 200-day average (1 = on)', min: 0, max: 1, step: 1, hint: 'Off: buys dips in down-trends too, as the plan here is' },
  ],
  defaults: { rsiMax: 10, atrStop: 2.5, exitSma: 5, rr: 2, hold: 7, trendFilter: 0 },
  evaluate(bars, i, p) {
    const c = closes(bars)
    const r = cached(bars, 'rsi2', () => rsi(c, 2))[i]
    if (!(r <= p.rsiMax)) return null
    if (p.trendFilter && !(c[i] > cached(bars, 'sma200', () => sma(c, 200))[i])) return null
    const a = atr14(bars)[i]
    if (!Number.isFinite(a)) return null
    const ex = cached(bars, `sma${p.exitSma}`, () => sma(c, p.exitSma))[i]
    return plan(c[i], c[i] - p.atrStop * a, p.rr, [`2-day RSI ${r.toFixed(0)}: ${downDays(c, i)} down closes in a row`, `Sells at a close above the ${p.exitSma}-day average (now ${money(ex)})`])
  },
  exitAt(bars, i, p) {
    const c = closes(bars)
    const s = cached(bars, `sma${p.exitSma}`, () => sma(c, p.exitSma))[i]
    return c[i] > s ? `Closed above the ${p.exitSma}-day average` : null
  },
  maxHold: (p) => p.hold,
  nearSetup(bars, i, p) {
    const c = closes(bars)
    const r = cached(bars, 'rsi2', () => rsi(c, 2))[i]
    if (!(r <= p.rsiMax + 25)) return null
    if (p.trendFilter && !(c[i] > cached(bars, 'sma200', () => sma(c, 200))[i])) return null
    return Math.max(0, r - p.rsiMax)
  },
}
function downDays(c: number[], i: number) {
  let n = 0
  while (i - n > 0 && c[i - n] < c[i - n - 1]) n++
  return n
}

export const reboundSwing: Strategy = {
  id: 'rebound',
  suggests: 'aggressive',
  presets: { aggressive: { drawdownPct: 30, rr: 3 }, conservative: { drawdownPct: 40, volMult: 1.5 } },
  name: 'Rebound after a deep decline',
  timeframe: '1d',
  style: 'swing',
  summary: 'Your holiday thesis as rules: after a stock has lost a third or more, buys when it turns back up through its 10-day average on rising volume, and holds for a few weeks.',
  rules: [
    'The stock is 35% or more below its 60-day high at its recent low',
    'It closed below the 10-day EMA for 5+ days, and today closes back above it on volume 1.2× its 20-day average',
    'Stop under the last 10 days’ low; target 2.5× the risk; out after 20 days',
  ],
  params: [
    { key: 'drawdownPct', label: 'Decline from the 60-day high, %', min: 15, max: 70, step: 5, hint: '' },
    { key: 'ema', label: 'Turn signal: close above this EMA', min: 5, max: 30, step: 1, hint: '' },
    { key: 'belowDays', label: 'Days below it first', min: 2, max: 15, step: 1, hint: '' },
    { key: 'volMult', label: 'Volume vs the 20-day average', min: 0.8, max: 3, step: 0.1, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 5, step: 0.25, hint: '' },
    { key: 'hold', label: 'Most days held', min: 5, max: 40, step: 1, hint: '' },
  ],
  defaults: { drawdownPct: 35, ema: 10, belowDays: 5, volMult: 1.2, rr: 2.5, hold: 20 },
  evaluate(bars, i, p) {
    if (i < 61) return null
    const c = closes(bars)
    const e = cached(bars, `ema${p.ema}`, () => ema(c, p.ema))
    const b = bars[i]
    if (!(b.c > e[i])) return null
    for (let k = 1; k <= p.belowDays; k++) if (!(c[i - k] < e[i - k])) return null
    const hi = Math.max(...bars.slice(i - 60, i + 1).map((q) => q.h))
    const lo = Math.min(...bars.slice(i - 20, i + 1).map((q) => q.l))
    const dd = (hi - lo) / hi
    if (dd * 100 < p.drawdownPct) return null
    const vol20 = bars.slice(i - 20, i).reduce((a, q) => a + q.v, 0) / 20
    if (!(b.v >= p.volMult * vol20)) return null
    const a = atr14(bars)[i]
    const low10 = Math.min(...bars.slice(i - 9, i + 1).map((q) => q.l))
    return plan(b.c, low10 - 0.5 * a, p.rr, [
      `Fell ${(dd * 100).toFixed(0)}% from its 60-day high of ${money(hi)}`,
      `Closed above the ${p.ema}-day EMA (${money(e[i])}) after ${p.belowDays}+ days under it`,
      `Volume ${x(b.v / vol20)} its 20-day average`,
    ])
  },
  maxHold: (p) => p.hold,
  nearSetup(bars, i, p) {
    if (i < 61) return null
    const hi = Math.max(...bars.slice(i - 60, i + 1).map((q) => q.h))
    const lo = Math.min(...bars.slice(i - 20, i + 1).map((q) => q.l))
    const dd = ((hi - lo) / hi) * 100
    return dd < 0.8 * p.drawdownPct ? null : Math.max(0, p.drawdownPct - dd)
  },
}

export const BOTS: Strategy[] = [openingRangeBreakout, vwapReclaim, trendPullback, rsi2Dip, reboundSwing]
export const botById = (id: string) => BOTS.find((b) => b.id === id)
/** A bot's settings: its defaults with the saved values that are still in range. */
export function botParams(bot: Strategy, saved?: Record<string, number>): Record<string, number> {
  const out = { ...bot.defaults }
  for (const q of bot.params) {
    const v = saved?.[q.key]
    if (typeof v === 'number' && v >= q.min && v <= q.max) out[q.key] = v
  }
  return out
}
