<script setup lang="ts">
// Settings → AI advisor: which provider and model, and each provider's key. Keys are saved on this PC and never come
// back to the page: it only learns whether one is set.
import { onMounted, ref, watch } from 'vue'
import { call, type AdvisorStatus, type Provider } from '../api'
import { PROVIDERS, PROVIDER_INFO } from '../core/aiProviders'

const st = ref<AdvisorStatus | null>(null)
const err = ref<string | null>(null)
const msg = ref<string | null>(null)
const draft = ref(Object.fromEntries(PROVIDERS.map((p) => [p, ''])) as Record<Provider, string>)
const models = ref<{ id: string; name: string; note: string }[]>([])
const live = ref(false)
const busy = ref(false)

const NAMES = (p: Provider) => PROVIDER_INFO[p].name
const KEY_NAME = (p: Provider) => PROVIDER_INFO[p].keyName

async function loadModels(p: Provider) {
  try {
    const r = await call<{ live: boolean; models: { id: string; name: string; note: string }[] }>('GET', `/advisor/models?provider=${p}`)
    models.value = r.models
    live.value = r.live
  } catch {
    models.value = []
  }
}
onMounted(async () => {
  try {
    st.value = await call<AdvisorStatus>('GET', '/advisor')
    await loadModels(st.value.provider)
  } catch (e) {
    err.value = (e as Error).message
  }
})
watch(
  () => st.value?.provider,
  (p, was) => {
    if (p && was && p !== was) void loadModels(p)
  },
)

async function run(f: () => Promise<AdvisorStatus>, ok: string) {
  busy.value = true
  err.value = msg.value = null
  try {
    st.value = await f()
    msg.value = ok
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
const setProvider = (provider: Provider) => run(() => call('PUT', '/advisor/prefs', { provider }), `Using ${NAMES(provider)}.`)
const setModel = (model: string) => run(() => call('PUT', '/advisor/prefs', { provider: st.value!.provider, model }), 'Model saved.')
async function saveKey(p: Provider) {
  await run(() => call('PUT', '/advisor/keys', { provider: p, key: draft.value[p].trim() }), `${KEY_NAME(p)} saved.`)
  if (!err.value) {
    draft.value[p] = ''
    if (st.value?.provider === p) void loadModels(p)
  }
}
const removeKey = (p: Provider) => run(() => call('PUT', '/advisor/keys', { provider: p, key: '' }), `${KEY_NAME(p)} removed.`)
</script>

<template>
  <section class="card stack" aria-labelledby="ai-h">
    <h2 id="ai-h">AI advisor</h2>
    <p class="small muted">Your own key, saved on this PC only and sent only to the provider you pick. The page never sees it again after you save it.</p>
    <p v-if="!st && !err" class="small muted">Loading…</p>
    <template v-if="st">
      <label class="field">
        <span class="small"><strong>AI service</strong> <span class="muted">(the one the Advisor asks)</span></span>
        <select :value="st.provider" :disabled="busy" @change="setProvider(($event.target as HTMLSelectElement).value as Provider)">
          <option v-for="p in PROVIDERS" :key="p" :value="p">{{ NAMES(p) }}{{ st.keys[p] ? ' · key saved' : '' }}</option>
        </select>
      </label>
      <div v-for="p in PROVIDERS" v-show="st.provider === p" :key="p" class="stack">
        <div class="key">
          <label class="field">
            <span class="small"><strong>{{ KEY_NAME(p) }}</strong> <span :class="st.keys[p] ? 'gain' : 'muted'">{{ st.keys[p] ? '· saved' : '· not set' }}</span></span>
            <input v-model="draft[p]" type="password" autocomplete="off" spellcheck="false" :placeholder="st.keys[p] ? 'Paste a new one to replace it' : 'Paste it here'" />
          </label>
          <button class="btn btn--sm btn--primary" :disabled="busy || !draft[p].trim()" @click="saveKey(p)">Save key</button>
          <button v-if="st.keys[p]" class="btn btn--sm" :disabled="busy" @click="removeKey(p)">Remove</button>
        </div>
        <p class="small muted">{{ PROVIDER_INFO[p].keyHelp }} <a :href="PROVIDER_INFO[p].keyUrl" target="_blank" rel="noopener noreferrer">Open the page</a></p>
        <label class="field">
          <span class="small"><strong>Model</strong> <span class="muted">{{ live ? '(from your account)' : '(built-in list; save a key to see your account’s)' }}</span></span>
          <select :value="st.model[p]" :disabled="busy" @change="setModel(($event.target as HTMLSelectElement).value)">
            <option v-if="!models.some((m) => m.id === st!.model[p])" :value="st.model[p]">{{ st.model[p] }}</option>
            <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }}{{ m.note ? ` (${m.note})` : '' }}</option>
          </select>
        </label>
      </div>
    </template>
    <p v-if="msg" class="small gain" role="status">{{ msg }}</p>
    <p v-if="err" class="note note--bad small" role="alert">{{ err }}</p>
  </section>
</template>

<style scoped>
.key {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
}
.key .field {
  flex: 1 1 260px;
}
.field {
  display: grid;
  gap: 4px;
}
.field select {
  max-width: 480px;
}
a {
  color: var(--text-1);
}
</style>
