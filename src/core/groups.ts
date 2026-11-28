/**
 * Groups of stocks the bots scan: index lists (S&P 500 and its sectors, MidCap 400, SmallCap 600), the owner's own
 * lists, and daily lists the TWS market scanner builds after the open. Shared by the server and the page.
 */

export type GroupKind = 'index' | 'custom' | 'daily'
export type ScanCode = 'TOP_OPEN_PERC_GAIN' | 'TOP_PERC_GAIN' | 'HOT_BY_VOLUME'

/** The TWS market-scanner query behind a daily group. */
export interface DailyScan {
  scanCode: ScanCode
  abovePrice: number
  belowPrice: number
  aboveVolume: number
  /** How many of the scanner's rows the group keeps; also what it counts toward the intraday budget */
  rows: number
}

export interface Group {
  id: string
  name: string
  kind: GroupKind
  symbols: string[]
  refreshedAt: number | null
  /** Why the list is what it is when something went wrong (a failed refresh, TWS not connected) */
  note: string | null
  scan: DailyScan | null
}

/** What one bot watches. */
export interface Universe {
  groups: string[]
  extra: string[]
  exclude: string[]
}

/** TWS allows about 60 historical-data requests per 10 minutes, and intraday bots scan every 5 minutes. */
export const INTRADAY_BUDGET = 30
/** Swing bots read fresh bars for at most this many symbols from 3:30 pm ET. */
export const SWING_CAP = 40
/** The market gauge; never scanned unless a bot lists it itself. */
export const MARKET_SYMBOL = 'QQQ'

const SYMBOL = /^[A-Z][A-Z.]{0,5}$/

/** Uppercase, valid, de-duplicated symbols in their original order. */
export function cleanSymbols(raw: unknown, max = 600): string[] {
  if (!Array.isArray(raw)) return []
  const out = new Set<string>()
  for (const v of raw) {
    if (typeof v !== 'string') continue
    const s = v.trim().toUpperCase()
    if (SYMBOL.test(s)) out.add(s)
    if (out.size >= max) break
  }
  return [...out]
}

/** The symbols a bot scans, sorted. An unknown group adds nothing; exclude always wins. */
export function resolveUniverse(u: Universe, groups: ReadonlyMap<string, Group>): string[] {
  const out = new Set<string>()
  for (const id of u.groups) for (const s of groups.get(id)?.symbols ?? []) if (s !== MARKET_SYMBOL) out.add(s)
  for (const s of u.extra) out.add(s)
  for (const s of u.exclude) out.delete(s)
  return [...out].sort()
}

/**
 * Symbols the intraday bots would scan together. A daily group counts at its row cap, because its members change
 * every morning and the budget must hold whatever the scanner returns.
 */
export function intradayLoad(universes: Universe[], groups: ReadonlyMap<string, Group>): number {
  const fixed = new Set<string>()
  const daily = new Set<string>()
  for (const u of universes) {
    const steady = { ...u, groups: u.groups.filter((id) => groups.get(id)?.kind !== 'daily') }
    for (const s of resolveUniverse(steady, groups)) fixed.add(s)
    for (const id of u.groups) if (groups.get(id)?.kind === 'daily') daily.add(id)
  }
  let n = fixed.size
  for (const id of daily) n += groups.get(id)?.scan?.rows ?? 0
  return n
}

/** Why the intraday bots' selection can't be saved, or null when it fits. */
export function checkBudget(universes: Universe[], groups: ReadonlyMap<string, Group>): string | null {
  const n = intradayLoad(universes, groups)
  return n > INTRADAY_BUDGET ? `Intraday bots would scan ${n} symbols; the limit is ${INTRADAY_BUDGET}. Remove a group or lower a daily list's size.` : null
}

export interface IndexSource {
  id: string
  name: string
  /** Wikipedia page title, URL-encoded */
  page: string
  /** Fewer rows than this means the page changed or the download broke: keep the old list */
  min: number
}
export const INDEX_SOURCES: IndexSource[] = [
  { id: 'sp500', name: 'S&P 500', page: 'List_of_S%26P_500_companies', min: 480 },
  { id: 'sp400', name: 'S&P MidCap 400', page: 'List_of_S%26P_400_companies', min: 380 },
  { id: 'sp600', name: 'S&P SmallCap 600', page: 'List_of_S%26P_600_companies', min: 570 },
]

/** The 11 GICS sectors, spelled as Wikipedia's S&P 500 table spells them. */
export const SECTORS = [
  'Communication Services',
  'Consumer Discretionary',
  'Consumer Staples',
  'Energy',
  'Financials',
  'Health Care',
  'Industrials',
  'Information Technology',
  'Materials',
  'Real Estate',
  'Utilities',
]
export const sectorGroupId = (sector: string) => 'sp500-' + sector.toLowerCase().replace(/[^a-z]+/g, '-')

/**
 * Members of an index from the raw wikitext of its Wikipedia list. Each row is `|| {{NyseSymbol|MMM}}`, then
 * `|| [[3M]]`, then `|| Industrials` (the GICS sector).
 */
export function parseIndexWikitext(text: string): { symbol: string; sector: string }[] {
  const lines = text.split(/\r?\n/)
  const out: { symbol: string; sector: string }[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /\{\{(?:Nyse|Nasdaq)Symbol\|([A-Za-z.]+)\}\}/.exec(lines[i])
    if (!m) continue
    const sector = (lines[i + 2] ?? '').replace(/^\s*\|\|?/, '').trim()
    if (SECTORS.includes(sector)) out.push({ symbol: m[1].toUpperCase(), sector })
  }
  return out
}

const daily = (id: string, name: string, scanCode: ScanCode): Group => ({
  id,
  name,
  kind: 'daily',
  symbols: [],
  refreshedAt: null,
  note: 'Built from the TWS scanner after the open',
  scan: { scanCode, abovePrice: 2, belowPrice: 200, aboveVolume: 500_000, rows: 15 },
})
export const DAILY_SEEDS: Group[] = [
  daily('d-gappers', 'Opening gappers', 'TOP_OPEN_PERC_GAIN'),
  daily('d-gainers', 'Top % gainers', 'TOP_PERC_GAIN'),
  daily('d-volume', 'Hot by volume', 'HOT_BY_VOLUME'),
]
