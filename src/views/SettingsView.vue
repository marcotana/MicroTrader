<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, type AppState } from '../api'
import { START_WATCHLIST } from '../core/settings'
import type { Limits } from '../core/types'

const props = defineProps<{ act: (path: string, body?: unknown) => Promise<void> }>()
const s = computed(() => app.state!)
const limits = ref<Limits>({ ...s.value.settings.limits })
const watch = ref(s.value.settings.watchlist.join(', '))
const port = ref(s.value.settings.port)
const clientId = ref(s.value.settings.clientId)
const buffer = ref(s.value.settings.entryBufferPct)
const msg = ref<string | null>(null)
const err = ref<string | null>(null)

const fields: { key: keyof Limits; label: string; hint: string }[] = [
  { key: 'maxPosition', label: 'Largest position, $', hint: 'Shares × price for one trade' },
  { key: 'maxTotal', label: 'All positions and entries, $', hint: 'Across every bot' },
  { key: 'riskPerTrade', label: 'Risk per trade, $', hint: 'Lost if the stop is hit (before slippage)' },
  { key: 'dailyLoss', label: 'Daily loss stop, $', hint: 'No new orders once the day is down this much' },
  { key: 'maxTradesPerDay', label: 'Trades per day', hint: '' },
  { key: 'proposalTtlMin', label: 'Proposal expires after, minutes', hint: '' },
  { key: 'maxDriftPct', label: 'Price may move from the entry, %', hint: 'Before approval is refused as stale' },
]

async function save() {
  err.value = msg.value = null
  try {
    const watchlist = watch.value.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean)
    // Bots keep watching their symbols; a symbol new to the watchlist is added to every bot.
    const added = watchlist.filter((x) => !s.value.settings.watchlist.includes(x))
    const bots = Object.fromEntries(Object.entries(s.value.settings.bots).map(([k, v]) => [k, { ...v, symbols: [...v.symbols, ...added] }]))
    const r = await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, limits: limits.value, watchlist, bots, port: port.value, clientId: clientId.value, entryBufferPct: buffer.value } })
    app.state = { ...s.value, ...r }
    limits.value = { ...r.settings.limits }
    watch.value = r.settings.watchlist.join(', ')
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
      <h2>Watchlist</h2>
      <input v-model="watch" type="text" aria-label="Watchlist symbols" />
      <p class="small muted">
        Comma-separated. Started with {{ START_WATCHLIST.join(', ') }}: your RXRX, SOUN and SERV, plus IONQ, RKLB, ACHR and
        BBAI, liquid high-beta names retail traders crowd into, which tend to swing with them. QQQ is read as the market gauge.
      </p>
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
}
.bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
</style>
