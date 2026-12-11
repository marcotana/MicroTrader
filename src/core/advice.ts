import { PROFILES, PROFILE_LABEL, strategyById } from './strategies'
import { cleanSettings, NO_CAPS, type BotCaps, type Settings } from './settings'
import { cleanSymbols } from './groups'
import { OUTLOOK_LABEL, type Outlook } from './news'
import type { BtStats } from './backtest'
import type { Limits, Profile } from './types'
import { AUTO_LIMIT_RANGES, AUTO_STRATEGY_INFO, autoStrategyInfo, type AutoLimits } from './auto'
import type { AutoTestExit, HoldRow } from './autoBacktest'
import { holdWords, type HoldAdvice } from './holdAdvice'

/**
 * The AI advisor's side that needs no network: the answer format, what each suggestion changes, whether a change
 * loosens risk, and the text sent to the model. Applying a suggestion always goes through cleanSettings, like a manual
 * save, so an answer can't set anything a person couldn't.
 */

export const SUGGESTION_KINDS = ['param', 'risk', 'style', 'enabled', 'groups', 'exit', 'botCap', 'limit', 'autoParam', 'autoEnabled', 'autoLimit'] as const
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number]
export interface Suggestion {
  kind: SuggestionKind
  /** Bot id (an auto-bot's for autoParam and autoEnabled); '' for a limit or an auto limit */
  bot: string
  /** Which number, list, exit, cap or limit; '' when the kind has only one */
  key: string
  /** The new value as text: a number, true/false, a style, a comma-separated list, or "none" to remove a cap */
  value: string
  reason: string
  confidence: 'low' | 'medium' | 'high'
}
export interface AdviceAnswer {
  summary: string
  enoughData: boolean
  unknowns: string
  suggestions: Suggestion[]
  /** Suggestions left out because they weren't in the expected shape */
  dropped: number
}
export const MAX_SUGGESTIONS = 8

/** JSON schema for the answer (Claude structured outputs; the others' json_schema). */
export const ADVICE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'enoughData', 'unknowns', 'suggestions'],
  properties: {
    summary: { type: 'string', description: 'Two to four sentences on where things stand, in plain words.' },
    enoughData: { type: 'boolean', description: 'false when there are too few trades or tests to judge.' },
    unknowns: { type: 'string', description: 'What cannot be told yet, and what would tell it.' },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'bot', 'key', 'value', 'reason', 'confidence'],
        properties: {
          kind: { type: 'string', enum: [...SUGGESTION_KINDS] },
          bot: { type: 'string' },
          key: { type: 'string' },
          value: { type: 'string' },
          reason: { type: 'string' },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
        },
      },
    },
  },
} as const

const LIMIT_LABEL: Record<keyof Limits, string> = {
  maxPosition: 'Largest position',
  maxTotal: 'Most in the market at once',
  dailyLoss: 'Daily loss limit',
  riskPerTrade: 'Most a trade may lose',
  maxTradesPerDay: 'Most new trades a day',
  proposalTtlMin: 'Proposals expire after, minutes',
  maxDriftPct: 'Price may have moved since the proposal, %',
  newPerDay: 'New money per day',
  newPerWeek: 'New money per week',
  newPerMonth: 'New money per month',
}
/** The auto limits: the label, then how it reads inside a sentence. */
const AUTO_LIMIT_LABEL: Record<keyof AutoLimits, [string, string]> = {
  maxTotal: ['Most in auto positions at once', 'the most in auto positions at once'],
  maxPosition: ['Largest auto position', 'the largest auto position'],
  riskPerTrade: ['Most an auto trade may lose', 'the most an auto trade may lose'],
  dailyLoss: ['Auto daily loss stop', 'the auto daily loss stop'],
  perHour: ['Auto trades per hour', 'the auto trades allowed per hour'],
  perDay: ['Auto trades per day', 'the auto trades allowed per day'],
  maxOpen: ['Most open auto positions', 'the most open auto positions'],
  pauseMin: ['Pause after a losing auto trade, minutes', 'the pause after a losing auto trade'],
  minNet: ['Smallest profit an auto trade must aim for', 'the smallest profit an auto trade must aim for'],
  holdMin: ['Hold limit, minutes', 'the hold limit'],
}
const AUTO_MONEY = new Set<string>(['maxTotal', 'maxPosition', 'riskPerTrade', 'dailyLoss', 'minNet'])
/** Auto limits that change what a replay of past days does; the rest (counts, the daily stop, the pause) are not replayed. */
const AUTO_REPLAYED = new Set<string>(['holdMin', 'minNet', 'riskPerTrade', 'maxPosition', 'maxTotal'])
const isAutoKind = (k: SuggestionKind) => k === 'autoParam' || k === 'autoEnabled' || k === 'autoLimit'
const autoLimitKey = (k: string): keyof AutoLimits | null => (Object.hasOwn(AUTO_LIMIT_LABEL, k) ? (k as keyof AutoLimits) : null)

/**
 * An auto suggestion as PUT /api/auto takes it (auto settings change only there), or null for any other kind. Call it
 * only for a suggestion applySuggestion accepted.
 */
