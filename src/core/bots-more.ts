import { atr14, marketLine, minutesIn, money, plan, vwapOf, x } from './bots'
import { OPEN_MIN, cached, closes, dayStart, et, sma } from './indicators'
import type { Bar, Strategy } from './types'

/*
 * The newer strategies: momentum and gap-and-go (aggressive, intraday), a pullback to the 50-day average and a 200-day
 * trend follower (conservative, swing), and dividend payers on a pullback (income, swing). Like the first five, none
 * is known to be profitable; the Backtest page measures them and they start turned off.
 */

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
  reversalAt(bars, i) {
    return bars[i].c < vwapOf(bars)[i] ? 'Closed back below VWAP' : null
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
  reversalAt(bars, i) {
    return bars[i].c < vwapOf(bars)[i] ? 'Closed back below VWAP' : null
  },
}
const smaOf = (bars: Bar[], n: number) => cached(bars, `sma${n}`, () => sma(closes(bars), n))
const highestClose = (c: number[], from: number, to: number) => Math.max(...c.slice(Math.max(0, from), to))
const YEAR_MS = 365 * 864e5

/** Dividends paid over the year to bar i as a percent of its close; null with under a year of bars. Never reads past i. */
export function trailingYield(bars: Bar[], i: number): number | null {
  if (bars[i].t - bars[0].t < YEAR_MS) return null
  let sum = 0
  for (let j = i; j >= 0 && bars[j].t > bars[i].t - YEAR_MS; j--) sum += bars[j].div ?? 0
  return (sum / bars[i].c) * 100
}

/** Up-trend for the pullback strategy: the 50-day average above the 200-day, price above the 200-day. */
function pullTrend(bars: Bar[], i: number) {
  const c = closes(bars)
  const s50 = smaOf(bars, 50)
  const s200 = smaOf(bars, 200)
  return i >= 210 && s50[i] > s200[i] && c[i] > s200[i] && s50[i] > s50[i - 10]
}

export const sma50Pullback: Strategy = {
  id: 'sma50pull',
  name: 'Pullback to the 50-day average',
  timeframe: '1d',
  style: 'swing',
  suggests: 'conservative',
  presets: { aggressive: { touchPct: 3, rr: 2.5 } },
  summary: 'In a healthy up-trend, buys when the price dips back to its 50-day average and closes above it again: a common place for buyers to step in.',
  rules: [
    'Up-trend: the 50-day average is above the 200-day and still rising, and the price is above the 200-day',
    'The stock was at least 3% above its 50-day average in the last 10 days, then dipped to within 1.5% of it',
    'Buy near the close when it closes back above the average, up on the day',
    'Stop 1.5 ATR under the dip; target 2× the risk; sell on a close well below the average, or after 20 days',
  ],
  params: [
    { key: 'touchPct', label: 'Dip reaches within this % of the average', min: 0, max: 5, step: 0.25, hint: '' },
    { key: 'extPct', label: 'Was this % above the average in the last 10 days', min: 0, max: 10, step: 0.5, hint: 'Skips stocks that hug the average' },
    { key: 'atrStop', label: 'Stop, ATRs under the dip', min: 0.5, max: 4, step: 0.25, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 5, step: 0.25, hint: '' },
    { key: 'hold', label: 'Most days held', min: 5, max: 60, step: 1, hint: '' },
  ],
  defaults: { touchPct: 1.5, extPct: 3, atrStop: 1.5, rr: 2, hold: 20 },
  evaluate(bars, i, p) {
    if (!pullTrend(bars, i)) return null
    const c = closes(bars)
    const s = smaOf(bars, 50)[i]
    const b = bars[i]
    if (highestClose(c, i - 10, i) < s * (1 + p.extPct / 100)) return null
    if (!(b.l <= s * (1 + p.touchPct / 100) && c[i] > s && c[i] > c[i - 1])) return null
    const a = atr14(bars)[i]
    if (!Number.isFinite(a)) return null
    return plan(c[i], Math.min(b.l, s) - p.atrStop * a, p.rr, [
      `Up-trend: the 50-day average (${money(s)}) is above the 200-day (${money(smaOf(bars, 200)[i])}) and rising`,
      `Dipped to the 50-day average and closed back above it at ${money(c[i])}`,
    ])
  },
  exitAt(bars, i) {
    const a = atr14(bars)[i]
    return closes(bars)[i] < smaOf(bars, 50)[i] - a ? 'Closed well below the 50-day average' : null
  },
  maxHold: (p) => p.hold,
  nearSetup(bars, i, p) {
    if (!pullTrend(bars, i)) return null
    const s = smaOf(bars, 50)[i]
    if (closes(bars)[i] < s) return null
    const d = ((bars[i].l - s) / s) * 100 - p.touchPct
    return d > 8 ? null : Math.max(0, d)
  },
}

