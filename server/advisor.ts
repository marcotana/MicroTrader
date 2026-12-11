import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { ADVICE_SCHEMA, INSTRUCTIONS, applySuggestion, autoPatch, buildPrompt, describeChange, forAuto, loosens, parseAdvice, testable, type AdviceContext, type AutoTestSummary, type LiveResult, type Suggestion } from '../src/core/advice.ts'
import { backtestAutoDetail, exitTotals, type AutoTestRun, type AutoTestTrade } from '../src/core/autoBacktest.ts'
import { autoStrategy } from '../src/core/autoStrategies.ts'
import { holdAdvice, holdChoices, holdWords, type HoldAdvice } from '../src/core/holdAdvice.ts'
import { adviceWindows, type BtStats } from '../src/core/backtest.ts'
import { tradeResult } from '../src/core/pnl.ts'
import { strategyById } from '../src/core/strategies.ts'
import type { Settings } from '../src/core/settings.ts'
import type { Db } from './db.ts'
import type { Engine } from './engine.ts'
import type { News } from './news.ts'
import { loadBotData, runOn, type BotData } from './backtests.ts'
import { DEFAULT_MODEL, PROVIDERS, PROVIDER_INFO, isProvider, type ModelOption, type Provider } from '../src/core/aiProviders.ts'

export { PROVIDERS, type ModelOption, type Provider }

/**
 * The AI advisor: the owner's key for Claude or another AI service (kept in the database under its own key, never sent to
 * the page or written to the log), one question at a time in the background, every suggestion checked like a manual
 * change and, where it changes how a bot trades, backtested on a stretch the model was not shown. Nothing changes
 * until the owner presses Apply.
 */

export const CLAUDE_MODELS = PROVIDER_INFO.claude.models
/** Models whose refusals Anthropic can re-run on a fallback model (server-side fallbacks). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5'])

export interface AskRequest {
  provider: Provider
  model: string
  key: string
  system: string
  prompt: string
  /** Aborted when the run takes too long */
  signal?: AbortSignal
}
export interface AskReply {
  /** The answer as JSON text */
  text: string
  model: string
  inputTokens: number
  outputTokens: number
}
/** A plain message the page can show; never carries the key. */
export const userError = (message: string, status = 400) => Object.assign(new Error(message), { status })

export interface TestResult {
  from: number
  to: number
  symbols: number
  before: BtStats
  after: BtStats
  /** An auto-bot replay: on the same days the model read, not a stretch it wasn't shown */
  seen?: boolean
}
/** What the advisor needs of the auto-bots: their kept 1-minute history, and the one way their settings change. */
export interface AdvisorAuto {
  keptRuns: (botId: string, period?: number) => { runs: AutoTestRun[]; from: string; to: string; symbols: number }
  update: (patch: Record<string, unknown>) => unknown
}

/** A replay's trades as backtest totals, so an auto-bot's test reads like the others. */
export function autoStats(list: AutoTestTrade[]): BtStats {
  const trades = [...list].sort((x, y) => x.tOut - y.tOut)
  const total = trades.reduce((n, t) => n + t.net, 0)
  const won = trades.filter((t) => t.net > 0)
  const lost = -trades.filter((t) => t.net < 0).reduce((n, t) => n + t.net, 0)
  let run = 0
  let high = 0
  let fall = 0
  for (const t of trades) {
    run += t.net
    high = Math.max(high, run)
    fall = Math.max(fall, high - run)
  }
  return {
    trades: trades.length,
    winRate: trades.length ? won.length / trades.length : 0,
    avgR: 0,
    expectancy: trades.length ? total / trades.length : 0,
    total,
    profitFactor: lost > 0 ? won.reduce((n, t) => n + t.net, 0) / lost : null,
    maxDrawdown: fall,
    avgHoldBars: trades.length ? trades.reduce((n, t) => n + (t.tOut - t.t) / 60_000, 0) / trades.length : 0,
    from: trades.length ? trades[0].t : null,
    to: trades.length ? trades[trades.length - 1].tOut : null,
  }
}
export interface StoredSuggestion extends Suggestion {
  change: { who: string; what: string; from: string; to: string }
  status: 'open' | 'applied' | 'dismissed' | 'invalid'
  /** Why it is invalid, or what happened when it was applied */
  note: string | null
  test: TestResult | null
  /** "Not tested" and why, or why a test failed */
  testNote: string | null
  decidedAt: number | null
}
export interface AdviceRecord {
  id: string
  at: number
  provider: Provider
  model: string
  summary: string
  enoughData: boolean
  unknowns: string
  /** Suggestions not in the expected shape at all */
  dropped: number
  /** Closed live trades and backtest trades the answer could read, for "too few to judge" */
  evidence: number
  inputTokens: number
  outputTokens: number
  suggestions: StoredSuggestion[]
  /** The app's own answer on the auto-bots' hold limit; missing on answers saved before it, or without auto-bots */
  hold?: HoldAdvice
}

