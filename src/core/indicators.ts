import type { Bar } from './types'

/** US Eastern trading day and minute of day for a bar time. Cached: the same times are read many times. */
const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const etCache = new Map<number, { day: string; min: number; dow: number }>()
export function et(t: number): { day: string; min: number; dow: number } {
  let v = etCache.get(t)
  if (!v) {
    const p = Object.fromEntries(ET.formatToParts(new Date(t)).map((x) => [x.type, x.value]))
    const day = `${p.year}-${p.month}-${p.day}`
    v = { day, min: Number(p.hour) * 60 + Number(p.minute), dow: new Date(`${day}T12:00:00Z`).getUTCDay() }
    if (etCache.size > 200_000) etCache.clear()
    etCache.set(t, v)
  }
  return v
}
export const OPEN_MIN = 9 * 60 + 30
export const CLOSE_MIN = 16 * 60
/** Regular session, Monday to Friday (holidays are simply days without bars). */
export const isRth = (t: number) => {
  const e = et(t)
  return e.dow >= 1 && e.dow <= 5 && e.min >= OPEN_MIN && e.min < CLOSE_MIN
}

export function sma(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN)
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= n) sum -= values[i - n]
    if (i >= n - 1) out[i] = sum / n
  }
  return out
}

export function ema(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN)
  const k = 2 / (n + 1)
  let prev = NaN
  for (let i = 0; i < values.length; i++) {
    if (i === n - 1) prev = values.slice(0, n).reduce((a, b) => a + b, 0) / n
    else if (i >= n) prev = values[i] * k + prev * (1 - k)
    out[i] = i >= n - 1 ? prev : NaN
  }
  return out
}

/** Wilder's RSI. */
export function rsi(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN)
  let gain = 0
  let loss = 0
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1]
    const g = Math.max(d, 0)
    const l = Math.max(-d, 0)
    if (i <= n) {
      gain += g / n
      loss += l / n
    } else {
      gain = (gain * (n - 1) + g) / n
      loss = (loss * (n - 1) + l) / n
    }
    if (i >= n) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  }
  return out
}

/** Average true range, Wilder smoothing. */
export function atr(bars: Bar[], n: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN)
  let a = 0
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const tr = i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))
    if (i < n) a += tr / n
    else a = (a * (n - 1) + tr) / n
    if (i >= n - 1) out[i] = a
  }
  return out
}

/** Volume-weighted average price, restarting each US trading day. */
export function sessionVwap(bars: Bar[]): number[] {
  const out = new Array<number>(bars.length).fill(NaN)
  let day = ''
  let pv = 0
  let vol = 0
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const d = et(b.t).day
    if (d !== day) {
      day = d
      pv = 0
      vol = 0
    }
    const typical = (b.h + b.l + b.c) / 3
    pv += typical * b.v
    vol += b.v
    out[i] = vol > 0 ? pv / vol : typical
  }
  return out
}

/** Index of the first bar of bar i's trading day. */
export function dayStart(bars: Bar[], i: number): number {
  const d = et(bars[i].t).day
  let j = i
  while (j > 0 && et(bars[j - 1].t).day === d) j--
  return j
}

/** Indicators are recomputed per call; this memo keeps a backtest from doing it once per bar. */
const memo = new WeakMap<Bar[], Map<string, number[]>>()
export function cached(bars: Bar[], key: string, f: () => number[]): number[] {
  let m = memo.get(bars)
  if (!m) memo.set(bars, (m = new Map()))
  let v = m.get(key)
  if (!v) m.set(key, (v = f()))
  return v
}
export const closes = (bars: Bar[]) => cached(bars, 'c', () => bars.map((b) => b.c))
