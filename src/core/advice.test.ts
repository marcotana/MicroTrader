import { describe, expect, it } from 'vitest'
import { defaultSettings } from './settings'
import { INSTRUCTIONS, applySuggestion, autoPatch, buildPrompt, describeChange, loosens, parseAdvice, testable, type AdviceContext, type Suggestion } from './advice'

const S = () => {
  const s = defaultSettings()
  s.bots.orb.params = { ...s.bots.orb.params }
  return s
}
const GROUPS = new Set(['mine', 'sp500'])
const sg = (o: Partial<Suggestion>): Suggestion => ({ kind: 'param', bot: 'orb', key: '', value: '', reason: 'because', confidence: 'medium', ...o })
const ok = (r: ReturnType<typeof applySuggestion>) => {
  if (typeof r === 'string') throw new Error(r)
  return r
}

describe('applySuggestion', () => {
  it('changes one of a bot’s numbers within its range, and refuses one outside it or unknown', () => {
    const s = S()
    const key = Object.keys(s.bots.orb.params)[0]
    const next = ok(applySuggestion(s, sg({ key, value: String(s.bots.orb.params[key]) }), GROUPS))
    expect(next.bots.orb.params[key]).toBe(s.bots.orb.params[key])
    expect(applySuggestion(s, sg({ key, value: '999999' }), GROUPS)).toMatch(/^That is outside the range of /)
    expect(applySuggestion(s, sg({ key: 'nope', value: '1' }), GROUPS)).toBe('Opening-range breakout has no number called "nope".')
    expect(applySuggestion(s, sg({ bot: 'ghost', key, value: '1' }), GROUPS)).toBe('There is no bot "ghost".')
    expect(applySuggestion(s, sg({ key, value: 'lots' }), GROUPS)).toBe('"lots" is not a number.')
  })

  it('risk share, style, on/off, groups, exits, caps and limits', () => {
    const s = S()
    expect(ok(applySuggestion(s, sg({ kind: 'risk', value: '0.5' }), GROUPS)).bots.orb.riskMult).toBe(0.5)
    expect(applySuggestion(s, sg({ kind: 'risk', value: '3' }), GROUPS)).toBe('The risk share must be from 0.25 to 1, in steps of 0.05.')
    expect(ok(applySuggestion(s, sg({ kind: 'style', value: 'conservative' }), GROUPS)).bots.orb.profile).toBe('conservative')
    expect(applySuggestion(s, sg({ kind: 'style', value: 'yolo' }), GROUPS)).toBe('"yolo" is not a style.')
    expect(ok(applySuggestion(s, sg({ kind: 'enabled', value: 'false' }), GROUPS)).bots.orb.enabled).toBe(false)
    expect(ok(applySuggestion(s, sg({ kind: 'groups', key: 'groups', value: 'sp500, mine' }), GROUPS)).bots.orb.groups).toEqual(['sp500', 'mine'])
    expect(applySuggestion(s, sg({ kind: 'groups', key: 'groups', value: 'sp500,nasdaq' }), GROUPS)).toBe('There is no group "nasdaq".')
    expect(ok(applySuggestion(s, sg({ kind: 'groups', key: 'exclude', value: 'soun' }), GROUPS)).bots.orb.exclude).toEqual(['SOUN'])
    expect(ok(applySuggestion(s, sg({ kind: 'exit', key: 'trailing', value: 'true' }), GROUPS)).bots.orb.trailing).toBe(true)
    expect(applySuggestion(s, sg({ bot: 'rsi2', kind: 'exit', key: 'exitOnReversal', value: 'true' }), GROUPS)).toMatch(/has no "sell when the setup fails" exit/)
    expect(ok(applySuggestion(s, sg({ kind: 'botCap', key: 'perDay', value: '500' }), GROUPS)).bots.orb.caps.perDay).toBe(500)
    expect(ok(applySuggestion(s, sg({ kind: 'botCap', key: 'perDay', value: 'none' }), GROUPS)).bots.orb.caps.perDay).toBeNull()
    expect(ok(applySuggestion(s, sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: '100' }), GROUPS)).limits.riskPerTrade).toBe(100)
    expect(ok(applySuggestion(s, sg({ kind: 'limit', bot: '', key: 'newPerWeek', value: '2000' }), GROUPS)).limits.newPerWeek).toBe(2000)
    expect(applySuggestion(s, sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: 'none' }), GROUPS)).toBe('The most a trade may lose can’t be removed.')
    expect(applySuggestion(s, sg({ kind: 'limit', bot: '', key: 'port', value: '7496' }), GROUPS)).toBe('"port" is not a limit the advisor may change.')
  })
})

