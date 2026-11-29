import { describe, expect, it } from 'vitest'
import type { Group } from '../src/core/groups.ts'
import type { Bar } from '../src/core/types.ts'
import { openDb } from './db.ts'
import { createEngine } from './engine.ts'
import { createNews } from './news.ts'
import type { Ib } from './ib.ts'
import { askClaude, askGithub, createAdvisor, extractJson, type AdviceRecord, type AskReply, type AskRequest } from './advisor.ts'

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

function setup(reply: (r: AskRequest) => Promise<AskReply> | AskReply = () => ({ text: answer([]), model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5 })) {
  const db = openDb(':memory:')
  db.putGroup(custom('c-x', ['AAA', 'BBB']))
  const e = createEngine(db, fakeIb(), { fetchBars: async () => daily(1900) })
  const s = e.getSettings()
  e.saveSettings({ ...s, bots: { ...s.bots, rsi2: { ...s.bots.rsi2, groups: ['c-x'] } } })
  const news = createNews(db, { settings: e.getSettings, watched: () => ({ held: [], scanned: [] }) }, { fetch: (async () => new Response('')) as unknown as typeof fetch, pace: 0 })
  const asked: AskRequest[] = []
  const a = createAdvisor(db, e, news, { ask: async (r) => (asked.push(r), reply(r)), models: async () => null })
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
    expect(a.setKey('claude', KEY).keys).toEqual({ claude: true, github: false })
    expect(JSON.stringify(a.status())).not.toContain(KEY)
    expect(db.listLog().map((l) => l.msg).join(' ')).not.toContain(KEY)
    expect(a.setKey('claude', '').keys.claude).toBe(false)
    expect(() => a.setKey('claude', 'short')).toThrow('That does not look like a key.')
    expect(() => a.setKey('claude', 'sk-ant-SECRET\u0000xyz-0123456789')).toThrow('That does not look like a key.')
    expect(() => a.setKey('claude', 'sk-ant-café-0123456789')).toThrow('That does not look like a key.')
    expect(() => a.setKey('openai', KEY)).toThrow('Unknown provider')
  })

  it('uses the built-in model list when the provider list cannot be read', async () => {
    const { a } = setup()
    const m = await a.models('github')
    expect(m.live).toBe(false)
    expect(m.models[0].id).toBe('openai/gpt-4.1')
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
    const gh = await askGithub({ ...req, provider: 'github', key: bad, model: 'openai/gpt-4.1' }, leaky).catch((e: Error) => e)
    expect((gh as Error).message).toMatch(/^Couldn't reach GitHub Models/)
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
