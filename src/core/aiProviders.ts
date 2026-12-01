/**
 * The AI services the advisor can ask with the owner's own key: Claude through Anthropic's SDK, the rest through the
 * OpenAI-style chat API each of them offers. Shared by the server (endpoints, errors) and the Settings page (names,
 * where to get a key). Each built-in model list is a starting point only: once a key is saved, the service's own list
 * replaces it.
 */

export const PROVIDERS = ['claude', 'openai', 'gemini', 'xai', 'mistral', 'deepseek', 'groq', 'openrouter', 'github'] as const
export type Provider = (typeof PROVIDERS)[number]
export const isProvider = (v: unknown): v is Provider => (PROVIDERS as readonly unknown[]).includes(v)

export interface ModelOption {
  id: string
  name: string
  note: string
}
export interface ProviderInfo {
  /** The service, as the page and the errors name it */
  name: string
  /** What the key is called there */
  keyName: string
  /** Where to create one, and what to know */
  keyUrl: string
  keyHelp: string
  /** First is the default */
  models: ModelOption[]
}

export const PROVIDER_INFO: Record<Provider, ProviderInfo> = {
  claude: {
    name: 'Claude (Anthropic)',
    keyName: 'Anthropic key',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyHelp: 'Create one at console.anthropic.com → API keys. Usage is billed to that account.',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'strong analysis at a moderate price (default)' },
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', note: 'the most capable; about twice the price of Opus' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'faster; about half the price of Opus' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'fastest and cheapest; the least thorough' },
    ],
  },
  openai: {
    name: 'OpenAI',
    keyName: 'OpenAI API key',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyHelp: 'Create one at platform.openai.com → API keys. Usage is billed to that account (separate from a ChatGPT subscription).',
    models: [
      { id: 'gpt-5', name: 'GPT-5', note: 'default' },
      { id: 'gpt-5-mini', name: 'GPT-5 mini', note: 'faster, cheaper' },
      { id: 'gpt-4.1', name: 'GPT-4.1', note: '' },
    ],
  },
  gemini: {
    name: 'Google Gemini',
    keyName: 'Gemini API key',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHelp: 'Create one in Google AI Studio → Get API key. The free tier has low limits; Google may use free-tier prompts to improve its models.',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', note: 'default' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', note: 'faster, cheaper' },
    ],
  },
  xai: {
    name: 'xAI',
    keyName: 'xAI API key',
    keyUrl: 'https://console.x.ai',
    keyHelp: 'Create one at console.x.ai → API keys. Usage is billed to that account.',
    models: [
      { id: 'grok-4', name: 'Grok 4', note: 'default' },
      { id: 'grok-3-mini', name: 'Grok 3 mini', note: 'faster, cheaper' },
    ],
  },
  mistral: {
    name: 'Mistral',
    keyName: 'Mistral API key',
    keyUrl: 'https://console.mistral.ai/api-keys',
    keyHelp: 'Create one at console.mistral.ai → API keys.',
    models: [
      { id: 'mistral-large-latest', name: 'Mistral Large', note: 'default' },
      { id: 'mistral-medium-latest', name: 'Mistral Medium', note: 'faster, cheaper' },
    ],
  },
  deepseek: {
    name: 'DeepSeek',
    keyName: 'DeepSeek API key',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyHelp: 'Create one at platform.deepseek.com → API keys. Prompts go to servers in China.',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', note: 'default' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', note: 'thinks longer' },
    ],
  },
  groq: {
    name: 'Groq',
    keyName: 'Groq API key',
    keyUrl: 'https://console.groq.com/keys',
    keyHelp: 'Create one at console.groq.com → API keys. Open models, very fast; has a free tier.',
    models: [
      { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', note: 'default' },
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', note: '' },
    ],
  },
  openrouter: {
    name: 'OpenRouter',
    keyName: 'OpenRouter key',
    keyUrl: 'https://openrouter.ai/keys',
    keyHelp: 'Create one at openrouter.ai → Keys. One key reaches many companies’ models, billed through OpenRouter.',
    models: [
      { id: 'openai/gpt-5', name: 'OpenAI GPT-5', note: 'default' },
      { id: 'google/gemini-2.5-pro', name: 'Google Gemini 2.5 Pro', note: '' },
      { id: 'x-ai/grok-4', name: 'xAI Grok 4', note: '' },
    ],
  },
  github: {
    name: 'GitHub Models',
    keyName: 'GitHub token',
    keyUrl: 'https://github.com/settings/personal-access-tokens',
    keyHelp: 'Create a fine-grained token at github.com with the “Models” read permission.',
    models: [
      { id: 'openai/gpt-4.1', name: 'OpenAI GPT-4.1', note: 'default' },
      { id: 'openai/gpt-4.1-mini', name: 'OpenAI GPT-4.1 mini', note: 'faster, cheaper' },
      { id: 'openai/gpt-4o', name: 'OpenAI GPT-4o', note: '' },
    ],
  },
}

/** Each service's default model: the first of its built-in list. */
export const DEFAULT_MODEL = Object.fromEntries(PROVIDERS.map((p) => [p, PROVIDER_INFO[p].models[0].id])) as Record<Provider, string>