describe('loosens', () => {
  const s = S()
  const check = (x: Suggestion) => loosens(s, ok(applySuggestion(s, x, GROUPS)), x)
  it('says what a looser limit allows', () => {
    expect(check(sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: '300' }))).toBe('This raises the most a trade may lose from $150 to $300.')
    expect(check(sg({ kind: 'limit', bot: '', key: 'riskPerTrade', value: '100' }))).toBeNull()
    expect(check(sg({ kind: 'limit', bot: '', key: 'dailyLoss', value: '600' }))).toBe('This lets a day lose up to $600 before trading stops, instead of $300.')
  })
  it('a cap removed or raised, a bigger risk share, a bot turned on, a style away from Aggressive', () => {
    const capped = S()
    capped.bots.orb.caps = { ...capped.bots.orb.caps, budget: 1000 }
    capped.bots.orb.riskMult = 0.5
    capped.bots.orb.profile = 'aggressive'
    capped.bots.momentum.enabled = false
    const c = (x: Suggestion) => loosens(capped, ok(applySuggestion(capped, x, GROUPS)), x)
    expect(c(sg({ kind: 'botCap', key: 'budget', value: 'none' }))).toBe('This removes Opening-range breakout’s budget of $1,000.')
    expect(c(sg({ kind: 'botCap', key: 'budget', value: '2000' }))).toBe('This raises Opening-range breakout’s budget from $1,000 to $2,000.')
    expect(c(sg({ kind: 'risk', value: '1' }))).toBe('This raises Opening-range breakout’s share of the per-trade risk from 50% to 100%: one trade could lose up to $150 instead of $75.')
    expect(c(sg({ kind: 'enabled', bot: 'momentum', value: 'true' }))).toMatch(/^This turns .+ on: it will start making proposals/)
    expect(c(sg({ kind: 'style', value: 'balanced' }))).toBe('Opening-range breakout would keep trading when the outlook is Cautious, instead of pausing.')
    expect(c(sg({ kind: 'botCap', key: 'budget', value: '500' }))).toBeNull()
  })
  it('stocks let back in or added, more groups, and a protective exit turned off', () => {
    const w = S()
    w.bots.orb.groups = ['mine']
    w.bots.orb.extra = ['AAPL']
    w.bots.orb.exclude = ['TSLA', 'GME']
    w.bots.orb.trailing = true
    const c = (x: Suggestion) => loosens(w, ok(applySuggestion(w, x, GROUPS)), x)
    expect(c(sg({ kind: 'groups', key: 'exclude', value: 'none' }))).toBe('This lets Opening-range breakout trade GME, TSLA again; you had excluded them. Excluded now: GME, TSLA.')
    expect(c(sg({ kind: 'groups', key: 'exclude', value: 'TSLA, GME, AMC' }))).toBeNull()
    expect(c(sg({ kind: 'groups', key: 'extra', value: 'AAPL, MSFT' }))).toBe('This adds MSFT to what Opening-range breakout watches. Also watched now: AAPL.')
    expect(c(sg({ kind: 'groups', key: 'extra', value: 'none' }))).toBeNull()
    expect(c(sg({ kind: 'groups', key: 'groups', value: 'mine, sp500' }))).toBe('This adds the group sp500 to what Opening-range breakout watches. Groups now: mine.')
    expect(c(sg({ kind: 'exit', key: 'trailing', value: 'false' }))).toBe('This turns off Opening-range breakout’s trailing stop.')
    expect(c(sg({ kind: 'exit', key: 'exitOnReversal', value: 'true' }))).toBeNull()
  })
})

