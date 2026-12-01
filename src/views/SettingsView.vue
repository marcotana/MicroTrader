<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, type AppState } from '../api'
import { MAX_RULES, type LossRule } from '../core/settings'
import { MAX_NEWS_RULES, type NewsSettings } from '../core/news'
import AdvisorSettings from '../components/AdvisorSettings.vue'
import SubTabs from '../components/SubTabs.vue'
import type { Limits } from '../core/types'

const props = defineProps<{ act: (path: string, body?: unknown) => Promise<void>; sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const SUBS = [
  { id: 'limits', label: 'Limits and caps' },
  { id: 'rules', label: 'Loss rules' },
  { id: 'news', label: 'News rules' },
  { id: 'scanning', label: 'Scanning' },
  { id: 'connection', label: 'Connection and live' },
  { id: 'advisor', label: 'AI advisor' },
]
const panel = (id: string) => ({ id: `panel-${id}`, role: 'tabpanel', 'aria-labelledby': `tab-${id}` })
const s = computed(() => app.state!)
const limits = ref<Limits>({ ...s.value.settings.limits })
const port = ref(s.value.settings.port)
const clientId = ref(s.value.settings.clientId)
const buffer = ref(s.value.settings.entryBufferPct)
const scanLimits = ref({ ...s.value.settings.scanLimits })
const rules = ref<LossRule[]>(s.value.settings.lossRules.map((r) => ({ ...r })))
const avoidWash = ref(s.value.settings.avoidWashSales)
// A plain copy: structuredClone can't copy the reactive state
const copyNews = (n: NewsSettings): NewsSettings => JSON.parse(JSON.stringify(n))
const news = ref<NewsSettings>(copyNews(s.value.settings.news))
const movers = ref(s.value.settings.news.movers.join(', '))
const cautiousPct = ref(Math.round(s.value.settings.news.cautiousScale * 100))
function addNewsRule() {
  news.value.rules.push({ id: `r-${crypto.randomUUID().slice(0, 8)}`, words: '', weight: -1, market: false })
}
const msg = ref<string | null>(null)
const err = ref<string | null>(null)
/** Set when the server says a rule is already reached and would sell now: its message, until confirmed or cancelled. */
const confirmMsg = ref<string | null>(null)
const saving = ref(false)
const BOT_LIST = computed(() => Object.entries(s.value.settings.bots).map(([id, b]) => ({ id, name: b.name })))
const WINDOW_WORD = { day: 'day', week: 'week', month: 'month' } as const

const caps: { key: 'newPerDay' | 'newPerWeek' | 'newPerMonth'; label: string }[] = [
  { key: 'newPerDay', label: 'New money a day, $' },
  { key: 'newPerWeek', label: 'New money a week, $' },
  { key: 'newPerMonth', label: 'New money a month, $' },
]
function addRule() {
  rules.value.push({ id: crypto.randomUUID(), on: true, scope: 'all', target: '', window: 'day', maxLoss: 100, sell: false, count: 'window' })
}
function setScope(r: LossRule, scope: LossRule['scope']) {
  r.scope = scope
  r.target = scope === 'bot' ? (BOT_LIST.value[0]?.id ?? '') : ''
}
/** A rule the server would drop (no stock, no bot) is refused here, so nothing disappears on save. */
function ruleProblem(): string | null {
  const i = rules.value.findIndex((r) => (r.scope === 'symbol' && !/^[A-Za-z][A-Za-z0-9.]{0,9}$/.test(r.target.trim())) || (r.scope === 'bot' && !r.target))
  const n = news.value.rules.findIndex((r) => !r.words.replace(/\|/g, '').trim())
  if (n >= 0) return `News rule ${n + 1}: enter a word or phrase, or delete the rule.`
  if (i < 0) return null
  return rules.value[i].scope === 'symbol' ? `Loss rule ${i + 1}: enter the stock's symbol.` : `Loss rule ${i + 1}: pick a bot.`
}
/** Empty number boxes mean "no cap". */
const orNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)

