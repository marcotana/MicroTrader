import { atr14, marketLine, minutesIn, money, plan, vwapOf, x } from './bots'
import { OPEN_MIN, dayStart, et } from './indicators'
import type { Bar, Profile, Strategy } from './types'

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

/** Average volume of the bar at the same time of day over up to 10 earlier sessions, or null with fewer than 3. */
function usualVolume(bars: Bar[], i: number, s: number): number | null {
  const min = et(bars[i].t).min
  const vols: number[] = []
  for (let j = s - 1; j >= 0 && vols.length < 10; j--) if (et(bars[j].t).min === min) vols.push(bars[j].v)
  return vols.length >= 3 ? vols.reduce((a, v) => a + v, 0) / vols.length : null
}

/** Momentum's conditions at bar i, without the market filter: the usual volume when they all hold, else null. */
function momentumAt(bars: Bar[], i: number, p: Record<string, number>): number | null {
  const s = dayStart(bars, i)
  if (i <= s || et(bars[s].t).min !== OPEN_MIN) return null
  const m = minutesIn(bars, i)
  if (m < p.startMin || m > p.endMin) return null
  const b = bars[i]
  let hi = -Infinity
  for (let j = s; j < i; j++) hi = Math.max(hi, bars[j].h)
  if (!(b.c > hi) || !(b.c > vwapOf(bars)[i])) return null
  if (!(b.h > b.l) || (b.c - b.l) / (b.h - b.l) < p.closeRange) return null
  const usual = usualVolume(bars, i, s)
  return usual && b.v >= p.volMult * usual ? usual : null
}

export const momentum: Strategy = {
  id: 'momentum',
  name: 'Momentum on heavy volume',
  timeframe: '5m',
  style: 'intraday',
  suggests: 'aggressive',
  presets: { balanced: { volMult: 3, rr: 2 }, conservative: { volMult: 3.5, rr: 2, endMin: 120 } },
  summary: 'Buys a stock making a new high for the day on several times its usual volume for that time of day: big buyers are pushing it, and strong moves often run further.',
  rules: [
    'A 5-minute bar closes at a new high for the day, above VWAP, near the top of its range',
    'Its volume is 2.5× or more the same bar’s average over the last sessions (needs at least 3)',
    'Only the first such bar today, from 9:45 until 1:30 ET, while QQQ is above its VWAP',
    'Stop at the bar’s low or 1 ATR below the entry, whichever is closer; target 2.5× the risk; out by 3:55 pm',
  ],
  params: [
    { key: 'volMult', label: 'Volume vs usual for that time', min: 1.5, max: 6, step: 0.25, hint: 'Higher = rarer, stronger pushes' },
    { key: 'closeRange', label: 'Close in the top part of the bar (0.7 = top 30%)', min: 0.5, max: 1, step: 0.05, hint: '' },
    { key: 'atrStop', label: 'Stop, ATRs below entry (at most)', min: 0.5, max: 3, step: 0.1, hint: 'The bar’s low is used when it is closer' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 5, step: 0.25, hint: '' },
    { key: 'startMin', label: 'First entry, minutes after the open', min: 5, max: 120, step: 5, hint: '' },
    { key: 'endMin', label: 'Last entry, minutes after the open', min: 60, max: 360, step: 15, hint: '240 = 1:30 ET' },
    { key: 'marketFilter', label: 'Only when QQQ is above its VWAP (1 = on)', min: 0, max: 1, step: 1, hint: '' },
  ],
  defaults: { volMult: 2.5, closeRange: 0.7, atrStop: 1, rr: 2.5, startMin: 15, endMin: 240, marketFilter: 1 },
  evaluate(bars, i, p, ctx) {
    const usual = momentumAt(bars, i, p)
    if (usual == null) return null
    for (let j = dayStart(bars, i) + 1; j < i; j++) if (momentumAt(bars, j, p) != null) return null // first today only
    const mkt = marketLine(p, ctx)
    if (mkt === false) return null
    const b = bars[i]
    const a = atr14(bars)[i]
    return plan(b.c, Number.isFinite(a) ? Math.max(b.l, b.c - p.atrStop * a) : b.l, p.rr, [
      `New high for the day at ${money(b.c)}, above VWAP`,
      `Volume ${x(b.v / usual)} the usual volume for this time of day`,
      ...(mkt ? [mkt] : []),
    ])
  },
}

