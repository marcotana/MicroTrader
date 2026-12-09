import { describe, expect, it } from 'vitest'
import { bgTasks, finishedTasks, showsTask, type TaskFlags } from './tasks'

const idle: TaskFlags = { autoTest: null, backtests: [], advisor: false, topGroups: false, shortlist: false, scanning: false, news: false }

describe('background tasks for the header', () => {
  it('lists nothing while the server is idle', () => {
    expect(bgTasks(idle)).toEqual([])
  })

  it('says how far an auto-bot test is, at each stage', () => {
    const at = (autoTest: TaskFlags['autoTest']) => bgTasks({ ...idle, autoTest })[0]
    expect(at({ stage: 'history', done: 0, total: 0 }).detail).toBe('checking kept history')
    expect(at({ stage: 'history', done: 12, total: 40 }).detail).toBe('reading history, 12 of 40')
    expect(at({ stage: 'replay', done: 2, total: 6 }).detail).toBe('replaying run 3 of 6')
    expect(at({ stage: 'replay', done: 6, total: 6 }).detail).toBe('replaying run 6 of 6')
    expect(at({ stage: 'replay', done: 0, total: 6 })).toMatchObject({ id: 'autoTest', page: 'auto', sub: 'backtest', notify: true })
  })

  it('lists every running task, the ones you wait for first', () => {
    const all = bgTasks({ autoTest: { stage: 'history', done: 1, total: 2 }, backtests: ['Dip buyer', 'Dip buyer', 'Breakout'], advisor: true, topGroups: true, shortlist: true, scanning: true, news: true })
    expect(all.map((t) => t.id)).toEqual(['autoTest', 'backtest', 'advisor', 'topGroups', 'shortlist', 'scan', 'news'])
    expect(all[1].detail).toBe('Dip buyer, Breakout')
    expect(all.filter((t) => t.notify).map((t) => t.id)).toEqual(['autoTest', 'backtest', 'advisor', 'topGroups'])
  })

  it('reports a task as finished once it stops, but not the routine scans', () => {
    const before = bgTasks({ ...idle, advisor: true, scanning: true, autoTest: { stage: 'replay', done: 0, total: 1 } })
    const now = bgTasks({ ...idle, autoTest: { stage: 'replay', done: 1, total: 1 } })
    expect(finishedTasks(before, now).map((t) => t.id)).toEqual(['advisor'])
    expect(finishedTasks(before, before)).toEqual([])
    expect(finishedTasks([], now)).toEqual([])
  })

  it('knows when the page on screen is the one a task reports to', () => {
    expect(showsTask({ page: 'auto', sub: 'backtest' }, 'auto', 'backtest')).toBe(true)
    expect(showsTask({ page: 'auto', sub: 'backtest' }, 'auto', 'overview')).toBe(false)
    expect(showsTask({ page: 'advisor', sub: null }, 'advisor', null)).toBe(true)
    expect(showsTask({ page: 'advisor', sub: null }, 'dash', null)).toBe(false)
  })
})
