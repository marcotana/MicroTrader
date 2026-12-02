import { BarSizeSetting, ConnectionState, IBApiNext, Instrument, LocationCode, MarketDataType, OrderAction, OrderType, ScanCode, Stock, TimeInForce, WhatToShow, type Order } from '@stoqey/ib'
import type { Subscription } from 'rxjs'
import type { DailyScan } from '../src/core/groups.ts'
import type { Bar, Timeframe } from '../src/core/types.ts'

/**
 * The connection to Trader Workstation (TWS) on this PC, through IBKR's socket API. TWS must be running and logged
 * in, with Configure → API → Settings → "Enable ActiveX and Socket Clients" on. Paper TWS listens on 7497, live on
 * 7496. IBKR paper account ids start with "D" (e.g. DU1234567): that is how the order guard tells them apart.
 */

export interface IbPosition {
  symbol: string
  shares: number
  avgCost: number
  marketPrice: number | null
  marketValue: number | null
  unrealized: number | null
}
export interface IbOrder {
  orderId: number
  parentId: number
  symbol: string
  action: string
  type: string
  qty: number
  limit: number | null
  stop: number | null
  status: string
  filled: number
  avgFill: number | null
  ref: string
}
/** One execution of an order today, with what IBKR charged for it when known. */
export interface IbExecution {
  execId: string
  orderRef: string
  symbol: string
  side: 'BUY' | 'SELL'
  shares: number
  price: number
  at: number
  commission: number | null
}

export interface Bracket {
  symbol: string
  shares: number
  limit: number
  stop: number
  target: number
  swing: boolean
  ref: string
  /** Trail the stop by this many dollars instead of a fixed stop (it starts at `stop`) */
  trail?: number
}
/** The three orders of a bracket: limit buy, take-profit limit, and a stop (fixed, or trailing when `trail` is set). */
export function bracketOrders(b: Bracket, id: number, account: string): [Order, Order, Order] {
  const base: Partial<Order> = { account, totalQuantity: b.shares, orderRef: b.ref, outsideRth: false }
  const parent: Order = { ...base, action: OrderAction.BUY, orderType: OrderType.LMT, lmtPrice: b.limit, tif: TimeInForce.DAY, transmit: false }
  const exitTif = b.swing ? TimeInForce.GTC : TimeInForce.DAY
  const take: Order = { ...base, action: OrderAction.SELL, orderType: OrderType.LMT, lmtPrice: b.target, tif: exitTif, parentId: id, transmit: false }
  const stop: Order = b.trail
    ? { ...base, action: OrderAction.SELL, orderType: OrderType.TRAIL, auxPrice: b.trail, trailStopPrice: b.stop, tif: exitTif, parentId: id, transmit: true }
    : { ...base, action: OrderAction.SELL, orderType: OrderType.STP, auxPrice: b.stop, tif: exitTif, parentId: id, transmit: true }
  return [parent, take, stop]
}

/** A stop and a target on shares already held, placed from the app. */
export interface OcaExit {
  symbol: string
  shares: number
  stop: number
  target: number
  ref: string
}
/** A stop sell and a limit sell in one OCA group (a fill of one cancels the other), good until cancelled. */
export function ocaExitOrders(x: OcaExit, id: number, account: string): [Order, Order] {
  const base: Partial<Order> = { account, action: OrderAction.SELL, totalQuantity: x.shares, orderRef: x.ref, tif: TimeInForce.GTC, ocaGroup: `mt-own-${id}`, ocaType: 1, outsideRth: false, transmit: true }
  return [
    { ...base, orderType: OrderType.STP, auxPrice: x.stop },
    { ...base, orderType: OrderType.LMT, lmtPrice: x.target },
  ]
}

/** A time as TWS takes it for the end of historical data, in UTC: "20261202-16:00:00". */
export const ibEndTime = (t: number) => new Date(t).toISOString().slice(0, 19).replace(/-/g, '').replace('T', '-')

type Quote = Pick<IbPosition, 'marketPrice' | 'marketValue' | 'unrealized'>
/** Positions with the prices from the portfolio updates; TWS's positions list carries none of its own. */
export function pricePositions(positions: IbPosition[], quotes: Map<string, Quote>): IbPosition[] {
  return positions.map((p) => ({ ...p, ...(quotes.get(p.symbol) ?? {}) }))
}

