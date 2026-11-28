import { describe, expect, it } from 'vitest'
import { botColor, linePath, niceTicks, seriesFrom } from './chart'

describe('chart helpers', () => {
  it('niceTicks picks round steps', () => {
    expect(niceTicks(-12, 48, 4)).toEqual([0, 20, 40])
    expect(niceTicks(-50, 50, 4)).toEqual([-50, -25, 0, 25, 50])
    expect(niceTicks(0, 0, 4)).toEqual([0])
  })

  it('seriesFrom puts "All bots" first, then each bot', () => {
    const s = seriesFrom(
      [
        { at: 1, byBot: { a: 10, b: -4 } },
        { at: 2, byBot: { a: 12, b: -1 } },
      ],
      { a: 'Alpha', b: 'Beta' },
      (id) => `c-${id}`,
    )
    expect(s.map((x) => [x.id, x.name, x.total, x.color])).toEqual([
      ['all', 'All bots', true, 'var(--text-1)'],
      ['a', 'Alpha', false, 'c-a'],
      ['b', 'Beta', false, 'c-b'],
    ])
    expect(s[0].points).toEqual([
      [1, 6],
      [2, 11],
    ])
    expect(s[2].points).toEqual([
      [1, -4],
      [2, -1],
    ])
  })

  it('a bot missing from an earlier point is absent there, not zero', () => {
    const s = seriesFrom(
      [
        { at: 1, byBot: { a: 5 } },
        { at: 2, byBot: { a: 6, b: 3 } },
      ],
      { a: 'A', b: 'B' },
      () => 'x',
    )
    expect(s.find((x) => x.id === 'b')!.points).toEqual([[2, 3]])
  })

  it('linePath of one point is a move only', () => {
    expect(linePath([[0, 0]], (t) => t, (v) => v)).toBe('M0.0,0.0')
    expect(linePath([[0, 0], [10, 5]], (t) => t, (v) => v)).toBe('M0.0,0.0L10.0,5.0')
  })

  it('botColor cycles through eight series colours', () => {
    expect(botColor(0)).toBe('var(--series-1)')
    expect(botColor(9)).toBe('var(--series-2)')
  })
})