export function autoPatch(sg: Suggestion): Record<string, unknown> | null {
  const v = sg.value.trim()
  if (sg.kind === 'autoLimit') return { limits: { [sg.key]: Number(v) } }
  if (sg.kind === 'autoParam') return { bots: { [sg.bot]: { params: { [sg.key]: Number(v) } } } }
  if (sg.kind === 'autoEnabled') return { bots: { [sg.bot]: { enabled: v.toLowerCase() === 'true' } } }
  return null
}

const NULLABLE_LIMITS: (keyof Limits)[] = ['newPerDay', 'newPerWeek', 'newPerMonth']
const CAP_LABEL: Record<keyof BotCaps, string> = {
  budget: 'budget',
  perDay: 'new money per day',
  perWeek: 'new money per week',
  perMonth: 'new money per month',
  maxOpen: 'most open trades',
  maxTradesDay: 'most trades a day',
}
const MONEY_LIMITS = new Set<string>(['maxPosition', 'maxTotal', 'dailyLoss', 'riskPerTrade', 'newPerDay', 'newPerWeek', 'newPerMonth'])
const MONEY_CAPS = new Set<string>(['budget', 'perDay', 'perWeek', 'perMonth'])
const LIST_KEYS = ['groups', 'extra', 'exclude'] as const

