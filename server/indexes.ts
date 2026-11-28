import { INDEX_SOURCES, SECTORS, parseIndexWikitext, sectorGroupId, type Group, type IndexSource } from '../src/core/groups.ts'

/**
 * Index groups (S&P 500 with its 11 sector groups, MidCap 400, SmallCap 600) from Wikipedia's member lists. Free
 * and public, but a page can change shape: a list that comes back short is refused and the previous one kept.
 */

const day = (t: number) => new Date(t).toISOString().slice(0, 10)

/** The page's raw wikitext. */
async function download(page: string, f: typeof fetch): Promise<string> {
  const res = await f(`https://en.wikipedia.org/w/index.php?title=${page}&action=raw`, {
    headers: { 'User-Agent': 'microtrader-local/0.1' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`Wikipedia answered ${res.status}`)
  return res.text()
}

/** The previous group with a note saying why it wasn't replaced. */
function kept(prev: Group | undefined, id: string, name: string, now: number, reason: string): Group {
  const since = prev?.refreshedAt ? `showing the list from ${day(prev.refreshedAt)}` : 'no list yet'
  return { id, name, kind: 'index', symbols: prev?.symbols ?? [], refreshedAt: prev?.refreshedAt ?? null, scan: null, note: `Refresh failed ${day(now)}: ${reason}; ${since}` }
}

export async function downloadIndexGroups(prev: ReadonlyMap<string, Group>, f: typeof fetch = fetch, now = Date.now(), sources: IndexSource[] = INDEX_SOURCES): Promise<{ groups: Group[]; errors: string[] }> {
  const groups: Group[] = []
  const errors: string[] = []
  for (const src of sources) {
    const sectorNames = src.id === 'sp500' ? SECTORS : []
    let rows: { symbol: string; sector: string }[] | null = null
    let reason = ''
    try {
      rows = parseIndexWikitext(await download(src.page, f))
      if (rows.length < src.min) {
        reason = `the page listed ${rows.length} members, expected at least ${src.min}`
        rows = null
      }
    } catch (e) {
      reason = (e as Error).message
    }
    if (!rows) {
      errors.push(`${src.name}: ${reason}`)
      groups.push(kept(prev.get(src.id), src.id, src.name, now, reason))
      for (const s of sectorNames) groups.push(kept(prev.get(sectorGroupId(s)), sectorGroupId(s), `${src.name} · ${s}`, now, reason))
      continue
    }
    const fresh = (id: string, name: string, symbols: string[]): Group => ({ id, name, kind: 'index', symbols: [...new Set(symbols)].sort(), refreshedAt: now, note: null, scan: null })
    groups.push(fresh(src.id, src.name, rows.map((r) => r.symbol)))
    for (const s of sectorNames) groups.push(fresh(sectorGroupId(s), `${src.name} · ${s}`, rows.filter((r) => r.sector === s).map((r) => r.symbol)))
  }
  return { groups, errors }
}