describe('model output with odd keys', () => {
  it('a key that is only an inherited name is refused, not a crash', () => {
    const s = S()
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(applySuggestion(s, sg({ kind: 'limit', bot: '', key, value: 'none' }), GROUPS)).toBe(`"${key}" is not a limit the advisor may change.`)
      expect(applySuggestion(s, sg({ kind: 'limit', bot: '', key, value: '5' }), GROUPS)).toBe(`"${key}" is not a limit the advisor may change.`)
      expect(applySuggestion(s, sg({ kind: 'botCap', key, value: '5' }), GROUPS)).toBe(`"${key}" is not a bot cap.`)
      expect(applySuggestion(s, sg({ kind: 'param', bot: key, key: 'x', value: '5' }), GROUPS)).toBe(`There is no bot "${key}".`)
    }
  })
})

describe('parseAdvice', () => {
  it('keeps well-formed suggestions, at most 8, and counts the rest as dropped', () => {
    const good = { kind: 'risk', bot: 'orb', key: '', value: '0.5', reason: 'r', confidence: 'low' }
    const r = parseAdvice({ summary: ' S ', enoughData: false, unknowns: 'U', suggestions: [good, { ...good, kind: 'teleport' }, { nope: 1 }, ...Array(8).fill(good)] })
    expect(r.summary).toBe('S')
    expect(r.enoughData).toBe(false)
    expect(r.suggestions).toHaveLength(8)
    expect(r.dropped).toBe(3)
  })
  it('throws on something that is not an answer', () => {
    expect(() => parseAdvice('hello')).toThrow('The AI did not answer in the expected format.')
  })
})

describe('describeChange and testable', () => {
  it('names the bot, the setting and both values', () => {
    const s = S()
    expect(describeChange(s, sg({ kind: 'risk', value: '0.5' }))).toEqual({ who: 'Opening-range breakout', what: 'Share of the per-trade risk', from: '100%', to: '50%' })
    expect(describeChange(s, sg({ kind: 'limit', bot: '', key: 'newPerDay', value: '800' }))).toEqual({ who: 'All bots', what: 'New money per day', from: 'no cap', to: '$800' })
  })
  it('only changes that alter how a bot trades are backtested', () => {
    expect(['param', 'risk', 'groups', 'exit', 'style', 'enabled', 'botCap', 'limit'].map((k) => testable(sg({ kind: k as Suggestion['kind'] })))).toEqual([true, true, true, true, false, false, false, false])
  })
})

describe('buildPrompt', () => {
  it('says what it is given, and leaves no bot out', () => {
    const s = S()
    const ctx: AdviceContext = {
      now: Date.parse('2026-12-01T15:00:00Z'),
      paper: true,
      settings: s,
      groups: [{ id: 'mine', name: 'My watchlist', kind: 'custom', size: 7 }],
      results: {},
      proposals: {},
      backtests: [],
      outlook: { level: 'neutral', score: -1, history: [] },
      headlines: [],
      earlier: [],
    }
    const p = buildPrompt(ctx)
    for (const b of Object.values(s.bots)) expect(p).toContain(b.name)
    expect(p).toContain('PAPER')
    expect(p).toContain('No backtests from the recent stretch')
    expect(p).toContain('This is the first time you are asked.')
  })
})