const usd = (v: number) => `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
const pct = (v: number) => `${Math.round(v * 100)}%`
const num = (v: string): number | null => (/^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null)
const near = (a: number | null, b: number | null) => (a == null || b == null ? a === b : Math.abs(a - b) < 1e-9)

/** The settings with one suggestion applied, or why it can't be. */
export function applySuggestion(s: Settings, sg: Suggestion, knownGroups: ReadonlySet<string>): Settings | string {
  const next: Settings = structuredClone(s)
  const v = sg.value.trim()
  if (sg.kind === 'limit') {
    const key = sg.key as keyof Limits
    if (!Object.hasOwn(LIMIT_LABEL, key)) return `"${sg.key}" is not a limit the advisor may change.`
    if (v.toLowerCase() === 'none') {
      if (!NULLABLE_LIMITS.includes(key)) return `The ${LIMIT_LABEL[key].toLowerCase()} can’t be removed.`
      ;(next.limits as unknown as Record<string, number | null>)[key] = null
    } else {
      const n = num(v)
      if (n == null) return `"${v}" is not a number.`
      ;(next.limits as unknown as Record<string, number | null>)[key] = n
    }
    const clean = cleanSettings(next, knownGroups)
    if (!near(clean.limits[key], next.limits[key])) return `That is outside the allowed range for ${LIMIT_LABEL[key].toLowerCase()}.`
    return clean
  }
  if (isAutoKind(sg.kind)) {
    if (sg.kind === 'autoLimit') {
      const key = autoLimitKey(sg.key)
      if (!key) return `"${sg.key}" is not an auto limit the advisor may change.`
      const n = num(v)
      if (n == null) return `"${v}" is not a number.`
      next.auto.limits[key] = n
      const clean = cleanSettings(next, knownGroups)
      const [lo, hi] = AUTO_LIMIT_RANGES[key]
      return near(clean.auto.limits[key], n) ? clean : `That is outside the allowed range for ${AUTO_LIMIT_LABEL[key][1]} (${lo} to ${hi}).`
    }
    const ab = Object.hasOwn(next.auto.bots, sg.bot) ? next.auto.bots[sg.bot] : undefined
    if (!ab) return `There is no auto-bot "${sg.bot}".`
    if (sg.kind === 'autoEnabled') {
      if (!/^(true|false)$/i.test(v)) return `"${v}" is not true or false.`
      ab.enabled = v.toLowerCase() === 'true'
      return cleanSettings(next, knownGroups)
    }
    const q = autoStrategyInfo(ab.strategy)?.params.find((x) => x.key === sg.key)
    if (!q) return `${ab.name} has no number called "${sg.key}".`
    const n = num(v)
    if (n == null) return `"${v}" is not a number.`
    ab.params = { ...ab.params, [q.key]: n }
    const clean = cleanSettings(next, knownGroups)
    return near(clean.auto.bots[sg.bot].params[q.key], n) ? clean : `That is outside the range of ${q.label.toLowerCase()} (${q.min} to ${q.max}).`
  }
  const bs = Object.hasOwn(next.bots, sg.bot) ? next.bots[sg.bot] : undefined
  if (!bs) return `There is no bot "${sg.bot}".`
  const strat = strategyById(bs.strategy)
  if (!strat) return `There is no bot "${sg.bot}".`
  const check = (pick: (c: Settings) => unknown, want: unknown, why: string): Settings | string => {
    const clean = cleanSettings(next, knownGroups)
    const got = pick(clean)
    const same = typeof want === 'number' || want === null ? near(got as number | null, want as number | null) : JSON.stringify(got) === JSON.stringify(want)
    return same ? clean : why
  }
  switch (sg.kind) {
    case 'param': {
      const q = strat.params.find((x) => x.key === sg.key)
      if (!q) return `${bs.name} has no number called "${sg.key}".`
      const n = num(v)
      if (n == null) return `"${v}" is not a number.`
      bs.params = { ...bs.params, [q.key]: n }
      return check((c) => c.bots[sg.bot].params[q.key], n, `That is outside the range of ${q.label.toLowerCase()} (${q.min} to ${q.max}).`)
    }
    case 'risk': {
      const n = num(v)
      if (n == null) return `"${v}" is not a number.`
      bs.riskMult = n
      return check((c) => c.bots[sg.bot].riskMult, n, 'The risk share must be from 0.25 to 1, in steps of 0.05.')
    }
    case 'style':
      if (!PROFILES.includes(v.toLowerCase() as Profile)) return `"${v}" is not a style.`
      bs.profile = v.toLowerCase() as Profile
      return cleanSettings(next, knownGroups)
    case 'enabled':
      if (!/^(true|false)$/i.test(v)) return `"${v}" is not true or false.`
      bs.enabled = v.toLowerCase() === 'true'
      return cleanSettings(next, knownGroups)
    case 'groups': {
      const key = sg.key as (typeof LIST_KEYS)[number]
      if (!LIST_KEYS.includes(key)) return `"${sg.key}" is not groups, extra or exclude.`
      const items = v.toLowerCase() === 'none' || !v ? [] : v.split(',').map((x) => x.trim()).filter(Boolean)
      if (key === 'groups') {
        const unknown = items.find((g) => !knownGroups.has(g))
        if (unknown) return `There is no group "${unknown}".`
        bs.groups = [...new Set(items)]
        return check((c) => c.bots[sg.bot].groups, bs.groups, 'Those groups can’t be used.')
      }
      const syms = cleanSymbols(items, 100)
      if (syms.length !== new Set(items.map((x) => x.toUpperCase())).size) return `Some of "${v}" are not stock symbols.`
      bs[key] = syms
      return cleanSettings(next, knownGroups)
    }
    case 'exit': {
      if (sg.key !== 'trailing' && sg.key !== 'exitOnReversal') return `"${sg.key}" is not trailing or exitOnReversal.`
      if (!/^(true|false)$/i.test(v)) return `"${v}" is not true or false.`
      const on = v.toLowerCase() === 'true'
      if (sg.key === 'exitOnReversal' && on && !strat.reversalAt) return `${bs.name} has no "sell when the setup fails" exit.`
      bs[sg.key] = on
      return cleanSettings(next, knownGroups)
    }
    case 'botCap': {
      const key = sg.key as keyof BotCaps
      if (!Object.hasOwn(NO_CAPS, key)) return `"${sg.key}" is not a bot cap.`
      const n = v.toLowerCase() === 'none' ? null : num(v)
      if (n == null && v.toLowerCase() !== 'none') return `"${v}" is not a number.`
      bs.caps = { ...bs.caps, [key]: n }
      return check((c) => c.bots[sg.bot].caps[key], n, `That is outside the allowed range for ${CAP_LABEL[key]}.`)
    }
  }
  return 'Unknown kind of change.'
}

/** What a change loosens, in words with the larger possible loss, or null when it doesn't loosen risk. */
export function loosens(before: Settings, after: Settings, sg: Suggestion): string | null {
  if (sg.kind === 'limit') {
    const key = sg.key as keyof Limits
    const a = before.limits[key]
    const b = after.limits[key]
    const money = MONEY_LIMITS.has(key)
    const f = (x: number) => (money ? usd(x) : String(x))
    if (NULLABLE_LIMITS.includes(key)) {
      const per = key === 'newPerDay' ? 'day' : key === 'newPerWeek' ? 'week' : 'month'
      if (a != null && b == null) return `This removes the cap on new money per ${per} (${usd(a)}).`
      if (a != null && b != null && b > a) return `This raises the new money all bots may put in per ${per} from ${usd(a)} to ${usd(b)}.`
      return null
    }
    if (a == null || b == null || b <= a) return null
    switch (key) {
      case 'riskPerTrade':
        return `This raises the most a trade may lose from ${f(a)} to ${f(b)}.`
      case 'maxPosition':
        return `This raises the largest position from ${f(a)} to ${f(b)}; a stock that gaps through its stop could lose more than the per-trade limit.`
      case 'maxTotal':
        return `This raises the most all trades may have in the market at once from ${f(a)} to ${f(b)}.`
      case 'dailyLoss':
        return `This lets a day lose up to ${f(b)} before trading stops, instead of ${f(a)}.`
      case 'maxTradesPerDay':
        return `This allows ${b} new trades a day instead of ${a}.`
      case 'proposalTtlMin':
        return `Proposals could be approved up to ${b} minutes old instead of ${a}.`
      case 'maxDriftPct':
        return `This allows approving when the price has moved up to ${b}% from the proposal, instead of ${a}%.`
    }
    return null
  }
  if (sg.kind === 'autoLimit') {
    const key = autoLimitKey(sg.key)
    if (!key) return null
    const a = before.auto.limits[key]
    const b = after.auto.limits[key]
    const f = (x: number) => (AUTO_MONEY.has(key) ? usd(x) : String(x))
    // A shorter pause and a smaller profit to aim for let more trades through; the hold limit is not a risk limit.
    if (key === 'pauseMin') return b < a ? `This lowers ${AUTO_LIMIT_LABEL[key][1]} from ${a} to ${b} minutes.` : null
    if (key === 'minNet') return b < a ? `This lowers ${AUTO_LIMIT_LABEL[key][1]} from ${f(a)} to ${f(b)}.` : null
    if (key === 'holdMin') return null
    return b > a ? `This raises ${AUTO_LIMIT_LABEL[key][1]} from ${f(a)} to ${f(b)}.` : null
  }
  if (sg.kind === 'autoEnabled') {
    const was = Object.hasOwn(before.auto.bots, sg.bot) ? before.auto.bots[sg.bot] : undefined
    const now = Object.hasOwn(after.auto.bots, sg.bot) ? after.auto.bots[sg.bot] : undefined
    return was && now && now.enabled && !was.enabled ? `This switches ${was.name} on: it buys and sells on its own, with no approval step.` : null
  }
  if (sg.kind === 'autoParam') return null
  if (!Object.hasOwn(before.bots, sg.bot) || !Object.hasOwn(after.bots, sg.bot)) return null
  const was = before.bots[sg.bot]
  const now = after.bots[sg.bot]
  if (sg.kind === 'risk' && now.riskMult > was.riskMult) {
    const r = before.limits.riskPerTrade
    return `This raises ${was.name}’s share of the per-trade risk from ${pct(was.riskMult)} to ${pct(now.riskMult)}: one trade could lose up to ${usd(r * now.riskMult)} instead of ${usd(r * was.riskMult)}.`
  }
  if (sg.kind === 'enabled' && now.enabled && !was.enabled) return `This turns ${was.name} on: it will start making proposals (each still needs your approval).`
  if (sg.kind === 'style' && was.profile === 'aggressive' && now.profile !== 'aggressive') return `${was.name} would keep trading when the outlook is Cautious, instead of pausing.`
  if (sg.kind === 'groups') {
    // Each list is replaced whole, so the message names what the bot has now: a stale answer can't hide a change.
    const list = (x: string[]) => (x.length ? [...x].sort().join(', ') : 'none')
    if (sg.key === 'exclude') {
      const back = was.exclude.filter((x) => !now.exclude.includes(x))
      if (back.length) return `This lets ${was.name} trade ${list(back)} again; you had excluded them. Excluded now: ${list(was.exclude)}.`
    }
    if (sg.key === 'extra') {
      const added = now.extra.filter((x) => !was.extra.includes(x))
      if (added.length) return `This adds ${list(added)} to what ${was.name} watches. Also watched now: ${list(was.extra)}.`
    }
    if (sg.key === 'groups') {
      const added = now.groups.filter((x) => !was.groups.includes(x))
      if (added.length) return `This adds the group${added.length === 1 ? '' : 's'} ${list(added)} to what ${was.name} watches. Groups now: ${list(was.groups)}.`
    }
    return null
  }
  if (sg.kind === 'exit' && (sg.key === 'trailing' || sg.key === 'exitOnReversal') && was[sg.key] && !now[sg.key])
    return `This turns off ${was.name}’s ${sg.key === 'trailing' ? 'trailing stop' : '“sell when the setup fails” exit'}.`
  if (sg.kind === 'botCap') {
    const key = sg.key as keyof BotCaps
    const a = was.caps[key]
    const b = now.caps[key]
    const f = (x: number) => (MONEY_CAPS.has(key) ? usd(x) : String(x))
    if (a != null && b == null) return `This removes ${was.name}’s ${CAP_LABEL[key]} of ${f(a)}.`
    if (a != null && b != null && b > a) return `This raises ${was.name}’s ${CAP_LABEL[key]} from ${f(a)} to ${f(b)}.`
  }
  return null
}

/** Whether the change alters how a bot trades on past prices, so it can be backtested. */
export const testable = (sg: Pick<Suggestion, 'kind' | 'key'>) =>
  sg.kind === 'param' || sg.kind === 'risk' || sg.kind === 'groups' || sg.kind === 'exit' || sg.kind === 'autoParam' || (sg.kind === 'autoLimit' && AUTO_REPLAYED.has(sg.key))
/** Whether the change is to the auto-bots: applied through the auto settings and replayed on 1-minute history. */
export const forAuto = (sg: Pick<Suggestion, 'kind'>) => isAutoKind(sg.kind)

/** Who a change is for, what it changes, and from what to what, for the page. */
export function describeChange(s: Settings, sg: Suggestion): { who: string; what: string; from: string; to: string } {
  const v = sg.value.trim()
  if (sg.kind === 'limit') {
    const key = sg.key as keyof Limits
    const known = Object.hasOwn(LIMIT_LABEL, key)
    const cur = known ? s.limits[key] : null
    const f = (x: number | null | string) => (x == null || x === 'none' ? 'no cap' : MONEY_LIMITS.has(key) ? usd(Number(x)) : String(x))
    return { who: 'All bots', what: known ? LIMIT_LABEL[key] : sg.key, from: f(cur ?? null), to: f(v.toLowerCase() === 'none' ? null : v) }
  }
  if (sg.kind === 'autoLimit') {
    const key = autoLimitKey(sg.key)
    const f = (x: number | string) => (key && AUTO_MONEY.has(key) && num(String(x)) != null ? usd(Number(x)) : String(x))
    return { who: 'Auto-bots', what: key ? AUTO_LIMIT_LABEL[key][0] : sg.key, from: key ? f(s.auto.limits[key]) : '–', to: f(v) }
  }
  if (sg.kind === 'autoParam' || sg.kind === 'autoEnabled') {
    const ab = Object.hasOwn(s.auto.bots, sg.bot) ? s.auto.bots[sg.bot] : undefined
    const on = (x: boolean) => (x ? 'on' : 'off')
    if (sg.kind === 'autoEnabled') return { who: ab?.name ?? sg.bot, what: 'On or off', from: on(!!ab?.enabled), to: on(v.toLowerCase() === 'true') }
    const q = ab ? autoStrategyInfo(ab.strategy)?.params.find((x) => x.key === sg.key) : undefined
    return { who: ab?.name ?? sg.bot, what: q?.label ?? sg.key, from: String(ab?.params[sg.key] ?? '–'), to: v }
  }
  const bs = Object.hasOwn(s.bots, sg.bot) ? s.bots[sg.bot] : undefined
  const who = bs?.name ?? sg.bot
  const strat = bs ? strategyById(bs.strategy) : undefined
  const tf = (x: boolean) => (x ? 'on' : 'off')
  switch (sg.kind) {
    case 'param': {
      const q = strat?.params.find((x) => x.key === sg.key)
      return { who, what: q?.label ?? sg.key, from: String(bs?.params[sg.key] ?? '–'), to: v }
    }
    case 'risk':
      return { who, what: 'Share of the per-trade risk', from: pct(bs?.riskMult ?? 1), to: num(v) != null ? pct(Number(v)) : v }
    case 'style':
      return { who, what: 'Style', from: bs ? PROFILE_LABEL[bs.profile] : '–', to: PROFILE_LABEL[v.toLowerCase() as Profile] ?? v }
    case 'enabled':
      return { who, what: 'On or off', from: tf(!!bs?.enabled), to: tf(v.toLowerCase() === 'true') }
    case 'groups': {
      const key = sg.key as (typeof LIST_KEYS)[number]
      const label = key === 'groups' ? 'Groups watched' : key === 'extra' ? 'Extra symbols' : 'Excluded symbols'
      const cur = bs?.[key] ?? []
      return { who, what: label, from: cur.length ? cur.join(', ') : 'none', to: v || 'none' }
    }
    case 'exit':
      return { who, what: sg.key === 'trailing' ? 'Trailing stop' : 'Sell when the setup fails', from: tf(!!bs?.[sg.key as 'trailing' | 'exitOnReversal']), to: tf(v.toLowerCase() === 'true') }
    case 'botCap': {
      const key = sg.key as keyof BotCaps
      const cur = bs?.caps[key] ?? null
      const f = (x: number | null) => (x == null ? 'no cap' : MONEY_CAPS.has(key) ? usd(x) : String(x))
      return { who, what: `Cap: ${CAP_LABEL[key] ?? sg.key}`, from: f(cur), to: f(v.toLowerCase() === 'none' ? null : num(v)) }
    }
  }
  return { who, what: sg.key, from: '–', to: v }
}

/** The model's answer made safe: well-formed suggestions only, at most 8; throws when it isn't an answer at all. */
export function parseAdvice(raw: unknown): AdviceAnswer {
  const r = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!r || typeof r.summary !== 'string' || !Array.isArray(r.suggestions)) throw new Error('The AI did not answer in the expected format.')
  const out: Suggestion[] = []
  let dropped = 0
  for (const x of r.suggestions) {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>
    const ok =
      SUGGESTION_KINDS.includes(o.kind as SuggestionKind) &&
      ['bot', 'key', 'value', 'reason'].every((k) => typeof o[k] === 'string') &&
      ['low', 'medium', 'high'].includes(o.confidence as string)
    if (!ok || out.length >= MAX_SUGGESTIONS) {
      dropped++
      continue
    }
    out.push({ kind: o.kind as SuggestionKind, bot: String(o.bot).trim(), key: String(o.key).trim(), value: String(o.value).slice(0, 400), reason: String(o.reason).slice(0, 2000), confidence: o.confidence as Suggestion['confidence'] })
  }
  return { summary: r.summary.trim().slice(0, 4000), enoughData: r.enoughData !== false, unknowns: typeof r.unknowns === 'string' ? r.unknowns.trim().slice(0, 3000) : '', suggestions: out, dropped }
}

// ---- What the model reads

export interface LiveResult {
  trades: number
  wins: number
  pnl: number
  /** By exit note: how many and their P&L */
  reasons: Record<string, { n: number; pnl: number }>
}
/** An auto-bot's latest 20-day test of its saved numbers on its own list, as the model reads it. */
export interface AutoTestSummary {
  at: number
  bot: string
  from: string
  to: string
  symbols: number
  net: number
  fees: number
  trades: number
  wins: number
  worstDay: number
  maxDrawdown: number
  params: Record<string, number>
  exits: Partial<Record<AutoTestExit, { count: number; net: number }>>
  /** The same days at other hold limits; null on a test saved before they were compared */
  holds: HoldRow[] | null
}
export interface AdviceContext {
  now: number
  /** null when TWS was never connected */
  paper: boolean | null
  settings: Settings
  groups: { id: string; name: string; kind: string; size: number }[]
  /** Closed trades by bot over the stretches it may see (intraday bots: 7 and 10 days; swing: 7, 30, 90), and how many are open */
  results: Record<string, { periods: { days: number; r: LiveResult }[]; open: number }>
  /** Proposals by bot and status, over the same longest stretch */
  proposals: Record<string, { days: number; byStatus: Record<string, number> }>
  /** Backtests from the recent stretch only */
  backtests: { at: number; bot: string; period: string; params: Record<string, number>; overall: BtStats; symbols: number }[]
  outlook: { level: Outlook; score: number; history: { at: number; level: Outlook; by: string }[] }
  /** The last day's scored headlines */
  headlines: { at: number; symbol: string | null; title: string; score: number }[]
  earlier: { at: number; summary: string; suggestions: { text: string; status: string; since?: { trades: number; pnl: number } }[] }[]
  /** The auto-bots' tests; their live results are in `results` under their own ids */
  auto?: { tests: AutoTestSummary[]; hold?: HoldAdvice }
}

export const INSTRUCTIONS = `You are advising the owner of a small, self-hosted stock trading app connected to Interactive Brokers. The owner is
not a professional trader. Their bots propose trades; nothing is bought until the owner approves each proposal. A
separate set of auto-bots trades on its own, inside its own limits (described under AUTO-BOTS). Your
advice is shown inside the app. You only suggest: the owner applies each change with a button, and the app checks it
like a change made by hand.

