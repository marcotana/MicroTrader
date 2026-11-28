<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { app, call, refresh, signed, usd } from './api'
import Dashboard from './views/Dashboard.vue'
import BotsView from './views/BotsView.vue'
import GroupsView from './views/GroupsView.vue'
import BacktestView from './views/BacktestView.vue'
import TradesView from './views/TradesView.vue'
import SettingsView from './views/SettingsView.vue'

const tabs = [
  { id: 'dash', label: 'Dashboard' },
  { id: 'bots', label: 'Bots' },
  { id: 'groups', label: 'Groups' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'trades', label: 'Trades & log' },
  { id: 'settings', label: 'Settings' },
] as const
const tab = ref<(typeof tabs)[number]['id']>('dash')

let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void refresh()
  timer = setInterval(() => void refresh(), 5000)
})
onUnmounted(() => clearInterval(timer))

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
  <header class="top">
    <div class="top__row">
      <h1>Microtrader</h1>
      <template v-if="s">
        <span class="pill" :class="s.ib.status === 'connected' ? 'pill--gain' : s.ib.status === 'connecting' ? 'pill--warn' : ''">
          {{ s.ib.status === 'connected' ? `TWS ${s.ib.account}` : s.ib.status === 'connecting' ? 'Connecting…' : 'TWS off' }}
        </span>
        <span v-if="s.ib.status === 'connected'" class="pill" :class="s.ib.paper ? 'pill--warn' : 'pill--loss'">{{ s.ib.paper ? 'PAPER' : 'LIVE' }}</span>
        <span class="pill">{{ s.clock.open ? 'Market open' : 'Market closed' }} · {{ s.clock.label }}</span>
        <span v-if="s.ib.dayPnl != null" class="pill num" :class="s.ib.dayPnl > 0 ? 'pill--gain' : s.ib.dayPnl < 0 ? 'pill--loss' : ''">Today {{ signed(s.ib.dayPnl) }}</span>
      </template>
      <span class="grow" />
      <template v-if="s">
        <button v-if="!s.settings.halted" class="btn btn--danger btn--sm" :disabled="busy" @click="act('/halt')">Kill switch</button>
        <button v-else class="btn btn--sm" :disabled="busy" @click="act('/resume')">Resume trading</button>
      </template>
    </div>
    <nav class="tabs" aria-label="Sections">
      <button v-for="t in tabs" :key="t.id" class="tab" :class="{ 'tab--on': tab === t.id }" :aria-current="tab === t.id ? 'page' : undefined" @click="tab = t.id">
        {{ t.label }}<span v-if="t.id === 'dash' && open" class="count">{{ open }}</span>
      </button>
    </nav>
  </header>
  <main class="main">
    <p v-if="app.error" class="note note--bad" role="alert">{{ app.error }}</p>
    <p v-if="s?.settings.halted" class="note note--bad">Trading is halted (kill switch). No orders will be sent. Open positions keep their stops.</p>
    <p v-if="!s" class="muted">Loading…</p>
    <template v-else>
      <Dashboard v-if="tab === 'dash'" :act="act" :busy="busy" />
      <BotsView v-else-if="tab === 'bots'" />
      <GroupsView v-else-if="tab === 'groups'" />
      <BacktestView v-else-if="tab === 'backtest'" />
      <TradesView v-else-if="tab === 'trades'" />
      <SettingsView v-else :act="act" />
    </template>
    <p class="muted small foot">
      Local only (this PC). Bots propose; nothing is bought without your approval. Not investment advice: backtests and paper results don't guarantee future results.
      <template v-if="s?.ib.netLiq != null"> · Net liquidation {{ usd(s.ib.netLiq, 0) }}</template>
    </p>
  </main>
</template>

<style scoped>
.top {
  position: sticky;
  top: 0;
  z-index: 5;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  padding: 10px 16px 0;
}
.top__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.top h1 {
  font-size: 18px;
  margin-right: 6px;
}
.grow {
  flex: 1;
}
.tabs {
  display: flex;
  gap: 4px;
  overflow-x: auto;
  margin-top: 8px;
}
.tab {
  min-height: var(--tap);
  padding: 0 14px;
  border: 0;
  border-bottom: 3px solid transparent;
  background: none;
  cursor: pointer;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
}
.tab--on {
  color: var(--text);
  border-bottom-color: var(--primary);
}
.count {
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--primary);
  color: var(--primary-text);
  font-size: 12px;
}
.main {
  max-width: 1100px;
  margin: 0 auto;
  padding: 16px;
  display: grid;
  gap: 14px;
}
.foot {
  margin-top: 12px;
}
</style>
