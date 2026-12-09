<script setup lang="ts">
// Auto-bot tests, like CryptoTrade's Test tab: pick bots (and one bot's unsaved numbers), symbols and periods, run them
// as a batch on 1-minute history, compare the runs, and open one for its P&L curve, days, exits and trades.
import { computed, onMounted, ref, watch } from 'vue'
import { app, call, refresh, signed, time, usd } from '../api'
import { AUTO_LIST_LABEL } from '../core/auto'
import { AUTO_TEST_PERIODS, type AutoTestDetail, type AutoTestExit, type AutoTestRow, type AutoTestSymbols, type HoldRow } from '../core/autoBacktest'
import type { Series } from '../core/chart'
import LineChart from './LineChart.vue'

const props = defineProps<{ drafts: Record<string, Record<string, number>> }>()
const s = computed(() => app.state!)
const a = computed(() => s.value.settings.auto)
const ids = computed(() => Object.keys(a.value.bots))
const nameOf = (id: string) => a.value.bots[id]?.name ?? id

// ---- Setup
const picked = ref<string[]>(Object.keys(a.value.bots))
/** Bots whose card has numbers that differ from the saved ones. */
const changed = computed(() => ids.value.filter((id) => {
  const d = props.drafts[id]
  return d && Object.entries(d).some(([k, v]) => v !== a.value.bots[id].params[k])
}))
const draftBot = ref('')
watch(changed, (c) => {
  if (draftBot.value && !c.includes(draftBot.value)) draftBot.value = ''
})
const mode = ref<AutoTestSymbols>('own')
const symText = ref('')
const extra = computed(() => [...new Set(symText.value.split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean))])
const periods = ref<number[]>([20])
const runCount = computed(() => (picked.value.length + (draftBot.value ? 1 : 0)) * periods.value.length)
const why = computed(() =>
  !picked.value.length && !draftBot.value ? 'Pick at least one bot.' : !periods.value.length ? 'Pick at least one period.' : mode.value !== 'own' && !extra.value.length ? 'Type the symbols to test.' : '',
)
const running = computed(() => s.value.autoTesting)
const busy = ref(false)
const err = ref('')
async function run() {
  busy.value = true
  err.value = ''
  try {
    await call('POST', '/auto/tests', {
      bots: picked.value,
      draft: draftBot.value ? { bot: draftBot.value, params: props.drafts[draftBot.value] } : null,
      symbols: { mode: mode.value, list: mode.value === 'own' ? [] : extra.value },
      periods: periods.value,
    })
    await refresh()
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
const progress = computed(() => {
  const r = running.value
  if (!r) return ''
  if (r.stage === 'replay') return `Replaying run ${Math.min(r.done + 1, r.total)} of ${r.total}…`
  if (!r.total) return 'Checking which history is already kept…'
  const min = Math.ceil(((r.total - r.done) * 10) / 60)
  return `Reading 1-minute history from TWS: ${r.done} of ${r.total} requests${r.done < r.total ? `, about ${min} min left` : ''}. Kept history is used without asking.`
})

// ---- Results
const rows = ref<AutoTestRow[]>([])
const loadErr = ref('')
const loaded = ref(false)
async function load() {
  try {
    rows.value = (await call<{ rows: AutoTestRow[] }>('GET', '/auto/tests')).rows
    loadErr.value = ''
  } catch (e) {
    loadErr.value = (e as Error).message
  } finally {
    loaded.value = true
  }
}
onMounted(load)
watch(running, (now, before) => {
  if (before && !now) void load()
})
/** Batches, newest first, each with its runs in the order they ran (the list keeps that order within a batch). */
const batches = computed(() => {
  const out: { batch: string; at: number; rows: AutoTestRow[] }[] = []
  for (const r of rows.value) {
    let b = out.find((x) => x.batch === r.batch)
    if (!b) out.push((b = { batch: r.batch, at: r.at, rows: [] }))
    b.rows.push(r)
  }
  return out
})
const latest = computed(() => batches.value[0])
const earlier = computed(() => batches.value.slice(1))
const summary = (b: { rows: AutoTestRow[] }) => {
  const made = b.rows.filter((r) => r.net > 0).length
  const best = b.rows.reduce((x, y) => (y.net > x.net ? y : x))
  return `${made} of ${b.rows.length} run${b.rows.length === 1 ? '' : 's'} made money after fees. Best: ${best.botName}${best.draft ? ' (unsaved numbers)' : ''}, ${best.period} days, ${signed(best.net)}.`
}
const tone = (v: number | null) => (v == null ? '' : v > 0 ? 'gain' : v < 0 ? 'loss' : '')
const pct = (v: number | null, d = 1) => (v == null ? '–' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`)
const ofBudget = (r: AutoTestRow) => (r.budget > 0 ? (r.net / r.budget) * 100 : null)
const symbolsLabel = (r: AutoTestRow) =>
  r.mode === 'own' ? `${AUTO_LIST_LABEL[r.list] ?? r.list}` : r.mode === 'instead' ? r.extra.join(', ') : `${AUTO_LIST_LABEL[r.list] ?? r.list} + ${r.extra.join(', ')}`
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

// ---- One run's detail
const open = ref<string | null>(null)
const detail = ref<Record<string, AutoTestDetail | { error: string }>>({})
async function toggle(r: AutoTestRow) {
  open.value = open.value === r.id ? null : r.id
  if (open.value && !detail.value[r.id]) {
    try {
      detail.value[r.id] = await call<AutoTestDetail>('GET', `/auto/tests/${r.id}`)
    } catch (e) {
      detail.value[r.id] = { error: (e as Error).message }
    }
  }
}
const EXIT: Record<AutoTestExit, string> = { target: 'Target', stop: 'Stop', hold: 'Hold limit', close: '3:55 pm close', end: 'Data ended' }
const exits = (d: AutoTestDetail) => {
  const n: Partial<Record<AutoTestExit, { count: number; net: number }>> = {}
  for (const t of d.tradeList) {
    const x = (n[t.exit] ??= { count: 0, net: 0 })
    x.count++
    x.net += t.net
  }
  return (Object.keys(EXIT) as AutoTestExit[]).filter((k) => n[k]).map((k) => ({ k, ...n[k]! }))
}
/** What the hold limits compared say, in a sentence: the best one, and whether any of them makes money. */
const holdVerdict = (holds: HoldRow[]) => {
  const cur = holds.find((h) => h.current)
  const best = holds.reduce((x, y) => (y.net > x.net ? y : x))
  if (!cur || !holds.some((h) => h.trades)) return ''
  const gain = best.net - cur.net
  const lead = best.current || gain < 0.005 ? `${cur.holdMin} minutes, the limit this run used, did best` : `${best.holdMin} minutes did best, ${usd(gain)} better than the ${cur.holdMin} this run used`
  return `${lead}. ${best.net > 0 ? '' : 'No hold limit made this run profitable: the losses come from somewhere else. '}Trades a longer limit no longer sells end at their stop, their target or 3:55 pm instead.`
}
const exitCell = (h: HoldRow, k: AutoTestExit) => (h.exits[k] ? `${h.exits[k]!.count} · ${signed(h.exits[k]!.net)}` : '–')
const curve = (r: AutoTestRow, d: AutoTestDetail): { series: Series[]; from: number; to: number } | null => {
  if (!d.tradeList.length) return null
  let total = 0
  const pts: [number, number][] = [[d.tradeList[0].t, 0]]
  for (const t of [...d.tradeList].sort((x, y) => x.tOut - y.tOut)) pts.push([t.tOut, (total += t.net)])
  return { series: [{ id: r.id, name: r.botName, color: 'var(--series-1)', total: true, points: pts }], from: pts[0][0], to: pts[pts.length - 1][0] }
}
const hhmm = (t: number) => new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })
const SHOW_TRADES = 200

// ---- Deleting a batch: a second press within a few seconds confirms.
const confirmDel = ref<string | null>(null)
async function del(batch: string) {
  if (confirmDel.value !== batch) {
    confirmDel.value = batch
    setTimeout(() => confirmDel.value === batch && (confirmDel.value = null), 4000)
    return
  }
  confirmDel.value = null
  try {
    await call('DELETE', `/auto/tests/batch/${batch}`)
    await load()
  } catch (e) {
    loadErr.value = (e as Error).message
  }
}
</script>

<template>
  <div class="split split--narrow-left">
    <section class="card stack setup" aria-labelledby="test-setup">
      <h2 id="test-setup">Test</h2>
      <p class="small muted">
        Replays the auto-bots on 1-minute bars from TWS, with fees and half the list's spread limit taken off. History
        is kept once read, so only new days are asked for, 10 s apart.
      </p>

      <fieldset>
        <legend class="small"><strong>Bots</strong> · <button type="button" class="linkbtn" @click="picked = [...ids]">All</button> · <button type="button" class="linkbtn" @click="picked = []">None</button></legend>
        <label v-for="id in ids" :key="id" class="check"><input v-model="picked" type="checkbox" :value="id" /> {{ nameOf(id) }}</label>
      </fieldset>

      <label class="field">
        <span class="small"><strong>Also test unsaved numbers</strong></span>
        <select v-model="draftBot" :disabled="!changed.length">
          <option value="">{{ changed.length ? 'None' : 'None changed on Bots' }}</option>
          <option v-for="id in changed" :key="id" :value="id">{{ nameOf(id) }}</option>
        </select>
        <span class="small muted">Numbers you changed on a bot's card and haven't saved, run as an extra row.</span>
      </label>

      <fieldset>
        <legend class="small"><strong>Symbols</strong></legend>
        <label class="check"><input v-model="mode" type="radio" value="own" /> Each bot's own list, day by day</label>
        <label class="check"><input v-model="mode" type="radio" value="instead" /> These instead</label>
        <label class="check"><input v-model="mode" type="radio" value="plus" /> Its own list plus these</label>
        <input v-if="mode !== 'own'" v-model="symText" type="text" aria-label="Symbols to test" placeholder="SOFI, PLTR, F" autocomplete="off" spellcheck="false" />
      </fieldset>

      <fieldset>
        <legend class="small"><strong>Periods</strong> · trading days back from yesterday</legend>
        <div class="row">
          <label v-for="p in AUTO_TEST_PERIODS" :key="p" class="check"><input v-model="periods" type="checkbox" :value="p" /> {{ p }}</label>
        </div>
      </fieldset>

      <div>
        <button class="btn btn--primary" :disabled="busy || !!running || !!why" @click="run">{{ running ? 'Running…' : `Run tests (${runCount})` }}</button>
      </div>
      <p v-if="why && !running" class="small muted">{{ why }}</p>
      <p v-if="s.ib.status !== 'connected'" class="note note--warn small">TWS isn't connected: only history already kept can be used.</p>
      <p v-if="running" class="note small" role="status">{{ progress }}</p>
      <p v-if="err" class="note note--bad small" role="alert">{{ err }}</p>
      <p v-if="s.autoTestError && !running" class="note note--bad small" role="alert">Last test failed ({{ time(s.autoTestError.at) }}): {{ s.autoTestError.msg }}</p>
      <p class="small muted">
        Only a 20-day run of a bot's saved numbers on its own list counts towards trading live; it is marked "Counts".
        Other runs are for comparing.
      </p>
    </section>

    <div class="stack">
      <p v-if="loadErr" class="note note--bad small" role="alert">Couldn't load the tests: {{ loadErr }} <button class="btn btn--sm" @click="load">Try again</button></p>
      <p v-else-if="!loaded" class="small muted" role="status">Loading tests…</p>
      <p v-else-if="!batches.length" class="small muted">No tests yet. Pick bots and periods, then run them.</p>

      <template v-for="(b, bi) in latest ? [latest, ...earlier] : []" :key="b.batch">
        <component :is="bi === 0 ? 'section' : 'details'" class="card stack" :open="bi === 0 ? undefined : false">
          <component :is="bi === 0 ? 'header' : 'summary'" class="head">
            <h2 class="small-h">{{ bi === 0 ? 'Latest test' : 'Test' }} · {{ time(b.at) }}</h2>
            <span class="small muted">{{ summary(b) }}</span>
          </component>
          <div class="scroll">
            <table class="num">
              <thead>
                <tr><th>Bot</th><th>Symbols</th><th>Period</th><th>Result</th><th title="The stocks' own change from 9:35 to 3:45, averaged">Stocks</th><th>Trades</th><th>Fees</th><th>Worst day</th><th>Deepest fall</th></tr>
              </thead>
              <tbody>
                <template v-for="r in b.rows" :key="r.id">
                  <tr>
                    <td class="txt">
                      <button type="button" class="linkbtn" :aria-expanded="open === r.id" @click="toggle(r)">{{ r.botName }}</button>
                      <span v-if="r.draft" class="pill pill--warn">unsaved numbers</span>
                      <span v-if="r.counts" class="pill pill--gain" title="This run is the bot's backtest for going live">Counts</span>
                    </td>
                    <td class="txt">{{ symbolsLabel(r) }} <span class="muted">({{ r.symbols }})</span></td>
                    <td :title="`${r.from} to ${r.to}`">{{ days(r.period) }}<span v-if="r.fallbackDays" class="muted" :title="`${r.fallbackDays} days had no saved list, so today's was used`"> *</span></td>
                    <td :class="tone(r.net)">{{ signed(r.net) }} <span class="muted">{{ pct(ofBudget(r), 2) }}</span></td>
                    <td :class="tone(r.buyHold)">{{ pct(r.buyHold) }}</td>
                    <td>{{ r.trades }} <span class="muted">({{ r.wins }} won)</span></td>
                    <td>{{ usd(r.fees) }}</td>
                    <td :class="tone(r.worstDay)">{{ signed(r.worstDay) }}</td>
                    <td :class="r.maxDrawdown > 0 ? 'loss' : ''">{{ r.maxDrawdown > 0 ? usd(-r.maxDrawdown) : '–' }}</td>
                  </tr>
                  <tr v-if="r.missing">
                    <td colspan="9"><p class="note note--warn small">{{ r.missing }} history requests failed, so some symbol-weeks are missing from this run.</p></td>
                  </tr>
                  <tr v-if="open === r.id">
                    <td colspan="9" class="detail">
                      <p v-if="!detail[r.id]" class="small muted" role="status">Loading…</p>
                      <p v-else-if="'error' in detail[r.id]" class="note note--bad small" role="alert">{{ (detail[r.id] as { error: string }).error }}</p>
                      <div v-else class="stack">
                        <template v-for="d in [detail[r.id] as AutoTestDetail]" :key="r.id">
                          <p class="small">
                            {{ r.botName }}<template v-if="r.draft"> (unsaved numbers)</template>, {{ r.from }} to {{ r.to }}:
                            <strong :class="tone(r.net)">{{ signed(r.net) }}</strong> after {{ usd(r.fees) }} fees, {{ r.trades }} trades,
                            {{ r.trades ? Math.round((r.wins / r.trades) * 100) : 0 }}% won. Numbers:
                            {{ Object.entries(r.params).map(([k, v]) => `${k} ${v}`).join(', ') }}.
                          </p>
                          <p v-if="!d.tradeList.length" class="small muted">No trades: the strategy found no entry that passed the fee and size checks on these days.</p>
                          <template v-else>
                            <LineChart v-if="curve(r, d)" :series="curve(r, d)!.series" :from="curve(r, d)!.from" :to="curve(r, d)!.to" />
                            <div class="cols">
                              <table class="num inner">
                                <caption class="small">By day</caption>
                                <thead><tr><th>Day</th><th>Trades</th><th>Net</th></tr></thead>
                                <tbody><tr v-for="x in d.days" :key="x.day"><td>{{ x.day }}</td><td>{{ x.trades }}</td><td :class="tone(x.net)">{{ signed(x.net) }}</td></tr></tbody>
                              </table>
                              <table class="num inner">
                                <caption class="small">Why it sold</caption>
                                <thead><tr><th>Exit</th><th>Trades</th><th>Net</th></tr></thead>
                                <tbody><tr v-for="x in exits(d)" :key="x.k"><td class="txt">{{ EXIT[x.k] }}</td><td>{{ x.count }}</td><td :class="tone(x.net)">{{ signed(x.net) }}</td></tr></tbody>
                              </table>
                            </div>
                            <div v-if="d.holds" class="stack">
                              <div class="scroll">
                                <table class="num inner">
                                  <caption class="small">The same days at other hold limits (trades · net after fees)</caption>
                                  <thead><tr><th>Hold limit</th><th>Result</th><th>Trades</th><th>Won</th><th>Sold at the limit</th><th>Stop</th><th>Target</th><th>3:55 pm</th></tr></thead>
                                  <tbody>
                                    <tr v-for="h in d.holds" :key="h.holdMin" :class="{ now: h.current }">
                                      <td class="txt">{{ h.holdMin }} min<span v-if="h.current" class="muted"> (this run)</span></td>
                                      <td :class="tone(h.net)">{{ signed(h.net) }}</td>
                                      <td>{{ h.trades }}</td>
                                      <td>{{ h.wins }}</td>
                                      <td>{{ exitCell(h, 'hold') }}</td>
                                      <td>{{ exitCell(h, 'stop') }}</td>
                                      <td>{{ exitCell(h, 'target') }}</td>
                                      <td>{{ exitCell(h, 'close') }}</td>
                                    </tr>
                                  </tbody>
                                </table>
                              </div>
                              <p v-if="holdVerdict(d.holds)" class="small">{{ holdVerdict(d.holds) }} Set the hold limit under Auto → Limits; it applies to every auto-bot.</p>
                            </div>
                            <p v-else class="small muted">This run was saved before hold limits were compared. Run the test again to see the same days at other hold limits.</p>
                            <div class="scroll trades">
                              <table class="num inner">
                                <caption class="small">Trades<template v-if="d.tradeList.length > SHOW_TRADES"> (first {{ SHOW_TRADES }} of {{ d.tradeList.length }})</template>, New York time</caption>
                                <thead><tr><th>Day</th><th>Symbol</th><th>In</th><th>Out</th><th>Shares</th><th>Buy</th><th>Sell</th><th>Net</th><th>Exit</th></tr></thead>
                                <tbody>
                                  <tr v-for="(t, i) in d.tradeList.slice(0, SHOW_TRADES)" :key="i">
                                    <td>{{ t.day }}</td><td class="txt">{{ t.symbol }}</td><td>{{ hhmm(t.t) }}</td><td>{{ hhmm(t.tOut) }}</td><td>{{ t.shares }}</td>
                                    <td>{{ t.buy.toFixed(t.buy < 1 ? 4 : 2) }}</td><td>{{ t.sell.toFixed(t.sell < 1 ? 4 : 2) }}</td><td :class="tone(t.net)">{{ signed(t.net) }}</td><td class="txt">{{ EXIT[t.exit] }}</td>
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          </template>
                        </template>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <div class="bar">
            <button class="btn btn--sm" :disabled="!!running" @click="del(b.batch)">{{ confirmDel === b.batch ? `Press again to delete ${b.rows.length} run${b.rows.length === 1 ? '' : 's'}` : 'Delete this test' }}</button>
          </div>
        </component>
      </template>
    </div>
  </div>
</template>

<style scoped>
h2 {
  font-size: 16px;
  margin: 0;
}
.small-h {
  font-size: 15px;
}
fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
legend {
  padding: 0;
  margin-bottom: 6px;
}
.check {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 28px;
}
.row {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
}
.field {
  display: grid;
  gap: 4px;
}
.linkbtn {
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  min-height: 24px;
}
.head {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
}
summary.head {
  cursor: pointer;
}
.txt {
  text-align: left;
  white-space: normal;
}
.detail {
  white-space: normal;
  background: var(--surface-2, transparent);
}
.cols {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  align-items: start;
}
.trades {
  max-height: 360px;
  overflow: auto;
}
caption {
  text-align: left;
  font-weight: 600;
  padding-bottom: 4px;
}
tr.now td {
  font-weight: 600;
}
.bar {
  display: flex;
  gap: 10px;
}
</style>
