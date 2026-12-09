import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BACKTEST_DEFAULTS, INTRADAY_PERIODS, PERIOD_DAYS, SWING_PERIODS, periodStart, type BtPeriod } from '../src/core/backtest.ts'
import { STRATEGIES, strategyById } from '../src/core/strategies.ts'
import { RANGES, rangeStart, type Range } from '../src/core/pnl.ts'
import { openDb } from './db.ts'
import { createAuto, setAutoLive, updateAuto } from './auto.ts'
import { createEngine, marketClock } from './engine.ts'
import { createIb } from './ib.ts'
import { createNews, type News } from './news.ts'
import { loadBotData, runOn } from './backtests.ts'
import { bgTasks } from '../src/core/tasks.ts'
import { createAdvisor } from './advisor.ts'
import { connectAtStart, isPaperPort, rememberConnect } from './twsStartup.ts'

/**
 * The local API, mounted at /api by Vite. It only answers this PC: the server listens on 127.0.0.1 and every request
 * must name localhost as its host (so a web page can't reach it through DNS tricks), and changes must come from the
 * app's own page.
 *
 *   GET  /api/state                        everything the page shows
 *   PUT  /api/settings  {settings}          limits, bots (what each watches), connection
 *   GET  /api/groups                        every group with its symbols
 *   POST /api/groups  {name, symbols}       a new group of your own
 *   PUT  /api/groups/:id  {name?, symbols?, scan?}
 *   DELETE /api/groups/:id                  your own groups, when no bot watches them
 *   POST /api/groups/:id/refresh            index lists: download again; daily lists: ask the TWS scanner
 *   POST /api/connect | /api/disconnect
 *   POST /api/scan                          scan now (swing bots too)
 *   POST /api/proposals/:id/approve | /reject
 *   POST /api/proposals/skip-all  {ids}  skips those still open
 *   POST /api/halt | /api/resume | /api/flatten
 *   POST /api/trades/:id/close   {confirm: true}: cancels one trade's orders and sells its shares at market
 *   PUT  /api/own/watch  {symbol, bot|null}: a bot's exit rule watches a stock you bought outside the app
 *   POST /api/own/protect  {symbol, shares, stop, target, confirm: true}: a stop and target on your own shares
 *   POST /api/orders/:id/cancel  {confirm: true}: cancels a working order of yours (not an app trade's)
 *   POST /api/trades/:id/protect  {stop, target, confirm: true}: a new stop and target for a trade whose own TWS cancelled
 *   POST /api/own/dismiss  {symbol}: stop flagging your shares whose stop and target are gone
 *   POST /api/backtest  {bot, params?, symbols?}
 *   GET  /api/news                         headlines, scores, the dial and its history, crypto mood
 *   POST /api/news/refresh                 read the feeds now
 *   POST /api/outlook  {level}             set the dial
 *   GET  /api/advisor                      keys set (never the keys), provider, model, running, answers
 *   PUT  /api/advisor/keys  {provider, key}  save a key ('' removes it)
 *   PUT  /api/advisor/prefs  {provider, model}
 *   GET  /api/advisor/models?provider=     the provider's models, or the built-in list
 *   POST /api/advisor/ask                  ask in the background
 *   POST /api/advisor/:id/:i/apply  {confirm?} | /dismiss
 */

/** localhost, or the local IIS site (its hosts entry points to 127.0.0.1 and its bindings are loopback only). */
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|dev\.microtrader\.com)(:\d+)?$/

