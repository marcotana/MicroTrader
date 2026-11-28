import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { INDEX_SOURCES, SECTORS, sectorGroupId, type Group } from '../src/core/groups.ts'
import { downloadIndexGroups } from './indexes.ts'
import { yahooSymbol } from './yahoo.ts'

const sample = readFileSync(new URL('./fixtures/sp500-sample.txt', import.meta.url), 'utf8')
const sp500Only = [{ ...INDEX_SOURCES[0], min: 5 }]
const NOW = Date.parse('2026-12-01T12:00:00Z')
const answer = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch
const old: Group = { id: 'sp500', name: 'S&P 500', kind: 'index', symbols: ['OLD'], refreshedAt: Date.parse('2026-11-01T12:00:00Z'), note: null, scan: null }

describe('index groups', () => {
  it('builds the index and its sector groups from the page', async () => {
    const r = await downloadIndexGroups(new Map(), answer(sample), NOW, sp500Only)
    expect(r.errors).toEqual([])
    const sp = r.groups.find((g) => g.id === 'sp500')!
    expect(sp).toMatchObject({ kind: 'index', refreshedAt: NOW, note: null })
    expect(sp.symbols).toHaveLength(10)
    expect(sp.symbols).toContain('MMM')
    const sectors = r.groups.filter((g) => g.id.startsWith('sp500-'))
    expect(sectors).toHaveLength(SECTORS.length)
    expect(sectors.reduce((n, g) => n + g.symbols.length, 0)).toBe(10)
    expect(r.groups.find((g) => g.id === sectorGroupId('Industrials'))?.name).toBe('S&P 500 · Industrials')
  })

  it('keeps the old list when the page is not the list', async () => {
    const r = await downloadIndexGroups(new Map([['sp500', old]]), answer('<!DOCTYPE html><html></html>'), NOW, sp500Only)
    const sp = r.groups.find((g) => g.id === 'sp500')!
    expect(sp.symbols).toEqual(['OLD'])
    expect(sp.refreshedAt).toBe(old.refreshedAt)
    expect(sp.note).toMatch(/Refresh failed 2026-12-01: .*showing the list from 2026-11-01/)
    expect(r.errors).toHaveLength(1)
  })

  it('keeps the old list when the download fails', async () => {
    const fail = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    const r = await downloadIndexGroups(new Map([['sp500', old]]), fail, NOW, sp500Only)
    expect(r.groups.find((g) => g.id === 'sp500')).toMatchObject({ symbols: ['OLD'] })
    expect(r.errors[0]).toMatch(/offline/)
  })

  it('maps class shares for Yahoo', () => {
    expect(yahooSymbol('BRK.B')).toBe('BRK-B')
  })
})
