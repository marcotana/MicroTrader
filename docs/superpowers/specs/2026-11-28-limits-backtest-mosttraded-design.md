# Spending and loss limits, backtest periods, most-traded groups — design

Status: draft for the owner's approval. Follows projects 1–3 of
`2026-11-28-groups-bots-charts-news-advisor-design.md`; the AI advisor (its project 5) comes next, and news and
outlook (its project 4) after that.

## Why

The owner wants a hard ceiling on what the bots can put into the market and lose, both for all bots together and for
each bot, over a day, a week and a month, the way CryptoTrade caps its bots. They also want to judge bots on more
history than the backtest uses now, see every bot's backtest at a glance, and let intraday bots watch the S&P 400 and
600, which are too big for TWS's scan limit.

## Goals

1. Spending caps: the most new money per day, week and month, for all bots and per bot; per bot also a budget (the
   most it has in the market at once), the most open trades, and the most trades per day.
2. Loss limits as a list of rules, as in CryptoTrade: who it applies to, over which window, how much may be lost, and
   whether reaching it also sells.
3. A backtest period picker, and a summary table of every bot's result at the top of the Backtest page.
4. "Most traded" groups: the N most traded stocks of an index, rebuilt each morning, usable by intraday bots.
5. An optional trailing stop per bot, and an optional exit when an intraday bot's signal reverses.

## Non-goals

