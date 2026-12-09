import { randomUUID } from 'node:crypto'
import { ALL_AUTO_LISTS, AUTO_LISTS, autoBlocks, autoGate, effectiveLists, entryCheck, liveReady, type AutoListId, type AutoSettings, type AutoState, type ScannerListId } from '../src/core/auto.ts'
import { AUTO_TEST_MAX_SYMBOLS, AUTO_TEST_PERIODS, backtestAutoDetail, holdSweep, type AutoTestRow, type AutoTestRun, type AutoTestSymbols } from '../src/core/autoBacktest.ts'
import { cleanSymbols } from '../src/core/groups.ts'
import { MinuteBars } from '../src/core/autoBars.ts'
import { autoStrategy } from '../src/core/autoStrategies.ts'
import { et } from '../src/core/indicators.ts'
import { tradeResult } from '../src/core/pnl.ts'
import type { Settings } from '../src/core/settings.ts'
import type { Bar } from '../src/core/types.ts'
import type { AutoBacktestRow, Db, TradeRow } from './db.ts'
import { marketClock, type Engine } from './engine.ts'
import type { Ib } from './ib.ts'

export type Quote = { bid: number | null; ask: number | null; last: number | null }
type Skip = 'fees' | 'spread' | 'size' | 'limits'
export interface AutoStatus {
  state: 'running' | 'paused' | 'off'
  reason: string | null
  symbols: string[]
  skipped: Record<Skip, number>
  today: { trades: number; lastHour: number; pnl: number; open: number; inPositions: number }
  dayTrades: { used: number; left: number } | null
  feed: { at: number; msg: string }[]
  /** Today's scanner lists as built, and every list as the auto-bots trade it (pins added, blocks removed) */
  lists: { scanned: Record<ScannerListId, string[]>; traded: Record<AutoListId, string[]> }
}

/** Most symbols streamed at once: 20 real-time bar streams plus 20 quote lines stay inside IBKR's default 100 lines. */
const MAX_STREAMS = 20
/** A minute is read this long after it closes. */
const READ_AFTER_MS = 2_000
/** Real-time data counts as flowing while a real bid or ask arrived within this long. */
const REALTIME_MS = 30_000
/** A stream TWS refused (no permission, a competing live session) is asked for again after this long, doubling to the max. */
const RESTREAM_MS = 30_000
const RESTREAM_MAX_MS = 5 * 60_000
const CLOSE_ALL_MIN = 15 * 60 + 55
/** An auto entry not filled within this long is cancelled; unlike approval trades there is no grace period. */
const ENTRY_WAIT_MS = 30_000
/** A cancelled entry TWS hasn't confirmed is asked again this often; a missing one is settled from positions after it. */
const CANCEL_AGAIN_MS = 15_000
/** A finished minute not read within this long after its read time (a busy loop, a reconnect) is skipped. */
const STALE_MS = 10_000
/** A trade's close is not sent again within this long. */
const CLOSE_AGAIN_MS = 60_000
/**
 * A trade marked closing that still holds shares, with no close sell working, this long after the close was sent: its
 * sell never went out (the server stopped mid-close) or was cancelled, and it is sold again. Long enough for a sell
 * that filled to show in the positions.
 */
const RESELL_AFTER_MS = 2 * 60_000
/**
 * The backup stop: a price under a trade's stop for this long, with the shares still held, means TWS's stop order did
 * not sell (it happens on paper accounts, and when the order was lost), so the app sells at market itself.
 */
const STOP_GRACE_MS = 15_000
const FEED_MAX = 50
const STOPPED_KEY = 'autoStoppedOn'

const round2 = (v: number) => Math.round(v * 100) / 100
const money = (v: number) => `$${v.toFixed(2)}`
const refOf = (t: Pick<TradeRow, 'id'>) => `mt:auto:${t.id.slice(0, 8)}`

/**
 * The auto-bots: they stream real-time bars for today's two auto lists, build 1-minute bars, run each enabled bot's
 * strategy 2 s after a minute closes and send the entries that pass the gate, the auto limits and the fee check, with
 * no approval step. Exits: the bracket's stop and target, a backup stop when TWS's stop did not sell, a time stop after
 * the hold limit, everything at 3:55 pm, and everything when the auto daily loss stop is reached. The approval engine keeps their trades in step with TWS.
 */
