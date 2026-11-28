<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, signed, time, usd, type AppState, type Proposal } from '../api'
import { botById } from '../core/bots'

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
</script>

<template>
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

  <section class="stack">
    <h2>Proposals <span class="muted small">(waiting for you)</span></h2>
    <p v-if="!openProps.length" class="muted small">None right now. Intraday proposals expire after {{ s.settings.limits.proposalTtlMin }} minutes, because the price moves on; swing proposals stay open until 3:58 pm ET.</p>
    <article v-for="p in openProps" :key="p.id" class="card stack proposal">
      <div class="row">
        <h3>{{ p.symbol }} <span class="muted small">· {{ botById(p.bot)?.name ?? p.bot }} · {{ p.style }}</span></h3>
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
              <td>{{ botById(p.bot)?.name }}</td>
              <td class="num">{{ p.shares }} @ {{ usd(p.entry) }}</td>
              <td>{{ p.status }}</td>
              <td class="muted">{{ p.note }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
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
.grid {
  display: grid;
  gap: 14px;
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
