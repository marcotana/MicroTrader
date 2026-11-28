<script setup lang="ts">
// A bot's P&L trend as a small line; green when it ended at or above where it started, red when below.
import { computed } from 'vue'

const props = defineProps<{ values: number[]; label: string }>()
const W = 96
const H = 24

const g = computed(() => {
  const v = props.values
  if (v.length < 2) return null
  const min = Math.min(...v)
  const max = Math.max(...v)
  const span = max - min || 1
  const x = (i: number) => 2 + (i / (v.length - 1)) * (W - 6)
  const y = (p: number) => 3 + (1 - (p - min) / span) * (H - 6)
  return {
    d: v.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(''),
    cx: x(v.length - 1),
    cy: y(v[v.length - 1]),
    color: v[v.length - 1] >= v[0] ? 'var(--up)' : 'var(--down)',
  }
})
</script>

<template>
  <svg v-if="g" class="spark" :width="W" :height="H" role="img" :aria-label="label">
    <title>{{ label }}</title>
    <path :d="g.d" fill="none" :stroke="g.color" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
    <circle :cx="g.cx" :cy="g.cy" r="2.5" :fill="g.color" />
  </svg>
</template>
