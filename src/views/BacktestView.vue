<script lang="ts">
import { computed, ref } from 'vue'
import { app, call, signed, time, usd, type BacktestResult } from '../api'

// Kept outside the page so a run goes on, and its results stay, while you look at another tab.
const results = ref<Record<string, BacktestResult>>({})
const running = ref<string | null>(null)
const error = ref<string | null>(null)
</script>

<script setup lang="ts">
import { PROFILE_LABEL, strategyById } from '../core/strategies'
import { INTRADAY_PERIODS, PERIOD_LABEL, SWING_PERIODS, type BtPeriod, type BtStats } from '../core/backtest'

/**
 * Each bot replayed on each symbol's past bars over a period you pick, with its saved settings and the account
 * limits: up to 60 days of 5-minute bars for intraday bots, up to 5 years of daily bars for swing bots. A summary of
 * every bot run so far sits on top.
 */
const s = computed(() => app.state!)
/** Your bots in settings order, with what each runs. */
const BOTS = computed(() =>
  Object.entries(s.value.settings.bots).map(([id, bs]) => ({ id, name: bs.name, enabled: bs.enabled, timeframe: strategyById(bs.strategy)?.timeframe, sub: `${PROFILE_LABEL[bs.profile]} · ${strategyById(bs.strategy)?.name ?? bs.strategy}` })),
)
const open = ref<string | null>(null)
const intradayPeriod = ref<BtPeriod>('10d')
const swingPeriod = ref<BtPeriod>('2y')
const periodFor = (id: string) => (strategyById(s.value.settings.bots[id]?.strategy)?.style === 'intraday' ? intradayPeriod.value : swingPeriod.value)
/** Bots with a result, in settings order, for the summary table. */
const summary = computed(() => BOTS.value.filter((b) => results.value[b.id]).map((b) => ({ ...b, r: results.value[b.id] })))
const short = (r: BacktestResult) => r.gotDays > 0 && r.gotDays < r.askedDays - 4

async function run(id: string) {
  running.value = id
  error.value = null
  try {
    results.value[id] = await call<BacktestResult>('POST', '/backtest', { bot: id, period: periodFor(id) })
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    running.value = null
  }
}
async function runAll() {
  for (const b of BOTS.value) if (b.enabled) await run(b.id)
}
/** Scrolls to a bot's results; a plain #bt- link would change the page's hash, which names the tab. */
const jump = (id: string) => document.getElementById(`bt-${id}`)?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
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
  <div class="split split--narrow-left">
  <div class="stack setup">
    <p class="small muted">
      Signals at a bar’s close, entry at the next bar’s open, the stop checked before the target inside a bar, and costs on
      both sides (0.05% slippage, IBKR fixed commission $0.005 a share, $1 minimum). Sized by your limits:
      {{ usd(s.settings.limits.riskPerTrade, 0) }} risk and {{ usd(s.settings.limits.maxPosition, 0) }} at most per trade.
      Backtests ignore news and the outlook dial, because there are no past headlines to replay. Each run is saved for the AI advisor to read.
      Past results don’t promise future ones; a longer period gives a fairer sample.
    </p>
    <div class="periods">
      <div class="pick">
        <span class="small muted">Intraday bots</span>
        <div class="seg" role="group" aria-label="Intraday backtest period">
          <button v-for="p in INTRADAY_PERIODS" :key="p" :aria-pressed="intradayPeriod === p" @click="intradayPeriod = p">{{ PERIOD_LABEL[p] }}</button>
        </div>
      </div>
      <div class="pick">
        <span class="small muted">Swing bots</span>
        <div class="seg" role="group" aria-label="Swing backtest period">
          <button v-for="p in SWING_PERIODS" :key="p" :aria-pressed="swingPeriod === p" @click="swingPeriod = p">{{ PERIOD_LABEL[p] }}</button>
        </div>
      </div>
    </div>
    <div><button class="btn btn--primary" :disabled="!!running" @click="runAll">{{ running ? 'Running…' : 'Backtest every bot that’s on' }}</button></div>
    <p v-if="error" class="note note--bad" role="alert">{{ error }}</p>
  </div>
  <div class="stack">
    <p v-if="!summary.length && !Object.keys(results).length" class="muted small">No results yet. Pick the periods and run the bots that are on, or run one bot from its card.</p>
    <article v-if="summary.length" class="card stack">
      <h2>Summary</h2>
      <div class="scroll">
        <table class="num">
          <thead><tr><th>Bot</th><th>Period</th><th>Trades</th><th>Won</th><th>Total</th><th>Per trade</th><th>Worst run</th><th>Verdict</th></tr></thead>
          <tbody>
            <tr v-for="x in summary" :key="x.id">
              <td><a class="to" :href="`#bt-${x.id}`" @click.prevent="jump(x.id)">{{ x.name }}</a></td>
              <td>{{ PERIOD_LABEL[x.r.period] }}<span v-if="short(x.r)" class="muted"> (got {{ x.r.gotDays }} days)</span></td>
              <td>{{ x.r.overall.trades }}</td>
              <td>{{ x.r.overall.trades ? pct(x.r.overall.winRate) : '–' }}</td>
              <td :class="tone(x.r.overall.total)">{{ signed(x.r.overall.total) }}</td>
              <td :class="tone(x.r.overall.expectancy)">{{ x.r.overall.trades ? signed(x.r.overall.expectancy) : '–' }}</td>
              <td>{{ usd(-x.r.overall.maxDrawdown, 0) }}</td>
              <td><span class="pill" :class="verdict(x.r.overall).cls">{{ verdict(x.r.overall).text }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>
    <article v-for="b in BOTS" :id="`bt-${b.id}`" :key="b.id" class="card stack">
      <div class="head">
        <h2>{{ b.name }} <span class="muted small">· {{ b.sub }}{{ b.enabled ? '' : ' · off' }}</span></h2>
        <button class="btn btn--sm" :disabled="!!running" @click="run(b.id)">{{ running === b.id ? 'Running…' : results[b.id] ? 'Run again' : 'Run' }}</button>
      </div>
      <template v-if="results[b.id]">
        <p v-if="short(results[b.id])" class="small muted">Asked {{ results[b.id].askedDays }} days, got {{ results[b.id].gotDays }}: that’s all the history the data source had.</p>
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
        <p class="small muted">{{ PERIOD_LABEL[results[b.id].period] }} from {{ new Date(results[b.id].from).toLocaleDateString() }}. <template v-if="results[b.id].rows.length">Tap a symbol to see its trades (the last 40). Bars come from {{ results[b.id].rows[0].source }}.</template><template v-else>This bot watches no stocks yet.</template></p>
      </template>
    </article>
  </div>
  </div>
</template>

<style scoped>
@media (min-width: 1024px) {
  .setup {
    position: sticky;
    top: calc(var(--header-h, 0px) + 16px);
  }
}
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
.to {
  color: inherit;
  text-underline-offset: 3px;
}
.periods {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}
.pick {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.inner {
  background: var(--sunken);
}
</style>