How the app trades:
- Long only, US stocks. Every entry is a bracket: a limit buy, a stop below and a target above. A trade is sized so that
  hitting the stop loses at most "most a trade may lose" times the bot's risk share, and costs at most the largest
  position.
- Intraday bots read 5-minute bars during market hours and are closed by 3:55 pm ET. Swing bots read daily bars near
  the close and hold for days, until the stop, the target or their own exit.
- Each bot is an instance of a strategy with its own numbers (each with a range), a style label, a risk share (0.25 to
  1), the groups of stocks it watches plus extra and excluded symbols, optional caps, a trailing stop option and, for
  intraday strategies that have one, "sell when the setup fails".
- Hard limits apply to all bots; loss rules stop new trades when a loss is reached. An outlook dial set from the news
  (Bullish, Neutral, Cautious, Risk-off) halves sizes and pauses Aggressive bots under Cautious, and stops new proposals
  under Risk-off.
- Backtests replay a bot over past bars with slippage and commissions; they are an approximation.

How the auto-bots trade:
- They are separate from the bots above, with their own limits, and need no approval. They read 1-minute bars of the
  day's busiest stocks in two price bands (and the owner's own list), from 9:35 am to 3:45 pm ET, long only, each entry
  a bracket sized by the auto limits. An entry is skipped unless the target clears fees and spread by "minNet".