const fields: { key: keyof Limits; label: string; hint: string }[] = [
  { key: 'maxPosition', label: 'Largest position, $', hint: 'Shares × price for one trade' },
  { key: 'maxTotal', label: 'All positions and entries, $', hint: 'Across every bot' },
  { key: 'riskPerTrade', label: 'Risk per trade, $', hint: 'Lost if the stop is hit (before slippage)' },
  { key: 'dailyLoss', label: 'Daily loss stop, $', hint: 'No new orders once the day is down this much' },
  { key: 'maxTradesPerDay', label: 'Trades per day', hint: '' },
  { key: 'proposalTtlMin', label: 'Proposal expires after, minutes', hint: 'Intraday bots; swing proposals stay open until 3:58 pm ET' },
  { key: 'maxDriftPct', label: 'Price may move from the entry, %', hint: 'Before approval is refused as stale' },
]

async function save(confirmSell = false) {
  err.value = msg.value = null
  const problem = ruleProblem()
  if (problem) {
    err.value = problem
    return
  }
  saving.value = true
  try {
    const l = { ...limits.value, newPerDay: orNull(limits.value.newPerDay), newPerWeek: orNull(limits.value.newPerWeek), newPerMonth: orNull(limits.value.newPerMonth) }
    const lossRules = rules.value.map((r) => ({ ...r, target: r.scope === 'symbol' ? r.target.trim().toUpperCase() : r.target }))
    const r = await call<Pick<AppState, 'settings'>>('PUT', '/settings', {
      settings: { ...s.value.settings, limits: l, port: port.value, clientId: clientId.value, entryBufferPct: buffer.value, scanLimits: scanLimits.value, lossRules,
        avoidWashSales: avoidWash.value,
        news: { ...news.value, cautiousScale: cautiousPct.value / 100, movers: movers.value.split(/[\s,]+/).filter(Boolean) },
      },
      confirmSell,
    })
    app.state = { ...s.value, ...r }
    limits.value = { ...r.settings.limits }
    scanLimits.value = { ...r.settings.scanLimits }
    rules.value = r.settings.lossRules.map((x) => ({ ...x }))
    avoidWash.value = r.settings.avoidWashSales
    news.value = copyNews(r.settings.news)
    movers.value = r.settings.news.movers.join(', ')
    cautiousPct.value = Math.round(r.settings.news.cautiousScale * 100)
    confirmMsg.value = null
    msg.value = confirmSell ? 'Saved. The rule is selling its trades now.' : 'Saved.'
  } catch (e) {
    if ((e as { status?: number }).status === 409 && !confirmSell) confirmMsg.value = (e as Error).message
    else err.value = (e as Error).message
  } finally {
    saving.value = false
  }
}
const phrase = ref('')
const unlock = () => props.act('/live-lock', { unlock: true, confirm: phrase.value }).then(() => (phrase.value = ''))
const lock = () => props.act('/live-lock', { unlock: false })
</script>

