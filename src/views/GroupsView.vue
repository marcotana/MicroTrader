<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { app, call, loadGroups, time, type Group } from '../api'
import SubTabs from '../components/SubTabs.vue'
import { TOP_SIZES, cleanSymbols, type DailyScan, type TopSpec } from '../core/groups'

/**
 * Groups of stocks the bots scan: yours (edit freely), index lists (downloaded from Wikipedia, refreshed monthly),
 * daily lists (the TWS scanner's movers, rebuilt after the open) and most-traded lists (an index's top stocks by
 * yesterday's dollar volume, rebuilt each morning). Which groups each bot watches is set on the Bots tab.
 */
const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const groups = ref<Group[] | null>(null)
const loadError = ref<string | null>(null)
const msg = ref<string | null>(null)
const err = ref<string | null>(null)
const busy = ref<string | null>(null)
const undo = ref<{ name: string; symbols: string[] } | null>(null)

async function load() {
  loadError.value = null
  try {
    groups.value = await loadGroups()
  } catch (e) {
    loadError.value = (e as Error).message
  }
}
onMounted(load)

const mine = computed(() => (groups.value ?? []).filter((g) => g.kind === 'custom'))
const indexes = computed(() => (groups.value ?? []).filter((g) => g.kind === 'index').sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)))
const dailies = computed(() => (groups.value ?? []).filter((g) => g.kind === 'daily'))
const tops = computed(() => (groups.value ?? []).filter((g) => g.kind === 'top'))
const subTabs = computed(() => [
  { id: 'mine', label: 'Your groups', count: mine.value.length },
  { id: 'daily', label: 'Daily lists', count: dailies.value.length },
  { id: 'top', label: 'Most traded', count: tops.value.length },
  { id: 'index', label: 'Index lists', count: indexes.value.length },
])
/** Stocks on a wash-sale block now (only while the setting is on), with when each block ends. */
const wash = computed(() => (app.state?.settings.avoidWashSales ? app.state.limits.wash : []))
const blockedIn = (g: Group) => {
  const set = new Set(g.symbols)
  return wash.value.filter((w) => set.has(w.symbol))
}
// S&P 500 first, its sectors under it, then the 400 and the 600.
const order = (g: Group) => (g.id === 'sp500' ? 0 : g.id.startsWith('sp500-') ? 1 : 2)
const parse = (text: string) => cleanSymbols(text.split(/[\s,;]+/))
const day = (t: number | null) => (t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : null)

/** Runs one change; the message says what happened, an error stays next to the action. */
async function run(key: string, fn: () => Promise<unknown>, done: string) {
  busy.value = key
  err.value = msg.value = null
  try {
    await fn()
    msg.value = done
    await load()
    return true
  } catch (e) {
    err.value = (e as Error).message
    return false
  } finally {
    busy.value = null
  }
}

// ---------------------------------------------------------------- your groups: new and edit share one form
const form = ref<{ id: string | null; name: string; symbols: string } | null>(null)
const formCount = computed(() => (form.value ? parse(form.value.symbols).length : 0))
const startNew = () => (form.value = { id: null, name: '', symbols: '' })
const startEdit = (g: Group) => (form.value = { id: g.id, name: g.name, symbols: g.symbols.join(', ') })
function copyFrom(id: string) {
  const g = groups.value?.find((x) => x.id === id)
  if (g && form.value) form.value.symbols = g.symbols.join(', ')
}
async function saveForm() {
  const f = form.value!
  const body = { name: f.name.trim() || 'New group', symbols: parse(f.symbols) }
  const ok = await run('form', () => (f.id ? call('PUT', `/groups/${f.id}`, body) : call('POST', '/groups', body)), f.id ? `Saved ${body.name}.` : `Created ${body.name}. Add it to a bot on the Bots tab.`)
  if (ok) form.value = null
}
async function remove(g: Group) {
  const ok = await run(`del:${g.id}`, () => call('DELETE', `/groups/${g.id}`), `Deleted ${g.name}.`)
  undo.value = ok ? { name: g.name, symbols: g.symbols } : null
}
async function restore() {
  const u = undo.value!
  undo.value = null
  await run('undo', () => call('POST', '/groups', u), `Restored ${u.name}.`)
}

