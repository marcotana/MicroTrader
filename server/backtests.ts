import { BACKTEST_DEFAULTS, backtest, stats, type BtStats, type BtTrade } from '../src/core/backtest.ts'
import { sessionVwap } from '../src/core/indicators.ts'
import { MARKET_SYMBOL, cleanSymbols, resolveUniverse } from '../src/core/groups.ts'
import { strategyById, strategyParams } from '../src/core/strategies.ts'
import type { BotSettings, Settings } from '../src/core/settings.ts'
import type { Bar, Strategy } from '../src/core/types.ts'
import type { Engine } from './engine.ts'

/**
 * A bot's backtest, used by the Backtest page and by the advisor. Bars are read once (`loadBotData`) and can be run
 * through more than one version of a bot (`runOn`), so a suggested change and the bot as it is are tested on the same
 * prices.
 */

export interface BotData {
  bot: Strategy
  symbols: string[]
  /** Set when a big group was cut to the swing limit */
  note: string | null
  sets: { symbol: string; source: string; bars: Bar[]; error?: string }[]
  marketOk?: (t: number) => boolean | undefined
}

export interface BotRun {
  params: Record<string, number>
  rows: { symbol: string; source: string; stats: BtStats; trades: BtTrade[]; error?: string }[]
  overall: BtStats
  /** The first bar inside the window, for "asked 60 days, got 41" */
  firstBar: number | null
}

/** The bars a bot's backtest needs: `days` of history for each symbol it watches (or the ones given). */
export async function loadBotData(engine: Engine, s: Settings, bs: BotSettings, days: number, symbols?: unknown): Promise<BotData> {
  const bot = strategyById(bs.strategy)
  if (!bot) throw Object.assign(new Error('Unknown strategy'), { status: 400 })
  // Each symbol is one read, so a big group is cut to the first swing-limit symbols by name.
  const cap = s.scanLimits.swing
  const universe = resolveUniverse(bs, engine.groupMap())
  const list = Array.isArray(symbols) ? cleanSymbols(symbols, cap) : universe.slice(0, cap)
  const note = !Array.isArray(symbols) && universe.length > cap ? `Tested the first ${cap} of ${universe.length} symbols this bot watches.` : null
  let marketOk: BotData['marketOk']
  if (bot.style === 'intraday') {
    try {
      const { bars: q } = await engine.historyBars(MARKET_SYMBOL, '5m', days)
      const vw = sessionVwap(q)
      const m = new Map(q.map((x, i) => [x.t, x.c > vw[i]]))
      marketOk = (t) => m.get(t)
    } catch {
      /* no gauge: the filter lets everything through */
    }
  }
  const sets: BotData['sets'] = []
  for (const symbol of list) {
    try {
      const got = await engine.historyBars(symbol, bot.timeframe, days, { dividends: bot.needsDividends })
      sets.push({ symbol, source: got.source, bars: got.bars })
    } catch (e) {
      sets.push({ symbol, source: '', bars: [], error: (e as Error).message })
    }
  }
  return { bot, symbols: list, note, sets, marketOk }
}

/** Runs one version of a bot over loaded bars, counting only trades entered in [from, to). */
export function runOn(data: BotData, s: Settings, bs: BotSettings, w: { from: number; to?: number }, params?: unknown): BotRun {
  const { bot } = data
  const p = strategyParams(bot, (params as Record<string, number>) ?? bs.params)
  const limits = { ...s.limits, riskPerTrade: s.limits.riskPerTrade * bs.riskMult }
  const opts = { ...BACKTEST_DEFAULTS, marketOk: data.marketOk, from: w.from, to: w.to, trailing: bs.trailing, reversal: bs.exitOnReversal && !!bot.reversalAt, washDays: s.avoidWashSales ? 31 : undefined }
  const rows: BotRun['rows'] = []
  const all: BtTrade[] = []
  let firstBar = Infinity
  for (const set of data.sets) {
    if (set.error) {
      rows.push({ symbol: set.symbol, source: '', stats: stats([]), trades: [], error: set.error })
      continue
    }
    const covered = set.bars.find((x) => x.t >= w.from)
    if (covered) firstBar = Math.min(firstBar, covered.t)
    const r = backtest(bot, set.bars, p, limits, opts)
    all.push(...r.trades)
    rows.push({ symbol: set.symbol, source: set.source, stats: r.stats, trades: r.trades.slice(-40) })
  }
  all.sort((a, c) => a.exitT - c.exitT)
  return { params: p, rows, overall: stats(all), firstBar: Number.isFinite(firstBar) ? firstBar : null }
}