- Stop-limit orders. A stop-limit doesn't fill when a small stock gaps past its limit, leaving the whole loss open; the
  stop stays a stop-market order. (The owner asked "maybe a stop-limit"; this is Claude's call, see below.)
- Paid data. Longer intraday history than Yahoo's free 60 days is out of scope.
- News, outlook and the AI advisor.

## Anti-goals

- A cap that can be overshot because orders were still filling.
- A limit that silently stops a bot: every block says which cap or rule and when it lifts.
- Orders sent that the owner didn't approve, except what a rule the owner set says to do (see "Also sell").

## Constraints

- All of the existing ones: orders only after approval, live trading locked unless unlocked, keys and data local,
  times in New York time, tests with Vitest, no real database touched by tests.
- Settings changes go through the existing validation (`cleanSettings`) and settings version migration.
- TWS's historical-data pacing: the most-traded ranking must not use TWS.

## Approaches

- **A. Fixed fields** for both spending and loss caps (an "All bots" box in Settings, the same on each bot).
  Simple, but can't cap one stock or make a limit sell.
- **B. Spending caps as fields, loss caps as a CryptoTrade-style rule list.** Chosen by the owner: it matches
  CryptoTrade, and can cap one stock or sell when reached.

## Design

### 1. Spending caps

- All bots (Settings, "Limits"): the existing most in the market at once (`maxTotal`), plus new optional fields: most
  new money per day, per week, per month.
- Per bot (Bots tab, a "Limits" section in each bot): budget (most in the market at once), most new money per day /
  week / month, most open trades, most trades per day. All optional: empty means no cap of its own (the all-bots caps
  and the existing per-trade limits still apply).
- New money is counted when an entry order is sent: shares × limit price. An entry that is cancelled without a fill
  gives its money back; a partly filled one counts the filled shares. Selling does not give new-money room back (it is
  a cap on spending, not on holdings; "in the market" caps cover holdings).
- Day, week and month follow the calendar in New York time: the day starts at midnight ET, the week on Monday, the
  month on the 1st.
- The scanner sizes a proposal to fit: if the remaining room is smaller than the normal size, the proposal is made
  smaller; if fewer shares than 1 fit, no proposal is made. On Approve the caps are checked again (time may have passed)
  and a proposal that would break a cap is blocked with the reason, e.g. "Momentum would spend $1,240 today; its daily
  cap is $1,000 ($180 left)".

### 2. Loss limits (rule list)

- A rule: applies to **all bots**, **one bot** or **one stock**; within **today**, **this week** or **this month**
  (calendar, ET); **lose at most $X**; **also sell** on or off; on or off.
- Each rule has a **Count** setting (decided by the owner), default **Only the loss inside the window**:
  - **Only the loss inside the window** (default): a trade counts only what it gained or lost since the window
    started. A trade entered before the window starts from the stock's close at the window start (yesterday's close for
    "today", the previous Friday's close for "this week", the last close of the previous month for "this month"); a
    trade entered inside it starts from its entry. Closed trades count from that start to their exit; open trades to
    the TWS price now. Commissions count when they were paid. Closes come from daily bars (TWS or Yahoo), read once per
    symbol per window.
  - **Whole trade** (CryptoTrade's way): P&L of trades whose exit happened in the window (booked) + the whole open P&L
    of trades open now. The editor notes that with this choice a daily rule can sell a swing trade at the start of a
    day for a loss made earlier.
- Either way, the P&L is after commissions and from the fills already recorded, and open trades use TWS prices. Trades with unknown or incomplete fills
  count 0 and the rule's row says how many were left out. When open trades have no price yet, the rule uses booked only
  and says so.
- Reaching a rule pauses new proposals in its scope (all bots, the bot, or proposals for the stock) until the window
  ends. Open proposals in scope are blocked on Approve with the reason. Stops and targets of open trades stay.
- **Also sell**: the trades in scope are sold at market with their own order references (`mt:<id8>:close`), the way
  Flatten does. Setting a rule with "also sell" on is the owner's standing instruction, like the 3:55 pm intraday exit;
  the rule editor says so in plain words when it's ticked. Each rule sells at most once per window.
- The existing account-wide daily loss stop (whole TWS account, from TWS's day P&L) stays as it is.
- Rules are evaluated every tick and before every proposal and approval; a reached rule is logged once.

### 3. Showing the limits

- Dashboard "Limits" card: a bar per cap and per rule showing how much is used ("$640 of $1,000 today"), red when
  reached, with when it lifts.
- Each bot card on the Dashboard shows its own reached caps or rules, if any.
- Settings: the all-bots caps and the rule list (add, edit, turn on/off, delete), modelled on CryptoTrade's Loss limits
  panel.

### 4. Backtest period and summary

- A period picker on the Backtest page: intraday bots 5, 10, 30 or 60 days; swing bots 6 months, 1, 2 or 5 years.
  Default: what is used now (10 days intraday; 2 years swing).
- History: intraday up to 10 days from TWS as now; beyond that from Yahoo (5-minute bars, at most 60 days). Swing from
  TWS or Yahoo daily bars over the chosen span. Each result already shows the dates it covered; when fewer days came back
  than asked, the summary says so ("asked 60 days, got 41").
- Summary table at the top: one row per bot that was run — trades, win rate, total, per trade, worst losing run,
  verdict, period — each linking to that bot's details below. A "Run all" button runs every bot with the chosen period.

### 5. Most-traded groups

- A new group kind: "N most traded of <index>" (S&P 500, 400 or 600; N = 25, 50 or 100), added from the Groups tab.
- Ranked by average dollar volume (close × volume) over the last 20 sessions, from Yahoo's free daily bars, rebuilt each
  weekday morning with the swing shortlist (from 6:00 am ET), reading each symbol once a day and sharing that read with
  the shortlist. TWS is not used.
- If the rebuild fails, the group keeps its last list and shows a note, like the daily scanner groups.
- Counts as N symbols in the intraday scan limit.

### 6. Exits

- Trailing stop, per bot (off by default): the stop order is sent as a trailing stop with a trail equal to the trade's
  initial risk (entry − stop). The backtest models it the same way: the stop rises with each bar's high by that
  distance, checked against the next bar's low.
- Exit on signal reversal, per intraday bot (off by default), for strategies that define one: after each 5-minute scan,
  an open intraday trade whose strategy says its setup has failed (e.g. close back below VWAP for the VWAP reclaim) is
  sold at market with `mt:<id8>:exit`. The backtest already applies a strategy's `exitAt`; the live engine will too.
  The builder adds reversal rules for the intraday strategies where one is natural and leaves the toggle hidden for the
  others.

### 7. Avoid wash sales (option)

- A US wash sale: selling a stock at a loss and buying the same stock within 30 days before or after the sale. The
  loss can't be deducted that year (it is added to the cost of the new shares).
- A setting in Settings, **Avoid wash sales**, off by default, for all bots together (the rule is per taxpayer, not per
  bot). When on: after any app trade in a stock closes at a loss, no bot proposes or may approve a buy of that stock for
  the next 31 calendar days. Proposals for it are skipped by the scanner; an open proposal is blocked on Approve with
  "Buying SOUN now would be a wash sale: it was sold at a loss on Dec 3; buys resume Jan 3".
- Losses come from the recorded fills (booked P&L after commissions). A trade with unknown or incomplete fills is
  treated as a loss when its exit price is below its entry, or, with no exit price, as a possible loss, so the block
  errs towards avoiding the wash sale.
- Blocked stocks are replaced, not just dropped, wherever a list is picked from a larger pool (decided by the owner):
  - "N most traded" groups skip blocked stocks and take the next most traded, so the group still has N stocks.
  - Daily scanner groups (gappers, gainers, most active) ask TWS for extra rows and skip blocked stocks before cutting
    to the group's size.
  - The swing shortlist ranks only stocks that aren't blocked, so its 100 candidates are all buyable.
  - When intraday bots watch more stocks than the scan limit allows, blocked stocks are left out before the limit is
    applied, so the room goes to stocks that can be bought.
  - Fixed lists (My watchlist, index and sector groups, your own groups) keep their members; blocked ones are skipped
    when scanning and shown as blocked. Nothing is added to a list you made.
  - A stock whose block ends comes back at the next rebuild.
- The Groups and Bots pages and the Dashboard show which stocks are blocked and until when.
- The backtest applies the same block when the setting is on, so its numbers show what the block costs.
- Limits: only the app's own trades in the connected account are seen. Buys of the same stock in another account (an
  IRA, a spouse's account) or by hand also count for the IRS and the app can't see them. The 30 days *before* a loss
  sale (another lot bought within the previous 30 days and still held) are not prevented: a bot's stop can't be held
  back to avoid a loss. The setting says this in plain words, and that it's not tax advice.
- Intraday bots that trade the same few stocks every day will be blocked from a stock for a month after each losing
  trade; the setting says so, and the Bots page shows how many of a bot's stocks are blocked.

## Decided by the owner

- Build this before the AI advisor; news and outlook after.
- Caps on both new money and losses, per bot and for all bots together.
- Loss limits as a CryptoTrade-style rule list (approach B).
- Most-traded groups (option 3 of the earlier split question), not sectors or letters.
- Loss rules count either only the loss inside the window (default) or the whole trade, chosen per rule.
- An option to avoid wash sales, which also replaces blocked stocks with others when groups and shortlists are picked.

## Calls made by Claude (owner may correct)

- Stop stays stop-market; no stop-limit. Trailing stop offered instead.
- New money counted when the order is sent; unfilled entries give it back; sells don't.
- Calendar windows in ET (today, this week from Monday, this month), not rolling.
- A reached rule pauses its scope until the window ends, then lifts by itself.
- "Also sell" counts as the owner's standing instruction; the editor says so.
- Scanner shrinks a proposal to fit the remaining room rather than dropping it.
- Ranking by 20-session average dollar volume; N of 25, 50 or 100.
- Backtest periods: 5/10/30/60 days intraday, 6 mo/1/2/5 years swing.
- Trail distance = the trade's initial risk.
- Wash sales: one setting for all bots, off by default; blocks re-buying a stock for 31 calendar days after a losing
  sale; unknown results count as losses; the 30 days before a sale are not prevented.
- A reached loss rule also cancels unfilled entry orders in its scope (as the kill switch does), so a bot over its limit
  can't add a position when a working entry fills.
- Saving, editing or turning on a rule that is already reached asks first, listing what it would pause and (with "also
  sell") which positions it would sell now. Editing or turning a rule off lifts its pause; it never resets "sells at most
  once per window".
- "Also sell" goes out only during regular hours; a rule reached outside them sells at the next open if still reached.
- Caps and rules count per IBKR account, as the P&L does, so paper never counts against live.
- A bot's budget is valued at cost (shares × entry price).
- The backtest follows each bot's trailing-stop and reversal toggles; swing backtests read extra earlier bars so long
  averages (200-day) are warmed up before the chosen period starts.

## Left to the builder

- Storage of rules and per-bot caps (settings JSON vs tables) and the migration.
- How spent money per window is computed (from trades and fills, or a ledger).
- Exact reversal rules per intraday strategy.
- Caching of longer backtest history.
- Layout details within the CryptoTrade look.
