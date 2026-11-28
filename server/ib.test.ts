import { describe, expect, it } from 'vitest'
import { parseExecTime } from './ib.ts'

describe('ib', () => {
  it('parseExecTime reads TWS execution times', () => {
    expect(parseExecTime('20261201  10:31:05 US/Eastern')).toBe(Date.parse('2026-12-01T15:31:05Z'))
    expect(parseExecTime('20260701 10:31:05 America/New_York')).toBe(Date.parse('2026-07-01T14:31:05Z'))
    expect(parseExecTime('20261201  10:31:05')).toBe(Date.parse('2026-12-01T15:31:05Z')) // no zone: ET
    expect(parseExecTime('20261201-15:31:05')).toBe(Date.parse('2026-12-01T15:31:05Z')) // UTC form
  })
})