const DAY = 864e5
const ASK_TIMEOUT_MS = 10 * 60_000
/** The intraday tune stretch of adviceWindows, in days: the live results an intraday bot's advice may read. */
const INTRADAY_DAYS = Math.round((Date.now() - adviceWindows('intraday', Date.now()).tune.from) / DAY)

/** Asks Claude with the owner's key: structured output in the answer's schema, high effort. */
export async function askClaude(r: AskRequest): Promise<AskReply> {
  const client = new Anthropic({ apiKey: r.key, maxRetries: 2, timeout: 8 * 60_000 })
  try {
    const fallback = FALLBACK_MODELS.has(r.model)
    const msg = await client.beta.messages.create({
      model: r.model,
      max_tokens: 16000,
      system: r.system,
      messages: [{ role: 'user', content: r.prompt }],
      output_config: { effort: 'high', format: { type: 'json_schema', schema: ADVICE_SCHEMA as unknown as Record<string, unknown> } },
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    }, { signal: r.signal })
    if (msg.stop_reason === 'refusal') throw userError('The AI declined to answer this request.', 502)
    if (msg.stop_reason === 'max_tokens') throw userError('The answer was cut off at the length limit. Ask again.', 502)
    const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim()
    if (!text) throw userError('The AI sent back an empty answer. Ask again.', 502)
    return { text, model: msg.model, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens }
  } catch (e) {
    if ((e as { status?: number }).status && !(e instanceof Anthropic.APIError)) throw e
    if (e instanceof Anthropic.AuthenticationError) throw userError('Anthropic refused the key. Check it in Settings → AI advisor.')
    if (e instanceof Anthropic.PermissionDeniedError) throw userError(`This Anthropic key isn't allowed to do this: ${e.message}`)
    if (e instanceof Anthropic.NotFoundError) throw userError(`Anthropic doesn't know the model ${r.model}. Pick another in Settings.`)
    if (e instanceof Anthropic.RateLimitError) throw userError("Anthropic's rate limit was reached. Wait a minute and ask again.", 429)
    if (e instanceof Anthropic.BadRequestError) throw userError(`Anthropic turned the request down: ${e.message}`)
    if (e instanceof Anthropic.InternalServerError) throw userError("Anthropic's service had a problem. Try again in a few minutes.", 502)
    if (e instanceof Anthropic.APIConnectionTimeoutError) throw userError('Anthropic took too long to answer. Try again.', 504)
    if (e instanceof Anthropic.APIConnectionError) throw userError("Couldn't reach Anthropic. Check the internet connection.", 502)
    if (e instanceof Anthropic.APIError) throw userError(`Anthropic answered with an error: ${e.message}`, 502)
    // Anything else (a bad header, a library error) can quote the request, key included: name it only.
    throw userError(`Couldn't ask Anthropic: an unexpected ${(e as Error)?.name ?? 'error'}. Check the key in Settings → AI advisor.`, 502)
  }
}

type Compat = Exclude<Provider, 'claude'>
/** Where each OpenAI-style service takes chat requests and lists its models, and any headers of its own. */
const COMPAT: Record<Compat, { chat: string; models: string; headers?: Record<string, string> }> = {
  openai: { chat: 'https://api.openai.com/v1/chat/completions', models: 'https://api.openai.com/v1/models' },
  gemini: { chat: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', models: 'https://generativelanguage.googleapis.com/v1beta/openai/models' },
  xai: { chat: 'https://api.x.ai/v1/chat/completions', models: 'https://api.x.ai/v1/models' },
  mistral: { chat: 'https://api.mistral.ai/v1/chat/completions', models: 'https://api.mistral.ai/v1/models' },
  deepseek: { chat: 'https://api.deepseek.com/chat/completions', models: 'https://api.deepseek.com/models' },
  groq: { chat: 'https://api.groq.com/openai/v1/chat/completions', models: 'https://api.groq.com/openai/v1/models' },
  openrouter: { chat: 'https://openrouter.ai/api/v1/chat/completions', models: 'https://openrouter.ai/api/v1/models', headers: { 'X-Title': 'Microtrader' } },
}
const compatOf = (p: Provider) => COMPAT[p as Compat]
const HEADERS = (p: Provider, key: string) => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...compatOf(p).headers })

