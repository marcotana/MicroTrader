<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, call, signed, time, usd, type BacktestResult } from '../api'
import { PROFILE_LABEL, strategyById } from '../core/strategies'
import type { BtStats } from '../core/backtest'

/**
 * Each bot replayed on each symbol's past bars, with its saved settings and the account limits: about 60 trading
 * days of 5-minute bars for intraday bots, 2 years of daily bars for swing bots.
 */
const s = computed(() => app.state!)
/** Your bots in settings order, with what each runs. */
const BOTS = computed(() =>
  Object.entries(s.value.settings.bots).map(([id, bs]) => ({ id, name: bs.name, enabled: bs.enabled, timeframe: strategyById(bs.strategy)?.timeframe, sub: `${PROFILE_LABEL[bs.profile]} · ${strategyById(bs.strategy)?.name ?? bs.strategy}` })),
)
const results = ref<Record<string, BacktestResult>>({})
const running = ref<string | null>(null)
const error = ref<string | null>(null)
const open = ref<string | null>(null)

async function run(id: string) {
  running.value = id
  error.value = null
  try {
    results.value[id] = await call<BacktestResult>('POST', '/backtest', { bot: id })
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    running.value = null
  }
}
async function runAll() {
  for (const b of BOTS.value) if (b.enabled) await run(b.id)
}
const pct = (v: number) => `${Math.round(v * 100)}%`
const pf = (v: number | null) => (v == null ? '∞' : v.toFixed(2))
const tone = (v: number) => (v > 0 ? 'gain' : v < 0 ? 'loss' : '')
/** A short verdict a reader can trust at a glance, with the sample size in it. */
function verdict(st: BtStats): { text: string; cls: string } {
  if (st.trades < 10) return { text: `Too few trades (${st.trades}) to judge`, cls: '' }
  if (st.expectancy > 0 && (st.profitFactor ?? 9) >= 1.3) return { text: 'Promising: worth paper trading', cls: 'pill--gain' }
  if (st.expectancy > 0) return { text: 'Thin edge: barely covers costs', cls: 'pill--warn' }
  return { text: 'Lost money in this period', cls: 'pill--loss' }
}
const days = (from: number | null, to: number | null) => (from && to ? `${new Date(from).toLocaleDateString()} – ${new Date(to).toLocaleDateString()}` : '')
</script>

<template>
  <div class="stack">
    <p class="small muted">
      Signals at a bar’s close, entry at the next bar’s open, the stop checked before the target inside a bar, and costs on
      both sides (0.05% slippage, IBKR fixed commission $0.005 a share, $1 minimum). Sized by your limits:
      {{ usd(s.settings.limits.riskPerTrade, 0) }} risk and {{ usd(s.settings.limits.maxPosition, 0) }} at most per trade.
      Past results, on a short and unusual stretch (a steep decline), don’t promise future ones.
    </p>
    <div><button class="btn btn--primary" :disabled="!!running" @click="runAll">{{ running ? 'Running…' : 'Backtest every bot that’s on' }}</button></div>
    <p v-if="error" class="note note--bad">{{ error }}</p>
    <article v-for="b in BOTS" :key="b.id" class="card stack">
      <div class="head">
        <h2>{{ b.name }} <span class="muted small">· {{ b.sub }}{{ b.enabled ? '' : ' · off' }}</span></h2>
        <button class="btn btn--sm" :disabled="!!running" @click="run(b.id)">{{ running === b.id ? 'Running…' : results[b.id] ? 'Run again' : 'Run' }}</button>
      </div>
      <template v-if="results[b.id]">
        <p class="small">
          <span class="pill" :class="verdict(results[b.id].overall).cls">{{ verdict(results[b.id].overall).text }}</span>
          All symbols: {{ results[b.id].overall.trades }} trades, {{ pct(results[b.id].overall.winRate) }} won,
          <span :class="tone(results[b.id].overall.total)">{{ signed(results[b.id].overall.total) }}</span> total,
          <span :class="tone(results[b.id].overall.expectancy)">{{ signed(results[b.id].overall.expectancy) }}</span> a trade,
          worst run of losses {{ usd(-results[b.id].overall.maxDrawdown, 0) }}.
        </p>
        <div class="scroll">
          <table class="num">
            <thead>
              <tr><th>Symbol</th><th>Trades</th><th>Won</th><th>Avg R</th><th>Per trade</th><th>Total</th><th>Profit factor</th><th>Max drawdown</th><th>Avg hold</th><th>Data</th></tr>
            </thead>
            <tbody>
              <template v-for="r in results[b.id].rows" :key="r.symbol">
                <tr class="clickable" @click="open = open === b.id + r.symbol ? null : b.id + r.symbol">
                  <td><strong>{{ r.symbol }}</strong></td>
                  <template v-if="r.error"><td colspan="9" class="loss">{{ r.error }}</td></template>
                  <template v-else>
                    <td>{{ r.stats.trades }}</td>
                    <td>{{ r.stats.trades ? pct(r.stats.winRate) : '–' }}</td>
                    <td :class="tone(r.stats.avgR)">{{ r.stats.trades ? r.stats.avgR.toFixed(2) : '–' }}</td>
                    <td :class="tone(r.stats.expectancy)">{{ r.stats.trades ? signed(r.stats.expectancy) : '–' }}</td>
                    <td :class="tone(r.stats.total)">{{ signed(r.stats.total) }}</td>
                    <td>{{ r.stats.trades ? pf(r.stats.profitFactor) : '–' }}</td>
                    <td>{{ usd(r.stats.maxDrawdown, 0) }}</td>
                    <td>{{ r.stats.trades ? `${r.stats.avgHoldBars.toFixed(1)} ${b.timeframe === '5m' ? 'bars' : 'days'}` : '–' }}</td>
                    <td class="muted">{{ days(r.stats.from, r.stats.to) }}</td>
                  </template>
                </tr>
                <tr v-if="open === b.id + r.symbol && r.trades.length">
                  <td colspan="10">
                    <table class="num inner">
                      <thead><tr><th>Entry</th><th>Exit</th><th>Shares</th><th>Buy</th><th>Sell</th><th>P&amp;L</th><th>R</th><th>Why out</th></tr></thead>
                      <tbody>
                        <tr v-for="t in [...r.trades].reverse()" :key="t.entryT" :title="t.why.join(' · ')">
                          <td>{{ time(t.entryT) }}</td><td>{{ time(t.exitT) }}</td><td>{{ t.shares }}</td><td>{{ usd(t.entry) }}</td><td>{{ usd(t.exit) }}</td>
                          <td :class="tone(t.pnl)">{{ signed(t.pnl) }}</td><td :class="tone(t.r)">{{ t.r.toFixed(2) }}</td><td>{{ t.reason }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        <p class="small muted">Tap a symbol to see its trades (the last 40). Data source per symbol in the last column’s tooltip; bars come from {{ results[b.id].rows[0]?.source }}.</p>
      </template>
    </article>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.head h2 {
  font-size: 16px;
}
.clickable {
  cursor: pointer;
}
.inner {
  background: var(--sunken);
}
</style>
