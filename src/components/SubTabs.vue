<script setup lang="ts">
import { nextTick, ref } from 'vue'

/** A page's sub-tabs: an ARIA tablist; arrows, Home and End move along it. Panels are `panel-<id>`, labelled by `tab-<id>`. */
const props = defineProps<{ tabs: { id: string; label: string; count?: number }[]; modelValue: string; label: string }>()
const emit = defineEmits<{ 'update:modelValue': [id: string] }>()
const strip = ref<HTMLElement | null>(null)

async function move(e: KeyboardEvent) {
  const i = props.tabs.findIndex((t) => t.id === props.modelValue)
  const n = props.tabs.length
  const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1
  if (to < 0) return
  e.preventDefault()
  emit('update:modelValue', props.tabs[to].id)
  await nextTick()
  strip.value?.querySelector<HTMLElement>(`#tab-${props.tabs[to].id}`)?.focus()
}
</script>

<template>
  <div ref="strip" class="subtabs" role="tablist" :aria-label="label" @keydown="move">
    <button
      v-for="t in tabs"
      :id="`tab-${t.id}`"
      :key="t.id"
      class="subtab"
      :class="{ 'subtab--on': t.id === modelValue }"
      role="tab"
      type="button"
      :aria-selected="t.id === modelValue"
      :aria-controls="`panel-${t.id}`"
      :tabindex="t.id === modelValue ? 0 : -1"
      @click="emit('update:modelValue', t.id)"
    >
      {{ t.label }}<span v-if="t.count != null" class="subtab__count num">{{ t.count }}</span>
    </button>
  </div>
</template>

<style scoped>
.subtabs {
  display: flex;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;
  border-bottom: 1px solid var(--line);
}
.subtab {
  min-height: var(--tap);
  padding: 0 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: none;
  color: var(--text-2);
  cursor: pointer;
  white-space: nowrap;
}
.subtab:hover {
  color: var(--text-1);
}
.subtab--on {
  color: var(--text-1);
  font-weight: 600;
  border-bottom-color: var(--accent);
}
.subtab__count {
  margin-left: 6px;
  color: var(--text-2);
  font-weight: 400;
}
</style>
