<script setup lang="ts">
// One advisor answer: its summary, and each suggestion with its test (a held-out backtest, or for an auto-bot a replay
// of the days the AI read) and Apply / Dismiss. The auto-bots' hold limit has its own section: the app works it out.
import { computed, ref } from 'vue'
import { signed, usd, type AdviceRecord, type AdviceSuggestion } from '../api'
import type { BtStats } from '../core/backtest'
import { holdWords } from '../core/holdAdvice'

const props = defineProps<{ rec: AdviceRecord; decide: (id: string, i: number, what: 'apply' | 'dismiss', confirm?: boolean) => Promise<string | null> }>()
/** Index → the loosening message waiting for "Apply anyway". */
const confirming = ref<Record<number, string>>({})
const busy = ref<number | null>(null)

const items = computed(() => props.rec.suggestions.map((s, i) => ({ s, i })))
const hold = computed(() => props.rec.hold)
/** The hold limit's change, when one is recommended: shown in its own section, not in the list. */
const holdItem = computed(() => (hold.value?.suggestion == null ? null : (items.value[hold.value.suggestion] ?? null)))
const usable = computed(() => items.value.filter((x) => x.s.status !== 'invalid' && x.i !== holdItem.value?.i))
const invalid = computed(() => items.value.filter((x) => x.s.status === 'invalid'))

async function act(i: number, what: 'apply' | 'dismiss', confirm = false) {
  busy.value = i
  try {
    const ask = await props.decide(props.rec.id, i, what, confirm)
    const next = { ...confirming.value }
    if (ask) next[i] = ask
    else delete next[i]
    confirming.value = next
  } finally {
    busy.value = null
  }
}
/** A day kept as 2026-12-01: read at noon UTC, so it is the same day in New York. */
const isoDay = (d: string) => day(Date.parse(`${d}T12:00:00Z`))
const tone = (v: number) => (v > 0 ? 'gain' : v < 0 ? 'loss' : '')
const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })
const when = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const pf = (v: number | null) => (v == null ? '∞' : v.toFixed(2))
const rows: { label: string; get: (s: BtStats) => string }[] = [
  { label: 'Trades', get: (s) => String(s.trades) },
  { label: 'Win rate', get: (s) => (s.trades ? `${Math.round(s.winRate * 100)}%` : '–') },
  { label: 'Total', get: (s) => signed(Math.round(s.total * 100) / 100) },
  { label: 'Profit factor', get: (s) => (s.trades ? pf(s.profitFactor) : '–') },
  { label: 'Deepest fall', get: (s) => usd(s.maxDrawdown, 0) },
]
const better = (s: AdviceSuggestion) => {
  if (!s.test) return null
  const d = s.test.after.total - s.test.before.total
  return Math.abs(d) < 0.005 ? 'same' : d > 0 ? 'better' : 'worse'
}
const CONF: Record<string, string> = { low: 'Low confidence', medium: 'Medium confidence', high: 'High confidence' }
</script>

