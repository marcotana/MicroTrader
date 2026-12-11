import { describe, expect, it } from 'vitest'
import type { Group } from '../src/core/groups.ts'
import type { Bar } from '../src/core/types.ts'
import { openDb } from './db.ts'
import { createEngine } from './engine.ts'
import { createNews } from './news.ts'
import type { Ib } from './ib.ts'
import { askClaude, askCompat, autoStats, createAdvisor, listModels, extractJson, type AdviceRecord, type AdvisorAuto, type AskReply, type AskRequest } from './advisor.ts'
import { updateAuto } from './auto.ts'
import type { AutoTestRow } from '../src/core/autoBacktest.ts'

const KEY = 'sk-ant-test-0123456789abcdef'
const fakeIb = () => ({ state: { status: 'off', positions: [], orders: [], paper: true }, scan: async () => [], bars: async () => { throw new Error('no TWS') }, price: async () => null }) as unknown as Ib
const custom = (id: string, symbols: string[]): Group => ({ id, name: id, kind: 'custom', symbols, refreshedAt: null, note: null, scan: null })
/** Daily bars up to now that dip for five days every 30, so the RSI(2) bot trades now and then. */
function daily(n: number): Bar[] {
  const end = Date.now()
  return Array.from({ length: n }, (_, i) => {
    const k = i % 30
    const c = k >= 25 ? 30 - (k - 24) * 2 : 30 + k * 0.1
    return { t: end - (n - i) * 864e5, o: c, h: c + 0.5, l: c - 0.5, c, v: 1e6 }
  })
}
const answer = (suggestions: object[], o: object = {}) => JSON.stringify({ summary: 'Mostly flat.', enoughData: true, unknowns: 'Too early.', suggestions, ...o })
const sg = (o: object) => ({ kind: 'risk', bot: 'rsi2', key: '', value: '0.5', reason: 'Smaller losses.', confidence: 'medium', ...o })

function setup(reply: (r: AskRequest) => Promise<AskReply> | AskReply = () => ({ text: answer([]), model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5 }), auto?: AdvisorAuto) {
  const db = openDb(':memory:')
  db.putGroup(custom('c-x', ['AAA', 'BBB']))
  const e = createEngine(db, fakeIb(), { fetchBars: async () => daily(1900) })
  const s = e.getSettings()
  e.saveSettings({ ...s, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, groups: ['c-x'] } } })
  const news = createNews(db, { settings: e.getSettings, watched: () => ({ held: [], scanned: [] }) }, { fetch: (async () => new Response('')) as unknown as typeof fetch, pace: 0 })
  const asked: AskRequest[] = []
  const a = createAdvisor(db, e, news, { ask: async (r) => (asked.push(r), reply(r)), models: async () => null, auto })
  return { db, e, a, asked }
}
async function ask(a: ReturnType<typeof setup>['a']) {
  a.start()
  await a.job.last
  return a.status()
}

describe('advisor: keys and models', () => {
  it('never shows a key, only whether one is set', () => {
    const { a, db } = setup()
    expect(a.setKey('claude', KEY).keys).toEqual({ claude: true, openai: false, gemini: false, xai: false, mistral: false, deepseek: false, groq: false, openrouter: false })
    expect(JSON.stringify(a.status())).not.toContain(KEY)
    expect(db.listLog().map((l) => l.msg).join(' ')).not.toContain(KEY)
    expect(a.setKey('claude', '').keys.claude).toBe(false)
    expect(() => a.setKey('claude', 'short')).toThrow('That does not look like a key.')
    expect(() => a.setKey('claude', 'sk-ant-SECRET\u0000xyz-0123456789')).toThrow('That does not look like a key.')
    expect(() => a.setKey('claude', 'sk-ant-café-0123456789')).toThrow('That does not look like a key.')
    expect(() => a.setKey('nope', KEY)).toThrow('Unknown provider')
  })

  it('deletes a saved key of a service no longer offered and falls back to Claude', () => {
    const { db, e, a } = setup()
    db.putSetting('advisorKeys', { claude: KEY, github: 'ghp_0123456789abcdef' })
    db.putSetting('advisor', { provider: 'github' })
    const news = createNews(db, { settings: e.getSettings, watched: () => ({ held: [], scanned: [] }) }, { fetch: (async () => new Response('')) as unknown as typeof fetch, pace: 0 })
    const b = createAdvisor(db, e, news, { models: async () => null })
    expect(db.getSetting('advisorKeys')).toEqual({ claude: KEY })
    expect(b.status().provider).toBe('claude')
    expect(a.status().keys.claude).toBe(true)
  })

  it('uses the built-in model list when the provider list cannot be read', async () => {
    const { a } = setup()
    const m = await a.models('openai')
    expect(m.live).toBe(false)
    expect(m.models[0].id).toBe('gpt-5')
  })

  it('asks for a key before asking the AI', () => {
    expect(() => setup().a.start()).toThrow('There is no Anthropic key yet. Add one in Settings → AI advisor.')
  })
})

