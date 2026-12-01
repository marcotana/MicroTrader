<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { app, call, loadGroups, type AppState, type Group } from '../api'
import { checkBudget, cleanSymbols, intradayLoad, resolveUniverse } from '../core/groups'
import { MAX_BOTS, MY_WATCHLIST, NO_CAPS, STARTER_BOTS, type BotSettings } from '../core/settings'
import { PROFILES, PROFILE_LABEL, STRATEGIES, startingBot, strategyById, type Profile } from '../core/strategies'
import type { Strategy } from '../core/types'
import SubTabs from '../components/SubTabs.vue'

/** Your bots: each runs a strategy with its own name, style, risk, groups and numbers. Changes apply on Save. */
const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const s = computed(() => app.state!)
const groups = ref<Group[]>([])
const groupError = ref<string | null>(null)
onMounted(() => loadGroups().then((g) => (groups.value = g)).catch((e) => (groupError.value = (e as Error).message)))
const byId = computed(() => new Map(groups.value.map((g) => [g.id, g])))
const kinds = computed(() => [
  { label: 'Yours', list: groups.value.filter((g) => g.kind === 'custom') },
  { label: 'Daily lists · change every morning', list: groups.value.filter((g) => g.kind === 'daily') },
  { label: 'Most traded · rebuilt every morning', list: groups.value.filter((g) => g.kind === 'top') },
  { label: 'Index lists', list: groups.value.filter((g) => g.kind === 'index' && !g.id.startsWith('sp500-')) },
  { label: 'S&P 500 sectors', list: groups.value.filter((g) => g.id.startsWith('sp500-')), short: true },
])
const count = (g: Group) => (g.kind === 'daily' ? `${g.scan?.rows ?? 0} max` : g.kind === 'top' ? `${g.top?.n ?? 0} max` : g.symbols.length || 'empty')
const draft = ref<Record<string, BotSettings>>({})
const reset = () => {
  draft.value = JSON.parse(JSON.stringify(s.value.settings.bots))
  deleted.value = null
}
const deleted = ref<{ id: string; bot: BotSettings; at: number } | null>(null)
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

type Row = { id: string; bs: BotSettings; strat: Strategy }
const rowsOf = (bots: Record<string, BotSettings>): Row[] =>
  Object.entries(bots).flatMap(([id, bs]) => {
    const strat = strategyById(bs.strategy)
    return strat ? [{ id, bs, strat }] : []
  })
const rows = computed(() => rowsOf(draft.value))
const subTabs = computed(() => [
  { id: 'intraday', label: 'Intraday', count: rows.value.filter((r) => r.strat.style === 'intraday').length },
  { id: 'swing', label: 'Swing', count: rows.value.filter((r) => r.strat.style === 'swing').length },
  { id: 'new', label: 'New bot' },
])
const shownRows = computed(() => rows.value.filter((r) => r.strat.style === props.sub))
const enabledIntraday = (r: Row[]) => r.filter((x) => x.strat.style === 'intraday' && x.bs.enabled).map((x) => x.bs)

// Intraday bots share TWS's data limit: the page refuses a selection the server would refuse. Like the server, it
// lets through a change that keeps or lowers a load already over the limit (an index refresh can grow a group).
const load = computed(() => intradayLoad(enabledIntraday(rows.value), byId.value))
const savedLoad = computed(() => intradayLoad(enabledIntraday(rowsOf(s.value.settings.bots)), byId.value))
const limits = computed(() => s.value.settings.scanLimits)
const over = computed(() => (groups.value.length ? checkBudget(enabledIntraday(rows.value), byId.value, limits.value.intraday) : null))
const blocked = computed(() => !!over.value && load.value > savedLoad.value)
const watching = (id: string) => resolveUniverse(draft.value[id], byId.value).length
/** Today's shortlist for a bot, only while it matches the groups the bot is saved with. */
const todayShortlist = (id: string) => {
  const e = s.value.shortlist?.day === s.value.clock.day ? s.value.shortlist.byBot[id] : undefined
  const saved = s.value.settings.bots[id]
  return e && saved && e.key === resolveUniverse(saved, byId.value).join(',') ? e : undefined
}
const usd = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
const CAP_FIELDS: { key: keyof BotSettings['caps']; label: string; hint?: string; step: number }[] = [
  { key: 'budget', label: 'Budget, $', hint: 'Most it has in the market at once, at cost', step: 100 },
  { key: 'perDay', label: 'New money a day, $', step: 100 },
  { key: 'perWeek', label: 'New money a week, $', step: 100 },
  { key: 'perMonth', label: 'New money a month, $', step: 100 },
  { key: 'maxOpen', label: 'Most open trades', step: 1 },
  { key: 'maxTradesDay', label: 'Most trades a day', step: 1 },
]
const capCount = (bs: BotSettings) => Object.values(bs.caps).filter((v) => typeof v === 'number' && v > 0).length + (bs.trailing ? 1 : 0) + (bs.exitOnReversal ? 1 : 0)
/** How many of the stocks a bot watches are on a wash-sale block now (shown only when the setting is on). */
const washBlocked = (id: string) => {
  const blocked = new Set(s.value.limits.wash.map((w) => w.symbol))
  const list = resolveUniverse(draft.value[id], byId.value)
  return { n: list.filter((x) => blocked.has(x)).length, total: list.length }
}
const riskLine = (bs: BotSettings) => `Risks ${usd(s.value.settings.limits.riskPerTrade * bs.riskMult)} a trade (${bs.riskMult} × your ${usd(s.value.settings.limits.riskPerTrade)} limit)`
const defaults = (r: Row) => (draft.value[r.id].params = { ...r.strat.defaults })
const applyStyle = (r: Row) => Object.assign(draft.value[r.id], startingBot(r.strat, draft.value[r.id].profile))

