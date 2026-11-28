<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { app, call, loadGroups, type AppState, type Group } from '../api'
import { BOTS } from '../core/bots'
import { checkBudget, cleanSymbols, intradayLoad, resolveUniverse } from '../core/groups'
import type { BotSettings } from '../core/settings'

/** Each bot's rules in plain words, on/off, the groups it watches and every number it reads. */
const s = computed(() => app.state!)
const groups = ref<Group[]>([])
const groupError = ref<string | null>(null)
onMounted(() => loadGroups().then((g) => (groups.value = g)).catch((e) => (groupError.value = (e as Error).message)))
const byId = computed(() => new Map(groups.value.map((g) => [g.id, g])))
const kinds = computed(() => [
  { label: 'Yours', list: groups.value.filter((g) => g.kind === 'custom') },
  { label: 'Daily lists · change every morning', list: groups.value.filter((g) => g.kind === 'daily') },
  { label: 'Index lists', list: groups.value.filter((g) => g.kind === 'index' && !g.id.startsWith('sp500-')) },
  { label: 'S&P 500 sectors', list: groups.value.filter((g) => g.id.startsWith('sp500-')), short: true },
])
const count = (g: Group) => (g.kind === 'daily' ? `${g.scan?.rows ?? 0} max` : g.symbols.length || 'empty')
const draft = ref<Record<string, BotSettings>>({})
const reset = () => (draft.value = JSON.parse(JSON.stringify(s.value.settings.bots)))
reset()
watch(() => s.value.settings.bots, (v, old) => JSON.stringify(v) !== JSON.stringify(old) && reset())
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(s.value.settings.bots))
const msg = ref<string | null>(null)
const err = ref<string | null>(null)
async function save() {
  err.value = msg.value = null
  try {
    const r = await call<Pick<AppState, 'settings'>>('PUT', '/settings', { settings: { ...s.value.settings, bots: draft.value } })
    app.state = { ...s.value, ...r }
    reset()
    msg.value = 'Saved. The scanner uses these from its next pass.'
  } catch (e) {
    err.value = (e as Error).message
  }
}
const toggleGroup = (id: string, gid: string, on: boolean) => {
  const list = draft.value[id].groups
  draft.value[id].groups = on ? [...new Set([...list, gid])] : list.filter((x) => x !== gid)
}
const symbolsText = (list: string[]) => list.join(', ')
const setSymbols = (id: string, key: 'extra' | 'exclude', text: string) => (draft.value[id][key] = cleanSymbols(text.split(/[\s,;]+/)))

// Intraday bots share TWS's data limit: the page refuses a selection the server would refuse. Like the server, it
// lets through a change that keeps or lowers a load already over the limit (an index refresh can grow a group).
const intradayDraft = computed(() => BOTS.filter((b) => b.style === 'intraday' && draft.value[b.id].enabled).map((b) => draft.value[b.id]))
const load = computed(() => intradayLoad(intradayDraft.value, byId.value))
const savedLoad = computed(() => intradayLoad(BOTS.filter((b) => b.style === 'intraday' && s.value.settings.bots[b.id]?.enabled).map((b) => s.value.settings.bots[b.id]), byId.value))
const limits = computed(() => s.value.settings.scanLimits)
const over = computed(() => (groups.value.length ? checkBudget(intradayDraft.value, byId.value, limits.value.intraday) : null))
const blocked = computed(() => !!over.value && load.value > savedLoad.value)
const watching = (id: string) => resolveUniverse(draft.value[id], byId.value).length
/** Today's shortlist for a bot, only while it matches the groups the bot is saved with. */
const todayShortlist = (id: string) => {
  const e = s.value.shortlist?.day === s.value.clock.day ? s.value.shortlist.byBot[id] : undefined
  const saved = s.value.settings.bots[id]
  return e && saved && e.key === resolveUniverse(saved, byId.value).join(',') ? e : undefined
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
      <button class="btn btn--primary" :disabled="!dirty || blocked" @click="save">Save changes</button>
      <button class="btn" :disabled="!dirty" @click="reset">Undo</button>
      <span class="meter small" :class="{ 'meter--over': over }" :title="`TWS allows about 60 data requests per 10 minutes, and intraday bots scan every 5 minutes`">
        Intraday bots: <strong class="num">{{ load }}</strong> of {{ limits.intraday }} symbols
      </span>
      <span v-if="msg" class="small" role="status">{{ msg }}</span>
    </div>
    <p v-if="over" class="note note--bad" role="alert">{{ over }}</p>
    <p v-if="err" class="note note--bad" role="alert">{{ err }}</p>
    <p v-if="groupError" class="note note--bad" role="alert">Couldn't load the groups: {{ groupError }}. Reload the page to try again.</p>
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
      <fieldset class="watch">
        <legend class="small"><strong>Watches {{ watching(b.id) }} symbols</strong></legend>
        <p v-if="b.style === 'swing' && watching(b.id) > limits.swing" class="small muted">
          Each morning the {{ limits.swing }} closest to a setup are kept for the 3:30 pm check.
          <template v-if="todayShortlist(b.id)">Today's shortlist: {{ todayShortlist(b.id)!.symbols.length }} of {{ todayShortlist(b.id)!.from }}.</template>
        </p>
        <div v-for="k in kinds" :key="k.label" v-show="k.list.length" class="kind">
          <span class="small muted">{{ k.label }}</span>
          <div class="chips">
            <label v-for="g in k.list" :key="g.id" class="chip" :class="{ 'chip--on': draft[b.id].groups.includes(g.id) }">
              <input type="checkbox" :checked="draft[b.id].groups.includes(g.id)" @change="toggleGroup(b.id, g.id, ($event.target as HTMLInputElement).checked)" />
              {{ k.short ? g.name.replace('S&P 500 · ', '') : g.name }} <span class="muted num">{{ count(g) }}</span>
            </label>
          </div>
        </div>
        <div class="extras">
          <label class="field">
            <span class="small">Also watch</span>
            <input type="text" :value="symbolsText(draft[b.id].extra)" placeholder="e.g. NVDA, PLTR" spellcheck="false" @change="setSymbols(b.id, 'extra', ($event.target as HTMLInputElement).value)" />
          </label>
          <label class="field">
            <span class="small">Never watch</span>
            <input type="text" :value="symbolsText(draft[b.id].exclude)" placeholder="e.g. TSLA" spellcheck="false" @change="setSymbols(b.id, 'exclude', ($event.target as HTMLInputElement).value)" />
          </label>
        </div>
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
.watch {
  border: 0;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 10px;
}
.watch legend {
  margin-bottom: 4px;
}
.watch p {
  margin: 0;
}
.kind {
  display: grid;
  gap: 4px;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip--on {
  border-color: var(--primary);
  background: var(--sunken);
}
.extras {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.field {
  display: grid;
  gap: 4px;
}
.meter {
  margin-left: auto;
}
.meter--over {
  color: var(--loss);
  font-weight: 600;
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