/** Asks an OpenAI-style service (every one but Claude) with the owner's key; plain JSON when the model can't take a schema. */
export async function askCompat(r: AskRequest, f: typeof fetch = fetch): Promise<AskReply> {
  const { name, keyName } = PROVIDER_INFO[r.provider]
  const post = (withSchema: boolean) =>
    f(compatOf(r.provider).chat, {
      method: 'POST',
      headers: HEADERS(r.provider, r.key),
      signal: r.signal ? AbortSignal.any([r.signal, AbortSignal.timeout(8 * 60_000)]) : AbortSignal.timeout(8 * 60_000),
      body: JSON.stringify({
        model: r.model,
        messages: [
          { role: 'system', content: withSchema ? r.system : `${r.system}\n\nAnswer with only the JSON object, no other text. Its schema: ${JSON.stringify(ADVICE_SCHEMA)}` },
          { role: 'user', content: r.prompt },
        ],
        ...(withSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'advice', strict: true, schema: ADVICE_SCHEMA } } } : {}),
      }),
    })
  type Body = { model?: string; choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
  /** The reply's JSON, or what came back instead (some services answer 200 with plain text, such as "OK"). */
  const read = async (x: Response): Promise<{ body: Body } | { text: string }> => {
    const text = await x.text()
    try {
      return { body: JSON.parse(text) as Body }
    } catch {
      return { text }
    }
  }
  let res: Response
  let got: { body: Body } | { text: string } | null = null
  try {
    res = await post(true)
    if (res.status === 400 || res.status === 422) res = await post(false)
    else if (res.ok && 'text' in (got = await read(res))) {
      // Not JSON at all: asked once more without the schema, which some models can't take.
      res = await post(false)
      got = null
    }
  } catch (e) {
    // Not the error's own message: it can quote the request headers, key included.
    throw userError(`Couldn't reach ${name}: ${(e as Error).name === 'TimeoutError' ? 'it took too long' : `an unexpected ${(e as Error)?.name ?? 'error'}; check the connection and the key`}.`, 502)
  }
  if (res.status === 401 || res.status === 403) {
    throw userError(`${name} refused the ${keyName}. Check it in Settings → AI advisor.`)
  }
  if (res.status === 402) throw userError(`${name} says the account has no credit left. Add some there, or pick another service.`, 402)
  if (res.status === 404) throw userError(`${name} doesn't know the model ${r.model}. Pick another in Settings.`)
  if (res.status === 429) throw userError(`${name}'s rate limit was reached. Wait and ask again.`, 429)
  if (!res.ok) throw userError(`${name} answered with an error (HTTP ${res.status}).`, 502)
  got ??= await read(res)
  if ('text' in got) {
    // A short, single-line quote of what came back, never the key.
    const quote = got.text.replace(/\s+/g, ' ').trim().slice(0, 80).split(r.key).join('[key]')
    const type = (res.headers.get('content-type') ?? 'no content type').split(';')[0]
    throw userError(`${name} sent back something that isn't an answer (HTTP ${res.status}, ${type}: "${quote}"). Pick another model in Settings, or ask again.`, 502)
  }
  const body = got.body
  const c = body.choices?.[0]
  if (c?.finish_reason === 'length') throw userError('The answer was cut off at the length limit. Ask again.', 502)
  const text = c?.message?.content?.trim() ?? ''
  if (!text) throw userError('The AI sent back an empty answer. Ask again.', 502)
  return { text, model: body.model ?? r.model, inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 }
}

/** Models in a service's list that can't answer a chat: embeddings, speech, images, moderation. */
const NOT_CHAT = /embed|whisper|tts|audio|transcri|dall-e|image|imagen|veo|moderation|realtime|guard|rerank|ocr/i

