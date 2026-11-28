import { et } from './indicators'
import { sizeShares } from './risk'
import type { Bar, Limits, Strategy } from './types'

/**
 * Replays a bot over past bars the way it would trade: the signal at a bar's close, the entry at the next bar's
 * open, the stop checked before the target inside a bar (the cautious reading), intraday trades closed by 3:55 pm,
 * commissions and slippage on both sides. One trade at a time per symbol.
 */

export interface BacktestOptions {
  /** Slippage per side, percent of the price */
  slipPct: number
  /** IBKR fixed pricing: per share, with a minimum per order */
  commissionPerShare: number
  minCommission: number
  /** Intraday bots: whether QQQ was above its VWAP at a time (undefined = unknown, the filter lets it through) */
  marketOk?: (t: number) => boolean | undefined
}
export const BACKTEST_DEFAULTS: BacktestOptions = { slipPct: 0.05, commissionPerShare: 0.005, minCommission: 1 }

export interface BtTrade {
  entryT: number
  exitT: number
  entry: number
  exit: number
  stop: number
  target: number
  shares: number
  pnl: number
  r: number
  reason: string
  why: string[]
  /** Bars from entry to exit */
  holdBars: number
}

export interface BtStats {
  trades: number
  winRate: number
  avgR: number
  /** Dollars per trade after costs */
  expectancy: number
  total: number
  profitFactor: number | null
  maxDrawdown: number
  avgHoldBars: number
  from: number | null
  to: number | null
}

const commission = (shares: number, o: BacktestOptions) => Math.max(o.minCommission, shares * o.commissionPerShare)

export function backtest(bot: Strategy, bars: Bar[], p: Record<string, number>, limits: Pick<Limits, 'riskPerTrade' | 'maxPosition'>, o: BacktestOptions = BACKTEST_DEFAULTS): { trades: BtTrade[]; stats: BtStats } {
  const trades: BtTrade[] = []
  const slip = o.slipPct / 100
  const intraday = bot.style === 'intraday'
  const maxHold = bot.maxHold?.(p) ?? Infinity
  const lastOfDay = (j: number) => j === bars.length - 1 || et(bars[j + 1].t).day !== et(bars[j].t).day || et(bars[j].t).min >= 15 * 60 + 50
  let i = 0
  while (i < bars.length - 1) {
    const sig = bot.evaluate(bars, i, p, intraday && o.marketOk ? { marketOk: o.marketOk(bars[i].t) } : undefined)
    if (!sig || (intraday && (lastOfDay(i) || et(bars[i + 1].t).day !== et(bars[i].t).day))) {
      i++
      continue
    }
    const fill = bars[i + 1].o * (1 + slip)
    // A gap through the stop or the target means the plan no longer holds: no trade.
    if (fill <= sig.stop || fill >= sig.target) {
      i++
      continue
    }
    const shares = sizeShares(fill, sig.stop, limits)
    if (!shares) {
      i++
      continue
    }
    let j = i + 1
    let exit = NaN
    let reason = ''
    for (; j < bars.length; j++) {
      const b = bars[j]
      const first = j === i + 1
      if (b.l <= sig.stop) {
        exit = first ? sig.stop : Math.min(sig.stop, b.o)
        reason = first || b.o > sig.stop ? 'Stop' : 'Gapped through the stop'
      } else if (b.h >= sig.target) {
        exit = first ? sig.target : Math.max(sig.target, b.o)
        reason = 'Target'
      } else {
        const why = bot.exitAt?.(bars, j, p, fill)
        if (why) [exit, reason] = [b.c, why]
        else if (intraday && lastOfDay(j)) [exit, reason] = [b.c, 'Closed out by 3:55 pm']
        else if (!intraday && j - i >= maxHold) [exit, reason] = [b.c, `Held ${maxHold} days`]
        else if (j === bars.length - 1) [exit, reason] = [b.c, 'Still open at the end of the data']
      }
      if (reason) break
    }
    j = Math.min(j, bars.length - 1)
    const out = exit * (1 - slip)
    const pnl = shares * (out - fill) - 2 * commission(shares, o)
    trades.push({ entryT: bars[i + 1].t, exitT: bars[j].t, entry: fill, exit: out, stop: sig.stop, target: sig.target, shares, pnl, r: (out - fill) / (fill - sig.stop), reason, why: sig.why, holdBars: j - i })
    i = j + 1
  }
  return { trades, stats: stats(trades, bars) }
}

export function stats(trades: BtTrade[], bars: Bar[] = []): BtStats {
  const n = trades.length
  const wins = trades.filter((t) => t.pnl > 0)
  const gain = wins.reduce((a, t) => a + t.pnl, 0)
  const loss = -trades.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0)
  let peak = 0
  let cum = 0
  let dd = 0
  for (const t of trades) {
    cum += t.pnl
    peak = Math.max(peak, cum)
    dd = Math.max(dd, peak - cum)
  }
  return {
    trades: n,
    winRate: n ? wins.length / n : 0,
    avgR: n ? trades.reduce((a, t) => a + t.r, 0) / n : 0,
    expectancy: n ? cum / n : 0,
    total: cum,
    profitFactor: loss > 0 ? gain / loss : gain > 0 ? null : 0,
    maxDrawdown: dd,
    avgHoldBars: n ? trades.reduce((a, t) => a + t.holdBars, 0) / n : 0,
    from: bars[0]?.t ?? null,
    to: bars[bars.length - 1]?.t ?? null,
  }
}
