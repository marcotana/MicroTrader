<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { app, call, signed, time, usd, type AppState, type PnlHistory, type Proposal } from '../api'
import { botName } from '../core/settings'
import { botColor, seriesFrom } from '../core/chart'
import { RANGES, emptyPnl, type Range } from '../core/pnl'
import { strategyById } from '../core/strategies'
import BotCard from '../components/BotCard.vue'
import CapBar from '../components/CapBar.vue'
import { WINDOW_LABEL } from '../core/limits'
import { OUTLOOK_LABEL } from '../core/news'
import LineChart from '../components/LineChart.vue'

const props = defineProps<{ act: (path: string, body?: unknown) => Promise<void>; busy: boolean }>()
const s = computed(() => app.state!)
const openProps = computed(() => s.value.proposals.filter((p) => p.status === 'open'))
const recent = computed(() => s.value.proposals.filter((p) => p.status !== 'open').slice(0, 8))
const working = computed(() => s.value.ib.orders.filter((o) => !/Filled|Cancel/i.test(o.status)))
const exposure = computed(() => s.value.ib.positions.reduce((a, p) => a + Math.abs(p.marketValue ?? p.shares * p.avgCost), 0))

const results = ref<Record<string, { ok: boolean; blocks: string[]; warnings: string[] }>>({})
const pending = ref<string | null>(null)
async function approve(p: Proposal) {
  pending.value = p.id
  try {
    const r = await call<AppState & { result: { ok: boolean; blocks: string[]; warnings: string[] } }>('POST', `/proposals/${p.id}/approve`, {})
    results.value[p.id] = r.result
    app.state = r
  } catch (e) {
    results.value[p.id] = { ok: false, blocks: [(e as Error).message], warnings: [] }
  } finally {
    pending.value = null
  }
}
const reject = (p: Proposal) => props.act(`/proposals/${p.id}/reject`)
async function setScanner(on: boolean) {
  app.state = { ...s.value, ...(await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, scanner: on } })) }
}
const scanMsg = ref<string | null>(null)
async function scanNow() {
  scanMsg.value = 'Scanning…'
  try {
    const r = await call<AppState & { made: number }>('POST', '/scan', {})
    app.state = r
    scanMsg.value = r.made ? `${r.made} new proposal${r.made === 1 ? '' : 's'}` : 'No setups right now'
  } catch (e) {
    scanMsg.value = (e as Error).message
  }
}
const risk = (p: Proposal) => p.shares * (p.entry - p.stop)
const reward = (p: Proposal) => p.shares * (p.target - p.entry)
const age = (p: Proposal) => Math.round((Date.now() - p.createdAt) / 60000)
const confirmFlatten = ref(false)

// ---- Results: tiles, the P&L chart and a card per bot
const pnl = computed(() => s.value.pnl)
const sign = (v: number | null | undefined) => ((v ?? 0) > 0 ? 'up' : (v ?? 0) < 0 ? 'down' : '')
/** Every bot in settings (on ones first), then bots that only exist in the results (deleted since they traded). */
const botIds = computed(() => {
  const bots = Object.entries(s.value.settings.bots)
  const ids = [...bots.filter(([, b]) => b.enabled), ...bots.filter(([, b]) => !b.enabled)].map(([id]) => id)
  return [...ids, ...Object.keys(pnl.value.byBot).filter((id) => !ids.includes(id))]
})
// Colours follow settings order, so a bot keeps its colour when others are turned on or off.
const colorOf = (id: string) => {
  const order = [...Object.keys(s.value.settings.bots), ...Object.keys(pnl.value.byBot).filter((x) => !(x in s.value.settings.bots))]
  return botColor(Math.max(0, order.indexOf(id)))
}

