<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { app, call, refresh, signed, usd } from './api'
import { parseHash, toHash, type PageId } from './core/nav'
import Dashboard from './views/Dashboard.vue'
import ProposalsView from './views/ProposalsView.vue'
import AutoView from './views/AutoView.vue'
import BotsView from './views/BotsView.vue'
import GroupsView from './views/GroupsView.vue'
import BacktestView from './views/BacktestView.vue'
import NewsView from './views/NewsView.vue'
import AdvisorView from './views/AdvisorView.vue'
import TradesView from './views/TradesView.vue'
import PortfolioView from './views/PortfolioView.vue'
import SettingsView from './views/SettingsView.vue'
import TaskPills from './components/TaskPills.vue'

const tabs = [
  { id: 'dash', label: 'Dashboard' },
  { id: 'portfolio', label: 'Portfolio' },
  { id: 'proposals', label: 'Proposals' },
  { id: 'auto', label: 'Auto' },
  { id: 'bots', label: 'Bots' },
  { id: 'groups', label: 'Groups' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'news', label: 'News' },
  { id: 'advisor', label: 'Advisor' },
  { id: 'trades', label: 'Trades & log' },
  { id: 'settings', label: 'Settings' },
] as const
// The page and sub-tab live in the location hash (#settings/rules), so reload and Back return to them.
const start = parseHash(location.hash)
const tab = ref<PageId>(start.page)
const sub = ref<string | null>(start.sub)
function go(page: PageId, s?: string | null) {
  const next = parseHash(toHash(page, s ?? null))
  if (next.page === tab.value && next.sub === sub.value) return
  tab.value = next.page
  sub.value = next.sub
  history.pushState(null, '', toHash(next.page, next.sub))
}
const setSub = (s: string) => go(tab.value, s)
const onPop = () => {
  const h = parseHash(location.hash)
  tab.value = h.page
  sub.value = h.sub
}

let timer: ReturnType<typeof setInterval> | undefined
// The header's height, for sticky bars below it (it wraps to more rows on narrow screens).
const header = ref<HTMLElement | null>(null)
let ro: ResizeObserver | undefined
onMounted(() => {
  if (header.value) {
    ro = new ResizeObserver(([e]) => document.documentElement.style.setProperty('--header-h', `${Math.ceil(e.target.getBoundingClientRect().height)}px`))
    ro.observe(header.value)
  }
  void refresh()
  timer = setInterval(() => void refresh(), 5000)
  window.addEventListener('popstate', onPop)
})
onUnmounted(() => {
  window.removeEventListener('popstate', onPop)
  clearInterval(timer)
  ro?.disconnect()
})

const s = computed(() => app.state)
const open = computed(() => s.value?.proposals.filter((p) => p.status === 'open').length ?? 0)
const busy = ref(false)
async function act(path: string, body: unknown = {}) {
  busy.value = true
  try {
    app.state = await call('POST', path, body)
  } catch (e) {
    app.error = (e as Error).message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <header ref="header" class="top">
    <div class="top__row">
      <h1>Microtrader</h1>
      <template v-if="s">
        <span class="pill" :class="s.ib.status === 'connected' ? 'pill--gain' : s.ib.status === 'connecting' ? 'pill--warn' : ''">
          {{ s.ib.status === 'connected' ? `TWS ${s.ib.account}` : s.ib.status === 'connecting' ? 'Connecting…' : 'TWS off' }}
        </span>
        <span v-if="s.ib.status === 'connected'" class="pill" :class="s.ib.paper ? 'pill--warn' : 'pill--loss'">{{ s.ib.paper ? 'PAPER' : 'LIVE' }}</span>
        <span class="pill">{{ s.clock.open ? 'Market open' : 'Market closed' }} · {{ s.clock.label }}</span>
        <span v-if="s.ib.dayPnl != null" class="pill num" :class="s.ib.dayPnl > 0 ? 'pill--gain' : s.ib.dayPnl < 0 ? 'pill--loss' : ''">Today {{ signed(s.ib.dayPnl) }}</span>
        <TaskPills :page="tab" :sub="sub" @go="go" />
      </template>
      <span class="grow" />
      <template v-if="s">
        <button v-if="!s.settings.halted" class="btn btn--danger btn--sm" :disabled="busy" @click="act('/halt')">Kill switch</button>
        <button v-else class="btn btn--sm" :disabled="busy" @click="act('/resume')">Resume trading</button>
      </template>
    </div>
    <nav class="tabs" aria-label="Sections">
      <button v-for="t in tabs" :key="t.id" class="tab" :class="{ 'tab--on': tab === t.id }" :aria-current="tab === t.id ? 'page' : undefined" @click="go(t.id)">
        {{ t.label }}<span v-if="t.id === 'proposals' && open" class="count">{{ open }}</span>
      </button>
    </nav>
  </header>
  <main class="main">
    <p v-if="app.error" class="note note--bad" role="alert">{{ app.error }}</p>
    <p v-if="s?.settings.halted" class="note note--bad">Trading is halted (kill switch). No orders will be sent. Open positions keep their stops.</p>
    <p v-if="!s" class="muted">Loading…</p>
    <template v-else>
      <Dashboard v-if="tab === 'dash'" :act="act" :busy="busy" @go="go($event)" />
      <ProposalsView v-else-if="tab === 'proposals'" :act="act" />
      <AutoView v-else-if="tab === 'auto'" :sub="sub!" @sub="setSub" />
      <BotsView v-else-if="tab === 'bots'" :sub="sub!" @sub="setSub" />
      <GroupsView v-else-if="tab === 'groups'" :sub="sub!" @sub="setSub" />
      <BacktestView v-else-if="tab === 'backtest'" />
      <NewsView v-else-if="tab === 'news'" :sub="sub!" @sub="setSub" />
      <AdvisorView v-else-if="tab === 'advisor'" />
      <TradesView v-else-if="tab === 'trades'" :sub="sub!" @sub="setSub" />
      <PortfolioView v-else-if="tab === 'portfolio'" :sub="sub!" @sub="setSub" />
      <SettingsView v-else-if="tab === 'settings'" :act="act" :sub="sub!" @sub="setSub" />
    </template>
    <p class="muted small foot">
      Local only (this PC). Bots propose; nothing is bought without your approval. Not investment advice: backtests and paper results don't guarantee future results.
      <template v-if="s?.ib.netLiq != null"> · Net liquidation {{ usd(s.ib.netLiq, 0) }}</template>
    </p>
  </main>
</template>

<style scoped>
/* CryptoTrade's header: brand and status on one line, tabs as quiet rounded buttons under it. */
.top {
  position: sticky;
  top: 0;
  z-index: 5;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 10px 20px 8px;
}
.top__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.top h1 {
  font-size: 1.1rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  margin-right: 6px;
}
.grow {
  flex: 1;
}
.tabs {
  display: flex;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none; /* the cut-off last tab shows the strip scrolls */
  margin: 8px -4px 0;
}
.tab {
  min-height: var(--tap);
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  background: none;
  cursor: pointer;
  color: var(--text-2);
  white-space: nowrap;
}
.tab:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.tab--on {
  background: var(--surface-2);
  color: var(--text-1);
  font-weight: 600;
}
.count {
  margin-left: 6px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 600;
}
.main {
  padding: 16px 20px 48px;
  display: grid;
  gap: 16px;
}
.foot {
  margin-top: 12px;
}
@media (max-width: 640px) {
  .top {
    padding: 8px 12px 6px;
  }
  .main {
    padding: 12px 12px 40px;
  }
}
</style>