describe('advisor: asking', () => {
  it('sends the prompt without the key, checks each suggestion and tests the ones that change trading', async () => {
    const { a, asked } = setup(() => ({ text: answer([sg({}), sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: '100' }), sg({ bot: 'ghost' })]), model: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 300 }))
    a.setKey('claude', KEY)
    const st = await ask(a)
    expect(st.error).toBeNull()
    expect(asked[0].key).toBe(KEY)
    expect(asked[0].prompt).not.toContain(KEY)
    expect(asked[0].prompt).toContain('BOTS NOW')
    const [rec] = st.history as AdviceRecord[]
    expect(rec).toMatchObject({ model: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 300, summary: 'Mostly flat.' })
    const [risk, limit, ghost] = rec.suggestions
    expect(risk.status).toBe('open')
    expect(risk.change).toEqual({ who: 'Oversold snap-back (RSI 2)', what: 'Share of the per-trade risk', from: '100%', to: '50%' })
    // Tested on 5 to 2 years ago, the stretch the model was not shown.
    expect(risk.test!.to - risk.test!.from).toBeCloseTo(1095 * 864e5, -6)
    expect(risk.test!.before.trades).toBeGreaterThan(0)
    expect(risk.test!.after.trades).toBe(risk.test!.before.trades)
    expect(Math.abs(risk.test!.after.total)).toBeLessThan(Math.abs(risk.test!.before.total))
    expect(limit).toMatchObject({ status: 'open', test: null, testNote: 'Not tested: this change does not alter how a bot trades on past prices.' })
    expect(ghost).toMatchObject({ status: 'invalid', note: 'There is no bot "ghost".' })
  })

  it('says there is too little to judge with fewer than 20 trades to read, whatever the model says', async () => {
    const { a } = setup()
    a.setKey('claude', KEY)
    const [rec] = (await ask(a)).history as AdviceRecord[]
    expect(rec).toMatchObject({ enoughData: false, evidence: 0 })
  })

  it('leaves out saved backtests from the held-out stretch', async () => {
    const { a, db, asked } = setup()
    const overall = { trades: 9, winRate: 0.5, avgR: 0, expectancy: 1, total: 9, profitFactor: 1.1, maxDrawdown: 3, avgHoldBars: 3, from: null, to: null }
    db.addBacktest({ id: 'old', at: Date.now(), bot: 'rsi2', strategy: 'rsi2', period: '5y', from: Date.now() - 1825 * 864e5, to: Date.now(), params: {}, overall, symbols: 2 })
    db.addBacktest({ id: 'new', at: Date.now(), bot: 'rsi2', strategy: 'rsi2', period: '1y', from: Date.now() - 365 * 864e5, to: Date.now(), params: {}, overall, symbols: 2 })
    a.setKey('claude', KEY)
    await ask(a)
    expect(asked[0].prompt).toContain('period 1y')
    expect(asked[0].prompt).not.toContain('period 5y')
  })

  it('shows intraday bots only the last 10 days of live results and advice, so their test stretch stays unseen', async () => {
    const { a, db, asked } = setup()
    const old = { id: 'old-advice', at: Date.now() - 20 * 864e5, provider: 'claude', model: 'm', summary: 'OLD-SUMMARY', enoughData: false, unknowns: '', dropped: 0, evidence: 0, inputTokens: 1, outputTokens: 1, suggestions: [] }
    db.putAdvice(old.id, old.at, old)
    db.putAdvice('new-advice', Date.now() - 3 * 864e5, { ...old, id: 'new-advice', at: Date.now() - 3 * 864e5, summary: 'NEW-SUMMARY' })
    a.setKey('claude', KEY)
    await ask(a)
    const p = asked[0].prompt
    const line = (id: string) => p.split(/\r?\n/).find((l) => l.startsWith(`- ${id}: `)) ?? ''
    expect(line('orb')).toContain('Last 10 days')
    expect(line('orb')).not.toMatch(/Last (30|90) days/)
    expect(line('rsi2')).toContain('Last 90 days')
    expect(p).toContain('NEW-SUMMARY')
    expect(p).not.toContain('OLD-SUMMARY')
  })

  it('a provider error shows on the tab and in the log without the key', async () => {
    const { a, db } = setup(() => {
      throw Object.assign(new Error('Anthropic refused the key. Check it in Settings → AI advisor.'), { status: 400 })
    })
    a.setKey('claude', KEY)
    const st = await ask(a)
    expect(st.error).toBe('Anthropic refused the key. Check it in Settings → AI advisor.')
    expect(st.running).toBe(false)
    expect(db.listLog().map((l) => l.msg).join(' ')).not.toContain(KEY)
  })

  it('an unexpected error that quotes the key never shows it', async () => {
    const { a, db } = setup(() => {
      throw new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`)
    })
    a.setKey('claude', KEY)
    const st = await ask(a)
    expect(st.error).toMatch(/^The advisor failed/)
    expect(st.error).not.toContain(KEY)
    expect(JSON.stringify(a.status())).not.toContain(KEY)
    expect(db.listLog().map((l) => l.msg).join(' ')).not.toContain(KEY)
  })

  it('the providers never put the key in their messages', async () => {
    const bad = 'sk-ant-SECRET\u0000xyz-0123456789'
    const req: AskRequest = { provider: 'claude', key: bad, model: 'claude-opus-5-5', system: 's', prompt: 'p' }
    const claude = await askClaude(req).catch((e: Error) => e)
    expect(claude).toBeInstanceOf(Error)
    expect((claude as Error).message).not.toContain('SECRET')
    const leaky = (async (_u: unknown, init?: RequestInit) => {
      throw new TypeError(`Headers.append: "${(init?.headers as Record<string, string>).Authorization}" is an invalid header value.`)
    }) as unknown as typeof fetch
    const gh = await askCompat({ ...req, provider: 'openai', key: bad, model: 'gpt-5' }, leaky).catch((e: Error) => e)
    expect((gh as Error).message).toMatch(/^Couldn't reach OpenAI/)
    expect((gh as Error).message).not.toContain('SECRET')
  })

  it('a suggestion with an odd key is set aside, the answer is kept', async () => {
    const { a } = setup(() => ({ text: answer([sg({ kind: 'limit', bot: '', key: 'constructor', value: 'none' })]), model: 'm', inputTokens: 1, outputTokens: 1 }))
    a.setKey('claude', KEY)
    const st = await ask(a)
    expect(st.error).toBeNull()
    expect((st.history as AdviceRecord[])[0].suggestions[0]).toMatchObject({
      status: 'invalid',
      note: '"constructor" is not a limit the advisor may change.',
      change: { who: 'All bots', what: 'constructor', from: 'no cap', to: 'no cap' },
    })
  })

  it('an answer that is not JSON is an error, not advice', async () => {
    const { a } = setup(() => ({ text: 'I think you should buy more.', model: 'm', inputTokens: 1, outputTokens: 1 }))
    a.setKey('claude', KEY)
    const st = await ask(a)
    expect(st.error).toBe('The AI did not answer in the expected format. Ask again.')
    expect(st.history).toEqual([])
  })

  it('a run that takes too long is stopped: no answer is saved later, and no second run starts meanwhile', async () => {
    const db = openDb(':memory:')
    const e = createEngine(db, fakeIb(), { fetchBars: async () => daily(1900) })
    const news = createNews(db, { settings: e.getSettings, watched: () => ({ held: [], scanned: [] }) }, { fetch: (async () => new Response('')) as unknown as typeof fetch, pace: 0 })
    let signal: AbortSignal | undefined
    // A provider that ignores the abort and answers late anyway.
    const slow = async (r: AskRequest): Promise<AskReply> => {
      signal = r.signal
      await new Promise((res) => setTimeout(res, 60))
      return { text: answer([]), model: 'm', inputTokens: 1, outputTokens: 1 }
    }
    const a = createAdvisor(db, e, news, { ask: slow, models: async () => null, timeoutMs: 10 })
    a.setKey('claude', KEY)
    a.start()
    await new Promise((res) => setTimeout(res, 30))
    expect(signal?.aborted).toBe(true)
    expect(() => a.start()).toThrow('The advisor is already working on an answer.')
    await a.job.last
    await new Promise((res) => setTimeout(res, 80))
    const st = a.status()
    expect(st.running).toBe(false)
    expect(st.error).toBe('The advisor took too long. Try again.')
    expect(st.history).toEqual([])
  })

  it('one question at a time', async () => {
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const { a } = setup(async () => (await gate, { text: answer([]), model: 'm', inputTokens: 1, outputTokens: 1 }))
    a.setKey('claude', KEY)
    a.start()
    expect(() => a.start()).toThrow('The advisor is already working on an answer.')
    release()
    await a.job.last
  })

  it('reads JSON wrapped in text or a code fence', () => {
    expect(extractJson('Here it is:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 })
  })
})

describe('advisor: apply and dismiss', () => {
  async function withAnswer(suggestions: object[]) {
    const x = setup(() => ({ text: answer(suggestions), model: 'm', inputTokens: 1, outputTokens: 1 }))
    x.a.setKey('claude', KEY)
    const [rec] = (await ask(x.a)).history as AdviceRecord[]
    return { ...x, rec }
  }

  it('applies a tightening at once, through the normal settings check', async () => {
    const { a, e, rec } = await withAnswer([sg({})])
    const st = await a.apply(rec.id, 0)
    expect(e.getSettings().bots.rsi2.riskMult).toBe(0.5)
    expect((st.history as AdviceRecord[])[0].suggestions[0].status).toBe('applied')
    await expect(a.apply(rec.id, 0)).rejects.toMatchObject({ status: 409, message: 'This suggestion was already applied.' })
  })

  it('asks first before loosening, saying the larger possible loss', async () => {
    const { a, e, rec } = await withAnswer([sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: '300' })])
    await expect(a.apply(rec.id, 0)).rejects.toMatchObject({ status: 409, message: 'This raises the most a trade may lose from $150 to $300. Apply again to confirm.' })
    expect(e.getSettings().limits.riskPerTrade).toBe(150)
    await a.apply(rec.id, 0, true)
    expect(e.getSettings().limits.riskPerTrade).toBe(300)
  })

  it('rebuilds on the settings as they are now, and refuses when the change no longer fits', async () => {
    const { a, e, rec } = await withAnswer([sg({}), sg({ kind: 'limit', bot: '', key: 'maxTotal', value: '5000' })])
    const s = e.getSettings()
    e.saveSettings({ ...s, limits: { ...s.limits, dailyLoss: 222 } })
    await a.apply(rec.id, 1)
    expect(e.getSettings().limits).toMatchObject({ maxTotal: 5000, dailyLoss: 222 })
    const { rsi2: _gone, ...rest } = e.getSettings().bots
    e.saveSettings({ ...e.getSettings(), bots: rest })
    await expect(a.apply(rec.id, 0)).rejects.toMatchObject({ status: 409, message: 'This can\'t be applied now: There is no bot "rsi2".' })
  })

  it('dismisses', async () => {
    const { a, rec } = await withAnswer([sg({})])
    expect((a.dismiss(rec.id, 0).history as AdviceRecord[])[0].suggestions[0].status).toBe('dismissed')
  })
})

describe('advisor: the other AI services', () => {
  const reply = (content: string, status = 200) => new Response(JSON.stringify({ model: 'm', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }), { status })
  const req = (provider: AskRequest['provider'], model: string): AskRequest => ({ provider, model, key: 'k-0123456789abcdef', system: 's', prompt: 'p' })

  it("each asks its own service's chat endpoint with the key as a bearer token, in the answer's schema", async () => {
    const urls: Record<string, string> = {
      openai: 'https://api.openai.com/v1/chat/completions',
      gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      xai: 'https://api.x.ai/v1/chat/completions',
      mistral: 'https://api.mistral.ai/v1/chat/completions',
      deepseek: 'https://api.deepseek.com/chat/completions',
      groq: 'https://api.groq.com/openai/v1/chat/completions',
      openrouter: 'https://openrouter.ai/api/v1/chat/completions',
    }
    for (const [provider, url] of Object.entries(urls)) {
      const seen: { url: string; auth: string; body: { model: string; response_format?: { type: string } } }[] = []
      const f = (async (u: string, init: RequestInit) => {
        seen.push({ url: u, auth: (init.headers as Record<string, string>).Authorization, body: JSON.parse(String(init.body)) })
        return reply('{"summary":"ok"}')
      }) as unknown as typeof fetch
      const r = await askCompat(req(provider as AskRequest['provider'], 'some-model'), f)
      expect(seen[0]).toMatchObject({ url, auth: 'Bearer k-0123456789abcdef', body: { model: 'some-model', response_format: { type: 'json_schema' } } })
      expect(r).toMatchObject({ text: '{"summary":"ok"}', inputTokens: 7, outputTokens: 3 })
    }
  })

  it('a service that refuses the schema is asked again for plain JSON', async () => {
    const bodies: { response_format?: unknown }[] = []
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return bodies.length === 1 ? new Response('{}', { status: 400 }) : reply('{"a":1}')
    }) as unknown as typeof fetch
    expect((await askCompat(req('deepseek', 'deepseek-chat'), f)).text).toBe('{"a":1}')
    expect(bodies[1].response_format).toBeUndefined()
  })

  it('a reply that is not JSON is asked again for plain JSON, then said plainly', async () => {
    const bodies: { response_format?: unknown }[] = []
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return bodies.length === 1 ? new Response('OK ', { status: 200 }) : reply('{"a":1}')
    }) as unknown as typeof fetch
    expect((await askCompat(req('openai', 'gpt-5'), f)).text).toBe('{"a":1}')
    expect(bodies[1].response_format).toBeUndefined()
    const never = (async () => new Response('OK not an answer', { status: 200, headers: { 'Content-Type': 'text/plain' } })) as unknown as typeof fetch
    expect(((await askCompat(req('openai', 'gpt-5'), never).catch((x: Error) => x)) as Error).message).toBe(
      `OpenAI sent back something that isn't an answer (HTTP 200, text/plain: "OK not an answer"). Pick another model in Settings, or ask again.`,
    )
  })

  it("errors name the service and its key, never the key's value", async () => {
    const f = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch
    const e = await askCompat(req('openai', 'gpt-5'), f).catch((x: Error) => x)
    expect((e as Error).message).toBe('OpenAI refused the OpenAI API key. Check it in Settings → AI advisor.')
    const gone = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch
    expect(((await askCompat(req('mistral', 'nope'), gone).catch((x: Error) => x)) as Error).message).toBe("Mistral doesn't know the model nope. Pick another in Settings.")
  })

  it("reads each service's model list: chat models only, without Gemini's models/ prefix", async () => {
    const f = (async (u: string) => {
      expect(u).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models')
      return new Response(JSON.stringify({ data: [{ id: 'models/gemini-2.5-pro' }, { id: 'models/text-embedding-004' }, { id: 'models/gemini-2.5-flash' }] }))
    }) as unknown as typeof fetch
    expect((await listModels('gemini', 'k', f))?.map((m) => m.id)).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash'])
    const oa = (async () => new Response(JSON.stringify({ data: [{ id: 'gpt-5' }, { id: 'whisper-1' }, { id: 'dall-e-3' }, { id: 'tts-1' }, { id: 'omni-moderation-latest' }] }))) as unknown as typeof fetch
    expect((await listModels('openai', 'k', oa))?.map((m) => m.id)).toEqual(['gpt-5'])
  })

  it('each service has a built-in model list until a key is saved, and the advisor asks it', async () => {
    const { a, asked } = setup()
    for (const p of ['openai', 'gemini', 'xai', 'mistral', 'deepseek', 'groq', 'openrouter']) expect((await a.models(p)).models.length).toBeGreaterThan(0)
    expect(() => a.start({ provider: 'xai' })).toThrow('There is no xAI API key yet. Add one in Settings → AI advisor.')
    a.setKey('xai', 'xai-0123456789abcdef')
    a.start({ provider: 'xai' })
    await a.job.last
    expect(asked[0]).toMatchObject({ provider: 'xai', key: 'xai-0123456789abcdef' })
  })
})

