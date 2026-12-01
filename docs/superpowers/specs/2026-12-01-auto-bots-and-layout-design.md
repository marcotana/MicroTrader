# Auto-bots and the full-width layout: design

Date: 2026-12-01. Two parts, built in this order: Part 1 (layout), then Part 2 (auto-bots), so the new Auto tab lands in
the new layout.

## Why

The owner wants bots that trade many times an hour for small profits, net of fees, without approving each trade, on
busy penny stocks and busy $10 to $30 stocks. They run on the paper account now and on the live account later. Today
every buy needs the owner's approval, the scanner reads 5-minute bars, and pages are long single columns capped at
1200 px, so the owner scrolls a lot.

## Goals

- Auto-bots that find, buy and sell on their own, on 1-minute bars built from live TWS prices.
- Every auto trade must clear its round-trip fees and the bid-ask spread before it is sent.
- Auto-bots kept apart from the approval bots: their own tab, settings, limits, trades and P&L.
- Hard limits that stop auto-bots without the owner being there.
- A layout that uses the full width and splits long pages into sub-tabs, so most pages fit one screen at 1280 px or
  wider.

## Non-goals

- Short selling (penny stocks are rarely borrowable; long only).
- Stocks under $1, OTC or pink-sheet stocks.
- Market making, order-book or tick-by-tick strategies (approach C, ruled out).
- Changing how the approval bots behave, beyond their limits counting only their own trades (see Two separate
  pools).

## Anti-goals (a failure even if it works)

- An auto order sent on delayed or Yahoo data.
- An auto order sent on the live account without the owner turning live on for auto-bots specifically.
- Auto-bots that keep trading after a limit, the kill switch, or a lost TWS connection.
- Trades whose target, after fees and spread, is a loss or near zero.
- Any change that lets the approval bots send orders without approval.

## Constraints

- Market data: the app sets `MarketDataType.DELAYED_FROZEN` (`server/ib.ts:175`), so a symbol without a real-time
  subscription gets delayed data. Auto-bots use TWS real-time 5-second bars (`reqRealTimeBars`), which IBKR serves
  only with a real-time subscription. If a subscription fails, that symbol is dropped. If none work, auto-bots stay
  off and the Auto tab says why. A paper account normally uses the live account's data subscriptions.
- Data lines: IBKR allows about 100 market-data lines by default, and real-time bars and quotes count against them.
  Auto-bots watch at most 20 symbols. Each takes one bar stream and one quote stream, so 40 lines.
- Order message rate: IBKR allows 50 API messages a second. Auto-bots are far below this, but trades per hour are
  capped anyway (see Limits).
- Day-trade rule: the existing check (`src/core/risk.ts:94`, under $25,000 net liquidation, 3 day trades in 5
  business days) applies to auto-bots on the live account. On paper it is shown as a warning only, so the owner sees
  what live would allow.
- Fees: IBKR fixed pricing is $0.005 a share, at least $1 and at most 1% of the trade value, per side. Sells also pay
  small regulatory fees. Settings let the owner pick Fixed or Tiered ($0.0035 a share, at least $0.35, at most 1%)
  and set an extra per-share amount for exchange and regulatory fees (default $0.002). Recorded commissions from TWS
  (`fills.commission`) are used for real P&L. The model is only used to decide whether a trade is worth sending and
  in backtests.

## Approaches (chosen: A)

- **A. 1-minute bars from TWS real-time data (chosen).** Each 1-minute bar is built from 5-second bars and read as
  it closes. Orders are brackets with a target sized to clear fees. Expect about 5 to 15 trades an hour across the
  watched stocks. Needs TWS connected with real-time data; otherwise auto-bots stop.
- B. The existing 5-minute scanner with approval skipped. Least code, but too slow for trades lasting minutes, and
  targets small enough to hit in 5 minutes barely clear fees.
- C. Tick-by-tick or order-book trading. IBKR's per-share fees and data rules make it a loser at this size, and it
  is far more complex. Ruled out.

---

## Part 1: full-width layout with sub-tabs

