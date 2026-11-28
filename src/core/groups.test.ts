import { describe, expect, it } from 'vitest'
import { checkBudget, cleanSymbols, intradayLoad, parseIndexWikitext, rankByDollarVolume, resolveUniverse, sectorGroupId, type Group, type GroupKind } from './groups'
import type { Bar } from './types'

const g = (id: string, symbols: string[], kind: GroupKind = 'custom', rows = 15): Group => ({
  id,
  name: id,
  kind,
  symbols,
  refreshedAt: null,
  note: null,
  scan: kind === 'daily' ? { scanCode: 'TOP_PERC_GAIN', abovePrice: 2, belowPrice: 200, aboveVolume: 500_000, rows } : null,
})
const map = (...gs: Group[]) => new Map(gs.map((x) => [x.id, x]))
const letters = (n: number) => Array.from({ length: n }, (_, i) => `S${String.fromCharCode(65 + i)}`)

describe('groups', () => {
  it('resolves groups, extras and exclusions once, exclude wins, QQQ only when listed', () => {
    const m = map(g('a', ['SOUN', 'RXRX', 'QQQ']), g('b', ['RXRX', 'IONQ']))
    expect(resolveUniverse({ groups: ['a', 'b'], extra: ['RKLB', 'IONQ'], exclude: ['IONQ'] }, m)).toEqual(['RKLB', 'RXRX', 'SOUN'])
    expect(resolveUniverse({ groups: ['a'], extra: ['QQQ'], exclude: [] }, m)).toContain('QQQ')
    expect(resolveUniverse({ groups: ['missing'], extra: [], exclude: [] }, m)).toEqual([])
  })

  it('counts daily groups at their row cap and refuses over 30', () => {
    const m = map(g('a', letters(20)), g('d', [], 'daily', 15))
    expect(intradayLoad([{ groups: ['a'], extra: [], exclude: [] }, { groups: ['d'], extra: [], exclude: [] }], m)).toBe(35)
    expect(checkBudget([{ groups: ['a', 'd'], extra: [], exclude: [] }], m, 30)).toMatch(/35 symbols.*limit is 30/)
    expect(checkBudget([{ groups: ['d'], extra: [], exclude: [] }], m, 30)).toBeNull()
  })

  it('counts a symbol shared by two bots once', () => {
    const m = map(g('a', letters(20)), g('b', letters(25)))
    expect(intradayLoad([{ groups: ['a'], extra: [], exclude: [] }, { groups: ['b'], extra: [], exclude: [] }], m)).toBe(25)
  })

  it('cleans symbols', () => {
    expect(cleanSymbols(['soun', ' brk.b ', 'bad symbol!', 'SOUN', 7])).toEqual(['SOUN', 'BRK.B'])
    expect(cleanSymbols('not a list')).toEqual([])
  })

  it('parses index wikitext rows with sectors', () => {
    const text = '|-\n|| {{NyseSymbol|MMM}}\n|| [[3M]]\n|| Industrials \n|| x\n|-\n|| {{NasdaqSymbol|AAPL}}\n|| [[Apple Inc.]]\n|| Information Technology\n'
    expect(parseIndexWikitext(text)).toEqual([
      { symbol: 'MMM', sector: 'Industrials' },
      { symbol: 'AAPL', sector: 'Information Technology' },
    ])
    expect(parseIndexWikitext('<!DOCTYPE html><html>')).toEqual([])
  })

  it('names sector groups', () => {
    expect(sectorGroupId('Information Technology')).toBe('sp500-information-technology')
  })
})


describe('most-traded groups', () => {
  const days = (n: number, c: number, v: number): Bar[] => Array.from({ length: n }, (_, i) => ({ t: i * 864e5, o: c, h: c, l: c, c, v }))

  it('ranks by 20-day dollar volume, not shares, and skips blocked and short histories', () => {
    const bars = new Map<string, Bar[] | null>([
      ['CHEAP', days(25, 1, 1_000_000)], // $1.0M a day on a million shares
      ['PRICEY', days(25, 100, 20_000)], // $2.0M a day on 20,000 shares
      ['MID', days(25, 10, 150_000)], // $1.5M, but blocked
      ['SHORT', days(10, 100, 1e9)],
      ['GONE', null],
    ])
    expect(rankByDollarVolume(bars, 2, new Set(['MID']))).toEqual(['PRICEY', 'CHEAP'])
    expect(rankByDollarVolume(bars, 5, new Set())).toEqual(['PRICEY', 'MID', 'CHEAP'])
  })

  it('a most-traded group counts at its size in the intraday budget', () => {
    const m = new Map([['t', { ...g('t', ['A', 'B']), kind: 'top' as const, top: { index: 'sp600' as const, n: 50 as const } }]])
    expect(intradayLoad([{ groups: ['t'], extra: [], exclude: [] }], m)).toBe(50)
  })
})
