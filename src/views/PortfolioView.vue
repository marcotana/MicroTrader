<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, signed, usd, type AppState } from '../api'
import { botName } from '../core/settings'
import { strategyById } from '../core/strategies'
import { fromPrice, gainPct, portfolioOrders, portfolioTotals, weightPct, type Owner, type PortfolioOrder, type PortfolioRow } from '../core/portfolio'
import SubTabs from '../components/SubTabs.vue'

const props = defineProps<{ sub: string }>()
const emit = defineEmits<{ sub: [id: string] }>()
const s = computed(() => app.state!)
const connected = computed(() => s.value.ib.status === 'connected')
const rows = computed(() => s.value.portfolio)
const nameOf = (bot: string, mode: 'approval' | 'auto') => (mode === 'auto' ? (s.value.settings.auto.bots[bot]?.name ?? bot) : botName(s.value.settings, bot))
/** Every working order, the app's and yours, including buys on stocks not held yet. */
const orders = computed(() => portfolioOrders(s.value.ib.orders, s.value.trades, nameOf))
const subTabs = computed(() => [
  { id: 'positions', label: 'Positions', count: rows.value.length },
  { id: 'orders', label: 'Working orders', count: orders.value.length },
])
const totals = computed(() => ({ ...portfolioTotals(rows.value), yours: rows.value.filter((r) => r.yours > 0).length }))
/** A percentage with its sign, one decimal; blank when there is none. */
const pct = (v: number | null) => (v == null ? '' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`)
/** A share of the whole, unsigned. */
const share = (v: number | null) => (v == null ? '–' : `${v.toFixed(1)}%`)
/** The price TWS last sent for a symbol held; orders on stocks not held have none. */
const priceOf = (symbol: string) => rows.value.find((r) => r.symbol === symbol)?.price ?? null
/** How far an order's trigger (its stop, else its limit) is from the price, in %. */
const orderDist = (o: PortfolioOrder) => fromPrice(o.stop ?? o.limit, priceOf(o.symbol))

const OWNER_TAG: Record<Owner, string> = { auto: 'Auto', bot: 'Bot', yours: 'Yours' }
const pnlCls = (v: number | null) => (v == null ? '' : v > 0 ? 'up' : v < 0 ? 'down' : '')
/** What an order does, in words: the price it waits for. */
function orderPrice(o: PortfolioOrder) {
  if (o.type === 'STP') return `stop ${usd(o.stop)}`
  if (o.type === 'LMT') return `limit ${usd(o.limit)}`
  if (o.type === 'STP LMT') return `stop ${usd(o.stop)}, limit ${usd(o.limit)}`
  if (o.type === 'TRAIL') return `trailing, now ${usd(o.stop)}`
  if (o.type === 'MKT') return 'market'
  return [o.stop != null ? `stop ${usd(o.stop)}` : '', o.limit != null ? `limit ${usd(o.limit)}` : ''].filter(Boolean).join(', ') || o.type
}
const qtyText = (o: PortfolioOrder) => (o.filled ? `${o.filled} of ${o.qty}` : `${o.qty}`)

// ---- Watching your shares with a bot: only approval bots whose strategy has an exit rule can.
const watchers = computed(() =>
  Object.entries(s.value.settings.bots)
    .filter(([, b]) => strategyById(b.strategy)?.exitAt)
    .map(([id, b]) => ({ id, name: b.name })),
)
const msg = ref<Record<string, { text: string; bad: boolean }>>({})
const busy = ref<string | null>(null)
async function watch(r: PortfolioRow, bot: string) {
  busy.value = r.symbol
  msg.value[r.symbol] = { text: '', bad: false }
  try {
    app.state = await call<AppState>('PUT', '/own/watch', { symbol: r.symbol, bot: bot || null })
    const name = watchers.value.find((w) => w.id === bot)?.name
    msg.value[r.symbol] = { text: bot ? `${name} watches it from 3:50 pm ET and proposes a sale when its exit rule fires. Nothing is sold until you approve.` : 'No bot watches it now.', bad: false }
  } catch (e) {
    msg.value[r.symbol] = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = null
  }
}

// ---- A stop and a target on your shares: open the form, check the numbers, then send.
const protecting = ref<string | null>(null)
const form = ref({ shares: 0, stop: '', target: '' })
function openProtect(r: PortfolioRow) {
  protecting.value = r.symbol
  const p = r.price ?? r.avgCost
  form.value = { shares: r.yours, stop: (p * 0.95).toFixed(2), target: (p * 1.1).toFixed(2) }
  msg.value[r.symbol] = { text: '', bad: false }
}
const formRisk = (r: PortfolioRow) => {
  const p = r.price ?? r.avgCost
  const stop = Number(form.value.stop)
  const target = Number(form.value.target)
  return { loss: form.value.shares * (stop - p), gain: form.value.shares * (target - p), lossPct: fromPrice(stop, p), gainPct: fromPrice(target, p) }
}
async function protect(r: PortfolioRow) {
  busy.value = r.symbol
  try {
    const res = await call<AppState & { result: { orderIds: number[] } }>('POST', '/own/protect', { symbol: r.symbol, shares: form.value.shares, stop: Number(form.value.stop), target: Number(form.value.target), confirm: true })
    app.state = res
    msg.value[r.symbol] = { text: `Sent to TWS: a stop at ${usd(Number(form.value.stop))} and a target at ${usd(Number(form.value.target))} on ${form.value.shares} shares. When one fills, TWS cancels the other.`, bad: false }
    protecting.value = null
  } catch (e) {
    msg.value[r.symbol] = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = null
  }
}

// ---- Stops and targets TWS cancelled (a halt, a delisting, a corporate action pending)
type Unprotected = AppState['unprotected'][number]
const lostOf = (symbol: string) => (s.value.unprotected ?? []).filter((u) => u.symbol === symbol)
const ownLost = (symbol: string) => (s.value.ownUnprotected ?? []).includes(symbol)
const flagged = (r: PortfolioRow) => r.yours > 0 || lostOf(r.symbol).length > 0
const reprotecting = ref<string | null>(null)
const tform = ref({ stop: '', target: '' })
function openReprotect(u: Unprotected) {
  reprotecting.value = u.id
  tform.value = { stop: u.stop.toFixed(2), target: u.target.toFixed(2) }
  msg.value[u.symbol] = { text: '', bad: false }
}
async function reprotect(u: Unprotected) {
  busy.value = u.symbol
  try {
    app.state = await call<AppState>('POST', `/trades/${u.id}/protect`, { stop: Number(tform.value.stop), target: Number(tform.value.target), confirm: true })
    msg.value[u.symbol] = { text: `Sent to TWS: a stop at ${usd(Number(tform.value.stop))} and a target at ${usd(Number(tform.value.target))} for the ${u.label} trade. When one fills, TWS cancels the other.`, bad: false }
    reprotecting.value = null
  } catch (e) {
    msg.value[u.symbol] = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = null
  }
}
async function dismiss(r: PortfolioRow) {
  busy.value = r.symbol
  try {
    app.state = await call<AppState>('POST', '/own/dismiss', { symbol: r.symbol })
  } catch (e) {
    msg.value[r.symbol] = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = null
  }
}

// ---- Cancelling an order of yours: two steps. The app's orders close with their trade (Trades, Close).
const confirming = ref<number | null>(null)
const cancelMsg = ref<{ text: string; bad: boolean } | null>(null)
async function cancelOrder(o: PortfolioOrder) {
  busy.value = `o${o.orderId}`
  cancelMsg.value = null
  try {
    app.state = await call<AppState>('POST', `/orders/${o.orderId}/cancel`, { confirm: true })
    cancelMsg.value = { text: `Cancel sent for order ${o.orderId} (${o.action} ${o.qty} ${o.symbol}). TWS confirms it in a moment.`, bad: false }
    confirming.value = null
  } catch (e) {
    cancelMsg.value = { text: (e as Error).message, bad: true }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <SubTabs :tabs="subTabs" :model-value="props.sub" label="Portfolio" @update:model-value="emit('sub', $event)" />

  <p v-if="!connected" class="note note--warn small" role="status">
    Not connected to TWS, so positions and orders are not current<template v-if="rows.length || orders.length">: this is what TWS last sent</template>. Connect from Settings, Connection.
  </p>

  <section v-show="props.sub === 'positions'" id="panel-positions" class="card stack" role="tabpanel" aria-labelledby="tab-positions">
    <div class="head">
      <h2>Positions</h2>
      <div v-if="rows.length" class="sum num small">
        <span><span class="muted">Value</span> {{ usd(totals.value, 0) }}</span>
        <span><span class="muted">Cost</span> {{ usd(totals.cost, 0) }}</span>
        <span><span class="muted">Unrealized</span> <span :class="pnlCls(totals.unrealized)">{{ signed(totals.unrealized) }} <template v-if="totals.pct != null">({{ pct(totals.pct) }})</template></span></span>
        <span><span class="muted">Yours in</span> {{ totals.yours }} of {{ rows.length }}</span>
      </div>
    </div>
    <p v-if="!rows.length" class="muted small">{{ connected ? 'No positions in this account.' : 'No positions received yet.' }} Stocks bought by the bots, the auto-bots or by you in TWS all show here.</p>
    <div v-else class="scroll">
      <table class="num pf">
        <thead>
          <tr><th>Symbol</th><th>Shares</th><th>Whose</th><th>Avg cost</th><th>Price</th><th>Value</th><th>Weight</th><th>Unrealized</th><th>Gain/loss</th><th>Working orders</th><th><span class="sr-only">Actions</span></th></tr>
        </thead>
        <tbody>
          <template v-for="r in rows" :key="r.symbol">
            <tr>
              <td class="sym">{{ r.symbol }}</td>
              <td>{{ r.shares }}</td>
              <td class="txt">
                <span v-for="(p, i) in r.parts" :key="i" class="part"><span class="tag" :class="`tag--${p.owner}`">{{ OWNER_TAG[p.owner] }}</span><template v-if="p.owner !== 'yours'">{{ p.label }} · </template><span class="muted">{{ p.shares }} sh</span></span>
              </td>
              <td>{{ usd(r.avgCost) }}</td>
              <td>{{ usd(r.price) }}</td>
              <td>{{ usd(r.value, 0) }}</td>
              <td>{{ share(weightPct(r, totals)) }}</td>
              <td :class="pnlCls(r.unrealized)">{{ signed(r.unrealized) }}</td>
              <td :class="pnlCls(r.unrealized)">{{ pct(gainPct(r)) }}</td>
              <td class="txt">
                <span v-if="!r.orders.length" :class="lostOf(r.symbol).length || ownLost(r.symbol) ? 'loss' : 'muted'">{{ lostOf(r.symbol).length || ownLost(r.symbol) ? 'None: cancelled by TWS' : r.yours > 0 ? 'None: nothing protects your shares' : 'None' }}</span>
                <span v-for="o in r.orders" :key="o.orderId" class="ord"><span class="tag" :class="`tag--${o.owner}`">{{ OWNER_TAG[o.owner] }}</span>{{ o.action }} {{ qtyText(o) }} · {{ orderPrice(o) }}<span v-if="orderDist(o) != null" class="muted"> ({{ pct(orderDist(o)) }})</span></span>
              </td>
              <td class="act">
                <button v-if="r.yours > 0 && protecting !== r.symbol" type="button" class="btn btn--sm" :disabled="!connected || busy === r.symbol" @click="openProtect(r)">Stop &amp; target…</button>
              </td>
            </tr>
            <tr v-if="flagged(r)" class="sub">
              <td colspan="11">
                <div v-for="u in lostOf(r.symbol)" :key="u.id" class="lost" role="status">
                  <p class="note note--warn small">
                    No stop or target: the {{ u.label }} trade's orders are no longer in TWS. TWS cancels open orders when a stock is halted or
                    delisted, or a corporate action (a merger, say) is pending. A halted stock can't be sold; protect it again once it trades.
                  </p>
                  <button v-if="reprotecting !== u.id" type="button" class="btn btn--sm" :disabled="!connected || busy === r.symbol" @click="openReprotect(u)">Protect again…</button>
                  <form v-else class="protect" @submit.prevent="reprotect(u)">
                    <label><span>Stop</span><input v-model="tform.stop" type="number" min="0.01" step="0.01" required /></label>
                    <label><span>Target</span><input v-model="tform.target" type="number" min="0.01" step="0.01" required /></label>
                    <span class="small muted">On the trade's {{ Math.min(u.shares, r.shares) }} shares, good until cancelled; one fill cancels the other.<template v-if="r.price == null"> No price from TWS now, so TWS checks the prices.</template></span>
                    <span class="btns">
                      <button type="submit" class="btn btn--primary btn--sm" :disabled="busy === r.symbol">{{ busy === r.symbol ? 'Sending…' : 'Send to TWS' }}</button>
                      <button type="button" class="btn btn--sm" :disabled="busy === r.symbol" @click="reprotecting = null">Cancel</button>
                    </span>
                  </form>
                </div>
                <div v-if="ownLost(r.symbol)" class="lost" role="status">
                  <p class="note note--warn small">
                    The stop and target you had on your shares are no longer working. Cancelled in TWS, or by IB for a halt, a delisting or a
                    pending corporate action. Place new ones with Stop &amp; target, or dismiss this if you cancelled them on purpose.
                  </p>
                  <button type="button" class="btn btn--sm" :disabled="busy === r.symbol" @click="dismiss(r)">Dismiss</button>
                </div>
                <div v-if="r.yours > 0" class="mine">
                  <label class="watch">
                    <span>Your {{ r.yours }} shares: watched by</span>
                    <select :value="s.ownWatch[r.symbol] ?? ''" :disabled="busy === r.symbol" @change="watch(r, ($event.target as HTMLSelectElement).value)">
                      <option value="">No bot</option>
                      <option v-for="w in watchers" :key="w.id" :value="w.id">{{ w.name }}</option>
                    </select>
                  </label>
                  <form v-if="protecting === r.symbol" class="protect" @submit.prevent="protect(r)">
                    <label><span>Shares</span><input v-model.number="form.shares" type="number" min="1" :max="r.yours" step="1" required /></label>
                    <label><span>Stop</span><input v-model="form.stop" type="number" min="0.01" step="0.01" required /></label>
                    <label><span>Target</span><input v-model="form.target" type="number" min="0.01" step="0.01" required /></label>
                    <span class="small muted">
                      From {{ usd(r.price ?? r.avgCost) }}: <span class="loss">{{ signed(formRisk(r).loss) }} ({{ pct(formRisk(r).lossPct) }})</span> at the stop,
                      <span class="gain">{{ signed(formRisk(r).gain) }} ({{ pct(formRisk(r).gainPct) }})</span> at the target. Good until cancelled; one fill cancels the other.
                    </span>
                    <span class="btns">
                      <button type="submit" class="btn btn--primary btn--sm" :disabled="busy === r.symbol">{{ busy === r.symbol ? 'Sending…' : 'Send to TWS' }}</button>
                      <button type="button" class="btn btn--sm" :disabled="busy === r.symbol" @click="protecting = null">Cancel</button>
                    </span>
                  </form>
                </div>
                <p v-if="msg[r.symbol]?.text" class="note small" :class="{ 'note--bad': msg[r.symbol].bad }" :role="msg[r.symbol].bad ? 'alert' : 'status'">{{ msg[r.symbol].text }}</p>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p class="small muted">
      Auto and Bot shares belong to the app's open trades; anything beyond them is yours (bought in TWS, or before the app).
      A bot that watches your shares runs its exit rule each day from 3:50 pm ET, with your average cost as the entry, and puts a sell
      proposal on the Proposals page when it fires. Nothing of yours is sold until you approve it.
      <template v-if="!watchers.length"> None of your bots has an exit rule yet: swing bots do.</template>
      After a merger, the new stock IB books in its place shows here as yours, with the cost carried over from the old one.
    </p>
  </section>

  <section v-show="props.sub === 'orders'" id="panel-orders" class="card stack" role="tabpanel" aria-labelledby="tab-orders">
    <h2 class="sr-only">Working orders</h2>
    <p v-if="cancelMsg" class="note small" :class="{ 'note--bad': cancelMsg.bad }" :role="cancelMsg.bad ? 'alert' : 'status'">{{ cancelMsg.text }}</p>
    <p v-if="!orders.length" class="muted small">No working orders. Stops, targets and buy limits waiting in TWS show here.</p>
    <div v-else class="scroll">
      <table class="num">
        <thead><tr><th>Order</th><th>Symbol</th><th>Whose</th><th>Side</th><th>Type</th><th>Shares</th><th>Stop</th><th>Limit</th><th>From price</th><th>Status</th><th><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>
          <tr v-for="o in orders" :key="o.orderId">
            <td>{{ o.orderId }}</td>
            <td class="sym">{{ o.symbol }}</td>
            <td class="txt"><span class="tag" :class="`tag--${o.owner}`">{{ OWNER_TAG[o.owner] }}</span>{{ o.label }}</td>
            <td>{{ o.action }}</td><td>{{ o.type }}</td><td>{{ qtyText(o) }}</td>
            <td>{{ usd(o.stop) }}</td><td>{{ usd(o.limit) }}</td><td :title="priceOf(o.symbol) == null ? 'Not held, so no price here' : `Price ${usd(priceOf(o.symbol))}`">{{ pct(orderDist(o)) || '–' }}</td><td>{{ o.status }}</td>
            <td class="act">
              <template v-if="o.owner === 'yours'">
                <button v-if="confirming !== o.orderId" type="button" class="btn btn--sm" :disabled="!connected || busy != null" @click="confirming = o.orderId">Cancel…</button>
                <span v-else class="btns">
                  <button type="button" class="btn btn--danger btn--sm" :disabled="busy != null" @click="cancelOrder(o)">Cancel order</button>
                  <button type="button" class="btn btn--sm" :disabled="busy != null" @click="confirming = null">Keep</button>
                </span>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="small muted">The app's orders (Auto, Bot) belong to a trade: close the trade from Trades to cancel them. Yours can be cancelled here.</p>
  </section>
</template>

<style scoped>
h2 {
  font-size: 16px;
}
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 24px;
}
.sum {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 24px;
}
.sym {
  text-align: left;
  font-weight: 600;
}
.txt {
  text-align: left;
}
.part,
.ord {
  display: block;
  white-space: nowrap;
}
.tag {
  display: inline-block;
  min-width: 42px;
  margin-right: 6px;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  text-align: center;
  background: var(--sunken);
  color: var(--text-2);
}
.tag--yours {
  background: var(--gain-bg);
  color: var(--text);
}
.tag--auto {
  background: var(--surface-2);
  color: var(--primary);
}
tr.sub td {
  border-top: 0;
  padding-top: 0;
}
.mine {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 24px;
}
.watch {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}
.watch select {
  width: auto;
  min-height: var(--tap);
}
.protect {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px 12px;
}
.protect label {
  display: grid;
  gap: 2px;
  font-size: 12px;
}
.protect input {
  width: 96px;
  min-height: var(--tap);
}
.lost {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  margin-bottom: 8px;
}
.lost .note {
  margin: 0;
  flex: 0 1 720px;
  white-space: normal;
}
.protect .small {
  white-space: normal;
  max-width: 420px;
}
.btns {
  display: inline-flex;
  gap: 8px;
}
.act {
  white-space: nowrap;
  text-align: right;
}
</style>