- A position ends at its stop, at its target, at the hold limit (sold at market after holdMin minutes), or at 3:55 pm.
- A test replays a bot's saved numbers on its own list over the last 20 trading days, with fees and half the spread
  limit taken off. Each test also shows the same days replayed at other hold limits: when a longer limit only moves
  trades from "hold limit" to "stop", the hold limit is not the problem, and you should say so.
- The app works out the hold limit itself (HOLD LIMIT, WORKED OUT BY THE APP) and shows the owner its answer, with a
  button when it recommends a change. Do not suggest holdMin yourself when it says to change or to keep. Say in the
  summary, in one sentence, what its answer means for the bots, and still suggest switching off bots that lose at
  every limit.
- Unlike the bots above, there is no unseen stretch for the auto-bots: a suggested change is replayed on the same 20
  days you are shown, and the owner is told that. Be more careful for it: a number tuned to those 20 days proves
  nothing. When every bot loses at every setting, say that plainly instead of suggesting a tweak, and consider
  suggesting the losing bots be switched off.

How to judge the evidence:
- You are shown only the newest stretch of history (the last 10 days for intraday bots, live results and earlier advice
  included; the last 2 years for swing
  bots). The app will test each of your suggestions on the stretch before that, which you have not seen, and show the
  owner the result next to the bot as it is. Do not tune numbers to the exact results you see: suggest changes you
  expect to hold up on other data.