/** The models a provider offers this key, as it lists them; null when the list can't be read. */
export async function listModels(provider: Provider, key: string, f: typeof fetch = fetch): Promise<ModelOption[] | null> {
  const known = PROVIDER_INFO[provider].models
  const note = (id: string) => known.find((k) => k.id === id)?.note ?? ''
  try {
    if (provider === 'claude') {
      const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 20_000 })
      const out: ModelOption[] = []
      for await (const m of client.models.list({ limit: 100 })) out.push({ id: m.id, name: m.display_name, note: note(m.id) })
      return out.length ? out : null
    }
    const res = await f(compatOf(provider).models, { headers: HEADERS(provider, key), signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return null
    // An OpenAI-style { data: [...] }; a plain array is taken too.
    const raw = (await res.json()) as { data?: unknown } | unknown[]
    const list = (Array.isArray(raw) ? raw : Array.isArray(raw.data) ? raw.data : []) as { id?: unknown; name?: unknown; display_name?: unknown }[]
    const out = list
      .filter((m): m is { id: string; name?: unknown; display_name?: unknown } => typeof m.id === 'string')
      .map((m) => ({ ...m, id: m.id.replace(/^models\//, '') }))
      .filter((m) => !NOT_CHAT.test(m.id))
      .map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : typeof m.display_name === 'string' ? m.display_name : m.id, note: note(m.id) }))
    return out.length ? out : null
  } catch {
    return null
  }
}

/** The JSON object in a reply, even when a model wrapped it in text or a code fence. */
export function extractJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    const a = text.indexOf('{')
    const z = text.lastIndexOf('}')
    if (a >= 0 && z > a) {
      try {
        return JSON.parse(text.slice(a, z + 1))
      } catch {
        /* falls through */
      }
    }
    throw userError('The AI did not answer in the expected format. Ask again.', 502)
  }
}