<template>
  <div class="stack">
    <SubTabs :tabs="SUBS" :model-value="props.sub" label="Settings sections" @update:model-value="emit('sub', $event)" />
    <div v-show="props.sub === 'limits'" v-bind="panel('limits')" class="panel grid">
    <section class="card stack">
      <h2>Hard limits</h2>
      <p class="small muted">Checked on the server before every order; a proposal that breaks one is refused with the reason.</p>
      <div class="fields">
        <label v-for="f in fields" :key="f.key" class="field">
          <span class="small"><strong>{{ f.label }}</strong></span>
          <input v-model.number="limits[f.key]" type="number" min="0" />
          <span v-if="f.hint" class="small muted">{{ f.hint }}</span>
        </label>
        <label class="field">
          <span class="small"><strong>Entry limit above the price, %</strong></span>
          <input v-model.number="buffer" type="number" min="0" max="2" step="0.05" />
          <span class="small muted">Room for the buy to fill in a fast market</span>
        </label>
      </div>
    </section>
    <section class="card stack">
      <h2>Spending caps, all bots</h2>
      <p class="small muted">New money all bots together may put in over a calendar day, week (from Monday) or month, Eastern time. Money from a sale doesn’t refill it. Leave a box empty for no cap. Each bot can have its own caps on the Bots tab.</p>
      <div class="fields">
        <label v-for="c in caps" :key="c.key" class="field">
          <span class="small"><strong>{{ c.label }}</strong></span>
          <input v-model.number="limits[c.key]" type="number" min="0" step="100" placeholder="No cap" />
        </label>
      </div>
      <label class="check">
        <input v-model="avoidWash" type="checkbox" />
        <span>
          <strong class="small">Avoid wash sales</strong><br />
          <span class="small muted">After an app trade closes at a loss, no bot buys that stock for 31 days, and other stocks take its place in daily, most-traded and shortlisted lists. Only this account’s app trades are seen: buys by hand or in another account (an IRA) still count for the IRS. Not tax advice.</span>
        </span>
      </label>
    </section>
    </div>
    <section v-show="props.sub === 'rules'" v-bind="panel('rules')" class="card stack">
      <div class="head">
        <h2>Loss rules</h2>
        <button class="btn btn--sm" :disabled="rules.length >= MAX_RULES" @click="addRule">Add a rule</button>
      </div>
      <p class="small muted">Stop new trades for a bot, a stock or every bot once it has lost a set amount today, this week or this month. Trades it stops resume when the window ends.</p>
      <p v-if="!rules.length" class="small">No loss rules yet. The daily loss stop above still applies to every bot.</p>
      <div v-for="(r, i) in rules" :key="r.id" class="rule stack">
        <div class="rule-top">
          <label class="check small"><input v-model="r.on" type="checkbox" /> <strong>Rule {{ i + 1 }}</strong>{{ r.on ? '' : ' (off)' }}</label>
          <button class="btn btn--sm" @click="rules.splice(i, 1)">Delete</button>
        </div>
        <div class="fields">
          <label class="field">
            <span class="small"><strong>Applies to</strong></span>
            <select :value="r.scope" @change="setScope(r, ($event.target as HTMLSelectElement).value as LossRule['scope'])">
              <option value="all">All bots</option>
              <option value="bot">One bot</option>
              <option value="symbol">One stock</option>
            </select>
          </label>
          <label v-if="r.scope === 'bot'" class="field">
            <span class="small"><strong>Bot</strong></span>
            <select v-model="r.target">
              <option v-for="b in BOT_LIST" :key="b.id" :value="b.id">{{ b.name }}</option>
            </select>
          </label>
          <label v-if="r.scope === 'symbol'" class="field">
            <span class="small"><strong>Stock</strong></span>
            <input v-model="r.target" type="text" placeholder="AAPL" autocapitalize="characters" spellcheck="false" />
          </label>
          <label class="field">
            <span class="small"><strong>Within</strong></span>
            <select v-model="r.window">
              <option value="day">Today</option>
              <option value="week">This week</option>
              <option value="month">This month</option>
            </select>
          </label>
          <label class="field">
            <span class="small"><strong>Lose at most $</strong></span>
            <input v-model.number="r.maxLoss" type="number" min="1" step="10" />
          </label>
          <label class="field">
            <span class="small"><strong>Count</strong></span>
            <select v-model="r.count">
              <option value="window">Only the loss inside the window</option>
              <option value="whole">Whole trade</option>
            </select>
          </label>
        </div>
        <label class="check small"><input v-model="r.sell" type="checkbox" /> Also sell the trades it covers when reached</label>
        <p v-if="r.sell" class="note note--warn small">The app will sell these trades at market without asking you, during market hours, at most once per {{ WINDOW_WORD[r.window] }}. Setting this is your standing instruction, like the 3:55 pm intraday exit.</p>
        <p v-if="r.count === 'whole' && r.window === 'day'" class="small muted">A daily rule can then sell a swing trade at the start of a day for a loss made on earlier days.</p>
      </div>
    </section>
    <section v-show="props.sub === 'news'" v-bind="panel('news')" class="card stack">
      <div class="head">
        <h2>News rules and the outlook</h2>
        <button class="btn btn--sm" :disabled="news.rules.length >= MAX_NEWS_RULES" @click="addNewsRule">Add a rule</button>
      </div>
      <p class="small muted">
        Each headline scores the sum of the rules it matches (whole words, any case; split alternatives with “|”). A rule marked market-wide makes a headline count toward the market score, as do headlines from the market feed and the market movers.
        The market score of the last day, plus the crypto mood, suggests the outlook on the News tab.
      </p>
      <div class="news-rules">
        <div class="nr nr--head small muted"><span>Words or phrases</span><span>Weight</span><span>Market-wide</span><span /></div>
        <div v-for="(r, i) in news.rules" :key="r.id" class="nr">
          <input v-model="r.words" type="text" :aria-label="`News rule ${i + 1}, words`" spellcheck="false" />
          <input v-model.number="r.weight" type="number" min="-5" max="5" step="1" :aria-label="`News rule ${i + 1}, weight`" />
          <label class="check small"><input v-model="r.market" type="checkbox" :aria-label="`News rule ${i + 1}, market-wide`" /></label>
          <button class="btn btn--sm" @click="news.rules.splice(i, 1)">Delete</button>
        </div>
      </div>
      <div class="fields">
        <label class="field">
          <span class="small"><strong>Market movers</strong></span>
          <input v-model="movers" type="text" spellcheck="false" />
          <span class="small muted">Their headlines count as market-wide</span>
        </label>
        <label class="field">
          <span class="small"><strong>Bad news at a score of</strong></span>
          <input v-model.number="news.badScore" type="number" min="-20" max="-1" step="1" />
          <span class="small muted">A stock with a headline this low in the last day is skipped</span>
        </label>
        <label class="field">
          <span class="small"><strong>Cautious: sizes at, %</strong></span>
          <input v-model.number="cautiousPct" type="number" min="10" max="90" step="5" />
          <span class="small muted">Per-trade risk and the largest position</span>
        </label>
        <label class="field">
          <span class="small"><strong>Crypto mood weight</strong></span>
          <input v-model.number="news.cryptoWeight" type="number" min="0" max="3" step="0.5" />
          <span class="small muted">0 leaves crypto out of the market score</span>
        </label>
        <label class="field">
          <span class="small"><strong>Bullish at a score of</strong></span>
          <input v-model.number="news.thresholds.bullish" type="number" min="1" max="50" step="1" />
        </label>
        <label class="field">
          <span class="small"><strong>Cautious at</strong></span>
          <input v-model.number="news.thresholds.cautious" type="number" min="-50" max="-1" step="1" />
        </label>
        <label class="field">
          <span class="small"><strong>Risk-off at</strong></span>
          <input v-model.number="news.thresholds.riskoff" type="number" min="-100" max="-2" step="1" />
        </label>
      </div>
      <label class="check">
        <input v-model="news.autoCaution" type="checkbox" />
        <span>
          <strong class="small">Move toward caution on its own</strong><br />
          <span class="small muted">When the news suggests a more careful level than the dial, the app sets it and logs why. It never moves the dial toward risk by itself.</span>
        </span>
      </label>
    </section>
    <section v-show="props.sub === 'scanning'" v-bind="panel('scanning')" class="card stack">
      <h2>Scan limits</h2>
      <p class="small muted">How many symbols the bots read from TWS. Bots pick their groups on the Bots tab; your old watchlist is the "My watchlist" group on the Groups tab.</p>
      <div class="fields">
        <label class="field">
          <span class="small"><strong>Intraday bots, symbols</strong></span>
          <input v-model.number="scanLimits.intraday" type="number" min="30" max="200" step="5" />
          <span class="small muted">Symbols all intraday bots together read every 5 minutes. Higher = more TWS requests.</span>
        </label>
        <label class="field">
          <span class="small"><strong>Swing bots, symbols</strong></span>
          <input v-model.number="scanLimits.swing" type="number" min="40" max="200" step="5" />
          <span class="small muted">Symbols swing bots read near the close. Bigger groups are narrowed each morning to the closest to a setup.</span>
        </label>
      </div>
    </section>
    <div v-show="props.sub === 'connection'" v-bind="panel('connection')" class="panel grid">
    <section class="card stack">
      <h2>Connection</h2>
      <div class="fields">
        <label class="field">
          <span class="small"><strong>TWS port</strong></span>
          <select v-model.number="port">
            <option :value="7497">7497: TWS paper</option>
            <option :value="4002">4002: IB Gateway paper</option>
            <option :value="7496">7496: TWS live</option>
            <option :value="4001">4001: IB Gateway live</option>
          </select>
        </label>
        <label class="field">
          <span class="small"><strong>Client id</strong></span>
          <input v-model.number="clientId" type="number" min="0" max="999" />
          <span class="small muted">Any number not used by another API app</span>
        </label>
      </div>
    </section>
    <section class="card stack">
      <h2>Live trading</h2>
      <template v-if="!s.settings.liveUnlocked">
        <p class="small">
          <strong>Locked.</strong> Orders go only to a paper account (ids starting with D). Unlock once the bots have shown a
          real edge on paper for a few weeks, and keep the limits small at first.
        </p>
        <label class="field">
          <span class="small">Type <strong>TRADE LIVE</strong> to unlock</span>
          <input v-model="phrase" type="text" autocomplete="off" />
        </label>
        <div><button class="btn btn--danger" :disabled="phrase !== 'TRADE LIVE'" @click="unlock">Unlock live trading</button></div>
      </template>
      <template v-else>
        <p class="note note--warn"><strong>Unlocked.</strong> Approved proposals are sent to a live account when TWS is logged in live.</p>
        <div><button class="btn" @click="lock">Lock again</button></div>
      </template>
    </section>
    </div>
    <template v-if="props.sub !== 'advisor'">
    <div v-if="confirmMsg" class="note note--warn stack" role="alert">
      <p class="small">{{ confirmMsg }}</p>
      <div class="bar">
        <button class="btn btn--danger" :disabled="saving" @click="save(true)">Save and sell now</button>
        <button class="btn" :disabled="saving" @click="confirmMsg = null">Cancel</button>
      </div>
    </div>
    <div class="bar">
      <button class="btn btn--primary" :disabled="saving" @click="save()">{{ saving ? 'Saving…' : 'Save settings' }}</button>
      <span v-if="msg" class="small" role="status">{{ msg }}</span>
      <span v-if="err" class="small loss" role="alert">{{ err }}</span>
    </div>
    <p class="small muted">One save covers every section except Live trading and the AI advisor, which save on their own.</p>
    </template>
    <div v-show="props.sub === 'advisor'" v-bind="panel('advisor')" class="panel">
    <AdvisorSettings />
    </div>
  </div>
</template>

<style scoped>
h2 {
  font-size: 16px;
}
.fields {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}
.field {
  display: grid;
  gap: 4px;
  align-content: start;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.check {
  display: flex;
  gap: 8px;
  align-items: flex-start;
}
.check input {
  margin-top: 3px;
}
.rule {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}
.rule-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.news-rules {
  display: grid;
  gap: 6px;
}
.nr {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) 80px 90px auto;
  gap: 8px;
  align-items: center;
}
.nr--head {
  font-weight: 600;
}
@media (max-width: 640px) {
  .nr {
    grid-template-columns: 1fr 70px 50px;
  }
  .nr .btn {
    grid-column: 1 / -1;
    justify-self: start;
  }
  .nr--head span:last-child {
    display: none;
  }
}
.bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
</style>
