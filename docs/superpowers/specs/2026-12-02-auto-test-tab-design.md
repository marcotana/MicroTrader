# Auto-bot Test tab, like CryptoTrade's

Approved by the owner on 2 December 2026 ("yes to all").

## Why

The auto-bot backtest ran one bot over 20 days on its own list, and nothing else. The owner wants to compare bots,
settings, symbols and periods the way CryptoTrade's Test tab does, before trusting a bot with money.

## What it does

- **Setup.** Pick several auto-bots (All · None). Optionally add one bot's unsaved numbers from its card as an extra
  run ("draft"). Symbols are each bot's own list for each day, these symbols instead, or its own list plus these.
  Periods are checkboxes: the last 1, 3, 5, 10 or 20 trading days. "Run tests (N)" runs every bot × period.
- **Progress.** One batch at a time. While it runs the page shows the stage (reading history, replaying), how many
  history requests are done, and roughly how long is left.
- **Results.** One row per run: bot, symbols, period, net $ and % of the auto budget (Money in auto positions at
  once), the stocks' own buy-and-hold change, trades and wins, fees, worst day, deepest fall. A line sums the batch.
  Clicking a row shows its P&L curve, per-day results, exit reasons and trade list.
- **Earlier tests.** Every run is kept with its settings, grouped by batch, newest first; a batch can be deleted.

## Calls made (the owner's to correct)

- **1-minute bars are kept in the database** per symbol and day once a day is over, so a later run on the same
  symbols and days skips TWS. A week is asked for only when one of its needed days is missing. Bars older than 60 days
  are dropped.
- **Only a 20-day run of a bot's saved numbers on its own list counts towards going live.** Every other run is for
  comparing and does not change the bot's readiness. The old per-bot Backtest button becomes that run.
- A run where TWS refused every needed request and nothing was cached fails with TWS's reason and stores nothing.
  A run with some weeks missing is kept, and says how many.

## Not in scope

Several drafts at once, custom date ranges, and sharing results outside the app.