export function createAdvisor(
  db: Db,
  engine: Engine,
  news: News,
  opts: { ask?: (r: AskRequest) => Promise<AskReply>; models?: (p: Provider, key: string) => Promise<ModelOption[] | null>; timeoutMs?: number; auto?: AdvisorAuto } = {},
) {
  const keys = (): Partial<Record<Provider, string>> => db.getSetting<Partial<Record<Provider, string>>>('advisorKeys') ?? {}
  // Keys for services no longer offered are deleted, not kept on this PC unused.
  const stored = keys()
  if (Object.keys(stored).some((k) => !isProvider(k))) db.putSetting('advisorKeys', Object.fromEntries(Object.entries(stored).filter(([k]) => isProvider(k))))
  const prefs = (): { provider: Provider; model: Record<Provider, string> } => {
    const p = db.getSetting<{ provider?: Provider; model?: Partial<Record<Provider, string>> }>('advisor') ?? {}
    return { provider: isProvider(p.provider) ? p.provider : 'claude', model: { ...DEFAULT_MODEL, ...p.model } }
  }
  const job = { running: false, error: null as string | null, startedAt: null as number | null, last: Promise.resolve() as Promise<void> }

  const provider = (v: unknown): Provider => {
    if (!isProvider(v)) throw userError('Unknown provider')
    return v
  }

  function status() {
    const k = keys()
    return {
      provider: prefs().provider,
      model: prefs().model,
      keys: Object.fromEntries(PROVIDERS.map((p) => [p, !!k[p]])) as Record<Provider, boolean>,
      running: job.running,
      startedAt: job.startedAt,
      error: job.error,
      history: db.listAdvice<AdviceRecord>(10),
    }
  }

  function setKey(p: unknown, key: unknown) {
    const which = provider(p)
    const k = { ...keys() }
    if (key == null || key === '') delete k[which]
    else {
      const v = String(key).trim()
      // Printable ASCII only: a control character would make the request fail with the key in the error.
      if (!/^[!-~]{10,500}$/.test(v)) throw userError('That does not look like a key.')
      k[which] = v
    }
    db.putSetting('advisorKeys', k)
    db.log('info', `AI advisor: ${PROVIDER_INFO[which].keyName} ${k[which] ? 'saved' : 'removed'}`)
    return status()
  }

  function setPrefs(b: { provider?: unknown; model?: unknown }) {
    const cur = prefs()
    const p = b.provider == null ? cur.provider : provider(b.provider)
    const model = typeof b.model === 'string' && /^[\w./:-]{1,100}$/.test(b.model) ? b.model : cur.model[p]
    db.putSetting('advisor', { provider: p, model: { ...cur.model, [p]: model } })
    return status()
  }

  async function models(p: unknown) {
    const which = provider(p)
    const key = keys()[which]
    const live = key ? await (opts.models ?? listModels)(which, key) : null
    return { provider: which, live: !!live, models: live ?? PROVIDER_INFO[which].models }
  }

  // ---- What the model is given

  function closedTrades(now: number) {
    const account = engine.pnl().account
    const trades = db.allTrades().filter((t) => !account || t.account === account || t.account === '')
    const fills = db.fillsFor(trades.map((t) => t.id))
    const closed = trades.flatMap((t) => {
      if (t.status !== 'closed') return []
      const r = tradeResult(fills.get(t.id) ?? [])
      if (r.realized == null) return []
      return [{ bot: t.bot, auto: t.mode === 'auto', at: r.exitedAt ?? t.closedAt ?? t.openedAt, pnl: r.realized, reason: t.exitNote ?? 'Closed' }]
    })
    const open = trades.filter((t) => t.status === 'open' || t.status === 'working')
    return { closed: closed.filter((t) => t.at >= now - 90 * DAY), open }
  }
  const summarize = (list: { pnl: number; reason: string }[]): LiveResult => {
    const reasons: LiveResult['reasons'] = {}
    for (const t of list) {
      const r = (reasons[t.reason] ??= { n: 0, pnl: 0 })
      r.n++
      r.pnl = Math.round((r.pnl + t.pnl) * 100) / 100
    }
    return { trades: list.length, wins: list.filter((t) => t.pnl > 0).length, pnl: Math.round(list.reduce((a, t) => a + t.pnl, 0) * 100) / 100, reasons }
  }

  /** Days of live results the model may see for a bot: intraday bots are tested on the stretch before their last 10 days. */
  const shownDays = (s: Settings, id: string) => (strategyById(s.bots[id].strategy)?.style === 'swing' ? 90 : INTRADAY_DAYS)

  /** The saved backtests the model may see: from the recent stretch only (2 days' grace for runs from earlier). */
  function recentBacktests(s: Settings, now: number) {
    return db.listBacktests(300).filter((b) => {
      const st = strategyById(b.strategy)
      return !!st && b.from >= adviceWindows(st.style, now).tune.from - 2 * DAY
    })
  }

  function context(s: Settings, now: number, hold?: HoldAdvice): { ctx: AdviceContext; evidence: number; shownFrom: Record<'intraday' | 'swing', number> } {
    const { closed, open } = closedTrades(now)
    const results: AdviceContext['results'] = {}
    for (const id of Object.keys(s.bots)) {
      const mine = closed.filter((t) => t.bot === id)
      const span = shownDays(s, id)
      const periods = (span === INTRADAY_DAYS ? [7, INTRADAY_DAYS] : [7, 30, 90]).map((days) => ({ days, r: summarize(mine.filter((t) => t.at >= now - days * DAY)) }))
      results[id] = { periods, open: open.filter((t) => t.bot === id).length }
    }
    // Auto-bots: nothing is held back for them (their replays use the days shown), so 30 days of live results are read.
    for (const id of Object.keys(s.auto.bots)) {
      const mine = closed.filter((t) => t.bot === id)
      results[id] = { periods: [7, 30].map((days) => ({ days, r: summarize(mine.filter((t) => t.at >= now - days * DAY)) })), open: open.filter((t) => t.bot === id).length }
    }
    const autoTests: AutoTestSummary[] = []
    for (const row of db.listAutoTests()) {
      // Newest first: each bot's latest 20-day test of its saved numbers on its own list.
      if (row.period !== 20 || row.draft || row.mode !== 'own' || !Object.hasOwn(s.auto.bots, row.bot) || autoTests.some((t) => t.bot === row.bot)) continue
      const d = db.autoTestDetail(row.id)
      const { at, bot, from, to, symbols, net, fees, trades, wins, worstDay, maxDrawdown, params } = row
      autoTests.push({ at, bot, from, to, symbols, net, fees, trades, wins, worstDay, maxDrawdown, params, exits: exitTotals(d?.tradeList ?? []), holds: d?.holds ?? null })
    }
    const proposals: AdviceContext['proposals'] = {}
    for (const p of db.listProposals(2000)) {
      const days = Object.hasOwn(s.bots, p.bot) ? shownDays(s, p.bot) : INTRADAY_DAYS
      if (p.createdAt < now - days * DAY) continue
      const c = (proposals[p.bot] ??= { days, byStatus: {} })
      c.byStatus[p.status] = (c.byStatus[p.status] ?? 0) + 1
    }
    const tests = recentBacktests(s, now)
    // The held-out stretch ends where the oldest backtest shown starts, so a test never reuses what the model saw.
    const shownFrom = { intraday: adviceWindows('intraday', now).tune.from, swing: adviceWindows('swing', now).tune.from }
    for (const b of tests) {
      const st = strategyById(b.strategy)!
      shownFrom[st.style] = Math.min(shownFrom[st.style], b.from)
    }
    const nv = news.view(now)
    // Earlier answers read live results from their own day: only those inside the intraday tune stretch are shown.
    const earlier = db.listAdvice<AdviceRecord>(3).filter((a) => a.at >= adviceWindows('intraday', now).tune.from).map((a) => ({
      at: a.at,
      summary: a.summary,
      suggestions: a.suggestions
        .filter((x) => x.status !== 'invalid')
        .map((x) => {
          const mine = (t: (typeof closed)[number]) => (x.kind === 'limit' ? !t.auto : x.kind === 'autoLimit' ? t.auto : t.bot === x.bot)
          const since = x.status === 'applied' && x.decidedAt ? closed.filter((t) => t.at >= x.decidedAt! && mine(t)) : null
          return { text: `${x.change.who}: ${x.change.what} ${x.change.from} → ${x.change.to}`, status: x.status, since: since ? { trades: since.length, pnl: Math.round(since.reduce((q, t) => q + t.pnl, 0) * 100) / 100 } : undefined }
        }),
    }))
    const ctx: AdviceContext = {
      now,
      // Interactive Brokers paper accounts start with DU.
      paper: engine.pnl().account ? /^DU/i.test(engine.pnl().account ?? '') : null,
      settings: s,
      groups: [...engine.groupMap().values()].map((g) => ({ id: g.id, name: g.name, kind: g.kind, size: g.symbols.length })),
      results,
      proposals,
      backtests: tests.map(({ at, bot, period, params, overall, symbols }) => ({ at, bot, period, params, overall, symbols })),
      outlook: { level: nv.outlook.level, score: nv.score.score, history: nv.history.map((h) => ({ at: h.at, level: h.level, by: h.by })) },
      headlines: nv.headlines.filter((h) => h.score !== 0 && h.at >= now - DAY).map((h) => ({ at: h.at, symbol: h.symbol, title: h.title, score: h.score })),
      earlier,
      auto: { tests: autoTests, hold },
    }
    return { ctx, evidence: closed.length + tests.reduce((a, t) => a + t.overall.trades, 0) + autoTests.reduce((a, t) => a + t.trades, 0), shownFrom }
  }

  /**
   * The hold limit the kept 1-minute days speak for: every auto-bot switched on (all of them when none is) replayed
   * together at each limit, as one limit applies to them all. Yields between replays, so live trading isn't held up.
   */
  async function judgeHold(s: Settings, signal: AbortSignal): Promise<HoldAdvice | undefined> {
    if (!opts.auto) return undefined
    const ids = Object.keys(s.auto.bots)
    const on = ids.filter((id) => s.auto.bots[id].enabled)
    const current = s.auto.limits.holdMin
    const byHold = new Map<number, AutoTestTrade[]>(holdChoices(current).map((m) => [m, []]))
    const days = new Set<string>()
    let bots = 0
    for (const id of on.length ? on : ids) {
      const bot = s.auto.bots[id]
      const strat = autoStrategy(bot.strategy)
      const { runs } = opts.auto.keptRuns(id, 20)
      if (!strat || !runs.length) continue
      bots++
      for (const r of runs) days.add(r.day)
      for (const [holdMin, list] of byHold) {
        await new Promise((r) => setImmediate(r))
        signal.throwIfAborted()
        for (const t of backtestAutoDetail(runs, strat, bot.params, { ...s.auto, limits: { ...s.auto.limits, holdMin } }, bot.list).tradeList) list.push(t)
      }
    }
    return holdAdvice(byHold, days, current, { bots, onOnly: on.length > 0 })
  }

  // ---- Testing suggestions on the held-out stretch

  /**
   * An auto suggestion replayed on the kept 1-minute history of the last 20 trading days, next to the settings as they
   * are: the one bot for a change to its numbers, every auto-bot for an auto limit. These are the days the model read.
   */
  function testAuto(sg: StoredSuggestion, s: Settings, next: Settings) {
    if (!opts.auto) return void (sg.testNote = 'Not tested: the auto-bots are not running here.')
    const ids = sg.kind === 'autoParam' ? [sg.bot] : Object.keys(s.auto.bots)
    const before: AutoTestTrade[] = []
    const after: AutoTestTrade[] = []
    const symbols = new Set<string>()
    let from = ''
    let to = ''
    for (const id of ids) {
      const bot = s.auto.bots[id]
      const strat = autoStrategy(bot.strategy)
      const kept = opts.auto.keptRuns(id, 20)
      if (!strat || !kept.runs.length) continue
      for (const r of kept.runs) symbols.add(r.symbol)
      if (!from || kept.from < from) from = kept.from
      if (kept.to > to) to = kept.to
      before.push(...backtestAutoDetail(kept.runs, strat, bot.params, s.auto, bot.list).tradeList)
      after.push(...backtestAutoDetail(kept.runs, strat, next.auto.bots[id].params, next.auto, bot.list).tradeList)
    }
    if (!symbols.size) return void (sg.testNote = "Couldn't replay: no 1-minute history is kept for the last 20 days. Run a 20-day test under Auto → Backtest first.")
    // Noon UTC of each day, so the dates read the same in New York.
    sg.test = { from: Date.parse(`${from}T12:00:00Z`), to: Date.parse(`${to}T12:00:00Z`), symbols: symbols.size, before: autoStats(before), after: autoStats(after), seen: true }
  }

  async function testAll(record: AdviceRecord, s: Settings, now: number, shownFrom: Record<'intraday' | 'swing', number>, signal: AbortSignal) {
    const cache = new Map<string, Promise<BotData>>()
    const data = (key: string, load: () => Promise<BotData>) => {
      let p = cache.get(key)
      if (!p) cache.set(key, (p = load()))
      return p
    }
    const groups = new Set(engine.groupMap().keys())
    for (const sg of record.suggestions) {
      signal.throwIfAborted()
      if (sg.status !== 'open') continue
      if (!testable(sg)) {
        sg.testNote = 'Not tested: this change does not alter how a bot trades on past prices.'
        continue
      }
      if (forAuto(sg)) {
        const next = applySuggestion(s, sg, groups)
        try {
          if (typeof next !== 'string') testAuto(sg, s, next)
        } catch (e) {
          sg.testNote = `Couldn't replay: ${(e as Error).message}`
        }
        continue
      }
      const bs = s.bots[sg.bot]
      const st = bs && strategyById(bs.strategy)
      const next = applySuggestion(s, sg, groups)
      if (!bs || !st || typeof next === 'string') continue
      const w = adviceWindows(st.style, now)
      const win = { from: w.test.from, to: Math.min(w.test.to, shownFrom[st.style]) }
      try {
        const nb = next.bots[sg.bot]
        const base = await data(`${sg.bot}:${bs.groups}|${bs.extra}|${bs.exclude}`, () => loadBotData(engine, s, bs, w.days))
        const changed = sg.kind === 'groups' ? await data(`${sg.bot}:${nb.groups}|${nb.extra}|${nb.exclude}`, () => loadBotData(engine, next, nb, w.days)) : base
        const before = runOn(base, s, bs, win)
        const after = runOn(changed, next, nb, win)
        sg.test = { ...win, symbols: changed.sets.filter((x) => !x.error).length, before: before.overall, after: after.overall }
        if (!sg.test.symbols) sg.testNote = "Couldn't test: no price history could be read."
      } catch (e) {
        sg.testNote = `Couldn't test: ${(e as Error).message}`
      }
    }
  }

  async function run(p: Provider, model: string, key: string, signal: AbortSignal) {
    const now = Date.now()
    const s = engine.getSettings()
    const hold = await judgeHold(s, signal)
    const { ctx, evidence, shownFrom } = context(s, now, hold)
    const reply = await (opts.ask ?? ((r: AskRequest) => (r.provider === 'claude' ? askClaude(r) : askCompat(r))))({ provider: p, model, key, system: INSTRUCTIONS, prompt: buildPrompt(ctx), signal })
    signal.throwIfAborted()
    const answer = parseAdvice(extractJson(reply.text))
    const groups = new Set(engine.groupMap().keys())
    const record: AdviceRecord = {
      id: randomUUID(),
      at: now,
      provider: p,
      model: reply.model,
      summary: answer.summary,
      enoughData: answer.enoughData && evidence >= 20,
      unknowns: answer.unknowns,
      dropped: answer.dropped,
      evidence,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
      suggestions: answer.suggestions.map((sg) => {
        let next: ReturnType<typeof applySuggestion>
        try {
          next = applySuggestion(s, sg, groups)
        } catch {
          next = 'This change could not be read.'
        }
        // One answer on the hold limit: the app's, when it could judge it.
        if (typeof next !== 'string' && sg.kind === 'autoLimit' && sg.key === 'holdMin' && (hold?.verdict === 'change' || hold?.verdict === 'keep')) next = 'The app works out the hold limit itself: see Hold limit above.'
        return { ...sg, change: describeChange(s, sg), status: typeof next === 'string' ? 'invalid' : 'open', note: typeof next === 'string' ? next : null, test: null, testNote: null, decidedAt: null }
      }),
      hold,
    }
    await testAll(record, s, now, shownFrom, signal)
    // Added after the tests: the hold limit's own table already shows its replay.
    if (hold?.verdict === 'change') {
      const sg: Suggestion = { kind: 'autoLimit', bot: '', key: 'holdMin', value: String(hold.recommended), reason: holdWords(hold), confidence: 'medium' }
      hold.suggestion = record.suggestions.push({ ...sg, change: describeChange(s, sg), status: 'open', note: null, test: null, testNote: null, decidedAt: null }) - 1
    }
    signal.throwIfAborted()
    db.putAdvice(record.id, record.at, record)
    db.log('info', `AI advisor answered (${record.model}): ${record.suggestions.filter((x) => x.status === 'open').length} suggestions`)
  }

  function start(b: { provider?: unknown; model?: unknown } = {}) {
    if (b.provider != null || b.model != null) setPrefs(b)
    const p = prefs()
    const key = keys()[p.provider]
    if (!key) throw userError(`There is no ${PROVIDER_INFO[p.provider].keyName} yet. Add one in Settings → AI advisor.`)
    if (job.running) throw userError('The advisor is already working on an answer.', 409)
    job.running = true
    job.error = null
    job.startedAt = Date.now()
    // Too long: the run is aborted, saves nothing, and the tab stays "working" until it has really stopped.
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? ASK_TIMEOUT_MS)
    job.last = run(p.provider, p.model[p.provider], key, ac.signal)
      .catch((err) => {
        const e = ac.signal.aborted ? userError('The advisor took too long. Try again.', 504) : err
        const st = (e as { status?: number }).status
        let msg = st ? String((e as Error)?.message) : `The advisor failed: ${String((e as Error)?.message)}`
        // A last guard: whatever the error says, no saved key reaches the tab or the log.
        for (const k of Object.values(keys())) if (k) msg = msg.split(k).join('[key]')
        job.error = msg
        db.log(st ? 'warn' : 'error', `AI advisor: ${job.error}`)
      })
      .finally(() => {
        clearTimeout(timer)
        job.running = false
      })
    return status()
  }

  function find(id: string, i: number) {
    const rec = db.getAdvice<AdviceRecord>(id)
    const sg = rec?.suggestions[i]
    if (!rec || !sg) throw userError('No such suggestion', 404)
    if (sg.status !== 'open') throw userError(`This suggestion was already ${sg.status}.`, 409)
    return { rec, sg }
  }

  /** Rebuilt on the settings as they are now and saved like a manual change; a loosening asks first. */
  async function apply(id: string, i: number, confirm = false) {
    const { rec, sg } = find(id, i)
    const s = engine.getSettings()
    const next = applySuggestion(s, sg, new Set(engine.groupMap().keys()))
    if (typeof next === 'string') throw userError(`This can't be applied now: ${next}`, 409)
    const loose = loosens(s, next, sg)
    if (loose && !confirm) throw userError(`${loose} Apply again to confirm.`, 409)
    // Auto settings change only the way the Auto tab changes them, with its checks (a live account, a bot's list).
    const patch = autoPatch(sg)
    if (patch) {
      if (!opts.auto) throw userError('The auto-bots are not running here, so this can’t be applied.', 409)
      try {
        opts.auto.update(patch)
      } catch (e) {
        throw userError(`This can't be applied now: ${(e as Error).message}`, 409)
      }
    } else await engine.updateSettings(next)
    sg.status = 'applied'
    sg.decidedAt = Date.now()
    sg.note = loose
    db.putAdvice(rec.id, rec.at, rec)
    db.log('info', `AI advisor suggestion applied: ${sg.change.who}: ${sg.change.what} ${sg.change.from} → ${sg.change.to}`)
    return status()
  }

  function dismiss(id: string, i: number) {
    const { rec, sg } = find(id, i)
    sg.status = 'dismissed'
    sg.decidedAt = Date.now()
    db.putAdvice(rec.id, rec.at, rec)
    return status()
  }

  return { status, setKey, setPrefs, models, start, apply, dismiss, job }
}
export type Advisor = ReturnType<typeof createAdvisor>
