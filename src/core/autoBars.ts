import type { Bar } from './types'

const MAX_BARS = 400
const minuteOf = (t: number) => Math.floor(t / 60_000) * 60_000

/**
 * 1-minute bars built from TWS's 5-second real-time bars. A minute is finished when the first 5-second bar of a later
 * minute arrives; a minute without trades gets no bar. `seed` starts the series from history, and a 5-second bar in
 * the last seeded minute is merged into it rather than starting that minute again.
 */
export class MinuteBars {
  private done: Bar[] = []
  private current: Bar | null = null

  seed(history: Bar[]): void {
    this.done = [...history].sort((a, b) => a.t - b.t).slice(-MAX_BARS)
    this.current = null
  }

  /** Adds a 5-second bar; returns the minute it finished, if any. */
  push(b5: Bar): Bar | null {
    const t = minuteOf(b5.t)
    if (!this.current && this.done.length && this.done[this.done.length - 1].t === t) this.current = this.done.pop()!
    if (this.current && this.current.t === t) {
      const c = this.current
      this.current = { t, o: c.o, h: Math.max(c.h, b5.h), l: Math.min(c.l, b5.l), c: b5.c, v: c.v + b5.v }
      return null
    }
    if (this.current && t < this.current.t) return null // late bar: ignore
    const finished = this.current
    this.current = { t, o: b5.o, h: b5.h, l: b5.l, c: b5.c, v: b5.v }
    if (!finished) return null
    this.done.push(finished)
    if (this.done.length > MAX_BARS) this.done.shift()
    return finished
  }

  /** Finished minutes, oldest first (the minute still forming is left out). */
  bars(): Bar[] {
    return this.done
  }
}
