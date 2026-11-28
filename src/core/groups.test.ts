import { describe, expect, it } from 'vitest'
import { checkBudget, cleanSymbols, intradayLoad, parseIndexWikitext, resolveUniverse, sectorGroupId, type Group, type GroupKind } from './groups'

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
