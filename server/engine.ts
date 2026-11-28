import { randomUUID } from 'node:crypto'
import { BOTS, botParams } from '../src/core/bots.ts'
import { CLOSE_MIN, OPEN_MIN, et, sessionVwap } from '../src/core/indicators.ts'
import { checkOrder, proposalExpiry, sizeShares } from '../src/core/risk.ts'
import { DAILY_SEEDS, INDEX_SOURCES, SECTORS, cleanSymbols, sectorGroupId, type Group } from '../src/core/groups.ts'
import { MARKET_SYMBOL, MY_WATCHLIST, START_WATCHLIST, cleanSettings, migrateLegacy, type Settings } from '../src/core/settings.ts'
import type { Bar, Timeframe } from '../src/core/types.ts'
import type { Db } from './db.ts'
import type { Ib } from './ib.ts'
import { completed, yahooBars } from './yahoo.ts'

/**
 * The bots' runtime: scans the watchlist, turns signals into proposals, sends an approved proposal as a bracket order
 * after the guard passes it, keeps trades in step with TWS, and closes intraday trades at 3:55 pm ET. It never sends
 * an entry on its own: every entry is a proposal you approve.
 */

export interface MarketClock {
  open: boolean
  /** ET minute of day */
  min: number
  day: string
  label: string
}
export function marketClock(now = Date.now()): MarketClock {
  const e = et(now)
  const open = e.dow >= 1 && e.dow <= 5 && e.min >= OPEN_MIN && e.min < CLOSE_MIN
  const hh = Math.floor(e.min / 60)
  const label = `${((hh + 11) % 12) + 1}:${String(e.min % 60).padStart(2, '0')} ${hh < 12 ? 'am' : 'pm'} ET`
  return { open, min: e.min, day: e.day, label }
}
const TIME_EXIT_MIN = 15 * 60 + 55
/** Swing bots are read near the close, so their daily bar is nearly final. */
const SWING_FROM_MIN = 15 * 60 + 30
/** Daily groups are rebuilt from the TWS scanner at these ET minutes: once the opening gaps are known, then mid-morning. */
const DAILY_AT = [9 * 60 + 35, 10 * 60 + 30]

/**
 * Adds the groups every database needs (My watchlist, the daily lists, the index lists) without touching ones that
 * exist, and moves a watchlist saved before groups existed into My watchlist. Returns the settings to start from.
 */
function seedGroups(db: Db): unknown {
  const have = new Set(db.listGroups().map((g) => g.id))
  const put = (g: Group) => have.has(g.id) || db.putGroup(g)
  const { raw, watchlist } = migrateLegacy(db.getSetting('settings'))
  put({ id: MY_WATCHLIST, name: 'My watchlist', kind: 'custom', symbols: watchlist ?? [...START_WATCHLIST], refreshedAt: null, note: null, scan: null })
  if (watchlist) db.putSetting('settings', cleanSettings(raw))
  DAILY_SEEDS.forEach(put)
  const placeholder = (id: string, name: string): Group => ({ id, name, kind: 'index', symbols: [], refreshedAt: null, note: 'Not downloaded yet', scan: null })
  for (const src of INDEX_SOURCES) {
    put(placeholder(src.id, src.name))
    if (src.id === 'sp500') for (const s of SECTORS) put(placeholder(sectorGroupId(s), `${src.name} · ${s}`))
  }
  return raw
}

