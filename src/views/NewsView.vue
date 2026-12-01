<script setup lang="ts">
// News tab: the outlook dial and what the news suggests, stocks skipped for bad news, the crypto mood, scored headlines
// and the dial's history. Scores come from the rules in Settings → News rules.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { app, call, refresh, time, type NewsView } from '../api'
import { OUTLOOKS, OUTLOOK_LABEL, type Outlook } from '../core/news'
import SubTabs from '../components/SubTabs.vue'

const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()

const v = ref<NewsView | null>(null)
const err = ref<string | null>(null)
const busy = ref(false)
const filter = ref<'all' | 'scored' | 'market'>('scored')
const query = ref('')

async function load() {
  try {
    v.value = await call<NewsView>('GET', '/news')
    err.value = null
  } catch (e) {
    err.value = (e as Error).message
  }
}
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void load()
  timer = setInterval(() => void load(), 60_000)
})
onUnmounted(() => clearInterval(timer))

async function setLevel(level: Outlook) {
  if (!v.value || level === v.value.outlook.level) return
  busy.value = true
  try {
    v.value = await call<NewsView>('POST', '/outlook', { level })
    err.value = null
    void refresh()
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
async function readNow() {
  busy.value = true
  try {
    v.value = await call<NewsView>('POST', '/news/refresh', {})
    err.value = null
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

const scale = computed(() => Math.round((app.state?.settings.news.cautiousScale ?? 0.5) * 100))
const effect = (l: Outlook) =>
  l === 'riskoff' ? 'No new proposals. Open trades keep their stops and targets.' : l === 'cautious' ? `Sizes and risk per trade at ${scale.value}%; bots styled Aggressive are paused.` : 'Bots trade at their normal sizes.'
const signedScore = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0')
const scoreClass = (n: number) => (n > 0 ? 'gain' : n < 0 ? 'loss' : 'muted')
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}

const shown = computed(() => {
  const q = query.value.trim().toUpperCase()
  return (v.value?.headlines ?? []).filter((h) => (filter.value === 'all' || (filter.value === 'scored' ? h.score !== 0 : h.market)) && (!q || (h.symbol ?? 'MARKET').includes(q) || h.title.toUpperCase().includes(q))).slice(0, 150)
})
const fng = computed(() => {
  const n = v.value?.crypto.fng
  if (n == null) return null
  return { n, word: n < 25 ? 'Extreme fear' : n < 45 ? 'Fear' : n <= 55 ? 'Neutral' : n <= 75 ? 'Greed' : 'Extreme greed' }
})
const subTabs = computed(() => [
  { id: 'outlook', label: 'Outlook' },
  { id: 'headlines', label: 'Headlines' },
  { id: 'skipped', label: 'Skipped for bad news', count: v.value?.bad.length ?? 0 },
])
const pctTxt = (n: number | null) => (n == null ? '–' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`)
</script>

<template>
  <div class="stack news">
    <p v-if="err" class="note note--bad" role="alert">{{ err }} <button class="btn btn--sm" @click="load">Try again</button></p>
    <p v-if="!v && !err" class="muted">Loading the news…</p>
    <template v-if="v">
      <SubTabs :tabs="subTabs" :model-value="props.sub" label="News sections" @update:model-value="emit('sub', $event)" />
      <div v-show="props.sub === 'outlook'" id="panel-outlook" class="panel grid" role="tabpanel" aria-labelledby="tab-outlook">
        <section class="card stack span-all" aria-labelledby="dial-h">
          <div class="head">
            <h2 id="dial-h">Market outlook</h2>
            <div class="seg" role="group" aria-label="Set the outlook">
              <button v-for="l in OUTLOOKS" :key="l" :aria-pressed="v.outlook.level === l" :disabled="busy" @click="setLevel(l)">{{ OUTLOOK_LABEL[l] }}</button>
            </div>
          </div>
          <p>
            <strong>{{ OUTLOOK_LABEL[v.outlook.level] }}.</strong> {{ effect(v.outlook.level) }}
            <span class="muted small">
              <template v-if="v.outlook.at">{{ v.outlook.by === 'app' ? 'Moved by the app' : 'Set by you' }} {{ time(v.outlook.at) }}.</template>
              <template v-else>The starting level.</template>
            </span>
          </p>
          <div v-if="v.suggested !== v.outlook.level" class="note note--warn suggest">
            <span>
              The news suggests <strong>{{ OUTLOOK_LABEL[v.suggested] }}</strong> (market score <span class="num">{{ signedScore(v.score.score) }}</span>).
              <span class="small">{{ effect(v.suggested) }}</span>
            </span>
            <button class="btn btn--sm btn--primary" :disabled="busy" @click="setLevel(v.suggested)">Set to {{ OUTLOOK_LABEL[v.suggested] }}</button>
          </div>
          <p class="small muted">
            Market score <span class="num">{{ signedScore(v.score.score) }}</span>: market-wide headlines of the last day
            <span class="num">{{ signedScore(v.score.news) }}</span>, crypto mood <span class="num">{{ signedScore(v.score.crypto) }}</span>.
            Thresholds, weights and “Move toward caution on its own” are in Settings → News rules. The app never raises the dial by itself.
          </p>
        </section>

        <section class="card stack" aria-labelledby="crypto-h">
          <h2 id="crypto-h">Crypto mood</h2>
          <p v-if="!v.cryptoAt" class="small muted">Not read yet.</p>
          <dl v-else class="facts">
            <dt>Fear &amp; Greed</dt>
            <dd>{{ fng ? `${fng.n}, ${fng.word}` : '–' }}</dd>
            <dt>Bitcoin, 24 h</dt>
            <dd class="num" :class="(v.crypto.btc24h ?? 0) < 0 ? 'loss' : 'gain'">{{ pctTxt(v.crypto.btc24h) }}</dd>
            <dt>Ether, 24 h</dt>
            <dd class="num" :class="(v.crypto.eth24h ?? 0) < 0 ? 'loss' : 'gain'">{{ pctTxt(v.crypto.eth24h) }}</dd>
            <dt>Trending</dt>
            <dd>{{ v.crypto.trending.join(', ') || '–' }}</dd>
          </dl>
          <p v-if="v.cryptoAt" class="small muted">From alternative.me and CoinGecko, {{ ago(v.cryptoAt) }}.</p>
        </section>
        <section class="card stack" aria-labelledby="hist-h">
          <h2 id="hist-h">Dial history</h2>
          <p v-if="!v.history.length" class="small muted">The dial hasn’t been changed yet.</p>
          <ul v-else class="plain small">
            <li v-for="(h, i) in v.history" :key="i">
              {{ time(h.at) }}: <strong>{{ OUTLOOK_LABEL[h.level] }}</strong>, {{ h.by === 'app' ? 'by the app' : 'by you' }}<template v-if="h.score != null">, market score {{ signedScore(h.score) }}</template><template v-if="h.note"> ({{ h.note }})</template>
            </li>
          </ul>
        </section>
      </div>
      <div v-show="props.sub === 'headlines'" id="panel-headlines" class="panel" role="tabpanel" aria-labelledby="tab-headlines">
        <section class="card stack" aria-labelledby="hl-h">
          <div class="head">
            <h2 id="hl-h">Headlines <span class="muted small">(last 2 days)</span></h2>
            <button class="btn btn--sm" :disabled="busy || v.status.refreshing" @click="readNow">{{ v.status.refreshing || busy ? 'Reading…' : 'Refresh now' }}</button>
          </div>
          <p class="small muted" role="status">
            <template v-if="v.status.lastRefresh">Read {{ v.status.read }} feeds {{ ago(v.status.lastRefresh) }}, {{ v.status.added }} new headlines.</template>
            <template v-else>Read every 15 minutes on weekdays from 7 am to 4:30 pm ET: held stocks, the stocks the bots watch (40 a round, in turn), the market and the market movers.</template>
            <span v-if="v.status.error" class="loss"> {{ v.status.error }}</span>
          </p>
          <div class="filters">
            <div class="seg" role="group" aria-label="Which headlines">
              <button :aria-pressed="filter === 'scored'" @click="filter = 'scored'">Scored</button>
              <button :aria-pressed="filter === 'market'" @click="filter = 'market'">Market-wide</button>
              <button :aria-pressed="filter === 'all'" @click="filter = 'all'">All</button>
            </div>
            <label class="search"><span class="sr">Find a stock or word</span><input v-model="query" type="search" placeholder="Stock or word" spellcheck="false" /></label>
          </div>
          <p v-if="!v.headlines.length" class="small">No headlines yet. Press Refresh now, or wait for the next round.</p>
          <p v-else-if="!shown.length" class="small">
            No headlines match. <button class="btn btn--sm" @click="(filter = 'all'), (query = '')">Show all</button>
          </p>
          <div v-else class="scroll">
            <table>
              <thead>
                <tr><th>When</th><th>Stock</th><th class="r">Score</th><th>Headline</th><th>Rules matched</th></tr>
              </thead>
              <tbody>
                <tr v-for="h in shown" :key="h.id">
                  <td class="small nowrap">{{ time(h.at) }}</td>
                  <td class="nowrap"><strong>{{ h.symbol ?? 'Market' }}</strong><span v-if="h.market && h.symbol" class="pill tiny">market</span></td>
                  <td class="r num" :class="scoreClass(h.score)">{{ signedScore(h.score) }}</td>
                  <td><a :href="h.link" target="_blank" rel="noopener noreferrer">{{ h.title }}</a> <span class="muted small">{{ h.source }}</span></td>
                  <td class="small muted">{{ h.matched.join(' · ') || '–' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

      </div>
      <div v-show="props.sub === 'skipped'" id="panel-skipped" class="panel" role="tabpanel" aria-labelledby="tab-skipped">
        <section class="card stack" aria-labelledby="bad-h">
          <h2 id="bad-h">Skipped for bad news</h2>
          <p v-if="!v.bad.length" class="small muted">No stock has bad news in the last day. A stock with a headline scoring {{ signedScore(app.state?.settings.news.badScore ?? -3) }} or lower is skipped by every bot for a day.</p>
          <ul v-else class="plain">
            <li v-for="b in v.bad" :key="b.symbol">
              <strong>{{ b.symbol }}</strong> <span class="num loss">{{ signedScore(b.headline.score) }}</span> ·
              <a :href="b.headline.link" target="_blank" rel="noopener noreferrer">{{ b.headline.title }}</a>
              <span class="muted small"> · {{ ago(b.headline.at) }}</span>
            </li>
          </ul>
        </section>
      </div>
      <p class="small muted">Headlines are from Yahoo Finance’s free feed and can lag. Backtests ignore news, because there are no past headlines to replay. Not investment advice.</p>
    </template>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.suggest {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.grid > .card {
  align-content: start;
}
.grid .facts {
  grid-template-columns: max-content 1fr;
  align-items: baseline;
}
.plain {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 6px;
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.search input {
  min-height: 30px;
  min-width: 180px;
}
.sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
}
table {
  width: 100%;
  border-collapse: collapse;
}
th,
td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
th {
  font-size: 12px;
  color: var(--text-2);
  font-weight: 600;
}
.r {
  text-align: right;
}
.nowrap {
  white-space: nowrap;
}
.tiny {
  font-size: 11px;
  margin-left: 4px;
  padding: 0 6px;
}
a {
  color: var(--text-1);
}
</style>
