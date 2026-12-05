<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { app, call, refresh, time, usd, type AppState, type Proposal } from '../api'
import { SCAN_EVERY, botName } from '../core/settings'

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
/** Skips the proposals on screen now; any that arrive while it runs stay open. */
const skipping = ref(false)
const skipMsg = ref<{ text: string; bad: boolean } | null>(null)
async function skipAll() {
  skipping.value = true
  skipMsg.value = null
  try {
    const r = await call<AppState & { skipped: number }>('POST', '/proposals/skip-all', { ids: openProps.value.map((p) => p.id) })
    app.state = r
    skipMsg.value = { text: `Skipped ${r.skipped} proposal${r.skipped === 1 ? '' : 's'}.`, bad: false }
  } catch (e) {
    skipMsg.value = { text: (e as Error).message, bad: true }
  } finally {
    skipping.value = false
  }
}
const saveError = ref<string | null>(null)
async function saveScanner(change: Partial<AppState['settings']>) {
  saveError.value = null
  try {
    app.state = { ...s.value, ...(await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, ...change } })) }
    await refresh() // the next scan time comes with the full state
  } catch (e) {
    saveError.value = (e as Error).message
  }
}

// The countdown ticks each second between the 5-second state refreshes.
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => (clock = setInterval(() => (now.value = Date.now()), 1000)))
onUnmounted(() => clearInterval(clock))
const every = computed(() => s.value.settings.scanEveryMin)
const left = computed(() => (s.value.scanner.nextScan == null ? null : Math.max(0, s.value.scanner.nextScan - now.value)))
/** Within this interval: the bar fills as the scan nears. Further off (market closed), only the time is shown. */
const soon = computed(() => left.value != null && left.value <= every.value * 60_000)
const clockText = computed(() => {
  const ms = left.value ?? 0
  const sec = Math.ceil(ms / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
})
const filled = computed(() => (soon.value ? 100 - (left.value! / (every.value * 60_000)) * 100 : 0))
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
  <div class="split">
  <div>
  <section class="card stack" aria-labelledby="scan-h">
    <div class="row">
      <h2 id="scan-h">Scanner</h2>
      <button class="btn" :disabled="s.scanner.scanning" @click="scanNow">{{ s.scanner.scanning ? 'Scanning…' : 'Scan now' }}</button>
    </div>
    <div class="controls">
      <label class="toggle">
        <input type="checkbox" :checked="s.settings.scanner" :disabled="s.settings.halted" @change="saveScanner({ scanner: ($event.target as HTMLInputElement).checked })" />
        <span>Scan on its own while the market is open</span>
      </label>
      <label class="every">
        <span>Every</span>
        <select :value="every" @change="saveScanner({ scanEveryMin: Number(($event.target as HTMLSelectElement).value) })">
          <option v-for="m in SCAN_EVERY" :key="m" :value="m">{{ m === 60 ? '1 hour' : `${m} minutes` }}</option>
        </select>
      </label>
    </div>
    <div v-if="s.scanner.scanning" class="next" role="status"><span class="next__label">Scanning now…</span></div>
    <div v-else-if="left != null" class="next">
      <span class="next__label">
        <template v-if="left === 0">Next scan any moment</template>
        <template v-else-if="soon">Next scan in <strong class="num" role="timer" :aria-label="`${clockText} until the next scan`">{{ clockText }}</strong></template>
        <template v-else>Next scan {{ time(s.scanner.nextScan!) }}, at the open</template>
      </span>
      <div v-if="soon" class="bar" aria-hidden="true"><div class="bar__fill" :style="{ transform: `scaleX(${filled / 100})` }" /></div>
    </div>
    <p v-else class="small muted">{{ s.settings.halted ? 'Trading is halted, so the scanner is off.' : 'The scanner is off: turn it on, or press Scan now.' }}</p>
    <p class="small muted">
      Intraday bots read the 5-minute bar that just closed<template v-if="every > 5">, so with scans {{ every === 60 ? 'an hour' : `${every} minutes` }} apart they miss setups on the bars in between</template>; swing bots read the day after 3:30 pm ET.
      Stops and targets wait in TWS, and the app's own exits still check every 5 minutes, whatever the interval.
      <template v-if="s.scanner.lastScan"> Last scan {{ time(s.scanner.lastScan) }}.</template>
    </p>
    <p v-if="saveError" class="note note--bad small" role="alert">{{ saveError }}</p>
    <p v-if="scanMsg" class="small" role="status">{{ scanMsg }}</p>
    <p v-if="s.scanner.lastError" class="note note--warn small">{{ s.scanner.lastError }}</p>
  </section>

  <section class="stack" aria-labelledby="props-h">
    <div class="row">
      <h2 id="props-h">Proposals <span class="muted small">(waiting for you)</span></h2>
      <button v-if="openProps.length > 1" class="btn btn--sm" :disabled="skipping" @click="skipAll">{{ skipping ? 'Skipping…' : `Skip all (${openProps.length})` }}</button>
    </div>
    <p v-if="skipMsg" class="small" :class="{ 'note note--bad': skipMsg.bad }" role="status">{{ skipMsg.text }}</p>
    <p v-if="!openProps.length" class="muted small">None right now. Intraday proposals expire after {{ s.settings.limits.proposalTtlMin }} minutes, because the price moves on; swing proposals stay open until 3:58 pm ET.</p>
    <article v-for="p in openProps" :key="p.id" class="card stack proposal">
      <div class="row">
        <h3>{{ p.symbol }} <span class="muted small">· {{ botName(s.settings, p.bot, p.strategy) }} · {{ p.kind === 'sell' ? 'your stock' : p.style }}</span></h3>
        <span class="small muted">{{ age(p) }} min ago</span>
      </div>
      <div v-if="p.kind === 'sell'" class="nums num">
        <div><small class="muted">Sell (yours)</small><strong>{{ p.shares }} at market</strong><small class="muted">about {{ usd(p.shares * p.entry, 0) }}</small></div>
        <div><small class="muted">Last price</small><strong>{{ usd(p.entry) }}</strong></div>
      </div>
      <div v-else class="nums num">
        <div><small class="muted">Buy</small><strong>{{ p.shares }} @ {{ usd(p.entry) }}</strong><small class="muted">{{ usd(p.shares * p.entry, 0) }}</small></div>
        <div><small class="muted">Stop</small><strong>{{ usd(p.stop) }}</strong><small class="loss">risk {{ usd(risk(p), 0) }}</small></div>
        <div><small class="muted">Target</small><strong>{{ usd(p.target) }}</strong><small class="gain">+{{ usd(reward(p), 0) }}</small></div>
      </div>
      <ul class="why small">
        <li v-for="(w, i) in p.why" :key="i">{{ w }}</li>
        <li v-if="p.kind !== 'sell' && p.style === 'intraday'">Closed at market at 3:55 pm ET if neither the stop nor the target is hit</li>
      </ul>
      <p v-if="p.kind === 'sell'" class="small muted">Shares you bought outside the app. Approving sells them at market under your own reference; the kill switch doesn't block a sale. Open until the close.</p>
      <p v-else class="small muted">Bars from {{ p.source }}. The buy is a limit up to {{ s.settings.entryBufferPct }}% above the entry, with the stop and target attached.</p>
      <div v-if="results[p.id] && !results[p.id].ok" class="note note--bad small" role="alert">
        <div v-for="(b, i) in results[p.id].blocks" :key="i">{{ b }}</div>
      </div>
      <div class="row">
        <button class="btn btn--primary" :disabled="pending === p.id || (p.kind !== 'sell' && s.settings.halted)" @click="approve(p)">{{ pending === p.id ? 'Checking…' : p.kind === 'sell' ? 'Approve and sell' : 'Approve and send' }}</button>
        <button class="btn" @click="reject(p)">Skip</button>
      </div>
    </article>
  </section>
  </div>

  <div>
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
            <td class="num">{{ p.kind === 'sell' ? `Sell ${p.shares} (yours)` : `${p.shares} @ ${usd(p.entry)}` }}</td>
            <td>{{ p.status }}</td>
            <td class="muted">{{ p.note }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
  </div>
  </div>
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
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 24px;
}
.every {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}
.every select {
  min-height: var(--tap);
}
.next {
  display: grid;
  gap: 6px;
}
.next__label {
  font-size: 14px;
}
.bar {
  height: 6px;
  border-radius: 999px;
  background: var(--surface-2);
  overflow: hidden;
}
.bar__fill {
  height: 100%;
  background: var(--accent);
  transform-origin: left;
  transition: transform 1s linear;
}
@media (prefers-reduced-motion: reduce) {
  .bar__fill {
    transition: none;
  }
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