export const trend200: Strategy = {
  id: 'trend200',
  name: '200-day trend follower',
  timeframe: '1d',
  style: 'swing',
  suggests: 'conservative',
  presets: { aggressive: { breakout: 20, rr: 4 } },
  summary: 'Rides long up-trends: buys a close at a new 55-day high while the 200-day average is rising, and holds until the price falls back under its 50-day average.',
  rules: [
    'The price is above its 200-day average, and that average is higher than a month ago',
    'Buy near the close when it closes above every close of the last 55 days',
    'Stop 3 ATR below the entry; a far target (3× the risk); sell on a close below the 50-day average, or after 60 days',
  ],
  params: [
    { key: 'breakout', label: 'New high over this many days', min: 20, max: 120, step: 5, hint: '' },
    { key: 'atrStop', label: 'Stop, ATRs below entry', min: 1.5, max: 6, step: 0.25, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1.5, max: 6, step: 0.25, hint: '' },
    { key: 'exitSma', label: 'Sell below this day average', min: 20, max: 100, step: 5, hint: '' },
    { key: 'hold', label: 'Most days held', min: 20, max: 120, step: 5, hint: '' },
  ],
  defaults: { breakout: 55, atrStop: 3, rr: 3, exitSma: 50, hold: 60 },
  evaluate(bars, i, p) {
    if (i < 220) return null
    const c = closes(bars)
    const s200 = smaOf(bars, 200)
    if (!(c[i] > s200[i] && s200[i] > s200[i - 20])) return null
    const hi = highestClose(c, i - p.breakout, i)
    if (!(c[i] > hi)) return null
    const a = atr14(bars)[i]
    if (!Number.isFinite(a)) return null
    return plan(c[i], c[i] - p.atrStop * a, p.rr, [
      `Closed at ${money(c[i])}, above every close of the last ${p.breakout} days (${money(hi)})`,
      `Above a rising 200-day average (${money(s200[i])})`,
    ])
  },
  exitAt(bars, i, p) {
    return closes(bars)[i] < smaOf(bars, p.exitSma)[i] ? `Closed below the ${p.exitSma}-day average` : null
  },
  maxHold: (p) => p.hold,
  nearSetup(bars, i, p) {
    if (i < 220) return null
    const c = closes(bars)
    if (!(c[i] > smaOf(bars, 200)[i])) return null
    const gap = ((highestClose(c, i - p.breakout, i) - c[i]) / c[i]) * 100
    return gap > 10 ? null : Math.max(0, gap)
  },
}

export const dividendPullback: Strategy = {
  id: 'dividend',
  name: 'Dividend payer on a pullback',
  timeframe: '1d',
  style: 'swing',
  suggests: 'income',
  needsDividends: true,
  presets: { conservative: { minYield: 3, atrStop: 3 } },
  summary: 'Buys steady dividend payers in an up-trend after a 5% pullback, once they turn up again, and holds for days to weeks. Dividends paid while holding add to the return.',
  rules: [
    'Paid 2.5% to 12% of its price in dividends over the last year (from Yahoo; a stock whose dividends can’t be read is skipped)',
    'Above its 200-day average, and at least 5% below its highest close of the last 20 days',
    'Buy near the close on a day it closes up',
    'Stop 2.5 ATR below the entry; target 2× the risk; sell when it is back at its 20-day high above the entry, or after 30 days',
  ],
  params: [
    { key: 'minYield', label: 'Lowest yield, % a year', min: 0.5, max: 8, step: 0.25, hint: '' },
    { key: 'maxYield', label: 'Highest yield, % a year', min: 6, max: 20, step: 0.5, hint: 'Very high yields often mean trouble' },
    { key: 'pullPct', label: 'Pullback from the 20-day high, %', min: 2, max: 15, step: 0.5, hint: '' },
    { key: 'atrStop', label: 'Stop, ATRs below entry', min: 1, max: 5, step: 0.25, hint: '' },
    { key: 'rr', label: 'Target, × the risk', min: 1, max: 4, step: 0.25, hint: '' },
    { key: 'hold', label: 'Most days held', min: 10, max: 60, step: 1, hint: '' },
  ],
  defaults: { minYield: 2.5, maxYield: 12, pullPct: 5, atrStop: 2.5, rr: 2, hold: 30 },
  evaluate(bars, i, p) {
    const y = trailingYield(bars, i)
    if (y == null || y < p.minYield || y > p.maxYield) return null
    const c = closes(bars)
    if (i < 200 || !(c[i] > smaOf(bars, 200)[i])) return null
    const hi = highestClose(c, i - 20, i)
    const drop = ((hi - c[i]) / hi) * 100
    if (drop < p.pullPct || !(c[i] > c[i - 1])) return null
    const a = atr14(bars)[i]
    if (!Number.isFinite(a)) return null
    return plan(c[i], c[i] - p.atrStop * a, p.rr, [
      `Pays about ${y.toFixed(1)}% a year in dividends`,
      `${drop.toFixed(1)}% below its 20-day high of ${money(hi)}, and up today`,
      'Above its 200-day average',
    ])
  },
  exitAt(bars, i, _p, entry) {
    const c = closes(bars)
    return c[i] >= highestClose(c, i - 20, i) && c[i] > entry ? 'Back at its 20-day high' : null
  },
  maxHold: (p) => p.hold,
  nearSetup(bars, i, p) {
    const y = trailingYield(bars, i)
    const c = closes(bars)
    if (y == null || y < p.minYield || y > p.maxYield || i < 200 || !(c[i] > smaOf(bars, 200)[i])) return null
    const hi = highestClose(c, i - 20, i)
    return Math.max(0, p.pullPct - ((hi - c[i]) / hi) * 100)
  },
}

export const MORE_STRATEGIES: Strategy[] = [momentum, gapAndGo, sma50Pullback, trend200, dividendPullback]
