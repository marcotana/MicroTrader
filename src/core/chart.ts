/** Helpers for the P&L charts, kept out of the components so they can be tested. */

export interface Series {
  id: string
  name: string
  color: string
  /** The "All bots" line, drawn thicker */
  total: boolean
  points: [number, number][]
}

/** Round axis values (steps of 1, 2, 2.5 or 5 × a power of ten) between min and max. From CryptoTrade's LineChart. */
export function niceTicks(min: number, max: number, count: number): number[] {
  const span = max - min || 1
  const raw = span / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!
  const ticks: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) ticks.push(Math.abs(v) < step * 1e-6 ? 0 : v)
  return ticks
}

export function linePath(points: [number, number][], x: (t: number) => number, y: (v: number) => number): string {
  return points.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('')
}

export const botColor = (index: number) => `var(--series-${(index % 8) + 1})`

/**
 * One line per bot, in the order of `names`, after an "All bots" line that sums each point. A bot appears from the
 * first point that has it: before it existed it has no value, which is not the same as $0.
 */
export function seriesFrom(points: { at: number; byBot: Record<string, number> }[], names: Record<string, string>, colors: (id: string) => string): Series[] {
  const all: Series = { id: 'all', name: 'All bots', color: 'var(--text-1)', total: true, points: points.map((p) => [p.at, Math.round(Object.values(p.byBot).reduce((a, v) => a + v, 0) * 100) / 100]) }
  const bots = Object.keys(names).map((id) => ({
    id,
    name: names[id],
    color: colors(id),
    total: false,
    points: points.filter((p) => id in p.byBot).map((p) => [p.at, p.byBot[id]] as [number, number]),
  }))
  return [all, ...bots]
}