// ---------------------------------------------------------------- index and daily lists
const refreshIndexes = () => run('indexes', () => call('POST', '/groups/sp500/refresh', {}), 'Index lists downloaded.')
const rebuildDaily = () => run('daily', () => call('POST', `/groups/${dailies.value[0].id}/refresh`, {}), 'Daily lists rebuilt from the TWS scanner.')
const filters = ref<Record<string, DailyScan>>({})
const filterOf = (g: Group) => (filters.value[g.id] ??= { ...g.scan! })
const INDEXES: { id: TopSpec['index']; name: string }[] = [
  { id: 'sp500', name: 'S&P 500' },
  { id: 'sp400', name: 'S&P 400' },
  { id: 'sp600', name: 'S&P 600' },
]
const topIndex = ref<TopSpec['index']>('sp500')
const topN = ref<TopSpec['n']>(50)
const addTop = () => run('top', () => call('POST', '/groups', { kind: 'top', index: topIndex.value, n: topN.value }), 'Added the group. It is built each weekday from 6 am ET, or now with Rebuild now.')
const rebuildTop = (g: Group) => run(`r:${g.id}`, () => call('POST', `/groups/${g.id}/refresh`, {}), `Started rebuilding ${g.name}.`)
const saveFilters = (g: Group) => run(`f:${g.id}`, () => call('PUT', `/groups/${g.id}`, { scan: filters.value[g.id] }), `Saved the filters for ${g.name}. They apply from the next rebuild.`).then(() => delete filters.value[g.id])
</script>

