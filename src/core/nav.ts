/** The pages and their sub-tabs, first one the default. The location hash is `#page/sub`, so reload and Back keep them. */
export const PAGES = {
  dash: [],
  proposals: [],
  auto: ['overview', 'bots', 'lists', 'limits', 'backtest'],
  bots: ['intraday', 'swing', 'new'],
  groups: ['mine', 'daily', 'top', 'index'],
  backtest: [],
  news: ['outlook', 'headlines', 'skipped'],
  advisor: [],
  trades: ['trades', 'log'],
  portfolio: ['positions', 'orders'],
  settings: ['limits', 'rules', 'news', 'scanning', 'connection', 'advisor'],
} as const satisfies Record<string, readonly string[]>
export type PageId = keyof typeof PAGES

const isPage = (p: string): p is PageId => Object.hasOwn(PAGES, p)

/** The page and sub-tab a hash names; anything unknown falls back to the Dashboard or the page's first sub-tab. */
export function parseHash(hash: string): { page: PageId; sub: string | null } {
  const [p = '', s = ''] = hash.replace(/^#/, '').split('/')
  if (!isPage(p)) return { page: 'dash', sub: null }
  const subs: readonly string[] = PAGES[p]
  return { page: p, sub: subs.length ? (subs.includes(s) ? s : subs[0]) : null }
}

export const toHash = (page: PageId, sub: string | null) => `#${page}${sub ? `/${sub}` : ''}`