const range = ref<Range>('1D')
const hist = ref<PnlHistory | null>(null)
const week = ref<PnlHistory | null>(null)
const histErr = ref<string | null>(null)
const loading = ref(false)
async function loadHistory() {
  loading.value = true
  try {
    const [h, w] = await Promise.all([call<PnlHistory>('GET', `/pnl?range=${range.value}`), range.value === '1W' ? null : call<PnlHistory>('GET', '/pnl?range=1W')])
    hist.value = h
    week.value = w ?? h
    histErr.value = null
  } catch (e) {
    histErr.value = (e as Error).message
  } finally {
    loading.value = false
  }
}
let histTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void loadHistory()
  histTimer = setInterval(() => void loadHistory(), 60_000)
})
onUnmounted(() => clearInterval(histTimer))
watch(range, () => void loadHistory())
const series = computed(() => {
  const h = hist.value
  if (!h) return []
  const order = botIds.value.filter((id) => id in h.names)
  const names = Object.fromEntries([...order, ...Object.keys(h.names).filter((id) => !order.includes(id))].map((id) => [id, h.names[id]]))
  return seriesFrom(h.points, names, colorOf)
})
const spark = (id: string) => (week.value?.points ?? []).filter((p) => id in p.byBot).map((p) => p.byBot[id])
const cards = computed(() =>
  botIds.value.map((id) => {
    const bs = s.value.settings.bots[id]
    const res = pnl.value.byBot[id]
    return { id, name: bs?.name ?? res?.name ?? 'Deleted bot', on: bs ? bs.enabled : null, strategy: bs && strategyById(bs.strategy)?.name !== bs.name ? (strategyById(bs.strategy)?.name ?? '') : '', pnl: res ?? emptyPnl(), color: colorOf(id), caps: s.value.limits.bots[id] ?? [] }
  }),
)
/** Loss rules that are on, as bars: who, how much lost of the limit, and what's left out of the count. */
const ruleBars = computed(() =>
  s.value.limits.rules
    .filter((v) => v.rule.on)
    .map((v) => {
      const r = v.rule
      const who = r.scope === 'all' ? 'All bots' : r.scope === 'bot' ? (s.value.settings.bots[r.target]?.name ?? 'A deleted bot') : r.target
      const notes = [
        ...(v.leftOut ? [`${v.leftOut} trades left out`] : []),
        ...(v.unpriced ? ['open trades not priced yet'] : []),
        ...(v.sold ? ['its trades were sold'] : []),
      ]
      return { id: r.id, label: `${who}, loss`, used: Math.max(0, -v.loss), cap: r.maxLoss, period: WINDOW_LABEL[r.window], lifts: v.lifts, notes }
    }),
)
const openCount = computed(() => s.value.ib.positions.filter((p) => p.shares !== 0).length)
</script>