<template>
  <div class="stack">
    <p class="small muted">Groups are lists of stocks. Each bot scans the groups you tick for it on the Bots tab, plus any extra symbols you give it.</p>
    <p class="sr-only" role="status">{{ msg }}</p>
    <p v-if="msg" class="note">
      <span aria-hidden="true">{{ msg }}</span>
      <button v-if="undo" class="btn btn--sm undo" :disabled="busy !== null" @click="restore">Undo</button>
    </p>
    <p v-if="err" class="note note--bad" role="alert">{{ err }}</p>

    <div v-if="loadError" class="note note--bad" role="alert">
      Couldn't load the groups: {{ loadError }}
      <button class="btn btn--sm undo" @click="load">Try again</button>
    </div>
    <div v-else-if="!groups" class="stack" aria-busy="true" aria-label="Loading groups">
      <div v-for="i in 3" :key="i" class="card skeleton" />
    </div>

    <template v-else>
      <SubTabs :tabs="subTabs" :model-value="props.sub" label="Kinds of group" @update:model-value="emit('sub', $event)" />
      <!-- ============================================================ yours -->
      <section v-show="props.sub === 'mine'" id="panel-mine" class="panel" role="tabpanel" aria-labelledby="tab-mine">
        <div class="sec">
          <h2 class="sr-only">Your groups</h2>
          <button v-if="!form" class="btn btn--primary" @click="startNew">New group</button>
        </div>

        <form v-if="form" class="card stack" @submit.prevent="saveForm">
          <h3>{{ form.id ? 'Edit group' : 'New group' }}</h3>
          <label class="field">
            <span class="small"><strong>Name</strong></span>
            <input v-model="form.name" type="text" maxlength="60" placeholder="e.g. Space and drones" />
          </label>
          <label v-if="!form.id" class="field">
            <span class="small"><strong>Start from</strong> <span class="muted">(optional)</span></span>
            <select @change="copyFrom(($event.target as HTMLSelectElement).value)">
              <option value="">Nothing: type the symbols</option>
              <option v-for="g in groups" :key="g.id" :value="g.id" :disabled="!g.symbols.length">{{ g.name }} ({{ g.symbols.length }})</option>
            </select>
          </label>
          <label class="field">
            <span class="small"><strong>Symbols</strong> <span class="muted">· {{ formCount }}, separated by commas or spaces</span></span>
            <textarea v-model="form.symbols" rows="4" spellcheck="false" autocapitalize="characters" placeholder="SOUN, RXRX, IONQ" />
          </label>
          <div class="row">
            <button class="btn btn--primary" type="submit" :disabled="busy === 'form'">{{ busy === 'form' ? 'Saving…' : form.id ? 'Save' : 'Create group' }}</button>
            <button class="btn" type="button" @click="form = null">Cancel</button>
          </div>
        </form>

        <p v-if="!mine.length && !form" class="card small muted">
          No groups of your own yet. Make one for a theme you follow, or start from an index list and trim it.
        </p>
        <div class="grid">
        <article v-for="g in mine" :key="g.id" class="card stack tight">
          <div class="sec">
            <h3>{{ g.name }} <span class="muted small num">· {{ g.symbols.length }}</span></h3>
            <div class="row">
              <button class="btn btn--sm" @click="startEdit(g)">Edit</button>
              <button class="btn btn--sm" :disabled="busy === `del:${g.id}`" @click="remove(g)">Delete</button>
            </div>
          </div>
          <p class="syms">{{ g.symbols.join(' ') || 'No symbols yet' }}</p>
          <p v-if="blockedIn(g).length" class="blocks">
            <span v-for="w in blockedIn(g)" :key="w.symbol" class="pill pill--warn">{{ w.symbol }}: Wash-sale block until {{ day(w.until) }}</span>
          </p>
        </article>
        </div>
      </section>

      <!-- ============================================================ daily -->
      <section v-show="props.sub === 'daily'" id="panel-daily" class="panel" role="tabpanel" aria-labelledby="tab-daily">
        <div class="sec">
          <h2 class="sr-only">Daily lists</h2>
          <button class="btn" :disabled="busy === 'daily'" @click="rebuildDaily">{{ busy === 'daily' ? 'Asking TWS…' : 'Rebuild now' }}</button>
        </div>
        <p class="small muted">
          Today's movers from the TWS market scanner, rebuilt at 9:35 and 10:30 am ET while TWS is connected. Each list counts
          toward the intraday scan limit (Settings) at its size, so a smaller size leaves room for your other groups.
        </p>
        <div class="grid">
        <article v-for="g in dailies" :key="g.id" class="card stack tight">
          <div class="sec">
            <h3>{{ g.name }} <span class="muted small num">· {{ g.symbols.length }} of {{ g.scan?.rows }}</span></h3>
            <span class="small muted">{{ g.refreshedAt ? `Built ${time(g.refreshedAt)}` : 'Not built yet' }}</span>
          </div>
          <p v-if="g.note?.startsWith('TWS scanner unavailable')" class="note note--warn">{{ g.note }}</p>
          <ol v-if="g.symbols.length" class="ranked">
            <li v-for="s in g.symbols" :key="s">{{ s }}</li>
          </ol>
          <p v-else class="small muted">No list yet. It's built after the open while TWS is connected, or now with Rebuild now.</p>
          <details>
            <summary class="small">Filters</summary>
            <div class="filters">
              <label class="field"><span class="small">Lowest price, $</span><input v-model.number="filterOf(g).abovePrice" type="number" min="0" step="0.5" /></label>
              <label class="field"><span class="small">Highest price, $</span><input v-model.number="filterOf(g).belowPrice" type="number" min="0" step="1" /></label>
              <label class="field"><span class="small">Volume today, at least</span><input v-model.number="filterOf(g).aboveVolume" type="number" min="0" step="100000" /></label>
              <label class="field"><span class="small">Size, 5 to 50</span><input v-model.number="filterOf(g).rows" type="number" min="5" max="50" step="1" /></label>
              <button class="btn btn--sm" :disabled="busy === `f:${g.id}`" @click="saveFilters(g)">Save filters</button>
            </div>
          </details>
        </article>
        </div>
      </section>

      <!-- ============================================================ most traded -->
      <section v-show="props.sub === 'top'" id="panel-top" class="panel" role="tabpanel" aria-labelledby="tab-top">
        <h2 class="sr-only">Most traded</h2>
        <p class="small muted">
          An index's stocks with the most dollars traded on the last full day, rebuilt each weekday morning from Yahoo.
          They count toward the intraday scan limit at their size.<template v-if="app.state?.settings.avoidWashSales"> Stocks on a wash-sale block are skipped and the next ones take their place.</template>
        </p>
        <form class="card addtop" @submit.prevent="addTop">
          <label class="field">
            <span class="small"><strong>Index</strong></span>
            <select v-model="topIndex">
              <option v-for="x in INDEXES" :key="x.id" :value="x.id">{{ x.name }}</option>
            </select>
          </label>
          <label class="field">
            <span class="small"><strong>How many</strong></span>
            <select v-model.number="topN">
              <option v-for="n in TOP_SIZES" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <button class="btn btn--primary" type="submit" :disabled="busy === 'top'">{{ busy === 'top' ? 'Adding…' : 'Add a most-traded group' }}</button>
        </form>
        <p v-if="!tops.length" class="small muted">None yet. Add one above, then tick it for a bot on the Bots tab.</p>
        <div class="grid">
        <article v-for="g in tops" :key="g.id" class="card stack tight">
          <div class="sec">
            <h3>{{ g.name }} <span class="muted small num">· {{ g.symbols.length }} of {{ g.top?.n }}</span></h3>
            <div class="row">
              <span class="small muted">{{ g.refreshedAt ? `Built ${time(g.refreshedAt)}` : 'Not built yet' }}</span>
              <button class="btn btn--sm" :disabled="busy === `r:${g.id}`" @click="rebuildTop(g)">{{ busy === `r:${g.id}` ? 'Starting…' : 'Rebuild now' }}</button>
              <button class="btn btn--sm" :disabled="busy === `del:${g.id}`" @click="remove(g)">Delete</button>
            </div>
          </div>
          <p v-if="g.note" class="note small" :class="{ 'note--warn': !g.note.startsWith('Rebuilding') }">{{ g.note }}</p>
          <ol v-if="g.symbols.length" class="ranked">
            <li v-for="s in g.symbols" :key="s">{{ s }}</li>
          </ol>
          <p v-else-if="!g.note" class="small muted">No list yet. It's built each weekday from 6 am ET, or now with Rebuild now.</p>
        </article>
        </div>
      </section>

      <!-- ============================================================ index -->
      <section v-show="props.sub === 'index'" id="panel-index" class="panel" role="tabpanel" aria-labelledby="tab-index">
        <div class="sec">
          <h2 class="sr-only">Index lists</h2>
          <button class="btn" :disabled="busy === 'indexes'" @click="refreshIndexes">{{ busy === 'indexes' ? 'Downloading…' : 'Download again' }}</button>
        </div>
        <p class="small muted">
          Members of the S&amp;P indexes, from Wikipedia, downloaded again every 30 days. Big lists suit swing bots: each
          morning they keep the stocks closest to a setup, up to the swing scan limit, for the 3:30 pm check.
        </p>
        <div class="card list">
          <details v-for="g in indexes" :key="g.id" class="item" :class="{ sub: g.id.startsWith('sp500-') }">
            <summary>
              <span class="name">{{ g.id.startsWith('sp500-') ? g.name.replace('S&P 500 · ', '') : g.name }}</span>
              <span class="num muted small">{{ g.symbols.length || '–' }}</span>
              <span class="small" :class="g.note ? 'warn' : 'muted'">{{ g.note ?? `Updated ${day(g.refreshedAt)}` }}</span>
            </summary>
            <p class="syms">{{ g.symbols.join(' ') || 'Not downloaded yet' }}</p>
            <p v-if="blockedIn(g).length" class="blocks">
              <span v-for="w in blockedIn(g)" :key="w.symbol" class="pill pill--warn">{{ w.symbol }}: Wash-sale block until {{ day(w.until) }}</span>
            </p>
          </details>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.sec {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}