- A handful of trades is noise. Say so, set enoughData to false when there are fewer than about 20 trades and tests
  together for what you would change, and prefer fewer, safer suggestions.
- Losing less by trading less is not an edge. Making a bot more careful is fine to suggest; loosening risk needs strong
  evidence, and you must say what larger loss it allows.
- When earlier advice is included, check what happened since: correct yourself where the data has moved.

How to answer: JSON in the given schema. summary: two to four sentences on where things stand. unknowns: what you
cannot tell yet and what would tell it. suggestions: at most 8 concrete changes, most useful first, none if nothing is
supported. Each suggestion is one change:
- kind "param": bot = the bot's id, key = the number's key, value = the new number.
- kind "risk": bot, key = "", value = the risk share (0.25 to 1, steps of 0.05).
- kind "style": bot, key = "", value = aggressive, balanced, conservative or income.
- kind "enabled": bot, key = "", value = true or false.
- kind "groups": bot, key = groups, extra or exclude, value = the whole new list, comma-separated (group ids for groups,
  stock symbols for extra and exclude), or none.
- kind "exit": bot, key = trailing or exitOnReversal, value = true or false.
- kind "botCap": bot, key = budget, perDay, perWeek, perMonth, maxOpen or maxTradesDay, value = a number or none.
- kind "limit": bot = "", key = maxPosition, maxTotal, dailyLoss, riskPerTrade, maxTradesPerDay, proposalTtlMin,
  maxDriftPct, newPerDay, newPerWeek or newPerMonth, value = a number (or none for the newPer caps).
