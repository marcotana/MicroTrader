<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, time, usd, type AppState, type Proposal } from '../api'
import { botName } from '../core/settings'

const props = defineProps<{ act: (path: string, body?: unknown) => Promise<void> }>()
const s = computed(() => app.state!)
const openProps = computed(() => s.value.proposals.filter((p) => p.status === 'open'))
const recent = computed(() => s.value.proposals.filter((p) => p.status !== 'open').slice(0, 20))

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
</script>

<template>
  <section class="card stack" aria-labelledby="scan-h">
    <div class="row">
      <h2 id="scan-h">Scanner</h2>
      <button class="btn" :disabled="s.scanner.scanning" @click="scanNow">{{ s.scanner.scanning ? 'Scanning…' : 'Scan now' }}</button>
    </div>
    <label class="toggle">
      <input type="checkbox" :checked="s.settings.scanner" :disabled="s.settings.halted" @change="setScanner(($event.target as HTMLInputElement).checked)" />
      <span>Scan every 5 minutes while the market is open</span>
    </label>
    <p class="small muted">
      Intraday bots read each 5-minute bar as it closes; swing bots read the day after 3:30 pm ET.
      <template v-if="s.scanner.lastScan"> Last scan {{ time(s.scanner.lastScan) }}.</template>
    </p>
    <p v-if="scanMsg" class="small" role="status">{{ scanMsg }}</p>
    <p v-if="s.scanner.lastError" class="note note--warn small">{{ s.scanner.lastError }}</p>
  </section>

  <section class="stack" aria-labelledby="props-h">
    <h2 id="props-h">Proposals <span class="muted small">(waiting for you)</span></h2>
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
  </section>

  <section v-if="recent.length" class="card stack" aria-labelledby="recent-h">
    <h2 id="recent-h">Recent decisions</h2>
    <div class="scroll">
      <table>
        <thead><tr><th>Time</th><th>Symbol</th><th>Bot</th><th>Order</th><th>Status</th><th>Note</th></tr></thead>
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
  </section>
</template>

<style scoped>
h2,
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
</style>