Following the ui-ux-playbook (brand: none, the project's existing tokens in `src/style.css`).

- **Width:** `.main` loses its 1200 px cap and uses the full window with 20 px side padding (12 px under 640 px).
  Text paragraphs keep a readable width (about 75 characters) inside their cards.
- **Grid:** pages lay their cards in a responsive grid: one column under 768 px, two from 768 px, three or four
  from 1280 px where the content allows. Tables span the full row.
- **Sub-tabs:** a shared `SubTabs.vue` component (ARIA `tablist`, arrow-key navigation, 44 px targets). It keeps the
  chosen sub-tab per page in the URL hash (`#settings/limits`), so reload and Back return to it. Under 640 px the
  sub-tabs scroll sideways like the main tabs.
- **Per page:**
  - Dashboard: no sub-tabs. A four-column grid of P&L, Bots, Limits and Connection, with Positions full width under
    them. It fits one screen at 1280×800.
  - Proposals: two columns. Scanner and open proposals on the left; Recent decisions on the right.
  - Auto (new, Part 2): sub-tabs Overview | Bots | Limits | Backtest.
  - Bots: sub-tabs Intraday | Swing | New bot. Bot cards in a 2 to 3 column grid.
  - Groups: sub-tabs Your groups | Daily lists | Most traded | Index lists.
  - Backtest: settings on the left (narrow column), results on the right.
  - News: sub-tabs Outlook (outlook, dial history, crypto mood) | Headlines | Skipped for bad news.
  - Advisor: advice on the left, earlier advice on the right.
  - Trades & log: sub-tabs Trades | Activity log.
  - Settings: sub-tabs Limits and caps (Hard limits, Spending caps) | Loss rules | News rules | Scanning (Scan
    limits) | Connection and live (Connection, Live trading). Auto-bot settings live on the Auto tab, not here.
- **States:** every async card keeps its loading, empty and error states. No horizontal scroll at 320 px.
- **Done when:** at 1280×800, Dashboard, Proposals and each sub-tab fit with little or no scrolling. Contrast and
  keyboard pass the playbook's audit. All existing tests pass.

## Part 2: auto-bots

### Where they live

- A new top tab, **Auto**, after Proposals, with sub-tabs:
  - **Overview:**
    - status: running, paused and why, or off;
    - today's auto P&L after fees, trades this hour and today, and the room left under each limit;
    - open auto positions;
    - a live feed of auto orders and fills;
    - an on/off switch, and a "Stop and sell all auto positions" button.
  - **Bots:** auto-bot cards, styled like the approval bots' cards. Each shows its strategy, its numbers, its list,
    an on/off switch, and its last backtest.
  - **Limits:** auto-only limits and the fee model.
  - **Backtest:** 1-minute backtests with fees, per auto-bot.
- Auto trades are stored as trades with `mode = 'auto'` (a new column on `trades`; existing rows are 'approval').
  They are shown on their own in Trades & log (a filter) and in the Auto tab.

### Two separate pools (owner's decision)

Approval bots and auto-bots are judged only on their own trades, each against limits the owner sets:

- **Approval bots' limits:** the existing Hard limits, caps and "Trades per day" count only approval trades.
  - The daily loss stop switches from TWS's whole-account `dayPnl` to the approval trades' own P&L. That is
    realized P&L from recorded fills and commissions, plus unrealized P&L on open approval trades at the latest
    price.
  - The total-money check counts only approval positions and approval working buys.
  - This is the one change to the approval bots' behaviour, and the owner asked for it.
- **Auto-bots' limits:** the auto limits below, computed the same way from auto trades only.
- **No overall ceiling:** nothing caps the account's combined loss on a day both run. The owner chose this, and the
  Settings and Auto Limits pages say so next to each daily loss stop.

Other existing controls (builder's calls, approved with this design):

- **Wash-sale block:** the 31-day block neither applies to auto-bots nor counts auto losses. Auto-bots use their
  15-minute pause instead.
  - Frequent losing trades on the live account will create wash sales for tax purposes. The Auto tab's live switch
    says so.
- **Loss rules:** loss rules cover approval trades only. Auto-bots have their own daily loss stop.
- **Flatten:** Flatten is the emergency button, so it sells everything the app manages, auto positions included.
- **Day-trade rule (live, under $25,000):** auto-bots don't trade live at all while net liquidation is under
  $25,000. Three day trades a week is too few for them, and they would use up the approval bots' allowance. The
  live switch says this.
  - Approval bots' day-trade count (`dayTradesSince`) leaves out auto trades.
- **Kill switch:** as described under Limits.

### Stock lists

- Two daily lists, rebuilt from the TWS scanner at 9:35 and 10:30 am ET, like the existing daily lists:
  - **Auto: busy $1 to $5:** `HOT_BY_VOLUME`, price $1 to $5, volume above 2,000,000, top 10.
  - **Auto: busy $10 to $30:** `HOT_BY_VOLUME`, price $10 to $30, volume above 1,000,000, top 10.
- The owner can edit each list's filters like the other daily lists.
- Between 9:30 and 9:35 the auto-bots wait; they need the first list.
- A symbol already held or working (by any bot) is skipped.

### Data

- For each listed symbol, a real-time 5-second bar stream and a quote stream (bid, ask, last).
- 5-second bars are combined into 1-minute bars on the minute; the bar is read 2 seconds after it closes.
- At subscription, the last 2 hours of 1-minute history are fetched once per symbol, so indicators are ready at
  once. That is 20 requests, within IBKR's pacing limit of 60 per 10 minutes.
- Session VWAP is computed from 9:30.
- When the lists change, streams for dropped symbols are cancelled and new ones started.
  - A symbol with an open or working auto trade keeps its streams until that trade closes. Held symbols count
    toward the 20, and the list is trimmed to fit.
  - Each day's lists are saved (day, list, symbols), so later backtests can replay the stocks that were really on
    the list.

### Strategies (long only, all on 1-minute bars)

Each has adjustable numbers on its card, like the approval bots:

1. **VWAP reclaim:**
   - Setup: the price dipped below VWAP within the last 10 bars, then a bar closes back above VWAP on volume of at
     least 1.5 times the 20-bar average.
   - Stop: below the dip's low.
   - Target: about 1.5 times the risk.
2. **Micro breakout:**
   - Setup: a bar closes above the high of the last 15 bars, on volume of at least 2 times average, with the price
     above VWAP and the 9-bar EMA above the 20-bar EMA.
   - Stop: below the breakout bar's low.
   - Target: about 1.5 times the risk.
3. **Dip in an uptrend:**
   - Setup: the 2-bar RSI falls under 10 while the price is above VWAP and the 20-bar EMA is rising.
   - Stop: 1.5 times the 14-bar ATR below the entry.
   - Target: back to the 9-bar EMA, or 1 times the risk, whichever is larger.

Starter auto-bots, all off at first:
- each strategy on each list, so six;
- the $1 to $5 versions start with smaller position sizes.

### Fee check before every entry

A trade is sent only when all of these hold:

- **Fees covered:** (target − entry) × shares − round-trip fees from the fee model − the spread at entry (ask −
  bid) × shares is at least the **minimum net profit** (default $2 a trade).
- **Spread:** (ask − bid) / mid is at most the **spread limit**: 1.0% for $1 to $5 stocks, 0.15% for $10 to $30
  stocks.
- **Size:** shares come from risk per trade (auto-only setting), then are cut to the money limits below. Fewer than
  1 share means skip.

Skipped setups are counted on the Overview ("skipped: fees 12, spread 4"), not logged one by one.

### Orders

- **Entry:**
  - A limit buy at the current ask, plus at most 0.1% or 1 cent, whichever is larger.
  - Sent as a bracket: target limit and stop, using the existing `placeBracket`.
  - If the entry hasn't filled in 30 seconds, it is cancelled. Unlike the approval bots' 10-minute grace, there is
    no grace period here.
- **Time stop:** a position still open after the bot's hold limit (default 20 minutes, at most 60) is sold at
  market.
- **End of day:** no new auto entries after 3:45 pm ET. Everything auto is sold at 3:55 pm ET (the existing time
  exit).
- **Order references:** `mt:auto:<id8>`, so fills and orders are matched to auto trades.

### Limits (auto-only, on the Auto > Limits sub-tab)

| Limit | Default | Range |
|---|---|---|
| Money in auto positions at once | $5,000 | $100 to $100,000 |
| Most in one position | $2,000 | $50 to $50,000 |
| Risk per trade | $15 | $1 to $1,000 |
| Daily loss stop (realized + unrealized, after fees) | $100 | $10 to $10,000 |
| Trades an hour, all auto-bots | 20 | 1 to 100 |
| Trades a day, all auto-bots | 100 | 1 to 500 |
| Open auto positions at once | 3 | 1 to 10 |
| Pause on a symbol after a losing trade | 15 min | 0 to 120 |
| Minimum net profit a trade | $1 | $0.50 to $100 |

Defaults (builder's call): sized so a typical setup can clear fees.
- $20 stock, $2,000 position (100 shares): fixed fees come to about $1 a side, plus $0.20 extra a side, so about
  $2.40 round trip. The spread at 0.10% adds about $2.
- At these defaults the target must be about $5.40 (about 0.27%) above entry.
- Even so, many setups will be skipped for fees, and that is correct behaviour. The Overview's skip counts make it
  visible. 5 to 15 trades an hour is a hope, not a requirement.

What happens at the limits:

- **Daily loss stop:** auto-bots stop for the rest of the day and sell all auto positions at market. This is logged
  and shown on the Overview.
- **Trade counts:** reaching the hourly or daily trade limit, or the open-position limit, pauses new entries only.
- **Kill switch:** the existing kill switch also stops auto-bots, cancels their unfilled entries, and keeps their
  stops.
- **Lost connection:** losing TWS or real-time data pauses new entries. The brackets already in TWS keep working.

### Paper and live

- Auto-bots trade only when TWS is on a paper account (`D...` account).
- On a live account they stay off, unless **"Let auto-bots trade live"** is on. That is a separate switch from the
  existing live unlock: both must be on. It is turned on by typing `AUTO LIVE`, and the switch shows the account
  number.
- On live with net liquidation under $25,000, the day-trade rule blocks auto entries after 3 day trades in 5
  business days. The Overview shows how many are left.

### Backtest

- 1-minute bars from TWS history: up to 20 trading days, fetched at most 1 symbol at a time and paced within IBKR
  limits.
- Applied per bot: its strategy, the fee model, and an assumed spread of half the spread limit.
- Results show net P&L after fees, gross P&L, fees paid, trade count, win rate and the worst day.
- Symbols: on days with a saved list, the backtest replays that day's list. On earlier days it falls back to
  today's list, and the results say how many days used the fallback. That fallback flatters the results.
- **Gate (owner's decision):**
  - On paper, auto-bots can be switched on freely.
  - On live, a bot can be switched on only if two things hold. Its latest backtest, run within the last 30 days, is
    positive after fees. Its own paper trades over at least 5 trading days are positive after fees.
  - The switch says what is missing.

### Testing

- Unit tests:
  - the 1-minute aggregation;
  - the fee model (fixed and tiered, minimum and the 1% cap);
  - the fee and spread check;
  - each strategy's signal on hand-built bars;
  - every limit, the daily loss stop, the paper and live gate, the 30-second entry cancel, the time stop, the 3:45
    and 3:55 rules, and the kill switch.
- Engine tests use the fake TWS, like the existing ones.
- After deploy, a supervised paper session is needed to see real fills. That can't be done in tests.

### Left to the builder

Known code points:
- the order-ref pattern in `server/engine.ts` (`^mt:([0-9a-f-]{8})`) must also match `mt:auto:<id8>`;
- the 3:55 time exit must include auto trades, which it currently selects by `style = 'intraday'`;
- quotes must be checked as real-time (never delayed) before use, given the global `DELAYED_FROZEN`.

Also left to the builder: file layout for the auto engine (a separate `server/auto.ts` is expected), exact card styling within the existing
tokens, how the live feed refreshes (it may ride the existing 5-second state poll), and indicator implementation
details.