<template>
  <section class="tiles" aria-label="Results">
    <div class="tile">
      <div class="label">P&amp;L, all bots</div>
      <div class="value num" :class="sign(pnl.total.total)">{{ signed(pnl.total.total) }}</div>
      <div class="sub num">Booked {{ signed(pnl.total.booked) }} · Open {{ pnl.total.unpriced ? 'waiting for TWS prices' : signed(pnl.total.open) }}</div>
    </div>
    <div class="tile">
      <div class="label">Today</div>
      <div class="value num" :class="sign(s.ib.dayPnl)">{{ signed(s.ib.dayPnl) }}</div>
      <div class="sub">{{ s.ib.status === 'connected' ? 'Whole account, from TWS' : 'Connect to TWS to see today' }}</div>
    </div>
    <div class="tile">
      <div class="label">Open positions</div>
      <div class="value num">{{ openCount }}</div>
      <div class="sub num">{{ usd(exposure, 0) }} of {{ usd(s.settings.limits.maxTotal, 0) }}</div>
    </div>
    <div class="tile">
      <div class="label">Account</div>
      <div class="value acct">{{ pnl.account ?? '–' }}</div>
      <div class="sub">
        <template v-if="s.ib.status === 'connected'">{{ s.ib.paper ? 'Paper account' : 'Live account' }}</template>
        <template v-else-if="pnl.account">History of {{ pnl.account }}; TWS is off</template>
        <template v-else>Connect to TWS to start recording results</template>
      </div>
    </div>
    <div class="tile">
      <div class="label">Outlook</div>
      <div class="value acct" :class="{ down: s.news.outlook.level === 'riskoff' || s.news.outlook.level === 'cautious' }">{{ OUTLOOK_LABEL[s.news.outlook.level] }}</div>
      <div class="sub num">
        Market score {{ s.news.score > 0 ? `+${s.news.score}` : s.news.score < 0 ? `−${-s.news.score}` : '0' }}<template v-if="s.news.suggested !== s.news.outlook.level"> · news suggests {{ OUTLOOK_LABEL[s.news.suggested] }}</template>
      </div>
    </div>
  </section>
  <section class="stack">
    <h2>Proposals <span class="muted small">(waiting for you)</span></h2>
    <p v-if="!openProps.length" class="muted small">None right now. Intraday proposals expire after {{ s.settings.limits.proposalTtlMin }} minutes, because the price moves on; swing proposals stay open until 3:58 pm ET.</p>
    <article v-for="p in openProps" :key="p.id" class="card stack proposal">
      <div class="row">
        <h3>{{ p.symbol }} <span class="muted small">· {{ botName(s.settings, p.bot, p.strategy) }} · {{ p.style }}</span></h3>
        <span class="small muted">{{ age(p) }} min ago</span>
      </div>
      <div class="nums num">
        <div><small class="muted">Buy</small><strong>{{ p.shares }} @ {{ usd(p.entry) }}</strong><small class="muted">{{ usd(p.shares * p.entry, 0) }}</small></div>
        <div><small class="muted">Stop</small><strong>{{ usd(p.stop) }}</strong><small class="loss">risk {{ usd(risk(p), 0) }}</small></div>
        <div><small class="muted">Target</small><strong>{{ usd(p.target) }}</strong><small class="gain">+{{ usd(reward(p), 0) }}</small></div>
      </div>
      <ul class="why small">
        <li v-for="(w, i) in p.why" :key="i">{{ w }}</li>
        <li v-if="p.style === 'intraday'">Closed at market at 3:55 pm ET if neither the stop nor the target is hit</li>
      </ul>
      <p class="small muted">Bars from {{ p.source }}. The buy is a limit up to {{ s.settings.entryBufferPct }}% above the entry, with the stop and target attached.</p>
      <div v-if="results[p.id] && !results[p.id].ok" class="note note--bad small" role="alert">
        <div v-for="(b, i) in results[p.id].blocks" :key="i">{{ b }}</div>
      </div>
      <div class="row">
        <button class="btn btn--primary" :disabled="pending === p.id || s.settings.halted" @click="approve(p)">{{ pending === p.id ? 'Checking…' : 'Approve and send' }}</button>
        <button class="btn" @click="reject(p)">Skip</button>
      </div>
    </article>
    <details v-if="recent.length" class="card">
      <summary class="small">Recent decisions</summary>
      <div class="scroll">
        <table>
          <tbody>
            <tr v-for="p in recent" :key="p.id">
              <td>{{ time(p.createdAt) }}</td>
              <td>{{ p.symbol }}</td>
              <td>{{ botName(s.settings, p.bot, p.strategy) }}</td>
              <td class="num">{{ p.shares }} @ {{ usd(p.entry) }}</td>
              <td>{{ p.status }}</td>
              <td class="muted">{{ p.note }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </section>
  <section class="card stack" aria-labelledby="pnl-h">
    <div class="row">
      <h2 id="pnl-h">Profit and loss</h2>
      <div class="seg" role="group" aria-label="Time range">
        <button v-for="r in RANGES" :key="r" type="button" :aria-pressed="range === r" @click="range = r">{{ r }}</button>
      </div>
    </div>
    <p v-if="!hist && loading" class="muted small" role="status">Loading the chart…</p>
    <LineChart v-if="hist" :series="series" :from="hist.from" :to="hist.to" />
    <p v-if="histErr" class="note note--bad small row" role="alert">
      <span>The chart couldn't be loaded: {{ histErr }}</span>
      <button class="btn btn--sm" @click="loadHistory">Try again</button>
    </p>
    <p class="small muted">After commissions. A point is saved every 5 minutes while the market is open and once after the close; the right-hand end is now.</p>
  </section>
  <section class="stack" aria-labelledby="bots-h">
    <h2 id="bots-h">Bots</h2>
    <p v-if="!cards.length" class="muted small">No bots yet. Add one on the Bots tab.</p>
    <div class="botgrid">
      <BotCard v-for="c in cards" :key="c.id" v-bind="c" :spark="spark(c.id)" />
    </div>
  </section>
  <section class="grid">
    <div class="card stack">
      <h2>Connection</h2>
      <template v-if="s.ib.status === 'off'">
        <p class="small muted">
          Start Trader Workstation and log in with <strong>Paper Trading</strong>. In TWS: Configure → API → Settings → tick
          “Enable ActiveX and Socket Clients”, socket port <strong>{{ s.settings.port }}</strong>, untick “Read-Only API”.
          Trusted IP 127.0.0.1.
        </p>
        <button class="btn btn--primary" :disabled="busy" @click="act('/connect')">Connect to TWS ({{ s.settings.port === 7497 ? 'paper' : 'port ' + s.settings.port }})</button>
      </template>
      <template v-else>
        <p class="small">
          <strong>{{ s.ib.account ?? '…' }}</strong> on port {{ s.ib.port }} ·
          <span :class="s.ib.paper ? '' : 'loss'">{{ s.ib.paper ? 'paper account' : 'LIVE account' }}</span>
        </p>
        <p v-if="s.ib.status === 'connected' && !s.ib.paper && !s.settings.liveUnlocked" class="note note--warn">This is a live account. Orders are blocked until you unlock live trading in Settings.</p>
        <dl class="kv num">
          <dt>Net liquidation</dt><dd>{{ usd(s.ib.netLiq, 0) }}</dd>
          <dt>Cash</dt><dd>{{ usd(s.ib.cash, 0) }}</dd>
          <dt>Today</dt><dd :class="(s.ib.dayPnl ?? 0) > 0 ? 'gain' : (s.ib.dayPnl ?? 0) < 0 ? 'loss' : ''">{{ signed(s.ib.dayPnl) }}</dd>
        </dl>
        <button class="btn btn--sm" :disabled="busy" @click="act('/disconnect')">Disconnect</button>
      </template>
      <p v-if="s.ib.error" class="note note--warn small">TWS: {{ s.ib.error }}</p>
    </div>

    <div class="card stack">
      <h2>Limits</h2>
      <dl class="kv num">
        <dt>Open positions</dt><dd>{{ usd(exposure, 0) }} of {{ usd(s.settings.limits.maxTotal, 0) }}</dd>
        <dt>Per position</dt><dd>up to {{ usd(s.settings.limits.maxPosition, 0) }}</dd>
        <dt>Risk per trade</dt><dd>up to {{ usd(s.settings.limits.riskPerTrade, 0) }}</dd>
        <dt>Daily loss stop</dt><dd>{{ usd(s.settings.limits.dailyLoss, 0) }}</dd>
      </dl>
      <div class="meter" :aria-label="`Used ${Math.round((exposure / s.settings.limits.maxTotal) * 100)}% of the total`"><span :style="{ width: `${Math.min(100, (exposure / s.settings.limits.maxTotal) * 100)}%` }" /></div>
      <CapBar v-for="c in s.limits.all" :key="c.label" label="New money" :used="c.used" :cap="c.cap" :period="c.label" :lifts="c.lifts" />
      <CapBar v-for="b in ruleBars" :key="b.id" :label="b.label" :used="b.used" :cap="b.cap" :period="b.period" :lifts="b.lifts" :notes="b.notes" />
      <p v-if="s.settings.avoidWashSales" class="small muted">
        Wash-sale blocks: {{ s.limits.wash.length ? s.limits.wash.map((w) => w.symbol).join(', ') : 'none' }}
      </p>
    </div>

    <div class="card stack">
      <h2>Scanner</h2>
      <label class="toggle">
        <input type="checkbox" :checked="s.settings.scanner" :disabled="s.settings.halted" @change="setScanner(($event.target as HTMLInputElement).checked)" />
        <span>Scan every 5 minutes while the market is open</span>
      </label>
      <p class="small muted">
        Intraday bots read each 5-minute bar as it closes; swing bots read the day after 3:30 pm ET.
        <template v-if="s.scanner.lastScan"> Last scan {{ time(s.scanner.lastScan) }}.</template>
      </p>
      <button class="btn" :disabled="s.scanner.scanning" @click="scanNow">Scan now</button>
      <p v-if="scanMsg" class="small" role="status">{{ scanMsg }}</p>
      <p v-if="s.scanner.lastError" class="note note--warn small">{{ s.scanner.lastError }}</p>
    </div>
  </section>


  <section class="card stack">
    <div class="row">
      <h2>Positions</h2>
      <button v-if="s.ib.positions.length && !confirmFlatten" class="btn btn--sm" @click="confirmFlatten = true">Flatten bot positions…</button>
      <span v-else-if="confirmFlatten" class="row">
        <span class="small">Sell every position the bots opened at market?</span>
        <button class="btn btn--danger btn--sm" @click="act('/flatten', { confirm: true }).then(() => (confirmFlatten = false))">Sell now</button>
        <button class="btn btn--sm" @click="confirmFlatten = false">Cancel</button>
      </span>
    </div>
    <p v-if="!s.ib.positions.length" class="muted small">{{ s.ib.status === 'connected' ? 'No positions.' : 'Connect to TWS to see positions.' }}</p>
    <div v-else class="scroll">
      <table class="num">
        <thead><tr><th>Symbol</th><th>Shares</th><th>Avg cost</th><th>Price</th><th>Value</th><th>Unrealized</th></tr></thead>
        <tbody>
          <tr v-for="p in s.ib.positions" :key="p.symbol">
            <td>{{ p.symbol }}</td><td>{{ p.shares }}</td><td>{{ usd(p.avgCost) }}</td><td>{{ usd(p.marketPrice) }}</td><td>{{ usd(p.marketValue, 0) }}</td>
            <td :class="(p.unrealized ?? 0) > 0 ? 'gain' : (p.unrealized ?? 0) < 0 ? 'loss' : ''">{{ signed(p.unrealized) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <template v-if="working.length">
      <h3 class="small">Working orders</h3>
      <div class="scroll">
        <table class="num">
          <thead><tr><th>#</th><th>Symbol</th><th>Side</th><th>Type</th><th>Qty</th><th>Limit</th><th>Stop</th><th>Status</th></tr></thead>
          <tbody>
            <tr v-for="o in working" :key="o.orderId">
              <td>{{ o.orderId }}</td><td>{{ o.symbol }}</td><td>{{ o.action }}</td><td>{{ o.type }}</td><td>{{ o.qty }}</td><td>{{ usd(o.limit) }}</td><td>{{ usd(o.stop) }}</td><td>{{ o.status }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>

<style scoped>
.botgrid {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
  align-items: start;
}
.acct {
  font-size: 1.25rem;
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .tile .value.acct {
    font-size: 1rem;
    line-height: 1.9;
  }
}
.grid {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
}
h2 {
  font-size: 16px;
}
h3 {
  font-size: 16px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.kv {
  display: grid;
  grid-template-columns: auto auto;
  gap: 4px 12px;
  margin: 0;
  font-size: 13px;
}
.kv dt {
  color: var(--muted);
}
.kv dd {
  margin: 0;
  text-align: right;
}
.meter {
  height: 8px;
  border-radius: 999px;
  background: var(--sunken);
  overflow: hidden;
}
.meter span {
  display: block;
  height: 100%;
  background: var(--primary);
}
.toggle {
  display: flex;
  gap: 10px;
  align-items: center;
  min-height: var(--tap);
  font-size: 14px;
}
.toggle input {
  width: 20px;
  height: 20px;
}
.proposal {
  border-left: 4px solid var(--primary);
}
.nums {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}
.nums div {
  display: grid;
}
.why {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 2px;
}
summary {
  min-height: var(--tap);
  display: flex;
  align-items: center;
  cursor: pointer;
}
</style>
