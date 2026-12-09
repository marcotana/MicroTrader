<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { app } from '../api'
import type { PageId } from '../core/nav'
import { finishedTasks, showsTask, type BgTask } from '../core/tasks'

/**
 * The header's view of the server's background work: one pill for each task running now, and one for each that
 * finished since you last looked at its page. A pill opens the page where the result is.
 */
const props = defineProps<{ page: PageId; sub: string | null }>()
const emit = defineEmits<{ go: [page: PageId, sub: string | null] }>()

const running = computed(() => app.state?.tasks ?? [])
/** Finished and not looked at yet. `failed` is known for auto-bot tests, which record their last failure. */
const done = ref<(BgTask & { failed: boolean })[]>([])
/** The auto-bot test failure on record when a test was first seen running, to tell a new one apart. */
let testErrorAt: number | null = null

watch(running, (now, before = []) => {
  const st = app.state
  if (now.some((t) => t.id === 'autoTest') && !before.some((t) => t.id === 'autoTest')) testErrorAt = st?.autoTestError?.at ?? null
  // A task that started again is no longer finished.
  done.value = done.value.filter((d) => !now.some((t) => t.id === d.id))
  for (const t of finishedTasks(before, now)) {
    if (showsTask(t, props.page, props.sub)) continue
    const failed = t.id === 'autoTest' && st?.autoTestError != null && st.autoTestError.at !== testErrorAt
    done.value.push({ ...t, failed })
  }
})
watch(
  () => [props.page, props.sub] as const,
  ([page, sub]) => (done.value = done.value.filter((d) => !showsTask(d, page, sub))),
)

// The browser tab's title carries it too, for when Microtrader is in a background tab.
const base = document.title
watch(
  [running, done],
  () => {
    const waiting = running.value.filter((t) => t.notify)
    document.title = done.value.length ? `✓ ${done.value[0].label} ${done.value[0].failed ? 'failed' : 'finished'} · ${base}` : waiting.length ? `… ${waiting[0].label} · ${base}` : base
  },
  { deep: true },
)
onUnmounted(() => (document.title = base))
</script>

<template>
  <span class="tasks" role="status" aria-label="Background tasks">
    <button v-for="t in done" :key="`done-${t.id}`" class="pill task" :class="t.failed ? 'pill--warn' : 'pill--gain'" :title="`Open ${t.label}`" @click="emit('go', t.page, t.sub)">
      <span aria-hidden="true">{{ t.failed ? '!' : '✓' }}</span>{{ t.label }} {{ t.failed ? 'failed' : 'finished' }}
    </button>
    <button v-for="t in running" :key="t.id" class="pill task" :title="`Running now. Open ${t.label}`" @click="emit('go', t.page, t.sub)">
      <i class="dot" aria-hidden="true"></i>{{ t.label }}<span v-if="t.detail" class="task__detail">{{ t.detail }}</span>
    </button>
  </span>
</template>

<style scoped>
.tasks {
  display: contents;
}
.task {
  cursor: pointer;
  font-family: inherit;
  max-width: 100%;
}
.task:hover {
  border-color: var(--text-2);
}
.task__detail {
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 28ch;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: task-pulse 1.2s ease-in-out infinite;
}
@keyframes task-pulse {
  50% {
    opacity: 0.25;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dot {
    animation: none;
  }
}
</style>
