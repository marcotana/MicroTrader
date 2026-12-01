/**
 * The Portfolio tab: each position TWS holds, split between the app's open trades (approval bots or auto-bots) and
 * your own shares, with its working orders, each tagged by whose it is. Shared by the server (which needs "your shares"
 * for the sell proposals on your stocks) and the page.
 */

export type Owner = 'auto' | 'bot' | 'yours'
export interface PortfolioTrade {
  id: string
  symbol: string
  bot: string
  mode: 'approval' | 'auto'
  status: string
  shares: number
}
interface PositionIn {
  symbol: string
  shares: number
  avgCost: number
  marketPrice: number | null
  marketValue: number | null
  unrealized: number | null
}
interface OrderIn {
  orderId: number
  parentId: number
  symbol: string
  action: string
  type: string
  qty: number
  limit: number | null
  stop: number | null
  status: string
  filled: number
  ref?: string
}
export interface PortfolioOrder {
  orderId: number
  symbol: string
  action: string
  type: string
  qty: number
  filled: number
  limit: number | null
  stop: number | null
  status: string
  owner: Owner
  label: string
}
export interface PortfolioPart {
  owner: Owner
  shares: number
  label: string
}
export interface PortfolioRow {
  symbol: string
  shares: number
  avgCost: number
  price: number | null
  value: number | null
  unrealized: number | null
  /** Shares that are not part of any open app trade: bought outside the app */
  yours: number
  parts: PortfolioPart[]
  orders: PortfolioOrder[]
}
type Names = (bot: string, mode: 'approval' | 'auto') => string

const APP_REF = /^mt:(auto:)?([0-9a-f-]{8})(?::exit|:close)?$/
const working = (status: string) => !/Filled|Cancel|Inactive/i.test(status)

/** Whose an order is, from its reference: an app trade's (its bot), one you placed from the app, or one placed in TWS. */
export function orderOwner(ref: string, trades: PortfolioTrade[], name: Names): { owner: Owner; label: string } {
  const m = APP_REF.exec(ref)
  if (m) {
    const auto = !!m[1]
    const t = trades.find((x) => x.id.startsWith(m[2]))
    if (t) return { owner: t.mode === 'auto' ? 'auto' : 'bot', label: name(t.bot, t.mode) }
    return auto ? { owner: 'auto', label: 'An auto-bot (trade closed)' } : { owner: 'bot', label: 'A bot (trade closed)' }
  }
  if (ref.startsWith('mt:own:')) return { owner: 'yours', label: 'Yours, placed from the app' }
  return { owner: 'yours', label: 'Yours, placed in TWS' }
}

/** Working orders with their owners, newest id first. */
export function portfolioOrders(orders: OrderIn[], trades: PortfolioTrade[], name: Names): PortfolioOrder[] {
  return orders
    .filter((o) => working(o.status))
    .map((o) => ({ orderId: o.orderId, symbol: o.symbol, action: o.action, type: o.type, qty: o.qty, filled: o.filled, limit: o.limit, stop: o.stop, status: o.status, ...orderOwner(o.ref ?? '', trades, name) }))
    .sort((a, b) => b.orderId - a.orderId)
}

/**
 * Long positions, biggest value first (unpriced last). The app's open trades in a symbol claim their shares first, up
 * to what is held; the rest are yours.
 */
export function portfolioRows(positions: PositionIn[], orders: OrderIn[], trades: PortfolioTrade[], name: Names): PortfolioRow[] {
  const all = portfolioOrders(orders, trades, name)
  const rows = positions
    .filter((p) => p.shares > 0)
    .map((p): PortfolioRow => {
      let left = p.shares
      const parts: PortfolioPart[] = []
      for (const t of trades) {
        if (t.symbol !== p.symbol || t.status !== 'open' || left <= 0) continue
        const n = Math.min(t.shares, left)
        left -= n
        const owner: Owner = t.mode === 'auto' ? 'auto' : 'bot'
        const label = name(t.bot, t.mode)
        const same = parts.find((x) => x.owner === owner && x.label === label)
        if (same) same.shares += n
        else parts.push({ owner, shares: n, label })
      }
      if (left > 0) parts.push({ owner: 'yours', shares: left, label: 'Yours' })
      return { symbol: p.symbol, shares: p.shares, avgCost: p.avgCost, price: p.marketPrice, value: p.marketValue, unrealized: p.unrealized, yours: left, parts, orders: all.filter((o) => o.symbol === p.symbol) }
    })
  return rows.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity) || a.symbol.localeCompare(b.symbol))
}

// ---- Percentages for the Portfolio tab

/** A row's unrealized gain or loss as a share of what it cost, in %; null until it has a price. */
export function gainPct(r: Pick<PortfolioRow, 'shares' | 'avgCost' | 'unrealized'>): number | null {
  const cost = r.shares * r.avgCost
  return r.unrealized == null || cost <= 0 ? null : (r.unrealized / cost) * 100
}

export interface PortfolioTotals {
  /** Market value of the priced rows */
  value: number
  /** What the priced rows cost */
  cost: number
  unrealized: number
  /** unrealized / cost, in %; null when nothing is priced */
  pct: number | null
}
/** Totals over the rows that have a price, so an unpriced row doesn't skew the percentage. */
export function portfolioTotals(rows: PortfolioRow[]): PortfolioTotals {
  const priced = rows.filter((r) => r.value != null && r.unrealized != null)
  const value = priced.reduce((a, r) => a + r.value!, 0)
  const cost = priced.reduce((a, r) => a + r.shares * r.avgCost, 0)
  const unrealized = priced.reduce((a, r) => a + r.unrealized!, 0)
  return { value, cost, unrealized, pct: cost > 0 ? (unrealized / cost) * 100 : null }
}

/** A row's share of the portfolio's market value, in %. */
export const weightPct = (r: PortfolioRow, t: PortfolioTotals) => (r.value == null || t.value <= 0 ? null : (r.value / t.value) * 100)

/** How far a price (a stop, a limit) is from the current price, in %: below is negative. */
export const fromPrice = (at: number | null, price: number | null) => (at == null || price == null || price <= 0 ? null : ((at - price) / price) * 100)