// ---- New bot, duplicate, delete
const byStyle = PROFILES.map((p) => ({ profile: p, list: STRATEGIES.filter((x) => x.suggests === p) })).filter((g) => g.list.length)
const newStrategy = ref(STRATEGIES[0].id)
const newProfile = ref<Profile>(STRATEGIES[0].suggests)
const newName = ref('')
const picked = computed(() => strategyById(newStrategy.value)!)
watch(newStrategy, () => (newProfile.value = picked.value.suggests))
const full = computed(() => rows.value.length >= MAX_BOTS)
const newId = () => `b-${Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('')}`
/** Puts a bot into the draft (after `after` when given) and brings it into view, its name ready to edit. */
function place(id: string, bot: BotSettings, after?: string) {
  const list = Object.entries(draft.value)
  const at = after ? list.findIndex(([k]) => k === after) + 1 : list.length
  list.splice(at, 0, [id, bot])
  draft.value = Object.fromEntries(list)
  const style = strategyById(bot.strategy)?.style
  if (style && style !== props.sub) emit('sub', style)
  void nextTick(() => {
    const el = document.getElementById(`bot-${id}`)
    el?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    el?.querySelector<HTMLInputElement>('.name')?.focus({ preventScroll: true })
  })
}
function addBot() {
  const st = picked.value
  const known = (g: string[]) => g.filter((x) => byId.value.has(x))
  const name = newName.value.trim().slice(0, 40) || st.name
  place(newId(), { name, strategy: st.id, profile: newProfile.value, enabled: false, groups: known(STARTER_BOTS[st.id]?.groups ?? [MY_WATCHLIST]), extra: [], exclude: [], ...startingBot(st, newProfile.value), caps: { ...NO_CAPS }, trailing: false, exitOnReversal: false })
  newName.value = ''
  msg.value = `Added ${name}, turned off. Pick its groups, turn it on and save.`
}
function duplicate(r: Row) {
  place(newId(), { ...JSON.parse(JSON.stringify(r.bs)), name: `${r.bs.name} (copy)`.slice(0, 40), enabled: false }, r.id)
  msg.value = `Copied ${r.bs.name}, turned off.`
}
function remove(r: Row) {
  const list = Object.keys(draft.value)
  deleted.value = { id: r.id, bot: r.bs, at: list.indexOf(r.id) }
  const { [r.id]: _gone, ...rest } = draft.value
  draft.value = rest
  msg.value = null
}
function undoDelete() {
  const d = deleted.value
  if (!d) return
  const list = Object.entries(draft.value)
  list.splice(d.at, 0, [d.id, d.bot])
  draft.value = Object.fromEntries(list)
  deleted.value = null
}
</script>

