<script setup lang="ts">
// One cap or loss rule as a bar: how much is used of it, red once reached, and when it lifts.
import { computed } from 'vue'
import { usd } from '../api'

const props = defineProps<{ label?: string; used: number; cap: number; period: string; lifts: number | null; notes?: string[] }>()
const reached = computed(() => props.used >= props.cap)
const pct = computed(() => Math.min(100, props.cap > 0 ? (Math.max(0, props.used) / props.cap) * 100 : 0))
const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })
</script>

<template>
  <div class="capbar">
    <div class="line small">
      <span><strong v-if="label">{{ label }}: </strong><span class="num" :class="{ loss: reached }">{{ usd(used, 0) }} of {{ usd(cap, 0) }} {{ period }}</span></span>
      <span v-if="reached && lifts" class="muted">lifts {{ day(lifts) }}</span>
    </div>
    <div class="meter" role="img" :aria-label="`${Math.round(pct)}% used${reached ? ', reached' : ''}`"><span :class="{ full: reached }" :style="{ width: `${pct}%` }" /></div>
    <p v-for="n in notes ?? []" :key="n" class="small muted">{{ n }}</p>
  </div>
</template>

<style scoped>
.capbar {
  display: grid;
  gap: 4px;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.meter {
  height: 6px;
  border-radius: 999px;
  background: var(--sunken);
  overflow: hidden;
}
.meter span {
  display: block;
  height: 100%;
  background: var(--primary);
}
.meter span.full {
  background: var(--down);
}
</style>