describe('auto-bots in the advice', () => {
  const PENNY = 'a-vwapreclaim-penny'

  it('changes an auto limit, an auto-bot’s number or its switch, within range only', () => {
    const s = S()
    expect(ok(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '30' }), GROUPS)).auto.limits.holdMin).toBe(30)
    expect(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '90' }), GROUPS)).toBe('That is outside the allowed range for the hold limit (1 to 60).')
    expect(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '12.5' }), GROUPS)).toMatch(/outside the allowed range/)
    expect(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'live', value: '1' }), GROUPS)).toBe('"live" is not an auto limit the advisor may change.')
    expect(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'constructor', value: '1' }), GROUPS)).toMatch(/not an auto limit/)
    expect(ok(applySuggestion(s, sg({ kind: 'autoParam', bot: PENNY, key: 'rr', value: '2' }), GROUPS)).auto.bots[PENNY].params.rr).toBe(2)
    expect(applySuggestion(s, sg({ kind: 'autoParam', bot: PENNY, key: 'rr', value: '9' }), GROUPS)).toBe('That is outside the range of target, × risk (0.5 to 5).')
    expect(applySuggestion(s, sg({ kind: 'autoParam', bot: PENNY, key: 'nope', value: '2' }), GROUPS)).toMatch(/has no number called "nope"/)
    expect(applySuggestion(s, sg({ kind: 'autoParam', bot: 'orb', key: 'rr', value: '2' }), GROUPS)).toBe('There is no auto-bot "orb".')
    expect(ok(applySuggestion(s, sg({ kind: 'autoEnabled', bot: PENNY, value: 'true' }), GROUPS)).auto.bots[PENNY].enabled).toBe(true)
    // Nothing else moves: the live switch and the master switch are not the advisor's.
    const next = ok(applySuggestion(s, sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '30' }), GROUPS))
    expect({ ...next.auto, limits: 0 }).toEqual({ ...s.auto, limits: 0 })
    expect(s.auto.limits.holdMin).toBe(20)
  })

  it('gives the change as the auto settings take it', () => {
    expect(autoPatch(sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '30' }))).toEqual({ limits: { holdMin: 30 } })
    expect(autoPatch(sg({ kind: 'autoParam', bot: PENNY, key: 'rr', value: ' 2 ' }))).toEqual({ bots: { [PENNY]: { params: { rr: 2 } } } })
    expect(autoPatch(sg({ kind: 'autoEnabled', bot: PENNY, value: 'False' }))).toEqual({ bots: { [PENNY]: { enabled: false } } })
    expect(autoPatch(sg({ kind: 'limit', key: 'dailyLoss', value: '5' }))).toBeNull()
  })

  it('says what a looser auto setting allows', () => {
    const s = S()
    const go = (o: Partial<Suggestion>) => loosens(s, ok(applySuggestion(s, sg(o), GROUPS)), sg(o))
    expect(go({ kind: 'autoLimit', key: 'riskPerTrade', value: '30' })).toBe('This raises the most an auto trade may lose from $15 to $30.')
    expect(go({ kind: 'autoLimit', key: 'maxOpen', value: '5' })).toBe('This raises the most open auto positions from 3 to 5.')
    expect(go({ kind: 'autoLimit', key: 'pauseMin', value: '5' })).toBe('This lowers the pause after a losing auto trade from 15 to 5 minutes.')
    expect(go({ kind: 'autoLimit', key: 'minNet', value: '0.5' })).toBe('This lowers the smallest profit an auto trade must aim for from $1 to $0.5.')
    expect(go({ kind: 'autoLimit', key: 'riskPerTrade', value: '10' })).toBeNull()
    expect(go({ kind: 'autoLimit', key: 'holdMin', value: '45' })).toBeNull()
    expect(go({ kind: 'autoEnabled', bot: PENNY, value: 'true' })).toBe('This switches VWAP reclaim, busy $1 to $5 on: it buys and sells on its own, with no approval step.')
    expect(go({ kind: 'autoEnabled', bot: PENNY, value: 'false' })).toBeNull()
  })

  it('names the change, and says which ones a replay can check', () => {
    const s = S()
    expect(describeChange(s, sg({ kind: 'autoLimit', bot: '', key: 'holdMin', value: '30' }))).toEqual({ who: 'Auto-bots', what: 'Hold limit, minutes', from: '20', to: '30' })
    expect(describeChange(s, sg({ kind: 'autoLimit', bot: '', key: 'dailyLoss', value: '50' }))).toEqual({ who: 'Auto-bots', what: 'Auto daily loss stop', from: '$100', to: '$50' })
    expect(describeChange(s, sg({ kind: 'autoParam', bot: PENNY, key: 'rr', value: '2' }))).toEqual({ who: 'VWAP reclaim, busy $1 to $5', what: 'Target, × risk', from: '1.5', to: '2' })
    expect(describeChange(s, sg({ kind: 'autoEnabled', bot: PENNY, value: 'true' }))).toEqual({ who: 'VWAP reclaim, busy $1 to $5', what: 'On or off', from: 'off', to: 'on' })
    const t = (o: Partial<Suggestion>) => testable(sg(o))
    expect([t({ kind: 'autoParam' }), t({ kind: 'autoEnabled' }), t({ kind: 'autoLimit', key: 'holdMin' }), t({ kind: 'autoLimit', key: 'minNet' }), t({ kind: 'autoLimit', key: 'perDay' }), t({ kind: 'autoLimit', key: 'dailyLoss' })]).toEqual([true, false, true, true, false, false])
  })

  it('the prompt carries the auto-bots: their numbers, limits, results and tests with the hold limits compared', () => {
    const s = S()
    const ctx: AdviceContext = {
      now: Date.parse('2026-12-08T15:00:00Z'), paper: true, settings: s, groups: [], proposals: {}, backtests: [], outlook: { level: 'neutral', score: 0, history: [] }, headlines: [], earlier: [],
      results: { [PENNY]: { periods: [{ days: 30, r: { trades: 2, wins: 0, pnl: -46.69, reasons: { 'Time stop: held 20 min': { n: 2, pnl: -46.69 } } } }], open: 0 } },
      auto: {
        tests: [{
          at: Date.parse('2026-12-04T15:00:00Z'), bot: PENNY, from: '2026-11-06', to: '2026-12-03', symbols: 40, net: -3314.09, fees: 700, trades: 326, wins: 61, worstDay: -313, maxDrawdown: 3400, params: { lookback: 10, volMult: 1.5, rr: 1.5 },
          exits: { stop: { count: 74, net: -1663 }, hold: { count: 224, net: -1925 } },
          holds: [{ holdMin: 20, current: true, net: -3314.09, trades: 326, wins: 61, exits: { hold: { count: 224, net: -1925 } } }, { holdMin: 60, current: false, net: -2977, trades: 285, wins: 61, exits: { hold: { count: 124, net: -896 } } }],
        }],
      },
    }
    const p = buildPrompt(ctx)
    for (const b of Object.values(s.auto.bots)) expect(p).toContain(b.name)
    expect(p).toContain('AUTO LIMITS')
    expect(p).toContain('holdMin 20 (1 to 60)')
    expect(p).toContain('rr "Target, × risk" 0.5 to 5 step 0.1')
    expect(p).toContain(`- ${PENNY}: last 30 days 2 closed, 0 won, -$46.69; by exit: Time stop: held 20 min 2 (-$46.69)`)
    expect(p).toContain('326 trades, 61 won, net -$3314.09')
    expect(p).toContain('hold limit 224 (-$1925.00)')
    expect(p).toContain('60 min -$2977.00 (285 trades, 124 sold at the limit)')
    expect(p).toContain('20 min (in use)')
    expect(p).toContain('no 20-day test')
    // Without the auto part (an older caller) the prompt is still whole.
    expect(buildPrompt({ ...ctx, auto: undefined })).toContain('Please advise.')
  })

  it('the instructions name the auto kinds', () => {
    for (const k of ['autoParam', 'autoEnabled', 'autoLimit']) expect(INSTRUCTIONS).toContain(`kind "${k}"`)
  })
})
