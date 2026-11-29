import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { ADVICE_SCHEMA, INSTRUCTIONS, applySuggestion, buildPrompt, describeChange, loosens, parseAdvice, testable, type AdviceContext, type LiveResult, type Suggestion } from '../src/core/advice.ts'
import { adviceWindows, type BtStats } from '../src/core/backtest.ts'
import { tradeResult } from '../src/core/pnl.ts'
import { strategyById } from '../src/core/strategies.ts'
import type { Settings } from '../src/core/settings.ts'
import type { Db } from './db.ts'
import type { Engine } from './engine.ts'
import type { News } from './news.ts'
import { loadBotData, runOn, type BotData } from './backtests.ts'

/**
 * The AI advisor: the owner's key for Claude or GitHub Models (kept in the database under its own key, never sent to
 * the page or written to the log), one question at a time in the background, every suggestion checked like a manual
 * change and, where it changes how a bot trades, backtested on a stretch the model was not shown. Nothing changes
 * until the owner presses Apply.
 */

export type Provider = 'claude' | 'github'
export const PROVIDERS: Provider[] = ['claude', 'github']
export interface ModelOption {
  id: string
  name: string
  note: string
}
export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'strong analysis at a moderate price (default)' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', note: 'the most capable; about twice the price of Opus' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'faster; about half the price of Opus' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'fastest and cheapest; the least thorough' },
]
export const GITHUB_MODELS: ModelOption[] = [
  { id: 'openai/gpt-4.1', name: 'OpenAI GPT-4.1', note: 'default' },
  { id: 'openai/gpt-4.1-mini', name: 'OpenAI GPT-4.1 mini', note: 'faster, cheaper' },
  { id: 'openai/gpt-4o', name: 'OpenAI GPT-4o', note: '' },
]
const DEFAULT_MODEL: Record<Provider, string> = { claude: CLAUDE_MODELS[0].id, github: GITHUB_MODELS[0].id }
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

const GH_HEADERS = (key: string) => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' })