export function createEngine(db: Db, ib: Ib, opts: { fetchBars?: typeof yahooBars } = {}) {
  const knownGroups = () => new Set(db.listGroups().map((g) => g.id))
  let settings: Settings = cleanSettings(seedGroups(db), knownGroups())
  const status = { lastScan: 0, scanning: false, lastError: null as string | null, sources: {} as Record<string, string> }
  const cache = new Map<string, { at: number; bars: Bar[]; source: string }>()

  const getSettings = () => settings
  function saveSettings(next: unknown) {
    settings = cleanSettings(next, knownGroups())
    db.putSetting('settings', settings)
    return settings
  }
  const log = (level: 'info' | 'warn' | 'error' | 'order', msg: string) => db.log(level, msg)

  /** Bars from TWS when connected, else Yahoo; cached briefly so one scan reads each symbol once. */
  async function bars(symbol: string, tf: Timeframe, maxAgeMs = 50_000): Promise<{ bars: Bar[]; source: string }> {
    const key = `${symbol}:${tf}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < maxAgeMs) return hit
    let out: { bars: Bar[]; source: string } | null = null
    if (ib.state.status === 'connected') {
      try {
        out = { bars: await ib.bars(symbol, tf), source: 'IBKR' }
      } catch (e) {
        log('warn', `IBKR bars for ${symbol} failed (${(e as Error).message}); using Yahoo`)
      }
    }
    out ??= { bars: await (opts.fetchBars ?? yahooBars)(symbol, tf), source: 'Yahoo (unofficial, may lag)' }
    cache.set(key, { at: Date.now(), ...out })
    status.sources[symbol] = out.source
    return out
  }

  /** Whether QQQ closed above its session VWAP on the bar starting at each time. */
  async function marketGauge(): Promise<Map<number, boolean>> {
    const { bars: q } = await bars(MARKET_SYMBOL, '5m')
    const vw = sessionVwap(q)
    return new Map(q.map((b, i) => [b.t, b.c > vw[i]]))
  }

  /** One pass over every enabled bot and symbol. `force` reads swing bots outside the last half hour too. */
  async function scan(force = false): Promise<number> {
    if (status.scanning) return 0
    status.scanning = true
    const now = Date.now()
    const clock = marketClock(now)
    let made = 0
    try {
      const busy = new Set([...db.activeTrades().map((t) => t.symbol), ...ib.state.positions.map((p) => p.symbol)])
      const gauge = await marketGauge().catch(() => new Map<number, boolean>())
      for (const bot of BOTS) {
        const bs = settings.bots[bot.id]
        if (!bs?.enabled) continue
        if (bot.style === 'intraday' && !clock.open && !force) continue
        if (bot.style === 'swing' && !force && !(clock.open && clock.min >= SWING_FROM_MIN)) continue
        const p = botParams(bot, bs.params)
        for (const symbol of bs.extra) {
          if (busy.has(symbol)) continue
          try {
            const got = await bars(symbol, bot.timeframe)
            const list = completed(got.bars, bot.timeframe, now)
            const i = list.length - 1
            if (i < 30) continue
            // An intraday signal must come from the bar that just closed, today.
            if (bot.style === 'intraday' && (et(list[i].t).day !== clock.day || now - list[i].t > 12 * 60_000)) continue
            const sig = bot.evaluate(list, i, p, { marketOk: gauge.get(list[i].t) })
            if (!sig || db.hasProposal(bot.id, symbol, list[i].t)) continue
            const shares = sizeShares(sig.entry, sig.stop, settings.limits)
            db.addProposal({ id: randomUUID(), createdAt: now, expiresAt: proposalExpiry(bot.style, now, settings.limits.proposalTtlMin), symbol, bot: bot.id, style: bot.style, barT: list[i].t, entry: sig.entry, stop: sig.stop, target: sig.target, shares, why: sig.why, source: got.source, status: 'open', note: null, decidedAt: null })
            log('info', `${bot.name}: ${symbol} at $${sig.entry.toFixed(2)}, stop $${sig.stop.toFixed(2)}, target $${sig.target.toFixed(2)}, ${shares} shares`)
            made++
          } catch (e) {
            status.lastError = `${symbol}: ${(e as Error).message}`
          }
        }
      }
      status.lastScan = now
      if (made === 0 && status.lastError) log('warn', `Scan finished with errors: ${status.lastError}`)
      else status.lastError = null
    } finally {
      status.scanning = false
    }
    return made
  }

  /** What the guard needs to know about the account right now. */
  function exposure() {
    const pos = ib.state.positions.reduce((a, p) => a + Math.abs(p.marketValue ?? p.shares * p.avgCost), 0)
    const working = ib.state.orders.filter((o) => o.action === 'BUY' && !o.parentId && !/Filled|Cancel/i.test(o.status)).reduce((a, o) => a + (o.qty - o.filled) * (o.limit ?? 0), 0)
    return pos + working
  }

  async function approve(id: string): Promise<{ ok: boolean; blocks: string[]; warnings: string[] }> {
    const p = db.getProposal(id)
    if (!p) return { ok: false, blocks: ['No such proposal'], warnings: [] }
    if (p.status !== 'open') return { ok: false, blocks: [`This proposal is ${p.status}.`], warnings: [] }
    if (ib.state.status !== 'connected') return { ok: false, blocks: ['Not connected to TWS. Start TWS (paper) and press Connect.'], warnings: [] }
    const now = Date.now()
    const clock = marketClock(now)
    const lastPrice = await ib.price(p.symbol).catch(() => null)
    const fiveDaysAgo = new Date(now - 7 * 864e5).toISOString().slice(0, 10)
    const openSymbols = [...new Set([...ib.state.positions.map((x) => x.symbol), ...ib.state.orders.filter((o) => !/Filled|Cancel/i.test(o.status)).map((o) => o.symbol), ...db.activeTrades().map((t) => t.symbol)])]
    const g = checkOrder(
      {
        symbol: p.symbol,
        entry: p.entry,
        stop: p.stop,
        shares: p.shares,
        style: p.style,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        now,
        lastPrice,
        paper: ib.state.paper,
        liveUnlocked: settings.liveUnlocked,
        halted: settings.halted,
        dayPnl: ib.state.dayPnl,
        exposure: exposure(),
        tradesToday: db.tradesOn(clock.day),
        openSymbols,
        netLiq: ib.state.netLiq,
        dayTrades5d: db.dayTradesSince(fiveDaysAgo),
      },
      settings.limits,
    )
    if (!clock.open) g.blocks.push('The market is closed; orders are sent during regular hours only.')
    if (g.blocks.length) {
      log('warn', `Blocked ${p.symbol} (${p.bot}): ${g.blocks.join(' ')}`)
      return { ok: false, blocks: g.blocks, warnings: g.warnings }
    }
    const limit = Math.round(p.entry * (1 + settings.entryBufferPct / 100) * 100) / 100
    try {
      const orderIds = await ib.placeBracket({ symbol: p.symbol, shares: p.shares, limit, stop: p.stop, target: p.target, swing: p.style === 'swing', ref: `mt:${p.id.slice(0, 8)}` })
      db.addTrade({ id: p.id, symbol: p.symbol, bot: p.bot, style: p.style, shares: p.shares, limit, stop: p.stop, target: p.target, orderIds, openedAt: now, day: clock.day, status: 'working', exitNote: null, closedAt: null, timeExitSent: false })
      db.decideProposal(id, 'approved', `Bracket sent: buy ${p.shares} at ≤ $${limit.toFixed(2)}`)
      log('order', `${ib.state.paper ? 'PAPER' : 'LIVE'} buy ${p.shares} ${p.symbol} limit $${limit.toFixed(2)}, stop $${p.stop.toFixed(2)}, target $${p.target.toFixed(2)} (orders ${orderIds.join(', ')})`)
      return { ok: true, blocks: [], warnings: g.warnings }
    } catch (e) {
      db.decideProposal(id, 'failed', (e as Error).message)
      log('error', `Order for ${p.symbol} failed: ${(e as Error).message}`)
      return { ok: false, blocks: [(e as Error).message], warnings: g.warnings }
    }
  }

  function reject(id: string) {
    const p = db.getProposal(id)
    if (p?.status === 'open') db.decideProposal(id, 'rejected', null)
  }

  /** Trades follow TWS: a position means open; no position and no orders left means closed or cancelled. */
  function syncTrades() {
    if (ib.state.status !== 'connected') return
    for (const t of db.activeTrades()) {
      const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
      const live = ib.state.orders.some((o) => t.orderIds.includes(o.orderId) && !/Filled|Cancel|Inactive/i.test(o.status))
      if (held && t.status === 'working') {
        db.updateTrade(t.id, { status: 'open' })
        log('order', `${t.symbol} entry filled`)
      } else if (!held && !live) {
        const status = t.status === 'open' ? 'closed' : 'cancelled'
        db.updateTrade(t.id, { status, closedAt: Date.now(), exitNote: t.exitNote ?? (status === 'closed' ? 'Stop or target filled' : 'Entry never filled') })
        log('order', `${t.symbol} trade ${status}`)
      }
    }
  }

  /** 3:55 pm ET: intraday trades are closed at market and their unfilled orders cancelled. Part of the plan you approved. */
  async function timeExits() {
    const clock = marketClock()
    if (!clock.open || clock.min < TIME_EXIT_MIN || ib.state.status !== 'connected') return
    for (const t of db.activeTrades()) {
      if (t.style !== 'intraday' || t.timeExitSent) continue
      for (const id of t.orderIds) {
        try {
          ib.cancel(id)
        } catch {
          /* already done */
        }
      }
      const held = ib.state.positions.find((p) => p.symbol === t.symbol && p.shares > 0)
      if (held) await ib.sellMarket(t.symbol, Math.min(held.shares, t.shares), `mt:${t.id.slice(0, 8)}:close`)
      db.updateTrade(t.id, { timeExitSent: true, exitNote: 'Closed at 3:55 pm (intraday)' })
      log('order', `3:55 pm exit: ${t.symbol}${held ? `, sold ${Math.min(held.shares, t.shares)} at market` : ', entry cancelled'}`)
    }
  }

  /**
   * Kill switch: no new orders, the scanner off, and every entry that hasn't filled cancelled. Positions keep their
   * stops and targets (cancelling those would leave them unprotected); Flatten sells them.
   */
  function halt() {
    saveSettings({ ...settings, halted: true, scanner: false })
    let n = 0
    if (ib.state.status === 'connected')
      for (const o of ib.state.orders)
        if (o.action === 'BUY' && !o.parentId && !/Filled|Cancel/i.test(o.status)) {
          ib.cancel(o.orderId)
          n++
        }
    log('warn', `KILL SWITCH: trading halted, scanner off, ${n} unfilled entr${n === 1 ? 'y' : 'ies'} cancelled. Stops on open positions stay.`)
  }
  function resume() {
    saveSettings({ ...settings, halted: false })
    log('info', 'Trading resumed')
  }
  /** Sells every position the bots opened, at market, after cancelling their orders. */
  async function flatten() {
    if (ib.state.status !== 'connected') throw new Error('Not connected to TWS')
    const symbols = new Set(db.activeTrades().map((t) => t.symbol))
    for (const t of db.activeTrades()) for (const id of t.orderIds) ib.cancel(id)
    for (const p of ib.state.positions.filter((x) => symbols.has(x.symbol) && x.shares > 0)) {
      await ib.sellMarket(p.symbol, p.shares, 'mt:flatten')
      log('order', `Flatten: sold ${p.shares} ${p.symbol} at market`)
    }
  }

  /** Rebuilds every daily group from the TWS scanner; a group keeps its last list when the scanner can't answer. */
  async function rebuildDaily(now = Date.now()) {
    const clock = marketClock(now)
    for (const g of db.listGroups()) {
      if (g.kind !== 'daily' || !g.scan) continue
      let symbols: string[] = []
      let reason = 'TWS is not connected'
      if (ib.state.status === 'connected') {
        try {
          symbols = cleanSymbols(await ib.scan(g.scan)).slice(0, g.scan.rows)
          if (!symbols.length) reason = 'the scanner returned no stocks'
        } catch (e) {
          reason = (e as Error).message
        }
      }
      if (symbols.length) {
        db.putGroup({ ...g, symbols, refreshedAt: now, note: null })
        db.putDailyList(g.id, clock.day, symbols)
      } else {
        const since = g.refreshedAt ? `showing the list from ${et(g.refreshedAt).day}` : 'no list yet'
        db.putGroup({ ...g, note: `TWS scanner unavailable at ${clock.label} (${reason}); ${since}` })
        log('warn', `${g.name}: ${reason}; kept the previous list`)
      }
    }
  }

  let lastSlot = -1
  let dailyDone = ''
  /** Every 20 s: expire stale proposals, follow TWS, time exits, and scan just after each 5-minute bar closes. */
  async function tick() {
    db.expireProposals(Date.now())
    syncTrades()
    await timeExits().catch((e) => log('error', `Time exit failed: ${(e as Error).message}`))
    const clock = marketClock()
    const slot = Math.floor(clock.min / 5)
    const secs = new Date().getSeconds()
    const dueDaily = DAILY_AT.filter((m) => clock.min >= m).length
    if (clock.open && dueDaily && dailyDone !== `${clock.day}:${dueDaily}`) {
      dailyDone = `${clock.day}:${dueDaily}`
      await rebuildDaily().catch((e) => log('error', `Daily lists failed: ${(e as Error).message}`))
    }
    if (settings.scanner && !settings.halted && clock.open && slot !== lastSlot && secs >= 15) {
      lastSlot = slot
      await scan().catch((e) => log('error', `Scan failed: ${(e as Error).message}`))
    }
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const start = () => (timer ??= setInterval(() => void tick(), 20_000))
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  return { getSettings, saveSettings, status, bars, scan, rebuildDaily, approve, reject, halt, resume, flatten, syncTrades, tick, start, stop }
}
export type Engine = ReturnType<typeof createEngine>
