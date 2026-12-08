import { describe, expect, it } from 'vitest'
import { tradeWhy } from './tradeWhy'

const T = { status: 'closed', stop: 9.52, target: 9.97, exitNote: 'Stop or target filled' as string | null, why: [] as string[] }
const sold = (exitPrice: number | null, n = 100) => ({ sold: n, exitPrice })

describe('why a trade happened', () => {
  it('says why it was bought, without the stop and target line the row already shows', () => {
    const why = ['Pulled back to VWAP', 'Market above VWAP', 'Stop $9.52 (risk $0.17 a share), target $9.97 (2× the risk)']
    expect(tradeWhy({ ...T, why }).bought).toBe('Pulled back to VWAP; Market above VWAP')
  })

  it('has no bought line for a trade saved without reasons', () => {
    expect(tradeWhy(T).bought).toBeNull()
    expect(tradeWhy({ ...T, why: undefined }).bought).toBeNull()
    expect(tradeWhy({ ...T, why: ['Stop $9.52 (risk $0.17 a share), target $9.97 (2× the risk)'] }).bought).toBeNull()
  })

  it('names the side of the bracket that filled, from the sell price', () => {
    expect(tradeWhy(T, sold(9.5)).ended).toEqual({ label: 'Sold', text: 'Stop hit: sold at $9.50' })
    expect(tradeWhy(T, sold(10.01)).ended).toEqual({ label: 'Sold', text: 'Target reached: sold at $10.01' })
    expect(tradeWhy(T, sold(9.6)).ended?.text).toBe('Stop hit: sold at $9.60')
    expect(tradeWhy(T, sold(9.9)).ended?.text).toBe('Target reached: sold at $9.90')
  })

  it('calls a sale exactly halfway a stop', () => {
    expect(tradeWhy({ ...T, stop: 9, target: 11 }, sold(10)).ended?.text).toBe('Stop hit: sold at $10.00')
  })

  it('cannot tell the side without a sell price', () => {
    expect(tradeWhy(T).ended).toEqual({ label: 'Ended', text: 'Stop or target filled' })
    expect(tradeWhy(T, null).ended?.text).toBe('Stop or target filled')
    expect(tradeWhy(T, sold(null, 0)).ended?.text).toBe('Stop or target filled')
  })

  it('keeps a specific note and adds the sell price', () => {
    const t = { ...T, exitNote: 'Closed at 3:55 pm (intraday)' }
    expect(tradeWhy(t, sold(65.84)).ended).toEqual({ label: 'Sold', text: 'Closed at 3:55 pm (intraday): sold at $65.84' })
    expect(tradeWhy(t).ended).toEqual({ label: 'Ended', text: 'Closed at 3:55 pm (intraday)' })
  })

  it('does not say sold twice', () => {
    const t = { ...T, exitNote: 'Sold in TWS (outside the app)' }
    expect(tradeWhy(t, sold(84.36)).ended).toEqual({ label: 'Sold', text: 'Sold in TWS (outside the app) at $84.36' })
  })

  it('a trade that closed with no sale recorded ended, it was not sold', () => {
    const t = { ...T, exitNote: 'Old paper account DUR402303 retired: P&L unknown' }
    expect(tradeWhy(t, sold(null, 0)).ended).toEqual({ label: 'Ended', text: 'Old paper account DUR402303 retired: P&L unknown' })
  })

  it('an open trade has no end, unless an exit was already sent', () => {
    expect(tradeWhy({ ...T, status: 'open', exitNote: null }).ended).toBeNull()
    expect(tradeWhy({ ...T, status: 'working', exitNote: null }).ended).toBeNull()
    expect(tradeWhy({ ...T, status: 'open', exitNote: 'Held 7 days' }).ended).toEqual({ label: 'Selling', text: 'Held 7 days' })
  })

  it('a trade that closed with no note has no end line', () => {
    expect(tradeWhy({ ...T, exitNote: null }, sold(9.5)).ended).toBeNull()
  })

  it('a cancelled entry is cancelled, not sold', () => {
    const t = { ...T, status: 'cancelled', exitNote: 'Entry never filled' }
    expect(tradeWhy(t, sold(null, 0)).ended).toEqual({ label: 'Cancelled', text: 'Entry never filled' })
    expect(tradeWhy(t).ended?.label).toBe('Cancelled')
    expect(tradeWhy({ ...t, exitNote: 'Closed from the app' }, sold(10.2, 40)).ended).toEqual({ label: 'Sold', text: 'Closed from the app: sold at $10.20' })
  })
})