/** Asks GitHub Models (OpenAI-compatible) with the owner's token; plain JSON when the model can't take a schema. */
export async function askGithub(r: AskRequest, f: typeof fetch = fetch): Promise<AskReply> {
  const post = (withSchema: boolean) =>
    f('https://models.github.ai/inference/chat/completions', {
      method: 'POST',
      headers: GH_HEADERS(r.key),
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
  let res: Response
  try {
    res = await post(true)
    if (res.status === 400 || res.status === 422) res = await post(false)
  } catch (e) {
    // Not the error's own message: it can quote the request headers, token included.
    throw userError(`Couldn't reach GitHub Models: ${(e as Error).name === 'TimeoutError' ? 'it took too long' : `an unexpected ${(e as Error)?.name ?? 'error'}; check the connection and the token`}.`, 502)
  }
  if (res.status === 401 || res.status === 403) throw userError('GitHub refused the token. It needs the "Models" read permission; check it in Settings → AI advisor.')
  if (res.status === 404) throw userError(`GitHub Models doesn't know the model ${r.model}. Pick another in Settings.`)
  if (res.status === 429) throw userError("GitHub Models' rate limit was reached. Wait and ask again.", 429)
  if (!res.ok) throw userError(`GitHub Models answered with an error (HTTP ${res.status}).`, 502)
  const body = (await res.json()) as { model?: string; choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
  const c = body.choices?.[0]
  if (c?.finish_reason === 'length') throw userError('The answer was cut off at the length limit. Ask again.', 502)
  const text = c?.message?.content?.trim() ?? ''
  if (!text) throw userError('The AI sent back an empty answer. Ask again.', 502)
  return { text, model: body.model ?? r.model, inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 }
}

/** The models a provider offers this key, newest first; null when the list can't be read. */
export async function listModels(provider: Provider, key: string, f: typeof fetch = fetch): Promise<ModelOption[] | null> {
  try {
    if (provider === 'claude') {
      const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 20_000 })
      const out: ModelOption[] = []
      for await (const m of client.models.list({ limit: 100 })) out.push({ id: m.id, name: m.display_name, note: CLAUDE_MODELS.find((k) => k.id === m.id)?.note ?? '' })
      return out.length ? out : null
    }
    const res = await f('https://models.github.ai/catalog/models', { headers: GH_HEADERS(key), signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return null
    const list = (await res.json()) as { id?: string; name?: string; summary?: string }[]
    const out = list.filter((m) => typeof m.id === 'string').map((m) => ({ id: m.id!, name: m.name ?? m.id!, note: GITHUB_MODELS.find((k) => k.id === m.id)?.note ?? '' }))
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
  opts: { ask?: (r: AskRequest) => Promise<AskReply>; models?: (p: Provider, key: string) => Promise<ModelOption[] | null>; timeoutMs?: number } = {},
) {
  const keys = (): Partial<Record<Provider, string>> => db.getSetting<Partial<Record<Provider, string>>>('advisorKeys') ?? {}
  const prefs = (): { provider: Provider; model: Record<Provider, string> } => {
    const p = db.getSetting<{ provider?: Provider; model?: Partial<Record<Provider, string>> }>('advisor') ?? {}
    return { provider: PROVIDERS.includes(p.provider as Provider) ? (p.provider as Provider) : 'claude', model: { ...DEFAULT_MODEL, ...p.model } }
  }
  const job = { running: false, error: null as string | null, startedAt: null as number | null, last: Promise.resolve() as Promise<void> }

  const provider = (v: unknown): Provider => {
    if (!PROVIDERS.includes(v as Provider)) throw userError('Unknown provider')
    return v as Provider
  }

  function status() {
    const k = keys()
    return {
      provider: prefs().provider,
      model: prefs().model,
      keys: { claude: !!k.claude, github: !!k.github },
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
    db.log('info', `AI advisor: ${which === 'claude' ? 'Anthropic key' : 'GitHub token'} ${k[which] ? 'saved' : 'removed'}`)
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
    return { provider: which, live: !!live, models: live ?? (which === 'claude' ? CLAUDE_MODELS : GITHUB_MODELS) }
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
      return [{ bot: t.bot, at: r.exitedAt ?? t.closedAt ?? t.openedAt, pnl: r.realized, reason: t.exitNote ?? 'Closed' }]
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

  function context(s: Settings, now: number): { ctx: AdviceContext; evidence: number; shownFrom: Record<'intraday' | 'swing', number> } {
    const { closed, open } = closedTrades(now)
    const results: AdviceContext['results'] = {}
    for (const id of Object.keys(s.bots)) {
      const mine = closed.filter((t) => t.bot === id)
      const span = shownDays(s, id)
      const periods = (span === INTRADAY_DAYS ? [7, INTRADAY_DAYS] : [7, 30, 90]).map((days) => ({ days, r: summarize(mine.filter((t) => t.at >= now - days * DAY)) }))
      results[id] = { periods, open: open.filter((t) => t.bot === id).length }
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
          const since = x.status === 'applied' && x.decidedAt ? closed.filter((t) => t.at >= x.decidedAt! && (x.kind === 'limit' || t.bot === x.bot)) : null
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
    }
    return { ctx, evidence: closed.length + tests.reduce((a, t) => a + t.overall.trades, 0), shownFrom }
  }

  // ---- Testing suggestions on the held-out stretch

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
    const { ctx, evidence, shownFrom } = context(s, now)
    const reply = await (opts.ask ?? ((r: AskRequest) => (r.provider === 'claude' ? askClaude(r) : askGithub(r))))({ provider: p, model, key, system: INSTRUCTIONS, prompt: buildPrompt(ctx), signal })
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
        return { ...sg, change: describeChange(s, sg), status: typeof next === 'string' ? 'invalid' : 'open', note: typeof next === 'string' ? next : null, test: null, testNote: null, decidedAt: null }
      }),
    }
    await testAll(record, s, now, shownFrom, signal)
    signal.throwIfAborted()
    db.putAdvice(record.id, record.at, record)
    db.log('info', `AI advisor answered (${record.model}): ${record.suggestions.filter((x) => x.status === 'open').length} suggestions`)
  }

  function start(b: { provider?: unknown; model?: unknown } = {}) {
    if (b.provider != null || b.model != null) setPrefs(b)
    const p = prefs()
    const key = keys()[p.provider]
    if (!key) throw userError(`There is no ${p.provider === 'claude' ? 'Anthropic key' : 'GitHub token'} yet. Add one in Settings → AI advisor.`)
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
    await engine.updateSettings(next)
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
