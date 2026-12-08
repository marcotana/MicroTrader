<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, refresh, signed, time, usd } from '../api'
import { botName } from '../core/settings'
import { tradeWhy } from '../core/tradeWhy'
import SubTabs from '../components/SubTabs.vue'

const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const s = computed(() => app.state!)
const subTabs = computed(() => [
  { id: 'trades', label: 'Bot trades', count: s.value.trades.length },
  { id: 'log', label: 'Activity log' },
])
/** Which pool's trades are listed: approval bots, auto-bots, or both. */
const mode = ref<'all' | 'approval' | 'auto'>('all')
const MODES = [{ id: 'all', label: 'All' }, { id: 'approval', label: 'Approval' }, { id: 'auto', label: 'Auto' }] as const
const shown = computed(() => (mode.value === 'all' ? s.value.trades : s.value.trades.filter((t) => t.mode === mode.value)))
const botLabel = (t: { bot: string; strategy: string; mode: string }) => (t.mode === 'auto' ? (s.value.settings.auto.bots[t.bot]?.name ?? t.bot) : botName(s.value.settings, t.bot, t.strategy))
const res = (id: string) => s.value.pnl.trades[id] ?? s.value.autoPnl.trades[id]
/** Each listed trade with its two lines: why it was bought, and why it ended. */
const rows = computed(() => shown.value.map((t) => ({ t, why: tradeWhy(t, res(t.id)) })))
// ---- Closing one trade: two steps, then the server cancels its orders and sells it at market under its own reference.
const confirming = ref<string | null>(null)
const closing = ref(false)
const closeMsg = ref<{ text: string; bad: boolean } | null>(null)
const canClose = (t: { status: string; timeExitSent: boolean }) => (t.status === 'open' || t.status === 'working') && !t.timeExitSent
async function closeTrade(t: { id: string; symbol: string }) {
  closing.value = true
  closeMsg.value = null
  try {
    const r = await call<{ result: { sold: number } }>('POST', `/trades/${t.id}/close`, { confirm: true })
    await refresh()
    closeMsg.value = { text: r.result.sold ? `${t.symbol}: ${r.result.sold} shares sent to sell at market; its stop and target were cancelled.` : `${t.symbol}: no shares held, so its orders were cancelled.`, bad: false }
    confirming.value = null
  } catch (e) {
    closeMsg.value = { text: (e as Error).message, bad: true }
  } finally {
    closing.value = false
  }
}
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
    <div class="seg" role="group" aria-label="Which trades">
      <button v-for="m in MODES" :key="m.id" type="button" :aria-pressed="mode === m.id" @click="mode = m.id">{{ m.label }}</button>
    </div>
    <p v-if="!s.trades.length" class="muted small">No trades yet. Approved proposals and auto-bot orders appear here, and follow TWS: working → open → closed.</p>
    <p v-else-if="!shown.length" class="muted small">No {{ mode }} trades in this list. <button type="button" class="linkbtn" @click="mode = 'all'">Show all</button></p>
    <p v-if="closeMsg" class="note small" :class="{ 'note--warn': closeMsg.bad }" role="status">{{ closeMsg.text }}</p>
    <div v-if="shown.length" class="scroll">
      <table class="num">
        <thead><tr><th>Opened</th><th>Symbol</th><th>Bot</th><th>Shares</th><th>Limit</th><th>Stop</th><th>Target</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>Status</th><th><span class="sr-only">Actions</span></th></tr></thead>
        <tbody v-for="{ t, why } in rows" :key="t.id" class="trade">
          <tr>
            <td>{{ time(t.openedAt) }}</td><td>{{ t.symbol }}</td><td>{{ botLabel(t) }}<span v-if="t.mode === 'auto'" class="tag">auto</span></td><td>{{ t.shares }}</td>
            <td>{{ usd(t.limit) }}</td><td>{{ usd(t.stop) }}</td><td>{{ usd(t.target) }}</td>
            <td>{{ usd(res(t.id)?.entryPrice) }}</td><td>{{ usd(res(t.id)?.exitPrice) }}</td><td :class="pnlOf(t).cls">{{ pnlOf(t).text }}</td><td>{{ t.status }}</td>
            <td class="act">
              <template v-if="canClose(t)">
                <button v-if="confirming !== t.id" type="button" class="btn btn--sm" :disabled="closing" @click="confirming = t.id">Close…</button>
                <span v-else class="row">
                  <button type="button" class="btn btn--danger btn--sm" :disabled="closing" @click="closeTrade(t)">Sell at market</button>
                  <button type="button" class="btn btn--sm" :disabled="closing" @click="confirming = null">Cancel</button>
                </span>
              </template>
            </td>
          </tr>
          <tr v-if="why.bought || why.ended" class="why">
            <td colspan="12">
              <p v-if="why.bought"><span class="why-label">Bought</span>{{ why.bought }}</p>
              <p v-if="why.ended"><span class="why-label">{{ why.ended.label }}</span>{{ why.ended.text }}</p>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="small muted">Under each trade: why the bot bought (the reasons on its proposal, or the auto-bot's signal) and why it ended. A trade closed by its own orders says whether the stop or the target filled, read from the sell price. Entry and exit are average fill prices from TWS; P&amp;L is after commissions. TWS only reports a day's fills that same day, so a trade that filled while the app was off shows "Fill not recorded" and isn't counted in the results. "Fills incomplete" means the shares sold don't match the shares bought (part of a fill was missed, or a sell filled twice): that trade isn't counted either. Close sells one trade at market under the app's reference, so its fills are recorded; a trade sold by hand in TWS is noticed, its stop and target are cancelled, and the sell is recorded against it.</p>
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
.tag {
  margin-left: 6px;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--sunken);
  color: var(--text-2);
}
.row {
  display: inline-flex;
  gap: 8px;
}
/* A trade is its numbers row plus its reasons row: the rule sits under the pair, not between them. */
.trade tr:first-child:not(:last-child) td {
  border-bottom: 0;
  padding-bottom: 2px;
}
.why td {
  padding-top: 0;
  text-align: left;
  white-space: normal;
  font-size: 12px;
  color: var(--text-2);
  font-variant-numeric: normal;
}
.why p {
  margin: 0;
  max-width: 110ch;
}
.why-label {
  display: inline-block;
  min-width: 68px;
  color: var(--text);
  font-weight: 600;
}
.act {
  white-space: nowrap;
  text-align: right;
}
.linkbtn {
  background: none;
  border: 0;
  padding: 0;
  color: var(--primary);
  text-decoration: underline;
  cursor: pointer;
  font: inherit;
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