/** UTC offset of a time zone at a moment, in ms (e.g. -5 h for New York in winter). */
function zoneOffset(zone: string, t: number): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]))
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - t
}
/**
 * An execution time from TWS: "20261201  10:31:05 US/Eastern" (local time, zone optional) or "20261201-15:31:05" (UTC).
 * Without a zone the time is read as US/Eastern, like the rest of the app. Unreadable times give now.
 */
export function parseExecTime(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})(-|\s+)(\d{2}):(\d{2}):(\d{2})\s*(\S+)?/.exec(s.trim())
  if (!m) return Date.now()
  const asUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[5]), Number(m[6]), Number(m[7]))
  if (m[4] === '-') return asUtc
  let zone = m[8] ?? 'America/New_York'
  try {
    zoneOffset(zone, asUtc)
  } catch {
    zone = 'America/New_York'
  }
  const guess = asUtc - zoneOffset(zone, asUtc)
  return asUtc - zoneOffset(zone, guess)
}

export interface IbState {
  status: 'off' | 'connecting' | 'connected'
  host: string
  port: number
  account: string | null
  paper: boolean
  netLiq: number | null
  cash: number | null
  dayPnl: number | null
  unrealized: number | null
  realized: number | null
  positions: IbPosition[]
  orders: IbOrder[]
  /**
   * True once TWS has sent the positions and the open orders since this connection was made. Until then an empty list
   * means "not sent yet", not "none", so nothing that sells or closes trades should act on it.
   */
  synced?: boolean
  error: string | null
  updatedAt: number
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) && Math.abs(n) < 1e300 ? n : null
}
/** The real-time bid, ask and last from a market data update. Delayed ticks (66-68) are ignored, as is TWS's -1 for none. */
export function realtimeQuote(ticks: ReadonlyMap<number, { value?: number }>): { bid: number | null; ask: number | null; last: number | null } {
  const get = (k: number) => {
    const v = num(ticks.get(k)?.value)
    return v != null && v > 0 ? v : null
  }
  return { bid: get(1), ask: get(2), last: get(4) }
}
const ibError = (e: unknown) => new Error((e as { error?: Error })?.error?.message ?? String(e))
/** A TWS bar as the app's Bar; times come as epoch seconds (YYYYMMDD for daily bars, taken at 9:30 ET). */
function fromIbBar(b: { time?: string | number; open?: number; high?: number; low?: number; close?: number; volume?: number }): Bar {
  const t = String(b.time ?? '')
  const ms = /^\d{8}$/.test(t) ? Date.parse(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6)}T14:30:00Z`) : Number(t) * 1000
  return { t: ms, o: b.open ?? NaN, h: b.high ?? NaN, l: b.low ?? NaN, c: b.close ?? NaN, v: Math.max(0, b.volume ?? 0) }
}
const goodBar = (b: Bar) => Number.isFinite(b.t) && Number.isFinite(b.c)
/** IBKR writes class shares with a space: BRK.B is "BRK B". */
const stock = (symbol: string) => new Stock(symbol.replace(/\./g, ' '), 'SMART', 'USD')
const fromIb = (symbol: string | undefined) => (symbol ?? '?').replace(/ /g, '.')

export function createIb() {
  let api: IBApiNext | null = null
  let subs: Subscription[] = []
  const state: IbState = { status: 'off', host: '127.0.0.1', port: 7497, account: null, paper: false, netLiq: null, cash: null, dayPnl: null, unrealized: null, realized: null, positions: [], orders: [], synced: false, error: null, updatedAt: 0 }
  const touch = () => (state.updatedAt = Date.now())
  // Positions come from one TWS stream and their prices from another; state.positions joins the two.
  let rawPositions: IbPosition[] = []
  let quotes = new Map<string, Quote>()
  let gotPositions = false
  let gotOrders = false
  const unsync = () => {
    gotPositions = gotOrders = false
    state.synced = false
  }

  function disconnect() {
    unsync()
    subs.forEach((s) => s.unsubscribe())
    subs = []
    rawPositions = []
    quotes = new Map()
    api?.disconnect()
    api = null
    Object.assign(state, { status: 'off', account: null, paper: false, positions: [], orders: [], netLiq: null, cash: null, dayPnl: null })
    touch()
  }

  function connect(port: number, clientId: number, host = '127.0.0.1') {
    disconnect()
    state.host = host
    state.port = port
    state.status = 'connecting'
    state.error = null
    const a = new IBApiNext({ host, port, reconnectInterval: 15_000 })
    api = a
    subs.push(
      a.error.subscribe((e) => {
        // 2104/2106/2158: "market data farm is OK" style notices, not errors.
        const code = (e as { code?: number }).code ?? 0
        if ([2104, 2106, 2107, 2108, 2158, 2119].includes(code)) return
        state.error = `${code ? `${code}: ` : ''}${e.error?.message ?? String(e.error)}`
        touch()
      }),
      a.connectionState.subscribe((s) => {
        state.status = s === ConnectionState.Connected ? 'connected' : s === ConnectionState.Connecting ? 'connecting' : 'off'
        // A (re)connection sends positions and orders again; until they arrive the old lists may be wrong.
        unsync()
        touch()
        if (s === ConnectionState.Connected) void onConnected(a)
      }),
    )
    a.connect(clientId)
  }

  async function onConnected(a: IBApiNext) {
    try {
      const accounts = await a.getManagedAccounts()
      state.account = accounts[0] ?? null
      state.paper = !!state.account && /^D/i.test(state.account)
      // Real-time where the account has a subscription, delayed otherwise.
      a.setMarketDataType(MarketDataType.DELAYED_FROZEN)
      subs.push(
        a.getAccountSummary('All', 'NetLiquidation,TotalCashValue').subscribe((u) => {
          const acct = state.account ? u.all.get(state.account) : u.all.values().next().value
          state.netLiq = num(acct?.get('NetLiquidation')?.get('USD')?.value)
          state.cash = num(acct?.get('TotalCashValue')?.get('USD')?.value)
          touch()
        }),
        a.getPositions().subscribe((u) => {
          const list = state.account ? (u.all.get(state.account) ?? []) : [...u.all.values()].flat()
          rawPositions = list
            .filter((p) => p.pos !== 0)
            .map((p) => ({ symbol: fromIb(p.contract.symbol), shares: p.pos, avgCost: p.avgCost ?? 0, marketPrice: null, marketValue: null, unrealized: null }))
          state.positions = pricePositions(rawPositions, quotes)
          gotPositions = true
          state.synced = gotOrders
          touch()
        }),
        // Market price, value and unrealised P&L per position: TWS sends them through account updates, about every 3 minutes.
        a.getAccountUpdates(state.account ?? undefined).subscribe((u) => {
          const list = state.account ? (u.all.portfolio?.get(state.account) ?? []) : [...(u.all.portfolio?.values() ?? [])].flat()
          quotes = new Map(list.map((p) => [fromIb(p.contract.symbol ?? ''), { marketPrice: num(p.marketPrice), marketValue: num(p.marketValue), unrealized: num(p.unrealizedPNL) }]))
          state.positions = pricePositions(rawPositions, quotes)
          touch()
        }),
        a.getOpenOrders().subscribe((u) => {
          state.orders = u.all.map((o) => ({
            orderId: o.orderId,
            parentId: o.order.parentId ?? 0,
            symbol: fromIb(o.contract.symbol),
            action: String(o.order.action),
            type: String(o.order.orderType),
            qty: o.order.totalQuantity ?? 0,
            limit: num(o.order.lmtPrice),
            stop: num(o.order.auxPrice),
            status: String(o.orderStatus?.status ?? o.orderState.status ?? ''),
            filled: o.orderStatus?.filled ?? 0,
            avgFill: num(o.orderStatus?.avgFillPrice),
            ref: o.order.orderRef ?? '',
          }))
          gotOrders = true
          state.synced = gotPositions
          touch()
        }),
      )
      if (state.account)
        subs.push(
          a.getPnL(state.account).subscribe((p) => {
            state.dayPnl = num(p.dailyPnL)
            state.unrealized = num(p.unrealizedPnL)
            state.realized = num(p.realizedPnL)
            touch()
          }),
        )
    } catch (e) {
      state.error = (e as Error).message
    }
  }

  const need = () => {
    if (!api || state.status !== 'connected') throw new Error('Not connected to TWS')
    return api
  }

  /**
   * Bars from IBKR's history: 5-minute bars for the last 10 days, or daily bars for 2 years, regular hours only.
   * `duration` (e.g. '3600 S') asks for just the latest stretch, for scans after the first read of the day.
   */
  async function bars(symbol: string, tf: Timeframe, duration?: string): Promise<Bar[]> {
    const raw = await need().getHistoricalData(stock(symbol), '', duration ?? (tf === '5m' ? '10 D' : '2 Y'), tf === '5m' ? BarSizeSetting.MINUTES_FIVE : BarSizeSetting.DAYS_ONE, WhatToShow.TRADES, 1, 2)
    return raw.map(fromIbBar).filter(goodBar)
  }

  /** The last two hours of 1-minute bars, regular hours only, to start an auto-bot's series. */
  async function history1m(symbol: string): Promise<Bar[]> {
    const raw = await need().getHistoricalData(stock(symbol), '', '7200 S', BarSizeSetting.MINUTES_ONE, WhatToShow.TRADES, 1, 2)
    return raw.map(fromIbBar).filter(goodBar)
  }

  /** Five trading days of 1-minute bars (regular hours) ending at `end`, for auto-bot backtests. */
  async function history1mWeek(symbol: string, end: number): Promise<Bar[]> {
    const raw = await need().getHistoricalData(stock(symbol), ibEndTime(end), '5 D', BarSizeSetting.MINUTES_ONE, WhatToShow.TRADES, 1, 2)
    return raw.map(fromIbBar).filter(goodBar)
  }

  /**
   * Real-time 5-second bars and bid/ask/last for one stock, for the auto-bots. Needs a real-time data subscription: with
   * only delayed data no bars arrive and the quote stays empty. Returns a function that ends both subscriptions.
   */
  function stream(symbol: string, on: { bar5: (b: Bar) => void; quote: (q: { bid: number | null; ask: number | null; last: number | null }) => void; error: (e: Error) => void }): () => void {
    const a = need()
    const subs: Subscription[] = [
      a.getRealTimeBars(stock(symbol), WhatToShow.TRADES, true).subscribe({
        next: (b) => {
          const bar = fromIbBar(b)
          if (goodBar(bar)) on.bar5(bar)
        },
        error: (e) => on.error(ibError(e)),
      }),
      a.getMarketData(stock(symbol), '', false, false).subscribe({ next: (u) => on.quote(realtimeQuote(u.all)), error: (e) => on.error(ibError(e)) }),
    ]
    return () => subs.forEach((s) => s.unsubscribe())
  }

  /** The last price (real-time or delayed, whichever the account gets). */
  async function price(symbol: string): Promise<number | null> {
    const m = await need().getMarketDataSnapshot(stock(symbol), '', false)
    const get = (k: number) => num((m as unknown as Map<number, { value?: number }>).get(k)?.value)
    const last = get(4) ?? get(68)
    if (last && last > 0) return last
    const bid = get(1) ?? get(66)
    const ask = get(2) ?? get(67)
    return bid && ask && bid > 0 && ask > 0 ? (bid + ask) / 2 : (get(9) ?? null)
  }

  /**
   * A bracket: a limit buy, then a take-profit limit and a protective stop that only work once the buy fills and
   * cancel each other. The last order transmits all three together.
   */
  async function placeBracket(b: Bracket): Promise<number[]> {
    const a = need()
    if (!state.account) throw new Error('No account')
    const id = await a.getNextValidOrderId()
    const [parent, take, stopO] = bracketOrders(b, id, state.account)
    a.placeOrder(id, stock(b.symbol), parent)
    a.placeOrder(id + 1, stock(b.symbol), take)
    a.placeOrder(id + 2, stock(b.symbol), stopO)
    placed.set(id + 1, { symbol: b.symbol, order: take })
    placed.set(id + 2, { symbol: b.symbol, order: stopO })
    return [id, id + 1, id + 2]
  }
  /** Exit orders placed in this session, kept so their size can be changed later. */
  const placed = new Map<number, { symbol: string; order: Order }>()
  /**
   * Resizes a bracket's stop and target to `shares`, for an entry that filled only partly: each child is placed again
   * under its own id with the new quantity, which TWS treats as a change to that order.
   */
  async function modifyChildren(orderIds: number[], shares: number): Promise<void> {
    const a = need()
    for (const id of orderIds.slice(1)) {
      const p = placed.get(id)
      if (!p) throw new Error(`Order ${id} was placed before the app restarted; resize it in TWS`)
      p.order = { ...p.order, totalQuantity: shares, transmit: true }
      a.placeOrder(id, stock(p.symbol), p.order)
    }
  }

  /** Market sell (time exits and Flatten). */
  async function sellMarket(symbol: string, shares: number, ref: string): Promise<number> {
    const a = need()
    const id = await a.getNextValidOrderId()
    a.placeOrder(id, stock(symbol), { account: state.account ?? undefined, action: OrderAction.SELL, orderType: OrderType.MKT, totalQuantity: shares, tif: TimeInForce.DAY, orderRef: ref, transmit: true })
    return id
  }
  async function placeOcaExit(x: OcaExit): Promise<number[]> {
    const a = need()
    if (!state.account) throw new Error('No account')
    const id = await a.getNextValidOrderId()
    const [stopO, take] = ocaExitOrders(x, id, state.account)
    a.placeOrder(id, stock(x.symbol), stopO)
    a.placeOrder(id + 1, stock(x.symbol), take)
    return [id, id + 1]
  }
  const cancel = (orderId: number) => need().cancelOrder(orderId)
  const cancelAll = () => need().cancelAllOrders()

  /**
   * The stocks a TWS market scan returns, best-ranked first: the first answer only, then the subscription ends.
   * Scanner results don't count against the historical-data pacing limit.
   */
  function scan(sub: DailyScan): Promise<string[]> {
    const a = api
    if (!a || state.status !== 'connected') return Promise.reject(new Error('Not connected to TWS'))
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (fn: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        queueMicrotask(() => s.unsubscribe())
        fn()
      }
      const timer = setTimeout(() => finish(() => reject(new Error('The TWS scanner did not answer within 15 seconds'))), 15_000)
      const s = a
        .getMarketScanner({ instrument: Instrument.STK, locationCode: LocationCode.STK_US_MAJOR, scanCode: ScanCode[sub.scanCode], abovePrice: sub.abovePrice, belowPrice: sub.belowPrice, aboveVolume: sub.aboveVolume, numberOfRows: sub.rows })
        .subscribe({
          next: (u) => finish(() => resolve([...u.all.values()].sort((x, y) => x.rank - y.rank).map((r) => fromIb(r.contract.contract.symbol)))),
          error: (e) => finish(() => reject(ibError(e))),
        })
    })
  }

  /** Today's executions in this account, joined with their commission reports. Not historical data: no pacing cost. */
  async function executions(): Promise<IbExecution[]> {
    const a = api
    if (!a || state.status !== 'connected') throw new Error('Not connected to TWS')
    const filter = state.account ? { acctCode: state.account } : {}
    const [details, reports] = await Promise.all([a.getExecutionDetails(filter), a.getCommissionReport(filter).catch(() => [])])
    const fee = new Map(reports.map((r) => [r.execId, num(r.commission)]))
    return details.flatMap(({ contract, execution: x }) =>
      x.execId && x.shares && x.price
        ? [{ execId: x.execId, orderRef: x.orderRef ?? '', symbol: fromIb(contract.symbol), side: x.side === 'SLD' ? ('SELL' as const) : ('BUY' as const), shares: x.shares, price: x.price, at: parseExecTime(x.time ?? ''), commission: fee.get(x.execId) ?? null }]
        : [],
    )
  }

  return { state, connect, disconnect, bars, history1m, stream, price, placeBracket, placeOcaExit, modifyChildren, history1mWeek, sellMarket, cancel, cancelAll, scan, executions }
}
export type Ib = ReturnType<typeof createIb>