export function createAuto(db: Db, ib: Ib, engine: Pick<Engine, 'getSettings' | 'saveSettings' | 'poolDayPnl' | 'groupMap'>, opts: { now?: () => number } = {}) {
  const now = opts.now ?? Date.now
  const series = new Map<string, MinuteBars>()
  const quotes = new Map<string, Quote>()
  const subs = new Map<string, () => void>()
  /** Symbol → when its refused stream may be asked for again, and the wait that was used. Cleared once data flows. */
  const restream = new Map<string, { at: number; wait: number }>()
  /** Symbol → start of the finished minute waiting to be read. */
  const pending = new Map<string, number>()
  /** Symbol → its latest traded price (a quote's last, or a 5-second bar's close) and when it arrived. */
  const lastPx = new Map<string, { price: number; at: number }>()
  /** Trade id → since when its price has been under its stop. */
  const underStop = new Map<string, number>()
  let realtimeAt = 0
  let skipped: Record<Skip, number> = { fees: 0, spread: 0, size: 0, limits: 0 }
  let skippedDay = ''
  const feed: { at: number; msg: string }[] = []
  let gateReason: string | null = null
  const liveWarned = new Set<string>()

  const note = (msg: string, level: 'info' | 'warn' | 'error' | 'order' = 'order') => {
    feed.unshift({ at: now(), msg })
    feed.length = Math.min(feed.length, FEED_MAX)
    db.log(level, `Auto: ${msg}`)
  }
  const tag = () => (ib.state.paper ? 'PAPER' : 'LIVE')
  /** Open and working auto trades of the connected account (trades saved before accounts were recorded have none). */
  const active = () => db.activeTrades('auto').filter((t) => t.account === '' || t.account === ib.state.account)
  const heldShares = (symbol: string) => ib.state.positions.find((p) => p.symbol === symbol && p.shares > 0)?.shares ?? 0
  const cancelAll = (ids: number[]) => {
    for (const id of ids) {
      try {
        ib.cancel(id)
      } catch {
        /* already done */
      }
    }
  }
  /** Trade id → when its close was sent. */
  const closing = new Map<string, number>()
  const noShares = new Set<string>()
  /**
   * Cancels a trade's orders and sells what it holds (or `shares`) at market; true when something was sold. A close is
   * sent once: not again within a minute, nor while its sell is working. An open trade with nothing held is left as it
   * is, its stop still working: TWS may not have sent the position yet, and the approval engine closes a trade whose
   * position and orders are gone.
   */
  async function closeTrade(t: TradeRow, why: string, shares?: number): Promise<boolean> {
    const at = now()
    if ((closing.get(t.id) ?? -Infinity) > at - CLOSE_AGAIN_MS) return false
    if (ib.state.orders.some((o) => o.ref === `${refOf(t)}:close` && o.action === 'SELL' && !/Filled|Cancel|Inactive/i.test(o.status))) return false
    const n = shares ?? Math.min(heldShares(t.symbol), t.shares)
    if (t.status === 'open' && n <= 0) {
      if (!noShares.has(t.id)) {
        noShares.add(t.id)
        note(`${t.symbol}: ${why}, but TWS shows no shares held; the stop and target stay as they are`, 'warn')
      }
      return false
    }
    closing.set(t.id, at)
    db.updateTrade(t.id, { timeExitSent: true, exitSentAt: at, exitNote: why })
    cancelAll(t.orderIds)
    if (n > 0)
      try {
        await ib.sellMarket(t.symbol, n, `${refOf(t)}:close`)
      } catch (e) {
        // Tried again after CLOSE_AGAIN_MS.
        db.updateTrade(t.id, { timeExitSent: false })
        note(`${t.symbol}: ${why}, but the sell failed (${(e as Error).message})`, 'error')
        return false
      }
    note(`${tag()} ${t.symbol}: ${why}; ${n > 0 ? `sold ${n} at market` : 'entry cancelled'}`)
    return n > 0
  }

  /** A trade marked closing that still holds shares with no close sell working, long after the close was sent (see RESELL_AFTER_MS). */
  function closeStuck(t: TradeRow, at: number): boolean {
    if (heldShares(t.symbol) <= 0) return false
    if (at - (t.exitSentAt ?? -Infinity) < RESELL_AFTER_MS) return false
    if (at - (closing.get(t.id) ?? -Infinity) < RESELL_AFTER_MS) return false
    return !ib.state.orders.some((o) => o.ref === `${refOf(t)}:close` && o.action === 'SELL' && !/Filled|Cancel|Inactive/i.test(o.status))
  }

  /**
   * The backup stop for one open trade: true when it was sold. Only prices that arrived after the buy count, and the
   * price must be under the stop (not at it, where TWS's own stop is filling) for STOP_GRACE_MS.
   */
  async function backupStop(x: TradeRow, t: number): Promise<boolean> {
    const px = lastPx.get(x.symbol)
    if (!px || px.at < x.openedAt || px.price >= x.stop || heldShares(x.symbol) <= 0) {
      underStop.delete(x.id)
      return false
    }
    const since = underStop.get(x.id)
    if (since == null) {
      underStop.set(x.id, t)
      return false
    }
    if (t - since < STOP_GRACE_MS) return false
    underStop.delete(x.id)
    const order = ib.state.orders.find((o) => x.orderIds.includes(o.orderId) && o.type === 'STP')
    note(`${x.symbol} traded at ${money(px.price)}, under its ${money(x.stop)} stop, for ${Math.round((t - since) / 1000)} s and TWS has not sold (its stop order: ${order ? order.status : 'not listed by TWS'}); selling at market`, 'warn')
    return closeTrade(x, `Backup stop: TWS did not sell at ${money(x.stop)}`)
  }

  /** Sells every auto position at market and cancels auto entries; returns how many positions were sold. */
  async function stopAll(why: string): Promise<number> {
    let sold = 0
    for (const t of active()) if (await closeTrade(t, why)) sold++
    return sold
  }
  /**
   * Closes one auto trade from the app: its orders are cancelled and its shares sold at market under its own reference.
   * With no shares held the orders are just cancelled (a sell made in TWS, say).
   */
  async function closeOne(id: string): Promise<{ sold: number }> {
    const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status })
    if (ib.state.status !== 'connected') throw fail(409, 'Not connected to TWS')
    if (ib.state.synced === false) throw fail(409, 'TWS has not sent positions and orders yet; try again in a moment')
    const t = active().find((x) => x.id === id)
    if (!t) throw fail(404, 'No open or working trade with that id')
    const why = 'Closed from the app'
    const n = Math.min(heldShares(t.symbol), t.shares)
    if (n <= 0) {
      cancelAll(t.orderIds)
      db.updateTrade(t.id, { timeExitSent: true, exitNote: why })
      note(`${tag()} ${t.symbol}: ${why}; no shares held, orders cancelled`)
      return { sold: 0 }
    }
    return { sold: (await closeTrade(t, why)) ? n : 0 }
  }
  /** Stop all from the Auto tab: switches the auto-bots off, then sells everything they hold. */
  async function haltAll(why: string): Promise<number> {
    const s = engine.getSettings()
    if (s.auto.on) engine.saveSettings({ ...s, auto: { ...s.auto, on: false } })
    note(`${why}: auto-bots switched off`, 'warn')
    return stopAll(why)
  }

  // ---- Data
  function onBar5(symbol: string, b: Bar) {
    let s = series.get(symbol)
    if (!s) series.set(symbol, (s = new MinuteBars()))
    const done = s.push(b)
    lastPx.set(symbol, { price: b.c, at: now() })
    if (done) pending.set(symbol, done.t)
    restream.delete(symbol)
  }
  function onQuote(symbol: string, q: Quote) {
    quotes.set(symbol, q)
    if (q.last != null && q.last > 0) lastPx.set(symbol, { price: q.last, at: now() })
    if (q.bid != null || q.ask != null) {
      realtimeAt = now()
      restream.delete(symbol)
    }
  }

  /** Today's lists as traded: the scanner's, with your pins and blocks, and your own list. */
  const listsOn = (day: string) => effectiveLists(db.autoListsOn(day), engine.getSettings().auto.lists)
  /**
   * Held and working auto symbols first, then the lists the switched-on bots trade, at most 20; list symbols only
   * while auto-bots are on.
   */
  function wanted(day: string, on: boolean): string[] {
    const out = [...new Set(active().map((t) => t.symbol))]
    if (on) {
      const lists = listsOn(day)
      const used = new Set(Object.values(engine.getSettings().auto.bots).filter((b) => b.enabled).map((b) => b.list))
      for (const l of ALL_AUTO_LISTS) if (used.has(l)) for (const s of lists[l]) if (!out.includes(s)) out.push(s)
    }
    const held = new Set(active().map((t) => t.symbol)).size
    return out.slice(0, Math.max(MAX_STREAMS, held))
  }

  function syncStreams(want: string[]) {
    for (const [s, off] of subs)
      if (!want.includes(s)) {
        off()
        subs.delete(s)
        series.delete(s)
        quotes.delete(s)
        lastPx.delete(s)
        pending.delete(s)
      }
    for (const s of want) {
      if (subs.has(s)) continue
      if ((restream.get(s)?.at ?? 0) > now()) continue
      // A refused stream ends there: TWS sends nothing more on it, so it is stopped and asked for again later.
      let off: (() => void) | null = null
      let refused = false
      const fail = (e: Error) => {
        if (refused) return // its bars and its quote line both report the refusal
        if (off && subs.get(s) !== off) return // a stream already stopped or replaced
        refused = true
        note(`${s} data: ${e.message}`, 'warn')
        const wait = Math.min(restream.has(s) ? restream.get(s)!.wait * 2 : RESTREAM_MS, RESTREAM_MAX_MS)
        restream.set(s, { at: now() + wait, wait })
        if (!off) return // refused inside the call: stopped just below
        subs.delete(s)
        quotes.delete(s)
        endStream(off)
      }
      try {
        off = ib.stream(s, { bar5: (b) => onBar5(s, b), quote: (q) => onQuote(s, q), error: fail })
      } catch (e) {
        note(`${s} data: ${(e as Error).message}`, 'warn')
        continue
      }
      if (refused) {
        endStream(off)
        continue
      }
      subs.set(s, off)
      void ib
        .history1m(s)
        .then((hist) => {
          if (!hist.length || !subs.has(s)) return
          let m = series.get(s)
          if (!m) series.set(s, (m = new MinuteBars()))
          // Minutes already built from the stream are kept; history fills in before them.
          const have = m.bars()
          m.seed(have.length ? [...hist.filter((b) => b.t < have[0].t), ...have] : hist)
        })
        .catch((e) => note(`${s} history: ${(e as Error).message}`, 'warn'))
    }
  }
  function endStream(off: () => void) {
    try {
      off()
    } catch {
      /* the connection is gone */
    }
  }
  function dropStreams() {
    for (const off of subs.values()) endStream(off)
    subs.clear()
    restream.clear()
    // Minutes and quotes from before the break may be stale or have gaps: start again from the new streams.
    series.clear()
    quotes.clear()
    lastPx.clear()
    pending.clear()
  }

  // ---- Limits
  function counts(t: number) {
    const day = marketClock(t).day
    const today = db.allTrades().filter((x) => x.mode === 'auto' && x.day === day)
    const open = active()
    const price = (sym: string) => ib.state.positions.find((p) => p.symbol === sym)?.marketPrice ?? null
    return {
      tradesToday: today.length,
      tradesLastHour: today.filter((x) => x.openedAt > t - 3600_000).length,
      open: open.length,
      inPositions: open.reduce((a, x) => a + x.shares * (price(x.symbol) ?? x.limit), 0),
    }
  }
  /** Symbols with a losing auto trade closed within the pause, and when each pause ends. */
  function pausedSymbols(t: number, pauseMin: number): Map<string, number> {
    const out = new Map<string, number>()
    if (!pauseMin) return out
    const recent = db.allTrades().filter((x) => x.mode === 'auto' && x.status === 'closed' && (x.closedAt ?? 0) > t - pauseMin * 60_000)
    const fills = db.fillsFor(recent.map((x) => x.id))
    for (const x of recent) {
      const r = tradeResult(fills.get(x.id) ?? [])
      if (r.realized != null && r.realized < 0) out.set(x.symbol, Math.max(out.get(x.symbol) ?? 0, x.closedAt! + pauseMin * 60_000))
    }
    return out
  }
  const stoppedOn = () => db.getSetting<string>(STOPPED_KEY)

  // ---- Entries
  async function enter(symbol: string, minute: number, t: number) {
    const s = engine.getSettings()
    const a = s.auto
    const bars = series.get(symbol)?.bars() ?? []
    if (!bars.length || bars[bars.length - 1].t !== minute) return
    const lists = listsOn(marketClock(t).day)
    const live = !ib.state.paper
    const busy = () => new Set([...db.activeTrades().map((x) => x.symbol), ...ib.state.positions.filter((p) => p.shares > 0).map((p) => p.symbol), ...ib.state.orders.filter((o) => !/Filled|Cancel/i.test(o.status)).map((o) => o.symbol)])
    for (const [botId, bot] of Object.entries(a.bots)) {
      if (!bot.enabled || !lists[bot.list].includes(symbol)) continue
      // Readiness is checked at each entry too: a backtest goes stale, and a paper result can turn.
      const notReady = live ? liveReason(db, botId, t) : null
      if (notReady) {
        const key = `${botId} ${marketClock(t).day}`
        if (!liveWarned.has(key)) {
          liveWarned.add(key)
          note(`${bot.name} may not trade live: ${notReady}`, 'warn')
        }
        continue
      }
      const strat = autoStrategy(bot.strategy)
      const sig = strat?.evaluate(bars, bars.length - 1, bot.params)
      if (!sig) continue
      const c = counts(t)
      const st: AutoState = { ...c, dayPnl: engine.poolDayPnl('auto', t), stoppedToday: stoppedOn() === marketClock(t).day }
      if (autoBlocks(st, a.limits).length) {
        skipped.limits++
        continue
      }
      if (busy().has(symbol)) continue
      if ((pausedSymbols(t, a.limits.pauseMin).get(symbol) ?? 0) > t) continue
      const q = quotes.get(symbol)
      if (q?.bid == null || q.ask == null) {
        skipped.spread++
        continue
      }
      // The fee check and the size use the order's limit, the worst price it can fill at, not the bar's close.
      const limit = round2(q.ask + Math.max(q.ask * 0.001, 0.01))
      if (!(q.bid > sig.stop && limit < sig.target)) {
        skipped.fees++
        continue
      }
      const check = entryCheck({ ...sig, entry: limit, bid: q.bid, ask: q.ask, list: bot.list as AutoListId }, a.limits.maxTotal - c.inPositions, a, bot.sizeMult)
      if (!check.ok) {
        skipped[check.reason ?? 'spread']++
        continue
      }
      const stop = Math.floor(sig.stop * 100) / 100
      const target = round2(sig.target)
      const id = randomUUID()
      const ref = refOf({ id })
      try {
        const orderIds = await ib.placeBracket({ symbol, shares: check.shares, limit, stop, target, swing: false, ref })
        db.addTrade({ id, symbol, bot: botId, strategy: bot.strategy, style: 'intraday', shares: check.shares, limit, stop, target, orderIds, openedAt: t, day: marketClock(t).day, status: 'working', exitNote: null, closedAt: null, timeExitSent: false, account: ib.state.account ?? '', mode: 'auto', why: sig.why })
        note(`${tag()} ${bot.name}: buy ${check.shares} ${symbol} at up to ${money(limit)}, stop ${money(stop)}, target ${money(target)} (aims for ${money(check.net)} after fees). ${sig.why.join('; ')}`)
      } catch (e) {
        note(`${bot.name}: ${symbol} order failed: ${(e as Error).message}`, 'error')
      }
    }
  }

  /** Trade id → when its entry's cancel was last asked for. */
  const cancelAsked = new Map<string, number>()
  /**
   * Working auto entries: filled ones become open. After 30 s an unfilled entry is cancelled, and the trade is settled
   * once TWS says the entry is cancelled (or filled), from its final fill, since shares can fill while the cancel is
   * on its way: none means cancelled; some means open with those shares and the stop and target resized to them. When
   * they can't be resized, the shares are sold.
   */
  async function followEntries(t: number) {
    for (const x of active()) {
      if (x.status !== 'working') continue
      const entry = ib.state.orders.find((o) => o.orderId === x.orderIds[0])
      const filled = Math.min(x.shares, Math.max(entry?.filled ?? 0, heldShares(x.symbol)))
      if (filled >= x.shares) {
        cancelAsked.delete(x.id)
        db.updateTrade(x.id, { status: 'open' })
        note(`${tag()} ${x.symbol}: bought ${filled}`)
        continue
      }
      if (t - x.openedAt < ENTRY_WAIT_MS) continue
      const asked = cancelAsked.get(x.id)
      const done = entry ? /Cancel|Filled|Inactive/i.test(entry.status) : asked != null && t - asked >= CANCEL_AGAIN_MS
      if (!done) {
        if (asked == null || t - asked >= CANCEL_AGAIN_MS) {
          cancelAll([x.orderIds[0]])
          cancelAsked.set(x.id, t)
        }
        continue
      }
      cancelAsked.delete(x.id)
      if (filled <= 0) {
        db.updateTrade(x.id, { status: 'cancelled', closedAt: t, exitNote: x.exitNote ?? 'Entry not filled in 30 s' })
        note(`${tag()} ${x.symbol}: entry not filled in 30 s; cancelled`)
        continue
      }
      db.updateTrade(x.id, { status: 'open', shares: filled })
      // Already being closed (a stop-all or time exit): its orders were cancelled and what was held sold.
      if (x.timeExitSent) continue
      try {
        await ib.modifyChildren(x.orderIds, filled)
        note(`${tag()} ${x.symbol}: ${filled} of ${x.shares} filled in 30 s; the rest cancelled, stop and target resized`)
      } catch (e) {
        note(`${x.symbol}: ${filled} of ${x.shares} filled, but the stop and target couldn't be resized (${(e as Error).message}); selling them`, 'error')
        await closeTrade({ ...x, status: 'open', shares: filled }, 'Stop and target could not be resized', filled)
      }
    }
  }

  // ---- The loop
  let wasConnected = false
  async function tick() {
    const t = now()
    const s = engine.getSettings()
    const a = s.auto
    const clock = marketClock(t)
    const { min, dow } = et(t)
    if (skippedDay !== clock.day) {
      skippedDay = clock.day
      skipped = { fees: 0, spread: 0, size: 0, limits: 0 }
    }
    const connected = ib.state.status === 'connected'
    if (!connected) {
      if (wasConnected) dropStreams()
      wasConnected = false
      gateReason = 'Not connected to TWS.'
      return
    }
    wasConnected = true
    syncStreams(wanted(clock.day, a.on))
    if (ib.state.synced === false) {
      gateReason = 'Waiting for TWS to send positions and orders.'
      return
    }

    await followEntries(t)
    // Exits run whatever the switches say: they close trades already made.
    if (stoppedOn() !== clock.day && engine.poolDayPnl('auto', t) <= -a.limits.dailyLoss) {
      db.putSetting(STOPPED_KEY, clock.day)
      note(`Daily loss stop (${money(a.limits.dailyLoss)}) reached: selling every auto position; auto-bots are off until tomorrow`, 'warn')
      await stopAll('Auto daily loss stop')
    }
    for (const x of active()) {
      if (x.timeExitSent) {
        if (clock.open && x.status === 'open' && closeStuck(x, t)) {
          note(`${x.symbol}: still held after its close was sent (${x.exitNote ?? 'close'}), with no sell working; selling again`, 'warn')
          await closeTrade(x, x.exitNote ?? 'Closed')
        }
        continue
      }
      if (clock.open && min >= CLOSE_ALL_MIN) await closeTrade(x, 'Closed at 3:55 pm (auto-bot)')
      else if (x.status === 'open' && t - x.openedAt >= a.limits.holdMin * 60_000) await closeTrade(x, `Time stop: held ${a.limits.holdMin} min`)
      else if (x.status === 'open' && clock.open) await backupStop(x, t)
    }

    const gate = autoGate({ paper: ib.state.paper, liveUnlocked: s.liveUnlocked, autoLive: a.live, netLiq: ib.state.netLiq, halted: s.halted, connected, realtime: t - realtimeAt < REALTIME_MS, etMin: min, weekday: dow >= 1 && dow <= 5 })
    // With no symbols streamed no quote can arrive, so "no real-time data" would blame the wrong thing.
    const onlyData = !gate || gate.includes('real-time')
    const noBots = a.on && !Object.values(a.bots).some((b) => b.enabled)
    // A refused stream waiting to be asked for again is still watched: its missing data is the reason.
    const nothing = a.on && !subs.size && !restream.size
    gateReason =
      stoppedOn() === clock.day
        ? `The auto daily loss stop (${money(a.limits.dailyLoss)}) was reached: auto-bots are off until tomorrow.`
        : onlyData && noBots
          ? 'No auto-bot is switched on: switch one on under Auto → Bots.'
          : onlyData && nothing
            ? "Nothing to watch: today's auto lists are empty for the bots that are on. The TWS scanner builds its lists at 9:35 and 10:30 am ET, or as soon as TWS connects after that (Groups → Daily lists → Rebuild now builds them now); your own list and pins are under Auto → Lists."
            : gate
    const due = [...pending].filter(([, m]) => t >= m + 60_000 + READ_AFTER_MS)
    for (const [symbol] of due) pending.delete(symbol)
    if (!a.on || gateReason) return
    for (const [symbol, m] of due) if (t <= m + 60_000 + READ_AFTER_MS + STALE_MS) await enter(symbol, m, t)
  }

  // ---- Tests: replays on 1-minute history, as a batch of bots × periods
  /** What a test batch runs, as checkTests cleaned it. */
  interface TestSpec {
    bots: string[]
    /** One bot's unsaved numbers, run as an extra row */
    draft: { bot: string; params: Record<string, number> } | null
    symbols: { mode: AutoTestSymbols; list: string[] }
    periods: number[]
  }
  let testing: { batch: string; stage: 'history' | 'replay'; done: number; total: number; runs: number; label: string } | null = null
  let lastTestError: { at: number; msg: string } | null = null
  /** Each bot's last failed backtest, until one succeeds. */
  const btErrors: Record<string, { at: number; msg: string }> = {}
  const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 })
  const within = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

  /** Checks and cleans a test request from the page; throws a 400 saying what is missing. */
  function checkTests(raw: unknown): TestSpec {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const bots = engine.getSettings().auto.bots
    const ids = Array.isArray(r.bots) ? [...new Set(r.bots.map(String))] : []
    for (const id of ids) if (!bots[id]) throw bad(`Unknown auto-bot: ${id}`)
    let draft: TestSpec['draft'] = null
    const d = r.draft as { bot?: unknown; params?: unknown } | null | undefined
    if (d && typeof d === 'object') {
      const bot = bots[String(d.bot)]
      const strat = bot && autoStrategy(bot.strategy)
      if (!bot || !strat) throw bad('Unknown auto-bot for the unsaved numbers')
      const p = (d.params && typeof d.params === 'object' ? d.params : {}) as Record<string, unknown>
      draft = { bot: String(d.bot), params: Object.fromEntries(strat.params.map((x) => [x.key, within(p[x.key], x.min, x.max, bot.params[x.key] ?? strat.defaults[x.key])])) }
    }
    if (!ids.length && !draft) throw bad('Pick at least one bot to test')
    const periods = AUTO_TEST_PERIODS.filter((n) => Array.isArray(r.periods) && r.periods.includes(n))
    if (!periods.length) throw bad('Pick at least one period')
    const sy = (r.symbols && typeof r.symbols === 'object' ? r.symbols : {}) as { mode?: unknown; list?: unknown }
    if (sy.mode !== 'own' && sy.mode !== 'instead' && sy.mode !== 'plus') throw bad('Pick where the symbols come from')
    const list = sy.mode === 'own' ? [] : cleanSymbols(sy.list, AUTO_TEST_MAX_SYMBOLS)
    if (sy.mode !== 'own' && !list.length) throw bad('Type the symbols to test')
    return { bots: ids, draft, symbols: { mode: sy.mode, list }, periods: [...periods] }
  }

  /** The last `n` weekdays before `t0`'s day, newest first, with how many calendar days back each is. */
  function daysBack(t0: number, n: number): { day: string; back: number }[] {
    const days: { day: string; back: number }[] = []
    for (let d = 1; days.length < n && d < 60; d++) {
      const { dow } = et(t0 - d * 864e5)
      if (dow >= 1 && dow <= 5) days.push({ day: marketClock(t0 - d * 864e5).day, back: d })
    }
    return days
  }

  /**
   * A bot's symbol-days from the 1-minute history already kept, for replaying a suggested change next to the bot as it
   * is. With `period` 20 these are the symbol-days of its latest 20-day test of its saved numbers on its own list, so
   * the replay covers exactly what that test did. Otherwise, and for tests saved before they recorded their
   * symbol-days, each of the last `period` trading days' saved list (today's when none was saved) with today's pins and
   * blocks. Nothing is asked of TWS, so days no test has read are simply missing.
   */
  function keptRuns(botId: string, period = 20): { runs: AutoTestRun[]; from: string; to: string; symbols: number } {
    const a = engine.getSettings().auto
    const bot = a.bots[botId]
    const runs: AutoTestRun[] = []
    const seen = new Set<string>()
    if (!bot) return { runs, from: '', to: '', symbols: 0 }
    const done = () => ({ runs, from: runs[0]?.day ?? '', to: runs[runs.length - 1]?.day ?? '', symbols: seen.size })
    const last = period === 20 ? db.listAutoTests().find((r) => r.bot === botId && r.period === 20 && !r.draft && r.mode === 'own' && r.list === bot.list) : undefined
    const universe = last && db.autoTestDetail(last.id)?.universe
    if (universe) {
      for (const [symbol, day] of universe) {
        const b = db.autoBars(symbol, day)
        if (!b?.length) continue
        seen.add(symbol)
        runs.push({ symbol, day, bars: b })
      }
      runs.sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0))
      return done()
    }
    const t0 = now()
    const list = bot.list
    const todays = db.autoListsOn(marketClock(t0).day)[list] ?? engine.groupMap().get(list)?.symbols ?? []
    const span = daysBack(t0, period).reverse()
    for (const { day } of span)
      for (const symbol of effectiveLists(list === 'a-mine' ? {} : { [list]: db.autoListsOn(day)[list] ?? todays }, a.lists)[list]) {
        const b = db.autoBars(symbol, day)
        if (!b?.length) continue
        seen.add(symbol)
        runs.push({ symbol, day, bars: b })
      }
    return done()
  }

  /**
   * Runs a test batch: every bot (and the unsaved numbers, if any) over every period, on the last trading days before
   * today. Each day uses that day's saved list (today's when none was saved, counted as a fallback day), with today's
   * pins and blocks, and the extra symbols. Finished days' bars are kept in the database; a symbol-week is asked of TWS
   * only when one of its needed days is missing, at least 10 s apart to stay inside IBKR's pacing limit (60 requests
   * in 10 minutes). A 20-day run of a bot's saved numbers on its own list becomes its backtest for going live.
   */
  async function runTests(raw: unknown, o: { wait?: (ms: number) => Promise<void> } = {}): Promise<AutoTestRow[]> {
    if (testing) throw Object.assign(new Error(`A test is already running (${testing.label})`), { status: 409 })
    const spec = checkTests(raw)
    const wait = o.wait ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)))
    const a = engine.getSettings().auto
    const t0 = now()
    const today = marketClock(t0).day
    const longest = Math.max(...spec.periods)
    const days = daysBack(t0, longest)
    const jobs = [
      ...spec.bots.map((id) => ({ id, draft: false, params: { ...a.bots[id].params } })),
      ...(spec.draft ? [{ id: spec.draft.bot, draft: true, params: spec.draft.params }] : []),
    ]
    const batch = randomUUID()
    const label = `${jobs.length * spec.periods.length} run${jobs.length * spec.periods.length === 1 ? '' : 's'}`
    testing = { batch, stage: 'history', done: 0, total: 0, runs: jobs.length * spec.periods.length, label }
    try {
      db.pruneAutoBars(marketClock(t0 - 60 * 864e5).day)
      // Each list's symbols on each day, and the days a scanner list had none saved.
      const own = new Map<string, string[]>()
      const fallback = new Map<AutoListId, Set<string>>()
      for (const list of new Set(jobs.map((j) => a.bots[j.id].list))) {
        const edit = (saved: string[] | undefined) => effectiveLists(list === 'a-mine' ? {} : { [list]: saved }, a.lists)[list]
        const todays = db.autoListsOn(today)[list] ?? engine.groupMap().get(list)?.symbols ?? []
        const fb = new Set<string>()
        for (const { day } of days) {
          const saved = db.autoListsOn(day)[list]
          if (!saved && list !== 'a-mine') fb.add(day)
          own.set(`${list}|${day}`, edit(saved ?? todays))
        }
        fallback.set(list, fb)
      }
      const { mode, list: extra } = spec.symbols
      const symbolsOn = (list: AutoListId, day: string) =>
        mode === 'instead' ? extra : mode === 'plus' ? [...new Set([...(own.get(`${list}|${day}`) ?? []), ...extra])] : (own.get(`${list}|${day}`) ?? [])
      // The bars each symbol-day needs: kept ones first, the rest asked of TWS one symbol-week at a time.
      const bars = new Map<string, Bar[]>()
      const ask = new Map<string, { symbol: string; week: number }>()
      let kept = 0
      for (const j of jobs)
        for (const { day, back } of days)
          for (const symbol of symbolsOn(a.bots[j.id].list, day)) {
            const key = `${symbol}|${day}`
            if (bars.has(key)) continue
            const k = db.autoBars(symbol, day)
            if (k) (bars.set(key, k), kept++)
            else ask.set(`${symbol}|${Math.floor(back / 7)}`, { symbol, week: Math.floor(back / 7) })
          }
      testing.total = ask.size
      const failed: string[] = []
      let first = true
      for (const { symbol, week } of ask.values()) {
        if (!first) await wait(10_000)
        first = false
        try {
          const got = await ib.history1mWeek(symbol, t0 - week * 7 * 864e5)
          const byDay = new Map<string, Bar[]>()
          for (const b of got) {
            const day = marketClock(b.t).day
            if (day >= today) continue
            if (!byDay.has(day)) byDay.set(day, [])
            byDay.get(day)!.push(b)
          }
          // The week's needed days that came back empty are kept as empty, so they aren't asked for again.
          for (const { day, back } of days) if (Math.floor(back / 7) === week && !byDay.has(day)) byDay.set(day, [])
          for (const [day, list] of byDay) {
            const clean = [...new Map(list.map((b) => [b.t, b])).values()].sort((x, y) => x.t - y.t)
            db.putAutoBars(symbol, day, clean)
            bars.set(`${symbol}|${day}`, clean)
          }
        } catch (e) {
          failed.push((e as Error).message)
        }
        testing.done++
      }
      // Every request refused and nothing kept (no connection, no data permission, a bad request): a $0 result would look like a real one.
      if (ask.size && failed.length === ask.size && !kept) throw new Error(`TWS sent no 1-minute history (${ask.size} of ${ask.size} requests failed: ${failed[0]})`)
      testing.stage = 'replay'
      testing.done = 0
      testing.total = testing.runs
      const rows: AutoTestRow[] = []
      const at = now()
      for (const j of jobs) {
        const bot = a.bots[j.id]
        const strat = autoStrategy(bot.strategy)!
        for (const period of spec.periods) {
          const span = days.slice(0, period).reverse()
          const runs: AutoTestRun[] = []
          const seen = new Set<string>()
          for (const { day } of span)
            for (const symbol of symbolsOn(bot.list, day)) {
              seen.add(symbol)
              const b = bars.get(`${symbol}|${day}`)
              if (b?.length) runs.push({ symbol, day, bars: b })
            }
          const r = backtestAutoDetail(runs, strat, j.params, a, bot.list)
          const counts = !j.draft && mode === 'own' && period === 20
          const fallbackDays = mode === 'instead' ? 0 : span.filter((d) => fallback.get(bot.list)?.has(d.day)).length
          const row: AutoTestRow = {
            id: randomUUID(), batch, at, bot: j.id, botName: bot.name, strategy: bot.strategy, list: bot.list, draft: j.draft, params: j.params,
            period, from: span[0]?.day ?? '', to: span[span.length - 1]?.day ?? '', mode, extra, symbols: seen.size,
            net: round2(r.net), gross: round2(r.gross), fees: round2(r.fees), trades: r.trades, wins: r.wins, worstDay: round2(r.worstDay),
            maxDrawdown: round2(r.maxDrawdown), buyHold: r.buyHold == null ? null : round2(r.buyHold), budget: a.limits.maxTotal, fallbackDays, missing: failed.length, counts,
          }
          db.addAutoTest(row, { tradeList: r.tradeList, days: r.days, holds: holdSweep(runs, strat, j.params, a, bot.list), universe: runs.map((r) => [r.symbol, r.day]) })
          if (counts) db.putAutoBacktest({ bot: j.id, at, net: row.net, gross: row.gross, fees: row.fees, trades: row.trades, wins: row.wins, worstDay: row.worstDay, fallbackDays })
          rows.push(row)
          testing.done++
        }
      }
      for (const j of jobs) delete btErrors[j.id]
      lastTestError = null
      const names = [...new Set(jobs.map((j) => `${a.bots[j.id].name}${j.draft ? ' (unsaved numbers)' : ''}`))].join(', ')
      const best = rows.reduce((x, y) => (y.net > x.net ? y : x))
      const gaps = failed.length ? `; ${failed.length} of ${ask.size} history requests failed (${failed[0]}), so those weeks are missing` : ''
      note(`Test of ${names}: ${rows.length} run${rows.length === 1 ? '' : 's'}, best ${money(best.net)} after fees (${best.period} days)${gaps}`, failed.length ? 'warn' : 'info')
      return rows
    } catch (e) {
      lastTestError = { at: now(), msg: (e as Error).message }
      for (const j of jobs) btErrors[j.id] = lastTestError
      throw e
    } finally {
      testing = null
    }
  }

  /** The old per-bot backtest: 20 days of its saved numbers on its own list, the run that counts for going live. */
  async function backtest(botId: string, o: { wait?: (ms: number) => Promise<void> } = {}): Promise<AutoBacktestRow> {
    if (!engine.getSettings().auto.bots[botId]) throw new Error('No such auto-bot')
    await runTests({ bots: [botId], symbols: { mode: 'own', list: [] }, periods: [20] }, o)
    return db.autoBacktest(botId)!
  }

  function status(): AutoStatus {
    const t = now()
    const s = engine.getSettings()
    const c = counts(t)
    const live = !ib.state.paper && ib.state.netLiq != null && ib.state.netLiq < 25_000
    const used = live ? db.dayTradesSince(new Date(t - 7 * 864e5).toISOString().slice(0, 10)) + db.dayTradesSince(new Date(t - 7 * 864e5).toISOString().slice(0, 10), 'auto') : 0
    return {
      state: !s.auto.on ? 'off' : gateReason ? 'paused' : 'running',
      reason: gateReason,
      symbols: [...subs.keys()],
      skipped: { ...skipped },
      today: { trades: c.tradesToday, lastHour: c.tradesLastHour, pnl: engine.poolDayPnl('auto', t), open: c.open, inPositions: Math.round(c.inPositions) },
      dayTrades: live ? { used, left: Math.max(0, 3 - used) } : null,
      feed: [...feed],
      lists: { scanned: Object.fromEntries(AUTO_LISTS.map((l) => [l, db.autoListsOn(marketClock(t).day)[l] ?? []])) as Record<ScannerListId, string[]>, traded: listsOn(marketClock(t).day) },
    }
  }

  const testProgress = () => testing && { ...testing }
  return {
    tick, onBar5, onQuote, stopAll, haltAll, closeOne, status, backtest, checkTests, runTests, keptRuns, testProgress,
    testError: () => lastTestError,
    backtestProgress: testProgress,
    backtestErrors: () => ({ ...btErrors }),
  }
}
export type Auto = ReturnType<typeof createAuto>