<template>
  <article class="card stack answer">
    <div class="meta small muted">
      {{ when(rec.at) }} · {{ rec.model }} · {{ rec.inputTokens.toLocaleString() }} tokens in, {{ rec.outputTokens.toLocaleString() }} out
    </div>
    <p v-if="!rec.enoughData" class="note note--warn small">
      Too few trades to judge ({{ rec.evidence }} closed trades and backtest trades to read). Treat these as ideas to test, not conclusions.
    </p>
    <p class="summary">{{ rec.summary }}</p>
    <p v-if="rec.unknowns" class="small"><strong>What can’t be told yet:</strong> {{ rec.unknowns }}</p>

    <section v-if="hold" class="sg stack" :class="{ done: holdItem && holdItem.s.status !== 'open' }" :aria-labelledby="`hold-${rec.id}`">
      <div class="sg-top">
        <h3 :id="`hold-${rec.id}`">
          Auto-bots: Hold limit
          <span class="num change">{{ hold.verdict === 'change' ? `${hold.current} → ${hold.recommended} min` : hold.verdict === 'none' ? `${hold.current} min` : `keep ${hold.current} min` }}</span>
        </h3>
        <span class="pills">
          <span class="pill">Worked out by the app</span>
          <span v-if="holdItem?.s.status === 'applied'" class="pill pill--gain">Applied</span>
          <span v-if="holdItem?.s.status === 'dismissed'" class="pill">Dismissed</span>
        </span>
      </div>
      <p class="small">{{ holdWords(hold) }}</p>
      <div v-if="hold.rows.length" class="test">
        <p :id="`hold-cap-${rec.id}`" class="small muted cap">
          {{ hold.bots }} auto-bot{{ hold.bots === 1 ? '' : 's' }}{{ hold.onOnly ? ' switched on' : '' }}, replayed on 1-minute bars, {{ isoDay(hold.from) }} – {{ isoDay(hold.to) }}. Net after fees; the newer half starts {{ isoDay(hold.newerFrom) }}.
        </p>
        <div class="scroll">
          <table :aria-describedby="`hold-cap-${rec.id}`">
            <thead>
              <tr><th>Hold limit</th><th class="r">Trades</th><th class="r">Net</th><th class="r">Older half</th><th class="r">Newer half</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in hold.rows" :key="r.holdMin">
                <th scope="row" class="small">
                  {{ r.holdMin }} min<span v-if="r.holdMin === hold.current" class="muted"> (in use)</span><strong v-else-if="r.holdMin === hold.recommended"> (recommended)</strong>
                </th>
                <td class="r num">{{ r.trades }}</td>
                <td class="r num" :class="tone(r.net)">{{ signed(r.net) }}</td>
                <td class="r num" :class="tone(r.older)">{{ signed(r.older) }}</td>
                <td class="r num" :class="tone(r.newer)">{{ signed(r.newer) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="small muted">The replay takes every trade. Live, a longer limit keeps your open-position slots filled for longer, so fewer new trades fit.</p>
      </div>
      <div v-if="holdItem?.s.status === 'open'" class="btns">
        <button class="btn btn--sm btn--primary" :disabled="busy === holdItem.i" @click="act(holdItem.i, 'apply')">Apply {{ hold.recommended }} minutes</button>
        <button class="btn btn--sm" :disabled="busy === holdItem.i" @click="act(holdItem.i, 'dismiss')">Dismiss</button>
      </div>
    </section>

    <p v-if="!usable.length" class="small muted">{{ holdItem ? 'No other changes suggested.' : 'No changes suggested.' }}</p>
    <div v-for="{ s, i } in usable" :key="i" class="sg stack" :class="{ done: s.status !== 'open' }">
      <div class="sg-top">
        <h3>
          {{ s.change.who }}: {{ s.change.what }}
          <span class="num change">{{ s.change.from }} → {{ s.change.to }}</span>
        </h3>
        <span class="pills">
          <span class="pill">{{ CONF[s.confidence] }}</span>
          <span v-if="s.status === 'applied'" class="pill pill--gain">Applied</span>
          <span v-if="s.status === 'dismissed'" class="pill">Dismissed</span>
        </span>
      </div>
      <p class="small">{{ s.reason }}</p>
      <div v-if="s.test" class="test">
        <p :id="`cap-${rec.id}-${i}`" class="small muted cap">
          <template v-if="s.test.seen">Replayed on 1-minute bars, {{ day(s.test.from) }} – {{ day(s.test.to) }}, {{ s.test.symbols }} stocks. These are the days the AI read, so this shows what the change does there, not whether it holds up on other days:</template>
          <template v-else>Backtest on {{ day(s.test.from) }} – {{ day(s.test.to) }}, {{ s.test.symbols }} stocks, a stretch the AI wasn’t shown:</template>
          <strong :class="better(s) === 'better' ? 'gain' : better(s) === 'worse' ? 'loss' : ''">{{ better(s) === 'same' ? 'no difference in total' : better(s) === 'better' ? 'a higher total' : 'a lower total' }}</strong>
        </p>
        <div class="scroll">
        <table :aria-describedby="`cap-${rec.id}-${i}`">
          <thead>
            <tr><th /><th class="r">As it is</th><th class="r">With the change</th></tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.label">
              <th scope="row" class="small">{{ r.label }}</th>
              <td class="r num">{{ r.get(s.test.before) }}</td>
              <td class="r num">{{ r.get(s.test.after) }}</td>
            </tr>
          </tbody>
        </table>
        </div>
        <p v-if="s.test.before.trades + s.test.after.trades < 20" class="small muted">Fewer than 20 trades in this test: the difference may be luck.</p>
      </div>
      <p v-else-if="s.testNote" class="small muted">{{ s.testNote }}</p>
      <p v-if="s.status === 'applied' && s.note" class="small muted">Applied after confirming: {{ s.note }}</p>

      <div v-if="confirming[i]" class="note note--warn small confirm" role="alert">
        <span>{{ confirming[i] }}</span>
        <span class="btns">
          <button class="btn btn--sm btn--danger" :disabled="busy === i" @click="act(i, 'apply', true)">Apply anyway</button>
          <button class="btn btn--sm" @click="confirming = Object.fromEntries(Object.entries(confirming).filter(([k]) => Number(k) !== i))">Cancel</button>
        </span>
      </div>
      <div v-else-if="s.status === 'open'" class="btns">
        <button class="btn btn--sm btn--primary" :disabled="busy === i" @click="act(i, 'apply')">Apply</button>
        <button class="btn btn--sm" :disabled="busy === i" @click="act(i, 'dismiss')">Dismiss</button>
      </div>
    </div>

    <details v-if="invalid.length || rec.dropped" class="small">
      <summary>{{ invalid.length + rec.dropped }} suggestion{{ invalid.length + rec.dropped === 1 ? '' : 's' }} couldn’t be used</summary>
      <ul>
        <li v-for="{ s, i } in invalid" :key="i">{{ s.change.who }}: {{ s.change.what }} → {{ s.change.to }}. {{ s.note }}</li>
        <li v-if="rec.dropped">{{ rec.dropped }} not in the expected form.</li>
      </ul>
    </details>
  </article>
</template>

<style scoped>
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.summary {
  font-size: 15px;
  line-height: 1.5;
}
.sg {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}
.sg.done {
  opacity: 0.75;
}
.sg-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
}
.sg-top h3 {
  font-size: 14px;
  font-weight: 600;
}
.change {
  font-weight: 500;
  margin-left: 6px;
  white-space: nowrap;
}
.pills,
.btns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.confirm {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
}
.test table {
  border-collapse: collapse;
  width: auto;
  min-width: 280px;
}
.cap {
  margin-bottom: 6px;
}
.test th,
.test td {
  padding: 3px 10px 3px 0;
  border-bottom: 1px solid var(--line);
}
.test th {
  text-align: left;
  font-weight: 500;
  color: var(--text-2);
}
.r,
.test th.r {
  text-align: right;
}
</style>
