<script setup lang="ts">
// Advisor tab: ask the AI about the bots' record, see each suggestion with its backtest on a stretch the AI wasn't
// shown, and apply or dismiss it. Nothing changes until Apply; a change that loosens risk asks once more.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { call, refresh, type AdvisorStatus } from '../api'
import AdviceCard from '../components/AdviceCard.vue'
import { PROVIDER_INFO } from '../core/aiProviders'

const st = ref<AdvisorStatus | null>(null)
const err = ref<string | null>(null)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
let poll: ReturnType<typeof setTimeout> | undefined

async function load() {
  try {
    st.value = await call<AdvisorStatus>('GET', '/advisor')
    err.value = null
  } catch (e) {
    err.value = (e as Error).message
  }
  clearTimeout(poll)
  if (st.value?.running) poll = setTimeout(() => void load(), 3000)
}
onMounted(() => {
  void load()
  timer = setInterval(() => (now.value = Date.now()), 1000)
})
onUnmounted(() => {
  clearInterval(timer)
  clearTimeout(poll)
})

const NAMES = Object.fromEntries(Object.entries(PROVIDER_INFO).map(([k, v]) => [k, v.name])) as Record<string, string>
const hasKey = computed(() => !!st.value && st.value.keys[st.value.provider])
const elapsed = computed(() => {
  const t = st.value?.startedAt
  if (!t) return ''
  const s = Math.max(0, Math.round((now.value - t) / 1000))
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
})

async function ask() {
  err.value = null
  try {
    st.value = await call<AdvisorStatus>('POST', '/advisor/ask', {})
    void load()
  } catch (e) {
    err.value = (e as Error).message
  }
}
/** Apply or dismiss; a 409 that asks for confirmation is passed back to the card. */
async function decide(id: string, i: number, what: 'apply' | 'dismiss', confirm = false): Promise<string | null> {
  try {
    st.value = await call<AdvisorStatus>('POST', `/advisor/${id}/${i}/${what}`, { confirm })
    if (what === 'apply') void refresh()
    return null
  } catch (e) {
    const x = e as Error & { status?: number }
    if (x.status === 409 && /Apply again to confirm\.$/.test(x.message)) return x.message
    err.value = x.message
    return null
  }
}
const latest = computed(() => st.value?.history[0] ?? null)
const earlier = computed(() => st.value?.history.slice(1) ?? [])
</script>

<template>
  <div class="stack advisor">
    <p v-if="err" class="note note--bad" role="alert">{{ err }}</p>
    <p v-if="!st && !err" class="muted">Loading…</p>
    <div v-if="st" class="split">
      <div>
      <section class="card stack" aria-labelledby="ask-h">
        <h2 id="ask-h">AI advisor</h2>
        <p v-if="hasKey" class="small">
          Uses {{ NAMES[st.provider] }}, model <code>{{ st.model[st.provider] }}</code>. Change it in Settings → AI advisor.
        </p>
        <p v-else class="note note--warn small">
          Add your {{ PROVIDER_INFO[st.provider].keyName }} in Settings → AI advisor first. The key stays on this PC and is sent only to {{ NAMES[st.provider] }}.
        </p>
        <p class="small muted">
          The advisor reads each bot’s settings, its trades and proposals, your recent backtests, the limits, the outlook and the day’s headlines, and its own earlier advice.
          Each change it suggests to how a bot trades is then backtested on an older stretch it wasn’t shown, next to the bot as it is.
          It also reads the auto-bots: their numbers and limits, their trades, and each one’s latest 20-day test.
          Each answer says whether to change their hold limit: the app works that out from the tests, and recommends a change only when it did better in both halves of the days.
          A change to an auto-bot is replayed on those same 20 days, since no older 1-minute history is kept. Nothing changes until you press Apply.
        </p>
        <div class="row">
          <button class="btn btn--primary" :disabled="!hasKey || st.running" @click="ask">{{ st.running ? 'Working…' : 'Ask the advisor' }}</button>
          <span v-if="st.running" class="small" role="status">Asking the AI, then testing its suggestions on older prices. This can take a few minutes ({{ elapsed }}).</span>
        </div>
        <p v-if="st.error && !st.running" class="note note--bad small" role="alert">{{ st.error }}</p>
      </section>

      <p v-if="!latest && !st.running" class="muted small">No advice yet. Ask once the bots have some trades or you have run a few backtests; with little to read, the advisor will say so.</p>
      <AdviceCard v-if="latest" :rec="latest" :decide="decide" />
      </div>

      <div>
      <section v-if="earlier.length" class="stack">
        <h2>Earlier advice</h2>
        <details v-for="r in earlier" :key="r.id" class="card">
          <summary>
            {{ new Date(r.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }} ·
            {{ r.suggestions.filter((x) => x.status === 'applied').length }} applied, {{ r.suggestions.filter((x) => x.status === 'dismissed').length }} dismissed,
            {{ r.suggestions.filter((x) => x.status === 'open').length }} open
          </summary>
          <AdviceCard :rec="r" :decide="decide" />
        </details>
      </section>
      <p class="small muted">The advisor’s answers are not a promise of profit or investment advice. Backtests are approximations, and past prices don’t predict future ones.</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
details summary {
  cursor: pointer;
  font-size: 14px;
}
details[open] summary {
  margin-bottom: 12px;
}
code {
  font-size: 12px;
}
</style>