type AutoEngine = Pick<Engine, 'getSettings' | 'saveSettings'>
const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 })
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})

/** What a bot has done on paper: the days it traded and its realized result after commissions. IBKR paper accounts start with DU. */
function paperRecord(db: Db, botId: string): { paperDays: number; paperNet: number } {
  const trades = db.allTrades().filter((t) => t.mode === 'auto' && t.bot === botId && t.account.startsWith('DU'))
  const fills = db.fillsFor(trades.map((t) => t.id))
  let paperNet = 0
  for (const t of trades) paperNet += tradeResult(fills.get(t.id) ?? []).realized ?? 0
  return { paperDays: new Set(trades.map((t) => t.day)).size, paperNet }
}
/** Why a bot may not trade the live account yet, or null. */
function liveReason(db: Db, botId: string, now: number): string | null {
  const bt = db.autoBacktest(botId)
  return liveReady({ backtest: bt ? { at: bt.at, net: bt.net } : null, ...paperRecord(db, botId) }, now)
}
const onLive = (ib: Ib, a: AutoSettings) => !ib.state.paper && a.live

/**
 * PUT /api/auto: the on switch, limits, fees and bots, cleaned like all settings. The live flag changes only through
 * setAutoLive. On a live account a bot can only be switched on once it is ready (see liveReady); the reason is returned.
 */
