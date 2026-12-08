import { money } from './bots'

/** The note the engine gives a trade whose bracket closed it, before anyone knows which side filled. */
export const BRACKET_FILLED = 'Stop or target filled'

/** The two lines under a trade in the Trades list: why the bot bought, and why the trade ended. */
export interface TradeWhy {
  bought: string | null
  /** Sold: a sale is recorded. Selling: an exit was sent and the trade is still open. Ended: closed with no sale recorded. */
  ended: { label: 'Sold' | 'Selling' | 'Ended' | 'Cancelled'; text: string } | null
}

/**
 * `r` is the trade's fills summed up (its TradeResult). A bracket's side is read from the average sell price: at or
 * nearer the stop is the stop, nearer the target is the target, so a stop that slipped below its price and a target
 * that filled above it are still named right.
 */
export function tradeWhy(
  t: { status: string; stop: number; target: number; exitNote: string | null; why?: string[] },
  r?: { sold: number; exitPrice: number | null } | null,
): TradeWhy {
  // Every approval signal ends with "Stop $… (risk …), target …": the row's own columns say that already.
  const reasons = (t.why ?? []).filter((w) => !/^Stop \$/.test(w))
  const bought = reasons.length ? reasons.join('; ') : null
  if (t.exitNote == null) return { bought, ended: null }

  const price = r && r.sold > 0 && r.exitPrice != null ? r.exitPrice : null
  if (price == null) {
    const label = t.status === 'cancelled' ? 'Cancelled' : t.status === 'closed' ? 'Ended' : 'Selling'
    return { bought, ended: { label, text: t.exitNote } }
  }
  const what = t.exitNote !== BRACKET_FILLED ? t.exitNote : price <= (t.stop + t.target) / 2 ? 'Stop hit' : 'Target reached'
  // "Sold in TWS (outside the app)" already says sold.
  const text = /^Sold\b/.test(what) ? `${what} at ${money(price)}` : `${what}: sold at ${money(price)}`
  return { bought, ended: { label: 'Sold', text } }
}