export const gapAndGo: Strategy = {
  id: 'gapgo',
  name: 'Gap and go',
  timeframe: '5m',
  style: 'intraday',
  suggests: 'aggressive',
  presets: { conservative: { gapPct: 6, marketFilter: 1, lastEntry: 30 } },
  summary: 'Buys a stock that opened well above yesterday’s close once it breaks above its first 5-minute bar: the gap is holding and buyers are adding to it.',
  rules: [
    'Opened 4% to 30% above the previous close',
    'Buy the first 5-minute close above the opening bar’s high, within the first hour, above VWAP and the previous close',
    'Volume at least 0.8× the day’s bars so far (the opening bar left out)',
    'Stop under the opening bar’s low or VWAP, whichever is higher, at least half an ATR away; target 2× the risk; out by 3:55 pm',
  ],
  params: [
    { key: 'gapPct', label: 'Smallest gap, %', min: 2, max: 20, step: 0.5, hint: '' },
    { key: 'maxGapPct', label: 'Largest gap, %', min: 10, max: 100, step: 5, hint: 'Huge gaps often fade' },
    { key: 'volMult', label: 'Breakout volume vs the day so far', min: 0.3, max: 3, step: 0.1, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 5, step: 0.25, hint: '' },
    { key: 'lastEntry', label: 'Last entry, minutes after the open', min: 15, max: 180, step: 15, hint: '60 = 10:30 ET' },
    { key: 'marketFilter', label: 'Only when QQQ is above its VWAP (1 = on)', min: 0, max: 1, step: 1, hint: '' },
  ],
  defaults: { gapPct: 4, maxGapPct: 30, volMult: 0.8, rr: 2, lastEntry: 60, marketFilter: 0 },
  evaluate(bars, i, p, ctx) {
    const s = dayStart(bars, i)
    if (s < 1 || i <= s || et(bars[s].t).min !== OPEN_MIN || minutesIn(bars, i) > p.lastEntry) return null
    const prev = bars[s - 1].c
    const gap = ((bars[s].o - prev) / prev) * 100
    if (gap < p.gapPct || gap > p.maxGapPct) return null
    const first = bars[s]
    const b = bars[i]
    const vw = vwapOf(bars)[i]
    if (!(b.c > first.h) || !(b.c > prev) || !(b.c > vw)) return null
    for (let j = s + 1; j < i; j++) if (bars[j].c > first.h) return null // first break only
    const earlier = bars.slice(s + 1, i)
    if (earlier.length) {
      const avg = earlier.reduce((a, q) => a + q.v, 0) / earlier.length
      if (!(b.v >= p.volMult * avg)) return null
    }
    const mkt = marketLine(p, ctx)
    if (mkt === false) return null
    const a = atr14(bars)[i]
    let stop = Math.max(first.l, vw) - (Number.isFinite(a) ? 0.1 * a : 0)
    if (Number.isFinite(a) && b.c - stop < 0.5 * a) stop = b.c - 0.5 * a
    return plan(b.c, stop, p.rr, [
      `Gapped up ${gap.toFixed(1)}% from ${money(prev)} and held it`,
      `Closed at ${money(b.c)}, above the opening bar’s high of ${money(first.h)}`,
      ...(mkt ? [mkt] : []),
    ])
  },
}
export const sma50Pullback = pending('sma50pull', 'Pullback to the 50-day average', '1d', 'swing', 'conservative')
export const trend200 = pending('trend200', '200-day trend follower', '1d', 'swing', 'conservative')
export const dividendPullback: Strategy = { ...pending('dividend', 'Dividend payer on a pullback', '1d', 'swing', 'income'), needsDividends: true }

export const MORE_STRATEGIES: Strategy[] = [momentum, gapAndGo, sma50Pullback, trend200, dividendPullback]
