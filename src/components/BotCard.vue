<script setup lang="ts">
// One bot's results on the Dashboard: total P&L, its trend over the week, and the facts behind it.
import { computed } from 'vue'
import { signed, type CapUse } from '../api'
import type { BotPnl } from '../core/pnl'
import CapBar from './CapBar.vue'
import Sparkline from './Sparkline.vue'

const props = defineProps<{ id: string; name: string; color: string; pnl: BotPnl; spark: number[]; on: boolean | null; strategy: string; caps?: CapUse[] }>()
/** The bot's caps, the reached ones first. */
const capList = computed(() => [...(props.caps ?? [])].sort((a, b) => Number(b.used >= b.cap) - Number(a.used >= a.cap)))
const sign = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
const winRate = computed(() => (props.pnl.closed ? `${Math.round((props.pnl.wins / props.pnl.closed) * 100)}%` : '–'))
const trades = computed(() => props.pnl.closed + props.pnl.openTrades)
const trend = computed(() => {
  const v = props.spark
  return v.length < 2 ? '' : `${props.name} over the last week: from ${signed(v[0])} to ${signed(v[v.length - 1])}`
})
</script>

<template>
  <article class="card botcard">
    <header class="head">
      <span class="swatch big" :style="{ background: color }"></span>
      <div class="title">
        <h3>{{ name }}</h3>
        <div class="muted small">
          <span v-if="on !== null" class="status" :class="{ 'status--on': on }"><i></i>{{ on ? 'On' : 'Off' }}</span>
          <span v-else>Deleted</span>
          <span v-if="strategy"> · {{ strategy }}</span>
        </div>
      </div>
      <div class="total">
        <div class="num big" :class="sign(pnl.total)">{{ signed(pnl.total) }}</div>
        <Sparkline :values="spark" :label="trend" />
      </div>
    </header>
    <dl class="facts num">
      <div><dt>Booked</dt><dd :class="sign(pnl.booked)">{{ signed(pnl.booked) }}</dd></div>
      <div><dt>Open</dt><dd :class="sign(pnl.open)">{{ pnl.unpriced ? 'Waiting for TWS' : signed(pnl.open) }}</dd></div>
      <div><dt>Win rate</dt><dd>{{ winRate }}</dd></div>
      <div><dt>Trades</dt><dd>{{ trades }}<span v-if="pnl.openTrades" class="muted small"> ({{ pnl.openTrades }} open)</span></dd></div>
    </dl>
    <div v-if="capList.length" class="caps">
      <CapBar v-for="c in capList" :key="c.label" :used="c.used" :cap="c.cap" :period="c.label" :lifts="c.lifts" />
    </div>
    <p v-if="pnl.unknown" class="note small">{{ pnl.unknown }} trade{{ pnl.unknown === 1 ? '' : 's' }} without complete fills {{ pnl.unknown === 1 ? "isn't" : "aren't" }} counted.</p>
  </article>
</template>

<style scoped>
.botcard {
  display: grid;
  gap: 12px;
  align-content: start;
}
.caps {
  display: grid;
  gap: 8px;
}
.head {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
.title {
  flex: 1;
  min-width: 0;
}
.title h3 {
  overflow-wrap: anywhere;
}
.total {
  text-align: right;
  display: grid;
  justify-items: end;
  gap: 2px;
}
.big {
  font-size: 1.25rem;
  font-weight: 650;
}
.status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.status i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-3);
}
.status--on i {
  background: var(--up);
}
</style>
