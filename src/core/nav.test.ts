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

  it('the Auto page and its sub-tabs', () => {
    expect(parseHash('#auto')).toEqual({ page: 'auto', sub: 'overview' })
    expect(parseHash('#auto/backtest')).toEqual({ page: 'auto', sub: 'backtest' })
    expect(parseHash('#auto/lists')).toEqual({ page: 'auto', sub: 'lists' })
  })

  it('the Portfolio page: positions, then orders', () => {
    expect(parseHash('#portfolio')).toEqual({ page: 'portfolio', sub: 'positions' })
    expect(parseHash('#portfolio/orders')).toEqual({ page: 'portfolio', sub: 'orders' })
  })

  it('writes what it reads', () => {
    expect(toHash('news', 'headlines')).toBe('#news/headlines')
    expect(toHash('dash', null)).toBe('#dash')
    expect(parseHash(toHash('trades', 'log'))).toEqual({ page: 'trades', sub: 'log' })
  })
})
