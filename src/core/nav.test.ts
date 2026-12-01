import { describe, expect, it } from 'vitest'
import { parseHash, toHash } from './nav'

describe('hash navigation', () => {
  it('reads page and sub-tab', () => {
    expect(parseHash('#settings/rules')).toEqual({ page: 'settings', sub: 'rules' })
    expect(parseHash('#groups')).toEqual({ page: 'groups', sub: 'mine' })
    expect(parseHash('#dash')).toEqual({ page: 'dash', sub: null })
  })

  it('falls back on anything unknown', () => {
    expect(parseHash('')).toEqual({ page: 'dash', sub: null })
    expect(parseHash('#zzz/x')).toEqual({ page: 'dash', sub: null })
    expect(parseHash('#settings/nope')).toEqual({ page: 'settings', sub: 'limits' })
  })

  it('a page with no view yet is not a destination', () => {
    expect(parseHash('#auto')).toEqual({ page: 'dash', sub: null })
  })

  it('writes what it reads', () => {
    expect(toHash('news', 'headlines')).toBe('#news/headlines')
    expect(toHash('dash', null)).toBe('#dash')
    expect(parseHash(toHash('trades', 'log'))).toEqual({ page: 'trades', sub: 'log' })
  })
})
