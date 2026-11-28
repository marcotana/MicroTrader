<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, type AppState } from '../api'
import type { Limits } from '../core/types'

const props = defineProps<{ act: (path: string, body?: unknown) => Promise<void> }>()
const s = computed(() => app.state!)
const limits = ref<Limits>({ ...s.value.settings.limits })
const port = ref(s.value.settings.port)
const clientId = ref(s.value.settings.clientId)
const buffer = ref(s.value.settings.entryBufferPct)
const scanLimits = ref({ ...s.value.settings.scanLimits })
const msg = ref<string | null>(null)
const err = ref<string | null>(null)

const fields: { key: keyof Limits; label: string; hint: string }[] = [
  { key: 'maxPosition', label: 'Largest position, $', hint: 'Shares × price for one trade' },
  { key: 'maxTotal', label: 'All positions and entries, $', hint: 'Across every bot' },
  { key: 'riskPerTrade', label: 'Risk per trade, $', hint: 'Lost if the stop is hit (before slippage)' },
  { key: 'dailyLoss', label: 'Daily loss stop, $', hint: 'No new orders once the day is down this much' },
  { key: 'maxTradesPerDay', label: 'Trades per day', hint: '' },
  { key: 'proposalTtlMin', label: 'Proposal expires after, minutes', hint: 'Intraday bots; swing proposals stay open until 3:58 pm ET' },
  { key: 'maxDriftPct', label: 'Price may move from the entry, %', hint: 'Before approval is refused as stale' },
]

async function save() {
  err.value = msg.value = null
  try {
    const r = await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, limits: limits.value, port: port.value, clientId: clientId.value, entryBufferPct: buffer.value, scanLimits: scanLimits.value } })
    app.state = { ...s.value, ...r }
    limits.value = { ...r.settings.limits }
    scanLimits.value = { ...r.settings.scanLimits }
    msg.value = 'Saved.'
  } catch (e) {
    err.value = (e as Error).message
  }
}
const phrase = ref('')
const unlock = () => props.act('/live-lock', { unlock: true, confirm: phrase.value }).then(() => (phrase.value = ''))
const lock = () => props.act('/live-lock', { unlock: false })
</script>

<template>
  <div class="stack">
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
    <div class="bar">
      <button class="btn btn--primary" @click="save">Save settings</button>
      <span v-if="msg" class="small" role="status">{{ msg }}</span>
      <span v-if="err" class="small loss" role="alert">{{ err }}</span>
    </div>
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
.bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
</style>