<template>
  <div class="stack">
    <p class="small muted">
      Each bot runs one strategy with its own numbers, risk and groups, long only. None is known to make money: test each
      on the Backtest tab, then let it propose trades on the paper account for a few weeks before trusting it.
    </p>
    <div class="bar">
      <button class="btn btn--primary" :disabled="!dirty || blocked" @click="save">Save changes</button>
      <button class="btn" :disabled="!dirty" @click="reset">Undo all</button>
      <span class="meter small" :class="{ 'meter--over': over }" title="Set the limit in Settings → Scan limits">
        Intraday bots: <strong class="num">{{ load }}</strong> of {{ limits.intraday }} symbols
      </span>
      <span v-if="msg" class="small" role="status">{{ msg }}</span>
    </div>
    <p v-if="deleted" class="note" role="status">
      Deleted {{ deleted.bot.name }}. Save to confirm, or
      <button class="btn btn--sm" @click="undoDelete">Undo</button>
    </p>
    <p v-if="over" class="note note--bad" role="alert">{{ over }}</p>
    <p v-if="err" class="note note--bad" role="alert">{{ err }}</p>
    <p v-if="groupError" class="note note--bad" role="alert">Couldn't load the groups: {{ groupError }}. Reload the page to try again.</p>

    <SubTabs :tabs="subTabs" :model-value="props.sub" label="Bots by style" @update:model-value="emit('sub', $event)" />
    <section v-show="props.sub === 'new'" id="panel-new" class="card stack" role="tabpanel" aria-labelledby="tab-new">
      <h2 class="sr-only">New bot</h2>
      <div class="newbot">
        <label class="field">
          <span class="small"><strong>Strategy</strong></span>
          <select v-model="newStrategy">
            <optgroup v-for="g in byStyle" :key="g.profile" :label="PROFILE_LABEL[g.profile]">
              <option v-for="x in g.list" :key="x.id" :value="x.id">{{ x.name }} ({{ x.style === 'intraday' ? 'intraday' : 'swing' }})</option>
            </optgroup>
          </select>
        </label>
        <label class="field">
          <span class="small"><strong>Style</strong></span>
          <select v-model="newProfile">
            <option v-for="p in PROFILES" :key="p" :value="p">{{ PROFILE_LABEL[p] }}</option>
          </select>
        </label>
        <label class="field">
          <span class="small"><strong>Name</strong></span>
          <input v-model="newName" type="text" maxlength="40" :placeholder="picked.name" />
        </label>
        <button class="btn" :disabled="full" @click="addBot">Add bot</button>
      </div>
      <p class="small muted">{{ picked.summary }}</p>
      <p v-if="full" class="small muted">You have {{ MAX_BOTS }} bots, the most this page keeps. Delete one to add another.</p>
    </section>

    <div v-show="props.sub !== 'new'" :id="`panel-${props.sub}`" class="panel bots" role="tabpanel" :aria-labelledby="`tab-${props.sub}`">
    <p v-if="!shownRows.length" class="note span-all">No {{ props.sub }} bots yet. Add one on the New bot tab, then save.</p>

    <article v-for="r in rows" v-show="r.strat.style === props.sub" :id="`bot-${r.id}`" :key="r.id" class="card stack bot" :class="{ off: !r.bs.enabled }">
      <div class="head">
        <label class="toggle">
          <input v-model="r.bs.enabled" type="checkbox" :aria-label="`${r.bs.name} on`" />
          <span class="small">{{ r.bs.enabled ? 'On' : 'Off' }}</span>
        </label>
        <input v-model="r.bs.name" class="name" type="text" maxlength="40" :aria-label="`Name of ${r.bs.name}`" />
        <span class="pill">{{ PROFILE_LABEL[r.bs.profile] }}</span>
        <span class="pill">{{ r.strat.style === 'intraday' ? 'Intraday · 5-minute bars' : 'Swing · daily bars' }}</span>
      </div>
      <p class="small"><span class="muted">Runs {{ r.strat.name }}.</span> {{ r.strat.summary }}</p>
      <div class="setup">
        <label class="field">
          <span class="small"><strong>Style</strong></span>
          <select v-model="r.bs.profile">
            <option v-for="p in PROFILES" :key="p" :value="p">{{ PROFILE_LABEL[p] }}</option>
          </select>
        </label>
        <label class="field">
          <span class="small"><strong>Risk multiplier</strong></span>
          <input v-model.number="r.bs.riskMult" type="number" min="0.25" max="1" step="0.05" class="numin" />
          <span class="small muted">{{ riskLine(r.bs) }}</span>
        </label>
        <div class="actions">
          <button class="btn btn--sm" @click="applyStyle(r)">Use {{ PROFILE_LABEL[r.bs.profile].toLowerCase() }} starting numbers</button>
          <button class="btn btn--sm" :disabled="full" @click="duplicate(r)">Duplicate</button>
          <button class="btn btn--sm" @click="remove(r)">Delete</button>
        </div>
      </div>
      <details>
        <summary class="small">How it decides</summary>
        <ol class="rules small">
          <li v-for="(x, i) in r.strat.rules" :key="i">{{ x }}</li>
        </ol>
      </details>
      <fieldset class="watch">
        <legend class="small"><strong>Watches {{ watching(r.id) }} symbols</strong></legend>
        <p v-if="r.strat.style === 'swing' && watching(r.id) > limits.swing" class="small muted">
          Each morning the {{ limits.swing }} closest to a setup are kept for the 3:30 pm check.
          <template v-if="todayShortlist(r.id)">Today's shortlist: {{ todayShortlist(r.id)!.symbols.length }} of {{ todayShortlist(r.id)!.from }}.</template>
        </p>
        <div v-for="k in kinds" :key="k.label" v-show="k.list.length" class="kind">
          <span class="small muted">{{ k.label }}</span>
          <div class="chips">
            <label v-for="g in k.list" :key="g.id" class="chip" :class="{ 'chip--on': r.bs.groups.includes(g.id) }">
              <input type="checkbox" :checked="r.bs.groups.includes(g.id)" @change="toggleGroup(r.id, g.id, ($event.target as HTMLInputElement).checked)" />
              {{ k.short ? g.name.replace('S&P 500 · ', '') : g.name }} <span class="muted num">{{ count(g) }}</span>
            </label>
          </div>
        </div>
        <div class="extras">
          <label class="field">
            <span class="small">Also watch</span>
            <input type="text" :value="symbolsText(r.bs.extra)" placeholder="e.g. NVDA, PLTR" spellcheck="false" @change="setSymbols(r.id, 'extra', ($event.target as HTMLInputElement).value)" />
          </label>
          <label class="field">
            <span class="small">Never watch</span>
            <input type="text" :value="symbolsText(r.bs.exclude)" placeholder="e.g. TSLA" spellcheck="false" @change="setSymbols(r.id, 'exclude', ($event.target as HTMLInputElement).value)" />
          </label>
        </div>
      </fieldset>
      <details>
        <summary class="small">Numbers ({{ r.strat.params.length }})</summary>
        <p v-if="r.strat.style === 'swing'" class="small muted">Changing the hold or exit numbers also changes them for this bot's open trades.</p>
        <div class="params">
          <label v-for="q in r.strat.params" :key="q.key" class="param">
            <span class="small">{{ q.label }} <span class="muted">(default {{ r.strat.defaults[q.key] }})</span></span>
            <span class="pair">
              <input v-model.number="r.bs.params[q.key]" type="range" :min="q.min" :max="q.max" :step="q.step" :aria-label="q.label" />
              <input v-model.number="r.bs.params[q.key]" type="number" :min="q.min" :max="q.max" :step="q.step" class="numin" :aria-label="`${q.label}, number`" />
            </span>
            <span v-if="q.hint" class="small muted">{{ q.hint }}</span>
          </label>
          <button class="btn btn--sm" @click="defaults(r)">Back to the strategy's defaults</button>
        </div>
      </details>
      <details>
        <summary class="small">Limits{{ capCount(r.bs) ? ` (${capCount(r.bs)} set)` : '' }}</summary>
        <p class="small muted">On top of the limits in Settings. Leave a box empty for no cap. A proposal that would go over a money cap is made smaller, or not made.</p>
        <div class="caps">
          <label v-for="c in CAP_FIELDS" :key="c.key" class="field">
            <span class="small"><strong>{{ c.label }}</strong></span>
            <input v-model.number="r.bs.caps[c.key]" type="number" min="0" :step="c.step" placeholder="No cap" class="numin" />
            <span v-if="c.hint" class="small muted">{{ c.hint }}</span>
          </label>
        </div>
        <label class="check small"><input v-model="r.bs.trailing" type="checkbox" /> Trailing stop (trails by the trade's starting risk)</label>
        <label v-if="r.strat.style === 'intraday' && r.strat.reversalAt" class="check small"><input v-model="r.bs.exitOnReversal" type="checkbox" /> Sell when the setup fails (intraday)</label>
        <p v-if="r.bs.exitOnReversal && r.strat.style === 'intraday'" class="small muted">Sold at market, without asking, when a 5-minute bar closes that way after the entry. The backtest uses it too.</p>
        <p v-if="s.settings.avoidWashSales && washBlocked(r.id).n" class="small">{{ washBlocked(r.id).n }} of {{ washBlocked(r.id).total }} stocks it watches are blocked by the wash-sale rule</p>
      </details>
    </article>
    </div>
  </div>
</template>

<style scoped>
.bots {
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 440px), 1fr));
  align-items: start;
}
.bar {
  position: sticky;
  top: var(--header-h, 92px);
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
.name {
  flex: 1 1 200px;
  min-width: 0;
  font-size: 16px;
  font-weight: 700;
}
.newbot,
.setup {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  align-items: end;
}
.setup {
  align-items: start;
}
.newbot {
  display: flex;
  flex-wrap: wrap;
}
.newbot > .field {
  flex: 1 1 180px;
}
.newbot > .field:first-child {
  flex: 2 1 300px;
}
.newbot select,
.setup select {
  width: 100%;
  min-width: 0;
}
.newbot > .btn {
  justify-self: start;
}
.caps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
  margin: 8px 0;
}
.check {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 32px;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.bot {
  scroll-margin-top: calc(var(--header-h, 92px) + 76px);
}
/* On a phone the header and this bar wrap to several rows; a sticky bar would cover most of the screen. */
@media (max-width: 640px) {
  .bar {
    position: static;
  }
  .bot {
    scroll-margin-top: calc(var(--header-h, 92px) + 12px);
  }
}
.card > p,
.note {
  margin: 0;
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