h2 {
  font-size: 18px;
}
h3 {
  font-size: 15px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.addtop {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
}
.blocks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tight {
  gap: 8px;
}
.tight > p,
.card > p {
  margin: 0;
}
.field {
  display: grid;
  gap: 4px;
}
textarea {
  font: inherit;
  color: inherit;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  resize: vertical;
  text-transform: uppercase;
}
.syms {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  font-variant-numeric: tabular-nums;
  word-spacing: 4px;
  overflow-wrap: anywhere;
}
.ranked {
  margin: 0;
  padding-left: 22px;
  columns: 6 72px;
  font-size: 13px;
  font-weight: 600;
}
.filters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
  align-items: end;
  margin-top: 8px;
}
summary {
  min-height: var(--tap);
  cursor: pointer;
}
.list {
  padding: 0 14px;
}
.item {
  border-bottom: 1px solid var(--border);
}
.item:last-child {
  border-bottom: 0;
}
.item > summary {
  display: grid;
  grid-template-columns: minmax(140px, 1.2fr) 48px minmax(0, 2fr) auto;
  align-items: center;
  gap: 12px;
}
.item > summary::after {
  content: 'Show';
  color: var(--primary);
  font-size: 13px;
  font-weight: 600;
}
.item[open] > summary::after {
  content: 'Hide';
}
.item.sub > summary .name {
  padding-left: 16px;
  font-weight: 400;
}
.name {
  font-weight: 600;
}
.item .syms {
  padding: 0 0 12px;
}
.warn {
  color: var(--warn);
}
.undo {
  margin-left: 8px;
}
.skeleton {
  height: 96px;
  background: var(--sunken);
  border-color: transparent;
}
@media (max-width: 560px) {
  .item > summary {
    grid-template-columns: 1fr auto auto;
  }
  .item > summary > .small:not(.num) {
    grid-column: 1 / -1;
    grid-row: 2;
    padding-bottom: 8px;
  }
}
</style>
