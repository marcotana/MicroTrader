<script setup lang="ts">
// The auto-bots: what they are doing now, their cards, their own limits and fees, and 1-minute backtests.
import { computed, reactive, ref } from 'vue'
import { app, call, refresh, signed, time, usd } from '../api'
import { AUTO_LIMIT_RANGES, AUTO_LIST_LABEL, autoStrategyInfo, type AutoLimits } from '../core/auto'
import CapBar from '../components/CapBar.vue'
import SubTabs from '../components/SubTabs.vue'

const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const s = computed(() => app.state!)
const a = computed(() => s.value.settings.auto)
const st = computed(() => s.value.auto)
const SUBS = [
  { id: 'overview', label: 'Overview' },
  { id: 'bots', label: 'Bots' },
  { id: 'limits', label: 'Limits' },
  { id: 'backtest', label: 'Backtest' },
]
const panel = (id: string) => ({ id: `panel-${id}`, role: 'tabpanel', 'aria-labelledby': `tab-${id}` })

const busy = ref(false)
const msg = ref<{ text: string; bad: boolean } | null>(null)
async function send(method: string, path: string, body: unknown, done?: string) {
  busy.value = true
  msg.value = null
  try {
    await call(method, path, body)
    await refresh()
    if (done) msg.value = { text: done, bad: false }
    return true
  } catch (e) {
    msg.value = { text: (e as Error).message, bad: true }
    return false
  } finally {
    busy.value = false
  }
}

// ---- Overview
const where = computed(() => (s.value.ib.status !== 'connected' ? 'the account TWS is logged in to' : s.value.ib.paper ? 'the paper account' : 'the LIVE account'))
const stateLabel = computed(() => (st.value.state === 'running' ? 'Running' : st.value.state === 'paused' ? 'Paused' : 'Off'))
const toggle = () => send('PUT', '/auto', { on: !a.value.on }, a.value.on ? 'Auto-bots switched off.' : 'Auto-bots switched on.')
const confirmStop = ref(false)
async function stopAll() {
  if (await send('POST', '/auto/stop-all', { confirm: true }, 'Auto-bots switched off. Every auto position was sent to sell at market; auto entries were cancelled.')) confirmStop.value = false
}
const openTrades = computed(() => s.value.trades.filter((t) => t.mode === 'auto' && (t.status === 'working' || t.status === 'open')))
const botNameOf = (id: string) => a.value.bots[id]?.name ?? id
const skips = computed(() =>
  Object.entries(st.value.skipped)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join(', '),
)

// ---- Bots
const drafts = reactive<Record<string, Record<string, number>>>({})
const draftOf = (id: string) => (drafts[id] ??= { ...a.value.bots[id].params })
const botMsg = reactive<Record<string, { text: string; bad: boolean }>>({})
async function saveBot(id: string, enabled: boolean) {
  busy.value = true
  delete botMsg[id]
  try {
    await call('PUT', '/auto', { bots: { [id]: { enabled, params: draftOf(id) } } })
    await refresh()
    drafts[id] = { ...a.value.bots[id].params }
    botMsg[id] = { text: 'Saved.', bad: false }
  } catch (e) {
    botMsg[id] = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = false
  }
}
const bt = (id: string) => s.value.autoBacktests[id]
const winRate = (r: { trades: number; wins: number }) => (r.trades ? `${Math.round((r.wins / r.trades) * 100)}%` : '–')

// ---- Limits
const LIMIT_LABEL: Record<keyof AutoLimits, [string, string]> = {
  maxTotal: ['Money in auto positions at once, $', 'All auto positions together'],
  maxPosition: ['Most in one position, $', ''],
  riskPerTrade: ['Risk per trade, $', 'Loss at the stop; sets the size'],
  dailyLoss: ['Daily loss stop, $', 'Realized + open, after fees. Reached: everything auto is sold and auto-bots stop for the day'],
  perHour: ['Trades an hour', 'All auto-bots'],
  perDay: ['Trades a day', 'All auto-bots'],
  maxOpen: ['Open positions at once', ''],
  pauseMin: ['Pause after a losing trade, min', 'That symbol is left alone this long'],
  minNet: ['Minimum net profit a trade, $', 'After fees and the spread, at the target'],
  holdMin: ['Hold limit, min', 'Then sold at market'],
}
const LIMIT_KEYS = Object.keys(LIMIT_LABEL) as (keyof AutoLimits)[]
const limits = reactive<AutoLimits>({ ...a.value.limits })
const fees = reactive({ ...a.value.fees })
const saveLimits = () => send('PUT', '/auto', { limits: { ...limits }, fees: { ...fees } }, 'Auto limits saved.')
const phrase = ref('')
async function setLive(on: boolean) {
  if (await send('POST', '/auto/live', { on, confirm: phrase.value }, on ? 'Auto-bots may now trade the live account.' : 'Auto-bots are paper only again.')) phrase.value = ''
}