export function updateAuto(db: Db, ib: Ib, engine: AutoEngine, b: Record<string, unknown>, now = Date.now()): Settings {
  const s = engine.getSettings()
  const cur = s.auto
  const bots = obj(b.bots)
  const next = {
    ...cur,
    on: typeof b.on === 'boolean' ? b.on : cur.on,
    live: cur.live,
    limits: { ...cur.limits, ...obj(b.limits) },
    fees: { ...cur.fees, ...obj(b.fees) },
    bots: Object.fromEntries(Object.entries(cur.bots).map(([id, bot]) => [id, { ...bot, ...obj(bots[id]), params: { ...bot.params, ...obj(obj(bots[id]).params) } }])),
    lists: { ...cur.lists, ...obj(b.lists), pin: { ...cur.lists.pin, ...obj(obj(b.lists).pin) }, block: { ...cur.lists.block, ...obj(obj(b.lists).block) } },
  }
  // A bot's backtest and paper record belong to its list, so the list changes only while the bot is off.
  for (const [id, bot] of Object.entries(next.bots))
    if (!ALL_AUTO_LISTS.includes(bot.list)) throw bad(`No such list: ${String(bot.list)}`)
    else if (bot.list !== cur.bots[id].list && (cur.bots[id].enabled || bot.enabled === true)) throw bad(`Switch ${cur.bots[id].name} off before changing its list`)
  if (onLive(ib, cur))
    for (const [id, bot] of Object.entries(next.bots))
      if (bot.enabled === true && !cur.bots[id].enabled) {
        const why = liveReason(db, id, now)
        if (why) throw bad(`${cur.bots[id].name}: ${why}`)
      }
  return engine.saveSettings({ ...s, auto: next })
}

/**
 * POST /api/auto/live: lets auto-bots trade a live account (it also needs the general live unlock and $25,000). Turning
 * it on needs the typed confirmation, and every enabled bot must be ready.
 */
export function setAutoLive(db: Db, _ib: Ib, engine: AutoEngine, b: Record<string, unknown>, now = Date.now()): Settings {
  const s = engine.getSettings()
  const on = b.on === true
  if (on && b.confirm !== 'AUTO LIVE') throw bad('Type AUTO LIVE to let auto-bots trade the live account')
  if (on)
    for (const [id, bot] of Object.entries(s.auto.bots))
      if (bot.enabled) {
        const why = liveReason(db, id, now)
        if (why) throw bad(`${bot.name}: ${why}`)
      }
  db.log('warn', on ? 'Auto-bots may trade LIVE' : 'Auto-bots: live trading off')
  return engine.saveSettings({ ...s, auto: { ...s.auto, live: on } })
}