export function createApi(root: string) {
  const db = openDb(join(root, 'data', 'microtrader.db'))
  const ib = createIb()
  // The engine reads the dial and bad news through the gate; the news reads what the engine watches.
  let news: News | null = null
  const engine = createEngine(db, ib, { gate: () => news!.gate() })
  news = createNews(db, { settings: engine.getSettings, watched: engine.watchedSymbols })
  // The auto-bots run on their own 2-second loop; a slow tick (TWS answering late) is never overlapped.
  const auto = createAuto(db, ib, engine)
  const advisor = createAdvisor(db, engine, news, { auto: { keptRuns: auto.keptRuns, update: (patch) => updateAuto(db, ib, engine, patch) } })
  engine.start()
  news.start()
  let autoBusy = false
  const autoTimer = setInterval(() => {
    if (autoBusy) return
    autoBusy = true
    auto
      .tick()
      .catch((e) => db.log('error', `Auto-bots: ${(e as Error).message}`))
      .finally(() => (autoBusy = false))
  }, 2_000)
  connectAtStart(db, ib, engine.getSettings())

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (req.method === 'GET' || req.method === 'DELETE') return {}
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw Object.assign(new Error('Expected JSON'), { status: 415 })
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const s = Buffer.concat(chunks).toString('utf8')
    return s ? JSON.parse(s) : {}
  }

  /** The bots being backtested for the Backtest page right now, by name. */
  const backtesting: string[] = []

  function state() {
    return {
      settings: engine.getSettings(),
      ib: ib.state,
      clock: marketClock(),
      scanner: { ...engine.status, nextScan: engine.nextScan() },
      shortlist: engine.shortlist(),
      proposals: db.listProposals(),
      trades: db.listTrades(),
      log: db.listLog(),
      pnl: engine.pnl(),
      limits: engine.limitsView(),
      news: news!.summary(),
      auto: auto.status(),
      autoPnl: engine.pnl(undefined, 'auto'),
      autoBacktests: Object.fromEntries(Object.keys(engine.getSettings().auto.bots).flatMap((id) => {
        const r = db.autoBacktest(id)
        return r ? [[id, r]] : []
      })),
      autoTesting: auto.testProgress(),
      tasks: bgTasks({ autoTest: auto.testProgress(), backtests: backtesting, advisor: advisor.job.running, ...engine.working(), scanning: engine.status.scanning, news: news!.status.refreshing }),
      autoTestError: auto.testError(),
      portfolio: engine.portfolio(),
      ownWatch: engine.ownWatch(),
      unprotected: engine.unprotected(),
      ownUnprotected: engine.ownUnprotected(),
    }
  }

  /** P&L history for the chart: the newest point before the range (so lines start at its left edge), the range, and now. */
  function pnlHistory(range: Range) {
    const now = Date.now()
    const live = engine.pnl()
    const account = live.account
    if (!account) return { account, from: now - 864e5, to: now, points: [], names: {} }
    const first = db.pnlPoints(account, 0)[0]?.at ?? null
    const from = rangeStart(range, now, first)
    const before = db.pnlPointBefore(account, from)
    const saved = [...(before ? [before] : []), ...db.pnlPoints(account, from)]
    const names: Record<string, string> = {}
    for (const p of saved) Object.assign(names, p.names)
    for (const [id, b] of Object.entries(live.byBot)) names[id] = b.name
    // Without market prices for open trades the live value would dip; the last saved point stands in for now.
    const last = live.total.unpriced ? db.pnlPointBefore(account, Infinity) : undefined
    const nowPoint = { at: now, byBot: last?.byBot ?? Object.fromEntries(Object.entries(live.byBot).map(([id, b]) => [id, Math.round(b.total * 100) / 100])) }
    return { account, from, to: now, points: [...saved.map(({ at, byBot }) => ({ at, byBot })), nowPoint], names }
  }

  async function runBacktest(b: Record<string, unknown>) {
    const s = engine.getSettings()
    const id = String(b.bot)
    const bs = s.bots[id]
    const bot = bs && strategyById(bs.strategy)
    if (!bs || !bot) throw Object.assign(new Error('Unknown bot'), { status: 400 })
    const periods = bot.style === 'intraday' ? INTRADAY_PERIODS : SWING_PERIODS
    const period: BtPeriod = periods.includes(b.period as BtPeriod) ? (b.period as BtPeriod) : bot.style === 'intraday' ? '10d' : '2y'
    const now = Date.now()
    const from = periodStart(period, now)
    const days = PERIOD_DAYS[period]
    const data = await loadBotData(engine, s, bs, days, b.symbols)
    const run = runOn(data, s, bs, { from }, b.params)
    // How many calendar days the data actually covered, for "asked 60 days, got 41".
    const gotDays = run.firstBar != null ? Math.ceil((now - run.firstBar) / 864e5) : 0
    // Kept for the advisor, which reads what the owner has tested.
    db.addBacktest({ id: randomUUID(), at: now, bot: id, strategy: bot.id, period, from, to: now, params: run.params, overall: run.overall, symbols: data.sets.filter((x) => !x.error).length })
    return { bot: id, params: run.params, rows: run.rows, overall: run.overall, costs: BACKTEST_DEFAULTS, note: data.note, period, from, askedDays: days, gotDays }
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string) {
    const m = req.method ?? 'GET'
    const b = await body(req)
    if (path === '/state' && m === 'GET') return send(res, 200, state())
    if (path === '/pnl' && m === 'GET') {
      const r = new URL(req.url ?? '', 'http://x').searchParams.get('range') as Range | null
      return send(res, 200, pnlHistory(r && RANGES.includes(r) ? r : '1D'))
    }
    if (path === '/bots' && m === 'GET') return send(res, 200, { strategies: STRATEGIES.map(({ id, name, style, suggests }) => ({ id, name, style, suggests })) })
    if (path === '/settings' && m === 'PUT') {
      const prev = engine.getSettings()
      // The kill switch and the live lock change only through their own actions.
      const next = await engine.updateSettings({ ...(b.settings as object), halted: prev.halted, liveUnlocked: prev.liveUnlocked }, { confirmSell: b.confirmSell === true })
      return send(res, 200, { settings: next })
    }
    if (path === '/live-lock' && m === 'POST') {
      const unlock = b.unlock === true && b.confirm === 'TRADE LIVE'
      if (b.unlock === true && !unlock) return send(res, 400, { error: 'Type TRADE LIVE to unlock live trading' })
      engine.saveSettings({ ...engine.getSettings(), liveUnlocked: unlock }, { check: false })
      db.log('warn', unlock ? 'Live trading UNLOCKED' : 'Live trading locked')
      return send(res, 200, state())
    }
    if (path === '/connect' && m === 'POST') {
      const s = engine.getSettings()
      ib.connect(s.port, s.clientId)
      rememberConnect(db, true)
      db.log('info', `Connecting to TWS on port ${s.port} (${isPaperPort(s.port) ? 'paper' : 'LIVE'})`)
      return send(res, 200, state())
    }
    if (path === '/disconnect' && m === 'POST') {
      ib.disconnect()
      rememberConnect(db, false)
      return send(res, 200, state())
    }
    if (path === '/scan' && m === 'POST') {
      const made = await engine.scan(true)
      return send(res, 200, { made, ...state() })
    }
    if (path === '/proposals/skip-all' && m === 'POST') {
      const ids = Array.isArray(b.ids) ? b.ids.filter((x: unknown): x is string => typeof x === 'string').slice(0, 500) : []
      return send(res, 200, { skipped: engine.rejectMany(ids), ...state() })
    }
    const pr = path.match(/^\/proposals\/([\w-]{8,40})\/(approve|reject)$/)
    if (pr && m === 'POST') {
      if (pr[2] === 'reject') {
        engine.reject(pr[1])
        return send(res, 200, state())
      }
      const r = await engine.approve(pr[1])
      return send(res, 200, { result: r, ...state() })
    }
    if (path === '/halt' && m === 'POST') {
      engine.halt()
      return send(res, 200, state())
    }
    if (path === '/resume' && m === 'POST') {
      engine.resume()
      return send(res, 200, state())
    }
    if (path === '/flatten' && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      await engine.flatten()
      return send(res, 200, state())
    }
    if (path === '/own/watch' && m === 'PUT') {
      engine.setOwnWatch(String(b.symbol ?? ''), typeof b.bot === 'string' && b.bot ? b.bot : null)
      return send(res, 200, state())
    }
    if (path === '/own/protect' && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      const r = await engine.protectOwn({ symbol: String(b.symbol ?? ''), shares: Number(b.shares), stop: Number(b.stop), target: Number(b.target) })
      return send(res, 200, { result: r, ...state() })
    }
    if (path === '/own/dismiss' && m === 'POST') {
      engine.dismissOwn(String(b.symbol ?? ''))
      return send(res, 200, state())
    }
    const tp = path.match(/^\/trades\/([0-9a-f-]{36})\/protect$/)
    if (tp && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      const r = await engine.protectTrade(tp[1], { stop: Number(b.stop), target: Number(b.target) })
      return send(res, 200, { result: r, ...state() })
    }
    const oc = path.match(/^\/orders\/(\d{1,10})\/cancel$/)
    if (oc && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      engine.cancelOwnOrder(Number(oc[1]))
      return send(res, 200, state())
    }
    const tc = path.match(/^\/trades\/([0-9a-f-]{36})\/close$/)
    if (tc && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      const t = db.activeTrades().find((x) => x.id === tc[1])
      if (!t) return send(res, 404, { error: 'No open or working trade with that id' })
      const r = t.mode === 'auto' ? await auto.closeOne(t.id) : await engine.closeOne(t.id)
      return send(res, 200, { result: r, ...state() })
    }
    if (path === '/backtest' && m === 'POST') {
      const name = engine.getSettings().bots[String(b.bot)]?.name ?? String(b.bot)
      backtesting.push(name)
      try {
        return send(res, 200, await runBacktest(b))
      } finally {
        backtesting.splice(backtesting.indexOf(name), 1)
      }
    }
    if (path === '/auto' && m === 'PUT') return send(res, 200, { settings: updateAuto(db, ib, engine, b) })
    if (path === '/auto/live' && m === 'POST') {
      setAutoLive(db, ib, engine, b)
      return send(res, 200, state())
    }
    if (path === '/auto/stop-all' && m === 'POST') {
      if (b.confirm !== true) return send(res, 400, { error: 'Confirm first' })
      await auto.haltAll('Stopped from the Auto tab')
      return send(res, 200, state())
    }
    // Auto-bot tests: a batch of bots × periods on 1-minute history. Reading history takes minutes (IBKR pacing), so a
    // batch runs on after the answer; the page follows it through autoTesting in the state.
    if (path === '/auto/tests' && m === 'GET') return send(res, 200, { rows: db.listAutoTests() })
    if (path === '/auto/tests' && m === 'POST') {
      if (auto.testProgress()) return send(res, 409, { error: 'A test is already running' })
      const spec = auto.checkTests(b)
      void auto.runTests(spec).catch((e) => db.log('error', `Auto test: ${(e as Error).message}`))
      return send(res, 200, state())
    }
    const atd = path.match(/^\/auto\/tests\/([0-9a-f-]{36})$/)
    if (atd && m === 'GET') {
      const d = db.autoTestDetail(atd[1])
      return d ? send(res, 200, d) : send(res, 404, { error: 'No such test' })
    }
    const atb = path.match(/^\/auto\/tests\/batch\/([0-9a-f-]{36})$/)
    if (atb && m === 'DELETE') return send(res, 200, { deleted: db.deleteAutoTestBatch(atb[1]) })
    const ab = path.match(/^\/auto\/backtest\/([a-z0-9-]{1,40})$/)
    if (ab && m === 'POST') {
      if (auto.testProgress()) return send(res, 409, { error: 'A test is already running' })
      if (!engine.getSettings().auto.bots[ab[1]]) return send(res, 400, { error: 'Unknown auto-bot' })
      void auto.backtest(ab[1]).catch((e) => db.log('error', `Auto backtest: ${(e as Error).message}`))
      return send(res, 200, state())
    }
    if (path === '/advisor' && m === 'GET') return send(res, 200, advisor.status())
    if (path === '/advisor/keys' && m === 'PUT') return send(res, 200, advisor.setKey(b.provider, b.key))
    if (path === '/advisor/prefs' && m === 'PUT') return send(res, 200, advisor.setPrefs(b))
    if (path === '/advisor/models' && m === 'GET') return send(res, 200, await advisor.models(new URL(req.url ?? '', 'http://x').searchParams.get('provider')))
    if (path === '/advisor/ask' && m === 'POST') return send(res, 200, advisor.start(b))
    const ad = path.match(/^\/advisor\/([\w-]{8,40})\/(\d{1,2})\/(apply|dismiss)$/)
    if (ad && m === 'POST') return send(res, 200, ad[3] === 'apply' ? await advisor.apply(ad[1], Number(ad[2]), b.confirm === true) : advisor.dismiss(ad[1], Number(ad[2])))
    if (path === '/news' && m === 'GET') return send(res, 200, news!.view())
    if (path === '/news/refresh' && m === 'POST') return send(res, 200, await news!.refresh())
    if (path === '/outlook' && m === 'POST') {
      news!.setOutlook(b.level, 'owner', typeof b.note === 'string' ? b.note.slice(0, 200) : null)
      return send(res, 200, news!.view())
    }
    if (path === '/groups' && m === 'GET') return send(res, 200, { groups: db.listGroups() })
    if (path === '/groups' && m === 'POST') return send(res, 200, { group: engine.createGroup(b) })
    const gr = path.match(/^\/groups\/([a-z0-9-]{1,40})(\/refresh)?$/)
    if (gr && !gr[2] && m === 'PUT') return send(res, 200, { group: engine.updateGroup(gr[1], b) })
    if (gr && !gr[2] && m === 'DELETE') {
      engine.deleteGroup(gr[1])
      return send(res, 200, { ok: true })
    }
    if (gr && gr[2] && m === 'POST') return send(res, 200, { group: await engine.refreshGroup(gr[1]) })
    send(res, 404, { error: 'Not found' })
  }

  async function handle(req: IncomingMessage, res: ServerResponse, next: (e?: unknown) => void) {
    const url = req.url ?? '/'
    if (!url.startsWith('/api/')) return next()
    try {
      if (!LOCAL.test(String(req.headers.host ?? ''))) return send(res, 403, { error: 'Local use only' })
      const origin = req.headers.origin
      if (req.method !== 'GET' && origin && !LOCAL.test(new URL(origin).host)) return send(res, 403, { error: 'Cross-site request blocked' })
      await route(req, res, url.slice(4).split('?')[0])
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500
      if (status === 500) db.log('error', (e as Error).stack ?? String(e))
      send(res, status, { error: (e as Error).message })
    }
  }

  return { handle, close: () => (clearInterval(autoTimer), engine.stop(), news!.stop(), ib.disconnect(), db.close()) }
}