// ---- Backtest
const running = computed(() => s.value.autoBacktesting)
const runBacktest = (id: string) => send('POST', `/auto/backtest/${id}`, {}, `Backtest of ${botNameOf(id)} started. It reads 1-minute history 10 s apart, so it takes a few minutes.`)
</script>

<template>
  <SubTabs :tabs="SUBS" :model-value="props.sub" label="Auto-bot sections" @update:model-value="emit('sub', $event)" />
  <p v-if="msg" class="note" :class="{ 'note--bad': msg.bad }" role="status">{{ msg.text }}</p>

  <div v-show="props.sub === 'overview'" v-bind="panel('overview')" class="panel">
    <div class="split">
      <div>
        <section class="card stack">
          <h2>Auto-bots</h2>
          <p class="statusline">
            <span class="status" :class="`status--${st.state}`"><i></i><strong>{{ stateLabel }}</strong></span>
            <span v-if="st.reason" class="muted">{{ st.reason }}</span>
          </p>
          <p class="small muted">
            They trade without asking, within their own limits, on {{ where }}. Approval bots keep their own limits; nothing caps
            the two together.
          </p>
          <div class="bar">
            <button class="btn" :class="{ 'btn--primary': !a.on }" :disabled="busy" :aria-pressed="a.on" @click="toggle">{{ a.on ? 'Switch off' : 'Switch on' }}</button>
            <button v-if="!confirmStop" class="btn btn--danger" :disabled="busy" @click="confirmStop = true">Stop and sell all auto positions</button>
            <template v-else>
              <button class="btn btn--danger" :disabled="busy" @click="stopAll">Sell {{ openTrades.length }} at market now</button>
              <button class="btn" :disabled="busy" @click="confirmStop = false">Cancel</button>
            </template>
          </div>
          <p v-if="st.dayTrades" class="note note--warn small">Day trades in the last 5 business days: {{ st.dayTrades.used }} used, {{ st.dayTrades.left }} left.</p>
        </section>
        <section class="card stack">
          <h2>Today</h2>
          <dl class="facts num">
            <div><dt>P&amp;L after fees</dt><dd :class="st.today.pnl > 0 ? 'up' : st.today.pnl < 0 ? 'down' : ''">{{ signed(st.today.pnl) }}</dd></div>
            <div><dt>Trades this hour</dt><dd>{{ st.today.lastHour }} of {{ a.limits.perHour }}</dd></div>
            <div><dt>Trades today</dt><dd>{{ st.today.trades }} of {{ a.limits.perDay }}</dd></div>
            <div><dt>Open</dt><dd>{{ st.today.open }} of {{ a.limits.maxOpen }}</dd></div>
          </dl>
          <CapBar label="In positions" :used="st.today.inPositions" :cap="a.limits.maxTotal" period="at once" :lifts="null" />
          <CapBar label="Loss" :used="Math.max(0, -st.today.pnl)" :cap="a.limits.dailyLoss" period="today" :lifts="null" />
          <p class="small muted">Skipped setups today: {{ skips || 'none' }}.</p>
          <p class="small muted">Watching {{ st.symbols.length }} {{ st.symbols.length === 1 ? 'stock' : 'stocks' }}<template v-if="st.symbols.length">: {{ st.symbols.join(', ') }}</template>.</p>
        </section>
      </div>
      <div>
        <section class="card stack">
          <h2>Open auto positions</h2>
          <p v-if="!openTrades.length" class="small muted">None.</p>
          <div v-else class="scroll">
            <table class="num">
              <thead><tr><th>Symbol</th><th>Bot</th><th>Shares</th><th>Limit</th><th>Stop</th><th>Target</th><th>Status</th><th>Since</th></tr></thead>
              <tbody>
                <tr v-for="t in openTrades" :key="t.id">
                  <td>{{ t.symbol }}</td><td>{{ botNameOf(t.bot) }}</td><td>{{ t.shares }}</td><td>{{ usd(t.limit) }}</td><td>{{ usd(t.stop) }}</td><td>{{ usd(t.target) }}</td><td>{{ t.status }}</td><td>{{ time(t.openedAt) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
        <section class="card stack">
          <h2>Orders and fills</h2>
          <p v-if="!st.feed.length" class="small muted">Nothing yet today. Each auto order shows here, marked PAPER or LIVE.</p>
          <ul v-else class="feed small" aria-live="polite">
            <li v-for="(f, i) in st.feed" :key="i"><span class="muted num">{{ time(f.at) }}</span> {{ f.msg }}</li>
          </ul>
        </section>
      </div>
    </div>
  </div>

  <div v-show="props.sub === 'bots'" v-bind="panel('bots')" class="panel">
    <h2 class="sr-only">Auto-bots</h2>
    <p class="small muted">Each strategy on each list. Changes apply from the next minute.</p>
    <div class="grid">
      <article v-for="(b, id) in a.bots" :key="id" class="card stack">
        <header class="cardhead">
          <div>
            <h3>{{ b.name }}</h3>
            <p class="small muted">{{ autoStrategyInfo(b.strategy)?.summary }}</p>
          </div>
          <span class="status" :class="{ 'status--running': b.enabled }"><i></i>{{ b.enabled ? 'On' : 'Off' }}</span>
        </header>
        <p class="small">List: <strong>{{ AUTO_LIST_LABEL[b.list] }}</strong><span v-if="b.sizeMult !== 1"> · size × {{ b.sizeMult }}</span></p>
        <div class="fields">
          <label v-for="p in autoStrategyInfo(b.strategy)?.params ?? []" :key="p.key" class="field">
            <span class="small"><strong>{{ p.label }}</strong></span>
            <input v-model.number="draftOf(String(id))[p.key]" type="number" :min="p.min" :max="p.max" :step="p.step" />
            <span class="small muted">{{ p.hint }}</span>
          </label>
        </div>
        <p class="small muted">
          Last backtest:
          <template v-if="bt(String(id))">{{ signed(bt(String(id)).net) }} after fees, {{ bt(String(id)).trades }} trades, {{ time(bt(String(id)).at) }}</template>
          <template v-else>none yet</template>
        </p>
        <div class="bar">
          <button class="btn" :class="{ 'btn--primary': !b.enabled }" :disabled="busy" @click="saveBot(String(id), !b.enabled)">{{ b.enabled ? 'Switch off' : 'Switch on' }}</button>
          <button class="btn" :disabled="busy" @click="saveBot(String(id), b.enabled)">Save numbers</button>
        </div>
        <p v-if="botMsg[String(id)]" class="note small" :class="{ 'note--bad': botMsg[String(id)].bad }" role="status">{{ botMsg[String(id)].text }}</p>
      </article>
    </div>
  </div>

  <div v-show="props.sub === 'limits'" v-bind="panel('limits')" class="panel grid">
    <section class="card stack">
      <h2>Auto limits</h2>
      <p class="note small"><strong>No overall ceiling:</strong> auto-bots and approval bots each stop only on their own losses.</p>
      <div class="fields">
        <label v-for="k in LIMIT_KEYS" :key="k" class="field">
          <span class="small"><strong>{{ LIMIT_LABEL[k][0] }}</strong></span>
          <input v-model.number="limits[k]" type="number" :min="AUTO_LIMIT_RANGES[k][0]" :max="AUTO_LIMIT_RANGES[k][1]" />
          <span class="small muted">{{ LIMIT_LABEL[k][1] || `${AUTO_LIMIT_RANGES[k][0]} to ${AUTO_LIMIT_RANGES[k][1].toLocaleString('en-US')}` }}</span>
        </label>
      </div>
      <h3>Fees</h3>
      <div class="seg" role="group" aria-label="IBKR commission plan">
        <button type="button" :aria-pressed="fees.plan === 'fixed'" @click="fees.plan = 'fixed'">Fixed</button>
        <button type="button" :aria-pressed="fees.plan === 'tiered'" @click="fees.plan = 'tiered'">Tiered</button>
      </div>
      <label class="field">
        <span class="small"><strong>Extra fees per share per side, $</strong></span>
        <input v-model.number="fees.extraPerShare" type="number" min="0" max="0.05" step="0.0005" />
        <span class="small muted">Exchange and regulatory fees on top of the commission</span>
      </label>
      <div><button class="btn btn--primary" :disabled="busy" @click="saveLimits">Save auto limits</button></div>
    </section>
    <section class="card stack">
      <h2>Live trading for auto-bots</h2>
      <p class="small">
        Account <strong class="num">{{ s.ib.account ?? 'not connected' }}</strong> ({{ s.ib.paper ? 'paper' : 'live' }}). Auto-bots trade a
        live account only when live trading is unlocked in Settings, this switch is on, and the account holds at least
        $25,000 (the day-trade rule). Each bot also needs a backtest that made money after fees in the last 30 days and
        5 trading days on paper that made money.
      </p>
      <p class="note note--warn small">Frequent losing trades on a live account create wash sales for tax purposes.</p>
      <template v-if="!a.live">
        <label class="field">
          <span class="small">Type <strong>AUTO LIVE</strong> to let auto-bots trade live</span>
          <input v-model="phrase" type="text" autocomplete="off" />
        </label>
        <div><button class="btn btn--danger" :disabled="busy || phrase !== 'AUTO LIVE'" @click="setLive(true)">Let auto-bots trade live</button></div>
      </template>
      <template v-else>
        <p class="note note--warn small"><strong>On.</strong> Auto-bots trade the live account when the other conditions hold.</p>
        <div><button class="btn" :disabled="busy" @click="setLive(false)">Paper only</button></div>
      </template>
    </section>
  </div>

  <div v-show="props.sub === 'backtest'" v-bind="panel('backtest')" class="panel">
    <section class="card stack">
      <h2>1-minute backtests</h2>
      <p class="small muted">
        The last 20 weekdays of 1-minute bars from TWS, on each day's saved list. Fees and half the list's spread limit
        are taken off. TWS must be connected; the history is read 10 s apart, so a run takes a few minutes.
      </p>
      <p v-if="running" class="note small" role="status">Running {{ botNameOf(running.bot) }}: {{ running.done }} of {{ running.total }} history requests.</p>
      <div class="scroll">
        <table class="num">
          <thead><tr><th>Bot</th><th>Net</th><th>Gross</th><th>Fees</th><th>Trades</th><th>Win rate</th><th>Worst day</th><th>Run</th><th></th></tr></thead>
          <tbody>
            <tr v-for="(b, id) in a.bots" :key="id">
              <td>{{ b.name }}</td>
              <template v-if="bt(String(id))">
                <td :class="bt(String(id)).net > 0 ? 'up' : bt(String(id)).net < 0 ? 'down' : ''">{{ signed(bt(String(id)).net) }}</td>
                <td>{{ signed(bt(String(id)).gross) }}</td>
                <td>{{ usd(bt(String(id)).fees) }}</td>
                <td>{{ bt(String(id)).trades }}</td>
                <td>{{ winRate(bt(String(id))) }}</td>
                <td>{{ signed(bt(String(id)).worstDay) }}</td>
                <td class="muted">{{ time(bt(String(id)).at) }}<template v-if="bt(String(id)).fallbackDays"> · {{ bt(String(id)).fallbackDays }} days used today's list</template></td>
              </template>
              <td v-else colspan="7" class="muted">Not run yet</td>
              <td><button class="btn btn--sm" :disabled="busy || !!running || s.ib.status !== 'connected'" @click="runBacktest(String(id))">Run</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
h2 {
  font-size: 16px;
}
h3 {
  font-size: 15px;
  margin: 0;
}
.statusline {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: baseline;
  margin: 0;
}
.status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.status i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-3);
}
.status--running i {
  background: var(--up);
}
.status--paused i {
  background: var(--warn);
}
.bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.fields {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
}
.field {
  display: grid;
  gap: 4px;
  align-content: start;
}
.cardhead {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: start;
}
.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr));
  gap: 8px 16px;
  margin: 0;
}
.facts dt {
  font-size: 12px;
  color: var(--text-2);
}
.facts dd {
  margin: 0;
  font-weight: 650;
}
.feed {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
  max-height: 50vh;
  overflow: auto;
}
</style>
