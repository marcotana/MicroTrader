<script setup lang="ts">
// Profit and loss over time, one line per bot plus "All bots". One y-axis in dollars, zero line emphasised.
// Ported from CryptoTrade's LineChart, with keyboard access: Left and Right step through the points, Escape clears.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { signed } from '../api'
import { linePath, niceTicks, type Series } from '../core/chart'

const props = defineProps<{ series: Series[]; from: number; to: number }>()

const el = ref<HTMLElement | null>(null)
const width = ref(600)
const H = 260
const M = { top: 12, right: 14, bottom: 26, left: 58 }
let ro: ResizeObserver | undefined
onMounted(() => {
  ro = new ResizeObserver(([e]) => (width.value = Math.max(260, e.contentRect.width)))
  if (el.value) ro.observe(el.value)
})
onBeforeUnmount(() => ro?.disconnect())

const hasData = computed(() => props.series.some((s) => s.points.length > 1))
const span = computed(() => Math.max(1, props.to - props.from))

const scale = computed(() => {
  let min = 0
  let max = 0
  for (const s of props.series) for (const p of s.points) if (p[0] >= props.from) [min, max] = [Math.min(min, p[1]), Math.max(max, p[1])]
  if (max - min < 1) [min, max] = [min - 0.5, max + 0.5]
  const pad = (max - min) * 0.08
  ;[min, max] = [min - pad, max + pad]
  const innerW = width.value - M.left - M.right
  const innerH = H - M.top - M.bottom
  const x = (t: number) => M.left + ((Math.max(t, props.from) - props.from) / span.value) * innerW
  const y = (v: number) => M.top + (1 - (v - min) / (max - min)) * innerH
  return { x, y, innerW, ticks: niceTicks(min, max, 4) }
})

const xTicks = computed(() => {
  const count = Math.max(2, Math.min(6, Math.floor(scale.value.innerW / 110)))
  // Times within a day, day and hour across a weekend or a few days, dates beyond that.
  const days = span.value / 864e5
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = props.from + (span.value * i) / count
    const d = new Date(t)
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' })
    return {
      t,
      label: days > 4 ? date : days > 0.8 ? `${date} ${d.toLocaleTimeString([], { hour: 'numeric' })}` : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      anchor: i === 0 ? 'start' : i === count ? 'end' : 'middle',
    }
  })
})

// A point before the range (kept so a line starts at the left edge) is drawn at the edge.
const paths = computed(() => props.series.filter((s) => s.points.length).map((s) => ({ ...s, d: linePath(s.points, scale.value.x, scale.value.y) })))

// ---- hover and keyboard: a crosshair with every line's value at that moment
const hoverT = ref<number | null>(null)
const times = computed(() => [...new Set(props.series.flatMap((s) => s.points.map((p) => p[0])))].filter((t) => t >= props.from).sort((a, b) => a - b))
function onMove(e: MouseEvent) {
  const px = e.clientX - el.value!.getBoundingClientRect().left
  hoverT.value = px < M.left || px > width.value - M.right ? null : props.from + ((px - M.left) / scale.value.innerW) * span.value
}
function onKey(e: KeyboardEvent) {
  const ts = times.value
  if (!ts.length) return
  if (e.key === 'Escape') hoverT.value = null
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    const k = hoverT.value == null ? ts.length - 1 : nearest(ts, hoverT.value) + (e.key === 'ArrowLeft' ? -1 : 1)
    hoverT.value = ts[Math.max(0, Math.min(ts.length - 1, k))]
  }
}
const nearest = (ts: number[], t: number) => ts.reduce((best, v, i) => (Math.abs(v - t) < Math.abs(ts[best] - t) ? i : best), 0)
const valueAt = (points: [number, number][], t: number) => points.reduce<[number, number] | null>((best, p) => (best === null || Math.abs(p[0] - t) < Math.abs(best[0] - t) ? p : best), null)
const hover = computed(() => {
  if (hoverT.value === null || !hasData.value) return null
  const rows = props.series.map((s) => ({ s, p: valueAt(s.points, hoverT.value!) })).filter((r): r is { s: Series; p: [number, number] } => !!r.p)
  if (!rows.length) return null
  const t = (rows.find((r) => r.s.total) ?? rows[0]).p[0]
  const x = scale.value.x(t)
  return { x, rows, left: x > width.value / 2, label: new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }
})
const label = computed(() => {
  const all = props.series.find((s) => s.total)
  const last = all?.points.at(-1)
  return `Profit and loss over time for each bot.${last ? ` All bots now ${signed(last[1])}.` : ''} Use the left and right arrow keys to read values.`
})
</script>

<template>
  <div ref="el" class="chart" tabindex="0" :aria-label="label" @mousemove="onMove" @mouseleave="hoverT = null" @keydown="onKey" @blur="hoverT = null">
    <svg :width="width" :height="H" aria-hidden="true">
      <g v-for="v in scale.ticks" :key="v">
        <line :x1="M.left" :x2="width - M.right" :y1="scale.y(v)" :y2="scale.y(v)" :class="v === 0 ? 'zero' : 'grid'" />
        <text :x="M.left - 8" :y="scale.y(v) + 4" text-anchor="end" class="tick">{{ signed(v).replace('.00', '') }}</text>
      </g>
      <text v-for="t in xTicks" :key="t.t" :x="scale.x(t.t)" :y="H - 6" :text-anchor="t.anchor" class="tick">{{ t.label }}</text>
      <path v-for="p in paths" :key="p.id" :d="p.d" fill="none" :stroke="p.color" :stroke-width="p.total ? 2.5 : 2" stroke-linejoin="round" stroke-linecap="round" />
      <template v-if="hover">
        <line :x1="hover.x" :x2="hover.x" :y1="M.top" :y2="H - M.bottom" class="cross" />
        <circle v-for="r in hover.rows" :key="r.s.id" :cx="scale.x(r.p[0])" :cy="scale.y(r.p[1])" r="4.5" :fill="r.s.color" class="dot" />
      </template>
    </svg>
    <p v-if="!hasData" class="chart-empty">The chart starts after the first 5-minute point while the market is open.</p>
    <div v-if="hover" class="tip" role="status" :style="hover.left ? { right: `${width - hover.x + 12}px` } : { left: `${hover.x + 12}px` }">
      <div class="tip-title">{{ hover.label }}</div>
      <div v-for="r in hover.rows" :key="r.s.id" class="tip-row">
        <span class="swatch" :style="{ background: r.s.color }"></span>
        <span class="tip-name">{{ r.s.name }}</span>
        <span class="num">{{ signed(r.p[1]) }}</span>
      </div>
    </div>
  </div>
  <ul v-if="series.length" class="legend">
    <li v-for="s in series" :key="s.id">
      <span class="swatch line" :style="{ background: s.color }"></span>
      <span>{{ s.name }}</span>
      <span v-if="s.points.length" class="num">{{ signed(s.points[s.points.length - 1][1]) }}</span>
    </li>
  </ul>
</template>
