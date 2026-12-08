# Why each trade happened: design

Approved 2026-12-08. A small change.

## Intent

Each trade in the Trades list says, in a line each, why the bot bought and why it sold, so the list can be read
without going back to the proposal card or the Activity log.

## Today

- A proposal stores its reasons (`proposals.why`, a list of plain-language lines) and shows them on its card only.
  An approved proposal's trade has the proposal's id, but the trade row carries no reasons.
- An auto-bot's buy has no proposal: its reasons are only in an Activity log line.
- The sell reason is `trades.exit_note`. It is specific for timed and manual exits ("Closed at 3:55 pm (intraday)",
  "Sold in TWS (outside the app)") but "Stop or target filled" doesn't say which.

## Goals

1. The buy reasons are saved on the trade when the order is placed, for approval and auto-bot trades alike.
2. Existing trades get their reasons from their proposals.
3. A trade closed by its bracket says which side filled, with the price: "Stop hit at $9.52" or
   "Target reached at $9.97".
4. Trades shows both under each row, in place of the Note column:

```
Dec 4 10:19  MSTZ  Pullback  103  $9.69  $9.52  $9.97  ...  closed
  Bought: pulled back to VWAP in an uptrend; market above VWAP
  Sold:   stop hit at $9.52
```

## Non-goals

- No AI-written explanations: slower, and they could be wrong about a trade.
- No change to what a bot decides, to the proposal card, or to the Activity log.
- The stored `exit_note` text is not rewritten (the advisor and tests read it).

## Approaches

- **Save the reasons on the trade (picked).** One place to read for both kinds of trade, and it survives a proposal
  being pruned or a bot being deleted.
- Read them from the proposal when the list is shown. Rejected: auto-bot trades have no proposal.
- Ask the AI advisor to explain each trade. Rejected: see non-goals.

## How

- `trades.why`: a new column (JSON list, `[]` by default), added by a migration that also copies `proposals.why` onto
  the trade with the same id. `TradeRow.why` is written by both `addTrade` callers (approval in `engine.ts`, auto in
  `auto.ts`) from the signal's reasons. The migration is a new schema version, so `openDb` backs the file up first.
- The stop/target line that every signal ends with ("Stop $9.52 (risk …), target …") repeats the row's own columns:
  the Trades line leaves it out.
- Which side of the bracket filled is worked out when the list is shown, from the average sell price the app already
  has: nearer the stop or nearer the target. A pure function in `src/core`, so it also covers past trades and a fill
  that arrives after the trade closed. With no sell price it stays "Stop or target filled".
- The second line's label follows what is known: Sold when a sale is recorded, Selling when an exit was sent and the
  trade is still open, Ended when it closed with no sale recorded (an old account, a merger, a missed fill), Cancelled
  when the entry never filled.
- An open trade with no exit sent has no second line. A trade with no saved reasons (the one auto trade from before this) has no Bought
  line.

## Left to the builder

Exact wording and styling of the two lines, and where the pure function lives in `src/core`.
