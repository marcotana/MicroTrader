<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { app, call, type AppState } from '../api'
import { BOTS } from '../core/bots'
import type { BotSettings } from '../core/settings'

/** Each bot's rules in plain words, on/off, the symbols it watches and every number it reads. */
const s = computed(() => app.state!)
const draft = ref<Record<string, BotSettings>>({})
const reset = () => (draft.value = JSON.parse(JSON.stringify(s.value.settings.bots)))
reset()
watch(() => s.value.settings.bots, (v, old) => JSON.stringify(v) !== JSON.stringify(old) && reset())
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(s.value.settings.bots))
const msg = ref<string | null>(null)
async function save() {
  const r = await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, bots: draft.value } })
  app.state = { ...s.value, ...r }
  reset()
  msg.value = 'Saved. The scanner uses these from its next pass.'
}
const toggleSymbol = (id: string, sym: string, on: boolean) => {
  const list = draft.value[id].symbols
  draft.value[id].symbols = on ? [...new Set([...list, sym])] : list.filter((x) => x !== sym)
}
const defaults = (id: string) => (draft.value[id].params = { ...BOTS.find((b) => b.id === id)!.defaults })
</script>

<template>
  <div class="stack">
    <p class="small muted">
      Five starting bots, long only. None is known to make money on these stocks: test each on the Backtest tab, then let it
      propose trades on the paper account for a few weeks before trusting it.
    </p>
    <div class="bar">
      <button class="btn btn--primary" :disabled="!dirty" @click="save">Save changes</button>
      <button class="btn" :disabled="!dirty" @click="reset">Undo</button>
      <span v-if="msg" class="small" role="status">{{ msg }}</span>
    </div>
    <article v-for="b in BOTS" :key="b.id" class="card stack" :class="{ off: !draft[b.id].enabled }">
      <div class="head">
        <label class="toggle">
          <input v-model="draft[b.id].enabled" type="checkbox" :aria-label="`${b.name} on`" />
          <h2>{{ b.name }}</h2>
        </label>
        <span class="pill">{{ b.style === 'intraday' ? 'Intraday · 5-minute bars' : 'Swing · daily bars' }}</span>
      </div>
      <p class="small">{{ b.summary }}</p>
      <ol class="rules small">
        <li v-for="(r, i) in b.rules" :key="i">{{ r }}</li>
      </ol>
      <fieldset class="syms">
        <legend class="small muted">Watches</legend>
        <label v-for="sym in s.settings.watchlist" :key="sym" class="chip">
          <input type="checkbox" :checked="draft[b.id].symbols.includes(sym)" @change="toggleSymbol(b.id, sym, ($event.target as HTMLInputElement).checked)" />
          {{ sym }}
        </label>
      </fieldset>
      <details>
        <summary class="small">Settings ({{ b.params.length }})</summary>
        <div class="params">
          <label v-for="q in b.params" :key="q.key" class="param">
            <span class="small">{{ q.label }} <span class="muted">(default {{ b.defaults[q.key] }})</span></span>
            <span class="pair">
              <input v-model.number="draft[b.id].params[q.key]" type="range" :min="q.min" :max="q.max" :step="q.step" />
              <input v-model.number="draft[b.id].params[q.key]" type="number" :min="q.min" :max="q.max" :step="q.step" class="numin" />
            </span>
            <span v-if="q.hint" class="small muted">{{ q.hint }}</span>
          </label>
          <button class="btn btn--sm" @click="defaults(b.id)">Back to defaults</button>
        </div>
      </details>
    </article>
  </div>
</template>

<style scoped>
.bar {
  position: sticky;
  top: 104px;
  z-index: 2;
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  padding: 8px 0;
  background: var(--bg);
}
.off {
  opacity: 0.6;
}
.head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.head h2 {
  font-size: 16px;
}
.toggle {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: var(--tap);
}
.toggle input {
  width: 20px;
  height: 20px;
}
.rules {
  margin: 0;
  padding-left: 20px;
  display: grid;
  gap: 2px;
}
.syms {
  border: 0;
  padding: 0;
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.syms legend {
  margin-bottom: 4px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
}
summary {
  min-height: var(--tap);
  display: flex;
  align-items: center;
  cursor: pointer;
  font-weight: 600;
}
.params {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  align-items: end;
}
.param {
  display: grid;
  gap: 4px;
}
.pair {
  display: flex;
  gap: 8px;
  align-items: center;
}
.pair input[type='range'] {
  flex: 1;
  min-width: 0;
}
.numin {
  width: 80px;
}
</style>