describe('advisor: auto-bots', () => {
  const MID = 'a-microbreakout-mid'
  /** New York time on Tuesday 1 December 2026 (EST). */
  const ET = (h: number, m = 0) => Date.parse(`2026-12-01T${String(h + 5).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
  /** A 25-minute climb, a breakout minute on heavy volume, then 40 flat minutes: one micro-breakout buy that neither stops nor reaches its target. */
  const bars: Bar[] = [
    ...Array.from({ length: 25 }, (_, i) => ({ t: ET(10) + i * 60_000, o: 10 + i * 0.01, h: 10.02 + i * 0.01, l: 9.98 + i * 0.01, c: 10 + i * 0.01, v: 100 })),
    { t: ET(10, 25), o: 10.3, h: 10.42, l: 10.25, c: 10.4, v: 250 },
    ...Array.from({ length: 40 }, (_, i) => ({ t: ET(10, 26) + i * 60_000, o: 10.4, h: 10.41, l: 10.39, c: 10.4, v: 20 })),
  ]
  /** Only this one bot has history kept. */
  const kept = (id: string) => (id === MID ? { runs: [{ symbol: 'AAA', day: '2026-12-01', bars }], from: '2026-12-01', to: '2026-12-01', symbols: 1 } : { runs: [], from: '', to: '', symbols: 0 })
  const withAuto = (suggestions: object[], keptRuns: AdvisorAuto['keptRuns'] = kept) => {
    const patches: Record<string, unknown>[] = []
    const x = setup(() => ({ text: answer(suggestions), model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5 }), {
      keptRuns,
      update: (p) => (patches.push(p), updateAuto(x.db, fakeIb(), x.e, p)),
    })
    x.a.setKey('claude', KEY)
    return { ...x, patches }
  }
  const row = (o: Partial<AutoTestRow>): AutoTestRow => ({
    id: 't1', batch: 'b1', at: Date.now() - 864e5, bot: MID, botName: 'Micro breakout, busy $10 to $30', strategy: 'microBreakout', list: 'a-mid', draft: false, params: { range: 15, volMult: 2, rr: 1.5 }, period: 20,
    from: '2026-11-06', to: '2026-12-03', mode: 'own', extra: [], symbols: 31, net: -525.04, gross: -200, fees: 325.04, trades: 181, wins: 74, worstDay: -125, maxDrawdown: 600, buyHold: 0.2, budget: 5000, fallbackDays: 0, missing: 0, counts: true, ...o,
  })

  it('reads each auto-bot’s latest 20-day test of its saved numbers, with its exits and the hold limits compared', async () => {
    const { a, db, asked } = withAuto([])
    const t = (exit: 'hold' | 'stop', net: number) => ({ symbol: 'AAA', day: '2026-12-01', t: 1, tOut: 2, buy: 10, sell: 9.9, shares: 10, net, exit })
    db.addAutoTest(row({ id: 'older', at: Date.now() - 5 * 864e5, net: -1 }), { tradeList: [], days: [] })
    db.addAutoTest(row({}), { tradeList: [t('hold', -4), t('hold', -5), t('stop', -15)], days: [], holds: [{ holdMin: 20, current: true, net: -525.04, trades: 181, wins: 74, exits: { hold: { count: 37, net: -168 } } }] })
    db.addAutoTest(row({ id: 'draft', at: Date.now(), draft: true, net: 999 }), { tradeList: [], days: [] })
    db.addAutoTest(row({ id: 'short', at: Date.now(), period: 5, net: 888 }), { tradeList: [], days: [] })
    const st = await ask(a)
    const p = asked[0].prompt
    expect(p).toContain('AUTO-BOTS NOW')
    expect(p).toContain(`- ${MID}, run `)
    expect(p).toContain('181 trades, 74 won, net -$525.04')
    expect(p).toContain('by exit: hold limit 2 (-$9.00); stop 1 (-$15.00)')
    expect(p).toContain('20 min (in use) -$525.04 (181 trades, 37 sold at the limit)')
    expect(p).not.toContain('$999')
    expect(p).not.toContain('$888')
    expect(p).toContain('- a-vwapreclaim-penny: no 20-day test has been run.')
    // The test's trades count as evidence.
    expect((st.history as AdviceRecord[])[0].evidence).toBe(181)
  })

  it('reads the auto-bots’ own closed trades by exit', async () => {
    const { a, db, asked } = withAuto([])
    const id = '0000aaaa-0000-4000-8000-000000000000'
    db.addTrade({ id, symbol: 'STAK', bot: MID, strategy: 'microBreakout', style: 'intraday', shares: 150, limit: 2.15, stop: 2.1, target: 2.19, orderIds: [1, 2, 3], openedAt: Date.now() - 3600_000, day: '2026-12-08', status: 'closed', exitNote: 'Time stop: held 20 min', closedAt: Date.now() - 2400_000, timeExitSent: true, account: '', mode: 'auto' })
    db.addFill({ execId: 'b', tradeId: id, side: 'BUY', shares: 150, price: 2.14, at: Date.now() - 3600_000, commission: 1 })
    db.addFill({ execId: 's', tradeId: id, side: 'SELL', shares: 150, price: 1.86, at: Date.now() - 2400_000, commission: 1 })
    await ask(a)
    expect(asked[0].prompt).toContain(`- ${MID}: last 7 days 1 closed, 0 won, -$44.00; by exit: Time stop: held 20 min 1 (-$44.00)`)
  })

  it('replays an auto change on the kept 1-minute history, and says the AI has seen those days', async () => {
    const hold = { kind: 'autoLimit', bot: '', key: 'holdMin', value: '5', reason: 'Most time stops lose.', confidence: 'low' }
    const { a } = withAuto([hold, { ...hold, kind: 'autoParam', bot: MID, key: 'volMult', value: '4' }, { ...hold, kind: 'autoEnabled', bot: MID, key: '', value: 'true' }, { ...hold, key: 'perDay', value: '50' }])
    const [limit, param, on, perDay] = ((await ask(a)).history as AdviceRecord[])[0].suggestions
    expect(limit.change).toEqual({ who: 'Auto-bots', what: 'Hold limit, minutes', from: '20', to: '5' })
    expect(limit.test).toMatchObject({ seen: true, symbols: 1, before: { trades: 1 }, after: { trades: 1 } })
    expect(new Date(limit.test!.from).toISOString().slice(0, 10)).toBe('2026-12-01')
    // Sold after 5 minutes instead of 20: the same flat price, so the same small loss to spread and fees.
    expect(limit.test!.before.avgHoldBars).toBeGreaterThan(limit.test!.after.avgHoldBars)
    expect(limit.test!.before.total).toBeLessThan(0)
    // A breakout bar must now have 4 times the usual volume: this one has 2.5.
    expect(param.test).toMatchObject({ seen: true, before: { trades: 1 }, after: { trades: 0 } })
    expect(on).toMatchObject({ status: 'open', test: null, testNote: 'Not tested: this change does not alter how a bot trades on past prices.' })
    expect(perDay.test).toBeNull()
  })

  it('says so when no 1-minute history is kept', async () => {
    const { a } = withAuto([{ kind: 'autoLimit', bot: '', key: 'holdMin', value: '30', reason: 'r', confidence: 'low' }], () => ({ runs: [], from: '', to: '', symbols: 0 }))
    const [s] = ((await ask(a)).history as AdviceRecord[])[0].suggestions
    expect(s).toMatchObject({ status: 'open', test: null, testNote: "Couldn't replay: no 1-minute history is kept for the last 20 days. Run a 20-day test under Auto → Backtest first." })
  })

  /** The same kind of day, but the price reaches the target 35 minutes after the buy: a 20-minute limit sells too early. */
  const late = (day: number): Bar[] => [...bars.slice(0, 60), { ...bars[60], h: 11, c: 10.9 }].map((b) => ({ ...b, t: b.t + day * 864e5 }))
  const manyDays = (make: (day: number) => Bar[]) => (id: string) => {
    const runs = id === MID ? [0, 1, 2, 3].flatMap((d) => ['A', 'B', 'C', 'D', 'E'].map((symbol) => ({ symbol, day: `2026-12-0${d + 1}`, bars: make(d) }))) : []
    return { runs, from: runs[0]?.day ?? '', to: runs[runs.length - 1]?.day ?? '', symbols: 5 }
  }

  it('every answer says whether to change the hold limit, even when the AI suggests nothing', async () => {
    const { a, e, asked, patches } = withAuto([], manyDays(late))
    const [rec] = (await ask(a)).history as AdviceRecord[]
    expect(rec.hold).toMatchObject({ verdict: 'change', current: 20, recommended: 45, bots: 1, onOnly: false, from: '2026-12-01', to: '2026-12-04', newerFrom: '2026-12-03', atLimit: { count: 20, wins: 0 }, suggestion: 0 })
    expect(rec.suggestions[0]).toMatchObject({ kind: 'autoLimit', key: 'holdMin', value: '45', status: 'open', change: { from: '20', to: '45' } })
    expect(asked[0].prompt).toContain('HOLD LIMIT, WORKED OUT BY THE APP (1 auto-bots, all of them')
    expect(asked[0].prompt).toContain('45 minutes did better than 20 in both halves')
    await a.apply(rec.id, 0)
    expect(patches).toEqual([{ limits: { holdMin: 45 } }])
    expect(e.getSettings().auto.limits.holdMin).toBe(45)
  })

  it('keeps the hold limit when no other does better, and the AI can’t contradict it', async () => {
    const flat = (d: number) => bars.map((b) => ({ ...b, t: b.t + d * 864e5 }))
    const { a } = withAuto([{ kind: 'autoLimit', bot: '', key: 'holdMin', value: '60', reason: 'r', confidence: 'low' }], manyDays(flat))
    const [rec] = (await ask(a)).history as AdviceRecord[]
    expect(rec.hold).toMatchObject({ verdict: 'keep', recommended: 20, suggestion: null })
    expect(rec.suggestions).toHaveLength(1)
    expect(rec.suggestions[0]).toMatchObject({ status: 'invalid', note: 'The app works out the hold limit itself: see Hold limit above.' })
  })

  it('replays only the bots switched on, when some are', async () => {
    const { a, e, db } = withAuto([], manyDays(late))
    updateAuto(db, fakeIb(), e, { bots: { 'a-vwapreclaim-mid': { enabled: true } } })
    const [rec] = (await ask(a)).history as AdviceRecord[]
    expect(rec.hold).toMatchObject({ verdict: 'none', onOnly: true, bots: 0, rows: [], suggestion: null })
  })

  it('applies an auto change through the auto settings; switching a bot on asks first', async () => {
    const base = { bot: '', key: 'holdMin', value: '30', reason: 'r', confidence: 'low' }
    const { a, e, patches } = withAuto([{ ...base, kind: 'autoLimit' }, { ...base, kind: 'autoEnabled', bot: MID, key: '', value: 'true' }])
    const [rec] = (await ask(a)).history as AdviceRecord[]
    await a.apply(rec.id, 0)
    expect(patches).toEqual([{ limits: { holdMin: 30 } }])
    expect(e.getSettings().auto.limits.holdMin).toBe(30)
    await expect(a.apply(rec.id, 1)).rejects.toThrow('This switches Micro breakout, busy $10 to $30 on: it buys and sells on its own, with no approval step. Apply again to confirm.')
    expect(e.getSettings().auto.bots[MID].enabled).toBe(false)
    const st = await a.apply(rec.id, 1, true)
    expect(e.getSettings().auto.bots[MID].enabled).toBe(true)
    expect(e.getSettings().auto.on).toBe(false) // the master switch stays the owner's
    expect((st.history as AdviceRecord[])[0].suggestions.map((s) => s.status)).toEqual(['applied', 'applied'])
  })

  it('totals a replay like a backtest', () => {
    const t = (net: number, tOut: number) => ({ symbol: 'A', day: 'd', t: tOut - 120_000, tOut, buy: 1, sell: 1, shares: 1, net, exit: 'hold' as const })
    expect(autoStats([t(10, 3e6), t(-4, 1e6), t(-6, 2e6)])).toMatchObject({ trades: 3, total: 0, profitFactor: 1, maxDrawdown: 10, avgHoldBars: 2 })
    expect(autoStats([])).toMatchObject({ trades: 0, winRate: 0, total: 0, profitFactor: null, maxDrawdown: 0 })
  })
})
