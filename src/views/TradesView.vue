<script setup lang="ts">
import { computed } from 'vue'
import { app, signed, time, usd } from '../api'
import { botName } from '../core/settings'
import SubTabs from '../components/SubTabs.vue'

const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const s = computed(() => app.state!)
const subTabs = computed(() => [
  { id: 'trades', label: 'Bot trades', count: s.value.trades.length },
  { id: 'log', label: 'Activity log' },
])
const res = (id: string) => s.value.pnl.trades[id]
/** A closed trade's P&L, or why there is none. */
function pnlOf(t: { id: string; status: string }): { text: string; cls: string } {
  const r = res(t.id)
  if (t.status !== 'closed' && !(t.status === 'cancelled' && r?.bought)) return { text: '', cls: '' }
  if (r?.realized == null) return { text: r?.bought || r?.sold ? 'Fills incomplete' : 'Fill not recorded', cls: 'muted' }
  return { text: signed(r.realized), cls: r.realized > 0 ? 'up' : r.realized < 0 ? 'down' : '' }
}
</script>

<template>
  <SubTabs :tabs="subTabs" :model-value="props.sub" label="Trades and log" @update:model-value="emit('sub', $event)" />
  <section v-show="props.sub === 'trades'" id="panel-trades" class="card stack" role="tabpanel" aria-labelledby="tab-trades">
    <h2 class="sr-only">Bot trades</h2>
    <p v-if="!s.trades.length" class="muted small">No trades yet. Approved proposals appear here, and follow TWS: working → open → closed.</p>
    <div v-else class="scroll">
      <table class="num">
        <thead><tr><th>Opened</th><th>Symbol</th><th>Bot</th><th>Shares</th><th>Limit</th><th>Stop</th><th>Target</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>Status</th><th>Note</th></tr></thead>
        <tbody>
          <tr v-for="t in s.trades" :key="t.id">
            <td>{{ time(t.openedAt) }}</td><td>{{ t.symbol }}</td><td>{{ botName(s.settings, t.bot, t.strategy) }}</td><td>{{ t.shares }}</td>
            <td>{{ usd(t.limit) }}</td><td>{{ usd(t.stop) }}</td><td>{{ usd(t.target) }}</td>
            <td>{{ usd(res(t.id)?.entryPrice) }}</td><td>{{ usd(res(t.id)?.exitPrice) }}</td><td :class="pnlOf(t).cls">{{ pnlOf(t).text }}</td><td>{{ t.status }}</td><td class="muted">{{ t.exitNote }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="small muted">Entry and exit are average fill prices from TWS; P&amp;L is after commissions. TWS only reports a day's fills that same day, so a trade that filled while the app was off shows "Fill not recorded" and isn't counted in the results. "Fills incomplete" means the shares sold don't match the shares bought (part of a fill was missed, or a sell filled twice): that trade isn't counted either.</p>
  </section>
  <section v-show="props.sub === 'log'" id="panel-log" class="card stack" role="tabpanel" aria-labelledby="tab-log">
    <h2 class="sr-only">Activity log</h2>
    <ul class="log small">
      <li v-for="(l, i) in s.log" :key="i" :class="`lv-${l.level}`">
        <span class="muted num">{{ time(l.at) }}</span> <strong>{{ l.level }}</strong> {{ l.msg }}
      </li>
    </ul>
  </section>
</template>

<style scoped>
h2 {
  font-size: 16px;
}
.log {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
  max-height: 60vh;
  overflow: auto;
}
.lv-error strong {
  color: var(--loss);
}
.lv-warn strong {
  color: var(--warn);
}
.lv-order strong {
  color: var(--primary);
}
</style>