- kind "autoParam": bot = the auto-bot's id, key = the number's key, value = the new number.
- kind "autoEnabled": bot = the auto-bot's id, key = "", value = true or false.
- kind "autoLimit": bot = "", key = maxTotal, maxPosition, riskPerTrade, dailyLoss, perHour, perDay, maxOpen, pauseMin,
  minNet or holdMin, value = a number inside the range shown. Auto limits apply to every auto-bot.
reason: the evidence in one to three sentences, with the numbers. confidence: low, medium or high. Use plain words, no
markdown. This is not a promise of profit; do not suggest trading real money unless the evidence clearly supports it.`

const day = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')
const money = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`
const res = (r: LiveResult | undefined) =>
  !r || !r.trades
    ? 'no closed trades'
    : `${r.trades} closed, ${r.wins} won, ${money(r.pnl)}; by exit: ${Object.entries(r.reasons)
        .map(([k, x]) => `${k} ${x.n} (${money(x.pnl)})`)
        .join('; ')}`

export function buildPrompt(c: AdviceContext): string {
  const s = c.settings
  const out: string[] = []
  const add = (...l: string[]) => out.push(...l)
  add(`NOW: ${day(c.now)} UTC. Account: ${c.paper == null ? 'not connected yet' : c.paper ? 'PAPER (pretend money)' : 'LIVE (real money)'}.`, '')

  const used = [...new Set(Object.values(s.bots).map((b) => b.strategy))].map((id) => strategyById(id)).filter((x) => !!x)
  add('STRATEGIES THE BOTS USE')
  for (const st of used) {
    add(`- ${st.id} "${st.name}" (${st.style}, ${st.timeframe} bars${st.reversalAt ? ', has sell-when-the-setup-fails' : ''}): ${st.summary}`)
    for (const rule of st.rules) add(`    rule: ${rule}`)
    add(`    numbers: ${st.params.map((q) => `${q.key} "${q.label}" ${q.min} to ${q.max} step ${q.step}`).join('; ')}`)
  }
  add('')

  add('BOTS NOW (id: settings)')
  for (const [id, b] of Object.entries(s.bots)) {
    const caps = Object.entries(b.caps).filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`).join(', ')
    add(
      `- ${id} "${b.name}" strategy ${b.strategy}, ${b.enabled ? 'ON' : 'off'}, style ${b.profile}, risk share ${b.riskMult}, trailing stop ${b.trailing ? 'on' : 'off'}, sell when the setup fails ${b.exitOnReversal ? 'on' : 'off'}`,
      `    numbers: ${Object.entries(b.params).map(([k, v]) => `${k}=${v}`).join(', ')}`,
      `    watches groups [${b.groups.join(', ')}], extra [${b.extra.join(', ')}], excluded [${b.exclude.join(', ')}]; caps: ${caps || 'none'}`,
    )
  }
  add('')
  add('GROUPS (id, name, kind, stocks)')
  for (const g of c.groups) add(`- ${g.id} "${g.name}" ${g.kind}, ${g.size} stocks`)
  add('')

  const l = s.limits
  add(
    'LIMITS',
    `maxPosition $${l.maxPosition}, maxTotal $${l.maxTotal}, dailyLoss $${l.dailyLoss}, riskPerTrade $${l.riskPerTrade}, maxTradesPerDay ${l.maxTradesPerDay}, proposalTtlMin ${l.proposalTtlMin}, maxDriftPct ${l.maxDriftPct}, newPerDay ${l.newPerDay ?? 'none'}, newPerWeek ${l.newPerWeek ?? 'none'}, newPerMonth ${l.newPerMonth ?? 'none'}; avoid wash sales ${s.avoidWashSales ? 'on' : 'off'}`,
    `Loss rules: ${s.lossRules.length ? s.lossRules.map((r) => `${r.on ? '' : '(off) '}${r.scope}${r.target ? ' ' + r.target : ''} ${r.window} max $${r.maxLoss}${r.sell ? ', also sells' : ''}`).join('; ') : 'none'}`,
    '',
  )

  add('LIVE RESULTS (closed app trades in this account)')
  for (const id of Object.keys(s.bots)) {
    const r = c.results[id]
    const parts = (r?.periods ?? []).map((x, i) => `${i ? 'Last' : 'last'} ${x.days} days ${res(x.r)}`)
    add(`- ${id}: ${parts.length ? parts.join('. ') : 'no results'}. Open now: ${r?.open ?? 0}.`)
    const p = c.proposals[id]
    if (p) add(`    proposals in ${p.days} days: ${Object.entries(p.byStatus).map(([k, n]) => `${k} ${n}`).join(', ')}`)
  }
  add('')

  add('BACKTESTS FROM THE RECENT STRETCH (newest first)')
  if (!c.backtests.length) add('No backtests from the recent stretch have been run.')
  for (const t of c.backtests.slice(0, 80)) {
    const o = t.overall
    add(
      `- ${day(t.at)} ${t.bot}, period ${t.period}, ${t.symbols} stocks: ${o.trades} trades, win rate ${Math.round(o.winRate * 100)}%, total ${money(o.total)}, per trade ${money(o.expectancy)}, profit factor ${o.profitFactor == null ? 'n/a' : o.profitFactor.toFixed(2)}, deepest fall $${o.maxDrawdown.toFixed(2)}; numbers ${Object.entries(t.params).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    )
  }
  add('')

  const a = s.auto
  const EXIT_NAME: Record<AutoTestExit, string> = { target: 'target', stop: 'stop', hold: 'hold limit', close: '3:55 pm', end: 'data ended' }
  add(`AUTO-BOTS (${a.on ? 'switched ON' : 'switched off'} as a whole; ${a.live ? 'may trade live' : 'paper only'})`)
  for (const st of AUTO_STRATEGY_INFO) add(`- strategy ${st.id} "${st.name}": ${st.summary}`, `    numbers: ${st.params.map((q) => `${q.key} "${q.label}" ${q.min} to ${q.max} step ${q.step}`).join('; ')}`)
  add('AUTO-BOTS NOW (id: settings)')
  for (const [id, b] of Object.entries(a.bots))
    add(`- ${id} "${b.name}" strategy ${b.strategy}, list ${b.list}, ${b.enabled ? 'ON' : 'off'}, size share ${b.sizeMult}; numbers: ${Object.entries(b.params).map(([k, v]) => `${k}=${v}`).join(', ')}`)
  add(`AUTO LIMITS (value, then its range): ${(Object.keys(AUTO_LIMIT_LABEL) as (keyof AutoLimits)[]).map((k) => `${k} ${a.limits[k]} (${AUTO_LIMIT_RANGES[k][0]} to ${AUTO_LIMIT_RANGES[k][1]})`).join(', ')}; fee plan ${a.fees.plan}`)
  add('AUTO-BOT LIVE RESULTS (closed trades in this account)')
  for (const id of Object.keys(a.bots)) {
    const r = c.results[id]
    const parts = (r?.periods ?? []).map((x) => `last ${x.days} days ${res(x.r)}`)
    add(`- ${id}: ${parts.length ? parts.join('. ') : 'no results'}. Open now: ${r?.open ?? 0}.`)
  }
  add('AUTO-BOT TESTS (each bot\'s latest 20-day test of its saved numbers on its own list)')
  for (const id of Object.keys(a.bots)) {
    const t = c.auto?.tests.find((x) => x.bot === id)
    if (!t) {
      add(`- ${id}: no 20-day test has been run.`)
      continue
    }
    add(
      `- ${id}, run ${day(t.at)}, ${t.from} to ${t.to}, ${t.symbols} stocks: ${t.trades} trades, ${t.wins} won, net ${money(t.net)} after $${t.fees.toFixed(2)} fees, worst day ${money(t.worstDay)}, deepest fall $${t.maxDrawdown.toFixed(2)}; numbers ${Object.entries(t.params).map(([k, v]) => `${k}=${v}`).join(', ')}`,
      `    by exit: ${Object.entries(t.exits).map(([k, x]) => `${EXIT_NAME[k as AutoTestExit] ?? k} ${x.count} (${money(x.net)})`).join('; ') || 'no trades'}`,
    )
    if (t.holds)
      add(`    the same days at other hold limits: ${t.holds.map((h) => `${h.holdMin} min${h.current ? ' (in use)' : ''} ${money(h.net)} (${h.trades} trades, ${h.exits.hold?.count ?? 0} sold at the limit)`).join('; ')}`)
    else add('    (run before hold limits were compared)')
  }
  const h = c.auto?.hold
  if (h) {
    add(`HOLD LIMIT, WORKED OUT BY THE APP (${h.bots} auto-bots${h.onOnly ? ', the ones switched on' : ', all of them'}, replayed together)`, holdWords(h))
    for (const r of h.rows) add(`- ${r.holdMin} min${r.holdMin === h.current ? ' (in use)' : ''}: ${r.trades} trades, net ${money(r.net)}; older half of the days ${money(r.older)}, newer half ${money(r.newer)}`)
  }
  add('')

  add(`OUTLOOK: ${OUTLOOK_LABEL[c.outlook.level]} (market news score ${c.outlook.score}). Recent changes: ${c.outlook.history.length ? c.outlook.history.slice(0, 10).map((h) => `${day(h.at)} ${OUTLOOK_LABEL[h.level]} by ${h.by}`).join('; ') : 'none'}.`)
  add('HEADLINES WITH A SCORE, LAST DAY')
  if (!c.headlines.length) add('None.')
  for (const h of c.headlines.slice(0, 40)) add(`- ${day(h.at)} ${h.symbol ?? 'market'} ${h.score > 0 ? '+' : ''}${h.score}: ${h.title}`)
  add('')

  add('YOUR EARLIER ADVICE (newest first)')
  if (!c.earlier.length) add('This is the first time you are asked.')
  for (const e of c.earlier) {
    add(`--- ${day(e.at)} ---`, e.summary)
    for (const x of e.suggestions) add(`- ${x.text}: ${x.status}${x.since ? `; that bot since: ${x.since.trades} closed trades, ${money(x.since.pnl)}` : ''}`)
  }
  add('', 'Please advise.')
  return out.join('\n')
}
