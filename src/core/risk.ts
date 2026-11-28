import { et } from './indicators'
import type { Limits } from './types'

/**
 * Position size and the hard limits every order passes before it is sent. Shared by the server (which enforces them)
 * and the page (which shows them), so both always agree.
 */

/** Shares so that hitting the stop loses at most riskPerTrade, and the position costs at most maxPosition. 0 = too small. */
export function sizeShares(entry: number, stop: number, l: Pick<Limits, 'riskPerTrade' | 'maxPosition'>): number {
  const perShare = entry - stop
  if (!(perShare > 0) || !(entry > 0)) return 0
  return Math.max(0, Math.floor(Math.min(l.riskPerTrade / perShare, l.maxPosition / entry)))
}

export interface GuardInput {
  symbol: string
  entry: number
  stop: number
  shares: number
  style: 'intraday' | 'swing'
  /** When the proposal was made, epoch ms */
  createdAt: number
  /** It can't be approved after this (proposalExpiry), epoch ms */
  expiresAt: number
  now: number
  /** The latest price; null when unknown (the drift check is then skipped with a warning) */
  lastPrice: number | null
  /** The connected account is a paper account (IBKR paper ids start with D) */
  paper: boolean
  liveUnlocked: boolean
  halted: boolean
  /** Today's P&L of the account, dollars (null = unknown) */
  dayPnl: number | null
  /** Market value of open positions plus entries still working, dollars */
  exposure: number
  tradesToday: number
  openSymbols: string[]
  /** Net liquidation value, for the pattern-day-trader rule (null = unknown) */
  netLiq: number | null
  /** Day trades in the last five business days */
  dayTrades5d: number
}

/** 3:58 pm ET, as minutes after midnight: swing proposals made near the close stay open until just before it. */
const SWING_DEADLINE_MIN = 15 * 60 + 58

/**
 * When a proposal stops being approvable. Intraday: after the proposal limit. Swing: 3:58 pm ET that day, so a batch
 * made from 3:30 pm can be read and approved; a swing proposal made after 3:58 (a forced scan) gets the usual limit.
 */
export function proposalExpiry(style: 'intraday' | 'swing', createdAt: number, ttlMin: number): number {
  const usual = createdAt + ttlMin * 60_000
  if (style !== 'swing') return usual
  const deadline = createdAt - (createdAt % 60_000) + (SWING_DEADLINE_MIN - et(createdAt).min) * 60_000
  return deadline > createdAt ? deadline : usual
}

export interface GuardResult {
  ok: boolean
  /** Why it can't be sent */
  blocks: string[]
  /** Sent anyway, but worth knowing */
  warnings: string[]
}

const usd = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`

export function checkOrder(g: GuardInput, l: Limits): GuardResult {
  const blocks: string[] = []
  const warnings: string[] = []
  if (g.halted) blocks.push('The kill switch is on. Turn trading back on in the Dashboard first.')
  if (!g.paper && !g.liveUnlocked) blocks.push('This is a live account and live trading is locked. Unlock it in Settings once the bots have proven themselves on paper.')
  if (!(g.shares >= 1)) blocks.push('The position would be under one share at these limits.')
  const cost = g.shares * g.entry
  const risk = g.shares * (g.entry - g.stop)
  if (cost > l.maxPosition + 0.01) blocks.push(`The position (${usd(cost)}) is over the ${usd(l.maxPosition)} limit.`)
  if (risk > l.riskPerTrade + 0.01) blocks.push(`The risk to the stop (${usd(risk)}) is over the ${usd(l.riskPerTrade)} limit.`)
  if (g.exposure + cost > l.maxTotal + 0.01) blocks.push(`Open positions and orders (${usd(g.exposure)}) plus this one would be over the ${usd(l.maxTotal)} total.`)
  if (g.dayPnl != null && g.dayPnl <= -l.dailyLoss) blocks.push(`Today's loss (${usd(-g.dayPnl)}) reached the ${usd(l.dailyLoss)} daily stop. Trading resumes tomorrow.`)
  if (g.dayPnl == null) warnings.push("Today's P&L isn't known yet, so the daily loss stop can't be checked.")
  if (g.tradesToday >= l.maxTradesPerDay) blocks.push(`Already ${g.tradesToday} trades today (limit ${l.maxTradesPerDay}).`)
  if (g.openSymbols.includes(g.symbol)) blocks.push(`There is already a position or working order in ${g.symbol}.`)
  if (g.now > g.expiresAt) {
    if (g.style === 'swing' && et(g.expiresAt).min === SWING_DEADLINE_MIN) blocks.push('The proposal expired at 3:58 pm ET. Scan again tomorrow.')
    else blocks.push(`The proposal is ${Math.round((g.now - g.createdAt) / 60_000)} minutes old (limit ${l.proposalTtlMin}). Scan again for a fresh one.`)
  }
  if (g.lastPrice == null) warnings.push("The current price isn't known, so it can't be compared with the proposal's entry.")
  else {
    const drift = ((g.lastPrice - g.entry) / g.entry) * 100
    if (Math.abs(drift) > l.maxDriftPct) blocks.push(`The price (${g.lastPrice.toFixed(2)}) has moved ${drift.toFixed(2)}% from the entry; the limit is ${l.maxDriftPct}%.`)
    if (g.lastPrice <= g.stop) blocks.push('The price is already at or below the stop.')
  }
  if (g.style === 'intraday' && g.netLiq != null && g.netLiq < 25_000 && g.dayTrades5d >= 3)
    blocks.push(`Pattern-day-trader rule: under $25,000 the account may make 3 day trades in 5 business days, and ${g.dayTrades5d} are used.`)
  else if (g.style === 'intraday' && g.netLiq != null && g.netLiq < 25_000) warnings.push(`Day trade ${g.dayTrades5d + 1} of 3 allowed in 5 business days (account under $25,000).`)
  return { ok: blocks.length === 0, blocks, warnings }
}
