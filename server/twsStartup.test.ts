import { describe, expect, it } from 'vitest'
import { connectAtStart, rememberConnect } from './twsStartup.ts'

function fakes(stored?: boolean) {
  const kv = new Map<string, unknown>(stored === undefined ? [] : [['twsWanted', stored]])
  const db = { getSetting: <T>(k: string) => kv.get(k) as T | undefined, putSetting: (k: string, v: unknown) => void kv.set(k, v), log: (_l: string, m: string) => void logs.push(m) }
  const logs: string[] = []
  const calls: [number, number][] = []
  const ib = { connect: (port: number, clientId: number) => void calls.push([port, clientId]) }
  return { db, ib, calls, logs, kv }
}

describe('connecting to TWS when the server starts', () => {
  it('connects at startup when you never chose, or last chose Connect', () => {
    for (const stored of [undefined, true]) {
      const f = fakes(stored)
      connectAtStart(f.db, f.ib, { port: 7497, clientId: 7 })
      expect(f.calls).toEqual([[7497, 7]])
      expect(f.logs[0]).toMatch(/paper/)
    }
  })

  it('stays disconnected after a restart when you last chose Disconnect', () => {
    const f = fakes(false)
    connectAtStart(f.db, f.ib, { port: 7497, clientId: 7 })
    expect(f.calls).toEqual([])
  })

  it('remembers Connect and Disconnect', () => {
    const f = fakes()
    rememberConnect(f.db, false)
    expect(f.kv.get('twsWanted')).toBe(false)
    rememberConnect(f.db, true)
    expect(f.kv.get('twsWanted')).toBe(true)
  })
})
