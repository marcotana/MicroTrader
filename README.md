# Microtrader

Local-only trading bots for an Interactive Brokers account, through Trader Workstation (TWS). Bots scan the ticker groups
you pick for them and **propose** bracket orders (a limit buy with a stop and a target attached); nothing is bought until you press
Approve. Paper account first: orders to a live account are blocked until you unlock it in Settings.

Separately, **auto-bots** (the Auto tab) make small, frequent trades on 1-minute bars without asking, within limits of
their own. They are off at first and trade paper only unless you allow live twice (see Auto-bots below).

## Run

```
npm install
npm run dev        # http://127.0.0.1:5190 (this PC only)
npm test
```

TWS: log in with **Paper Trading**, then Configure → API → Settings: tick "Enable ActiveX and Socket Clients", socket
port 7497, untick "Read-Only API", trusted IP 127.0.0.1. Press **Connect** on the Dashboard.

## Local IIS site (https://dev.microtrader.com)

From an elevated PowerShell in this folder, any time:

```
.\deploy\deploy-iis.ps1              # test, build, deploy, smoke test
.\deploy\deploy-iis.ps1 -SkipBuild   # deploy the existing dist\
```

Needs IIS with URL Rewrite and Application Request Routing. It tests and builds, then copies `dist` to
`E:\Projects\microtrader\sites\main` along with `deploy\web.config`. It sets up the IIS site on 127.0.0.1 only, http and
https, with a self-signed certificate trusted on this PC, adds the hosts entry and turns on the ARR proxy for `/api`. It
then restarts the Node server on 127.0.0.1:5191 through the "Microtrader dev backend" scheduled task, which runs as you
(not elevated). Every step checks what's already there, so it's safe to run again.

The task also starts the server when the computer starts, before you sign in, and checks every 5 minutes that it's
still running (`deploy\ensure-backend.ps1`, which the deploy copies to `%ProgramData%\Microtrader`). At startup it waits
up to 5 minutes for this drive, then tries three more times a minute apart. TWS only runs once you're signed in; until
then the server retries the connection every 15 s. Starts and failures are logged in
`%LOCALAPPDATA%\Microtrader\backend-launcher.log`.

The deployed server and `npm run dev` each run the bots engine and connect to TWS with the same client id: run one of
them at a time. The task leaves the deployed server off while `npm run dev` is answering on port 5190, and starts it
again within 5 minutes of you stopping that. To keep it off for longer, run `Disable-ScheduledTask "Microtrader dev backend"`
(and `Enable-ScheduledTask` afterwards). The site refuses requests that don't come from this PC (IIS rule and the API's
host check).

## How it works

- The header shows the background work running on the server (`src/core/tasks.ts`, `src/components/TaskPills.vue`):
  auto-bot tests with their progress, backtests, the advisor, most-traded group rebuilds, the swing shortlist, the
  scanner and news reads. Tests, backtests, the advisor and group rebuilds leave a "finished" pill (and a mark in the
  browser tab's title) until you open their page; a pill opens that page. Backtest results stay while you look at
  other tabs.
- `src/core/strategies.ts`: every strategy, long only. `src/core/bots.ts` holds the first five (opening-range
  breakout, VWAP reclaim, intraday trend pullback, RSI-2 snap-back, rebound after a deep decline);
  `src/core/bots-more.ts` the next five:
  - Momentum on heavy volume (intraday): a new high of the day above VWAP, on a bar with 2.5 times the volume that
    minute usually trades; the first such bar of the day only.
  - Gap and go (intraday): a stock that gapped up 4–30% and clears its first 5-minute bar's high.
  - Pullback to the 50-day average (swing): in an up-trend, a dip to the 50-day average that closes back above it.
  - 200-day trend follower (swing): a close at a new 55-day high above a rising 200-day average; sells below the
    50-day.
  - Dividend payer on a pullback (swing, income): a stock yielding 2.5–12% a year, above its 200-day average, that
    turns up after falling 5% from its 20-day high.
- Bots (Bots tab) are your own: each runs one strategy with its own name, numbers, groups and on/off switch. Add as
  many as 30, several on the same strategy, duplicate or delete them. A style label (aggressive, balanced,
  conservative, income) picks a strategy's starting numbers and a risk multiplier of 0.25–1 that scales the risk
  per trade limit for that bot (1, 1, 0.5 and 0.75 to start). A bot with an open trade can't be deleted until the
  trade closes. Trades and proposals keep the strategy they came from.
- `src/core/groups.ts`: ticker groups (Groups tab). Each bot watches groups plus "Also watch" and minus "Never
  watch" symbols. Three kinds: your own lists, daily lists (today's movers from the TWS market scanner, rebuilt at
  9:35 and 10:30 am ET, 5–50 rows each), index lists (S&P 500 with its 11 sectors, S&P 400, S&P 600), and
  most-traded lists: the 25, 50 or 100 members of an S&P index with the most dollars traded on the last full day,
  rebuilt from Yahoo daily bars each weekday from 6 am ET (retried every 15 minutes if it fails). Reading 500 stocks
  at Yahoo's pace takes about 15 minutes, so Rebuild now runs in the background; if more than a fifth of the reads
  fail, the group keeps its last list and says so.
  Settings → Scan limits caps the symbols scanned (100 intraday and 100 swing by default, at most 200): the
  intraday limit is shared by every intraday bot that's on, a daily list counts at its size, and Save is refused
  over it. Swing bots keep a morning shortlist that ranks the whole universe on Yahoo daily bars by how close each
  stock is to a setup. To stay inside IBKR's request pacing, each symbol's bars are read in full once a day; later
  scans ask only for the last hour (5-minute bars) or the last 5 days (daily bars) and merge them in.
- `server/indexes.ts`: downloads index members from Wikipedia, at most once a day and only when a list is over 30
  days old. A failed or short download keeps the previous list and says so.
- `src/core/backtest.ts`: replays a bot on past bars (entry at the next bar's open, stop before target inside a bar,
  slippage and IBKR fixed commissions). Backtest tab: pick a period (intraday bots 5, 10, 30 or 60 days; swing bots
  6 months, 1, 2 or 5 years). Up to 10 days of 5-minute bars and 1 year of daily bars come from what the scanner
  reads (TWS, else Yahoo); longer periods read Yahoo (60 days of 5-minute bars at most; 5 years of daily bars for a
  2-year test, 10 for a 5-year one). Bars before the period warm up the averages; only trades entered in it count. When the source has less history than
  asked, the result says "Asked 60 days, got 41". A summary table on top lists every bot run so far. The backtest
  uses each bot's trailing stop and "Sell when the setup fails" settings, and the wash-sale wait when that's on.
- Spending caps (`src/core/limits.ts`): Settings caps the new money all bots together put in per calendar day, week
  (from Monday) and month, Eastern time; each bot (Bots tab → Limits) can add a budget (most it has in the market at
  once, at cost), its own day, week and month caps, most open trades and most trades a day. Working entries count at
  their limit price, filled ones at what they cost; a sale doesn't refill a cap. A proposal that would go over a money
  cap is made smaller, or not made, and approval re-checks with the reason. The Dashboard shows a bar per cap.
- Loss rules (Settings → Loss rules, up to 30, like CryptoTrade's): each covers all bots, one bot or one stock, over
  today, this week or this month, with a most it may lose. Count "Only the loss inside the window" (default) counts
  what trades gained or lost since the window started (a trade from before it is measured from the close before the
  window, plus commissions in it); "Whole trade" counts each trade's whole P&L, so a daily rule can sell a swing trade
  at the start of a day for a loss made on earlier days. A reached rule stops new trades it covers until the window
  ends (prices recovering don't lift it; editing or turning off the rule does) and cancels the buy orders of its
  unfilled entries, keeping their stop and target. With "Also sell" ticked, it also sells the trades it covers at market,
  without asking, during market hours, at most once per window: saving that rule is your standing instruction, and a
  save that would sell at once, or whose loss can't be worked out yet (TWS off, prices not in), asks you to confirm.
  Several rules reached together sell each trade once, and a trade another exit already sold is left alone.
- Avoid wash sales (Settings): after an app trade closes at a loss, no bot buys that stock for 31 days, and the next
  stocks take its place in daily, most-traded and shortlisted lists. It sees only this account's app trades: buys by
  hand or in another account (an IRA) still count for the IRS. Not tax advice.
- Exits per bot (Bots tab → Limits): "Trailing stop" sends the protective stop as a TWS trailing stop that trails by
  the trade's starting risk (entry minus stop). "Sell when the setup fails" (intraday bots) sells at market when a
  5-minute bar closes against the setup after the entry: back inside the opening range (opening-range breakout),
  back below VWAP (VWAP reclaim, momentum, gap and go), or below the slow average (intraday trend pullback).
- `src/core/risk.ts`: position size and the hard limits, enforced on the server before every order: per position,
  total, risk per trade, daily loss, trades per day (6 by default, 1 to 50 in Settings; here and in a bot's "most
  trades a day", a trade cancelled before any of it filled doesn't count), proposal age (swing proposals expire at 3:58 pm ET) and
  price drift, one trade per symbol, the
  pattern-day-trader rule, paper-only unless unlocked, kill switch.
- `server/engine.ts`: scanner (every 5 minutes in market hours by default, or 10, 15, 30 or 60 as chosen on the Proposals tab, which counts down to the next scan; swing bots after 3:30 pm ET), approvals, trade
  tracking against TWS, intraday exits at 3:55 pm ET, kill switch (cancels unfilled entries, keeps stops), Flatten.
  Close (Trades tab) sells one trade at market under its own reference, cancelling its orders. A trade sold by hand
  in TWS is noticed when its shares are gone but its stop and target still work for 15 s: they are cancelled, the
  trade closes as "Sold in TWS (outside the app)", and the unreferenced sells of that symbol made after it opened are
  recorded against it (up to its unsold shares), so its P&L counts.
  Swing exits at 3:50 pm ET: a swing trade held since an earlier day is sold at market when its strategy's exit
  rule fires on today's bar, or once it has been held its most days (the same rules the backtest uses). Its stop
  and target are cancelled first. These run whatever the kill switch says, and an exit that didn't fill is sent
  again the next day. A check missed while the app or TWS was down is not made up later.
- Portfolio tab (`src/core/portfolio.ts`): every position TWS holds, split between the app's open trades (tagged
  Bot or Auto, with the bot's name) and your own shares (anything beyond them: bought in TWS or before the app), with
  each position's working orders (type, stop, limit, status) tagged the same way; Working orders lists them all.
  Order references tell them apart: `mt:<trade>` and `mt:auto:<trade>` are the app's trades, `mt:own:` is yours,
  placed from the app, and an empty reference is yours, placed in TWS. For your own shares you can:
  - put a stop and a target on them (good until cancelled, one cancels the other, `POST /api/own/protect`);
  - cancel an order of yours (`POST /api/orders/:id/cancel`); the app's orders close with their trade instead;
  - have an approval bot with an exit rule (the swing bots) watch them (`PUT /api/own/watch`): from 3:50 pm ET it runs
    its exit rule on today's daily bar with your average cost as the entry and, when it fires, makes a sell proposal
    (once a day, open until the close). Nothing of yours is sold until you approve it; the sale is at market, at most
    the shares you still hold, and the kill switch doesn't block it.
- Halts, delistings and mergers: TWS cancels open orders on a stock that is halted or delisted, or has a corporate
  action pending. An open trade that holds shares with none of its sells working for a minute is flagged (one warning
  in the log, a note on its Portfolio row) and can be protected again from there (`POST /api/trades/:id/protect`):
  a new stop and target under the trade's own reference. Your own shares are flagged the same way when the sells of
  yours last seen on them stop working without filling (`POST /api/own/dismiss` clears it). A trade whose shares leave
  the account with no sale recorded is closed after a minute with that note and its P&L unknown. A stock that appears
  without a buy within a week of that (or a day before) is named in the note as its likely successor, since the TWS
  API doesn't report corporate actions; the new stock itself shows as yours, with IB's carried-over cost.
- Results: `src/core/pnl.ts` turns fills into each trade's average entry and exit and its P&L after IBKR fixed
  commissions (what TWS reports, else $0.005 a share with a $1 minimum). Every minute the engine reads today's
  executions from TWS and keeps those whose order reference is the app's (`mt:<trade>`, `mt:<trade>:exit`,
  `mt:<trade>:close`), each once. Open trades are valued at the market price TWS sends with its portfolio updates (about every 3 minutes); while an open trade has no price (TWS off, or just connected) no point is saved and the chart's right-hand end shows the last saved point. A trade is booked only when the shares sold match the shares bought; otherwise it shows "Fills incomplete" and is left out. Flatten sells each trade under its own order reference, so its fills are recorded too. A point with each bot's P&L is saved
  every 5 minutes while the market is open and once after the close, per IBKR account, so paper and live never mix;
  `GET /api/pnl?range=1D|1W|1M|All` serves them to the Dashboard's chart. TWS only reports a day's executions that
  same day: a trade that filled while the app was off shows "Fill not recorded" and is left out of the totals.
- Why each trade happened (`src/core/tradeWhy.ts`): under each row in Trades, a Bought line (the signal's reasons,
  saved on the trade when the order is placed, for approval and auto-bot trades alike) and a line for how it ended.
  A trade closed by its own bracket says "Stop hit" or "Target reached" with the sell price, read from the average
  sell fill (at or nearer the stop is the stop); other exits keep their note ("Closed at 3:55 pm", "Sold in TWS").
  The label is Sold once a sale is recorded, Selling while an exit is on its way, Ended when the trade closed with
  no sale recorded, Cancelled when the entry never filled.
- Proposals tab: the scanner (on/off, Scan now, last scan), the proposals waiting for you with Approve and send or Skip,
  and the last 20 decisions. The tab shows how many are waiting, and so does a line on the Dashboard.
- Dashboard: tiles (P&L of all bots, today, open positions, account, outlook), the P&L chart with a line per
  bot plus "All bots", and a card per bot with its week's trend, booked and open P&L, win rate and trades. The look
  (colours, light and dark themes, tiles, tabs) comes from CryptoTrade; the tokens are in `src/style.css`.
- Layout: pages use the full window width. Cards sit in grids, and some pages use two columns. Long pages are split
  into sub-tabs (`src/components/SubTabs.vue`; arrow keys move between them):
  - Bots: Intraday, Swing, New bot.
  - Groups: Your groups, Daily lists, Most traded, Index lists.
  - News: Outlook, Headlines, Skipped for bad news.
  - Auto: Overview, Bots, Limits, Backtest.
  - Trades & log: Bot trades (filter: All, Approval, Auto), Activity log.
  - Settings: Limits and caps, Loss rules, News rules, Scanning, Connection and live, AI advisor.

  The page and sub-tab are kept in the address (`#settings/rules`, see `src/core/nav.ts`), so reload, Back and
  bookmarks return to them.
- Auto-bots (`src/core/auto.ts`, `autoBars.ts`, `autoStrategies.ts`, `autoBacktest.ts`, `server/auto.ts`, Auto tab):
  - What they trade: two daily lists rebuilt from the TWS scanner with the other daily lists (9:35 and 10:30 am ET):
    "Auto: busy $1 to $5" and "Auto: busy $10 to $30" (Groups → Daily lists, filters editable). Each day's lists are
    saved, so backtests replay what was really on them.
  - Data: real-time 5-second bars and bid/ask for up to 20 symbols (held ones first), built into 1-minute bars and
    read 2 s after each minute closes; the last 2 hours of 1-minute history start each symbol. Real-time market data
    in TWS is required: on delayed data they never trade.
  - Strategies (long only): VWAP reclaim, micro breakout, dip in an uptrend; each on each list, six bots, all off.
  - Lists (Auto → Lists): per scanner list, stocks always included (first) and never included (a block beats a pin),
    and your own auto list. Any bot can be pointed at any list while it's off; only lists an enabled bot uses are
    streamed. On your list the spread limit follows the price (1% under $5, 0.15% from $5). Backtests use today's
    pins and blocks, and today's version of your list for every day.
  - Before every entry: the gate (not halted, TWS connected, real-time data, 9:35 am to 3:45 pm ET, paper or the live
    conditions), the auto limits, no trade already in the symbol, no 15-minute pause after a loss on it, and the fee
    check (spread within the list's limit; profit at the target after IBKR fees and the spread at least the minimum).
    Skipped setups are counted on the Overview.
  - Orders: a bracket with a limit buy at the ask plus 0.1% or 1 cent, reference `mt:auto:<trade>`; the fee check and the
    size use that limit. Unfilled after 30 s, the entry is cancelled, and the trade is settled from the entry's final
    fill once TWS confirms the cancel: none cancels it; some keeps those shares with the stop and target resized (sold
    at market when they can't be). A position is sold at market after the hold limit (20 min by default) and at
    3:55 pm ET; the auto engine alone sends these exits, each once. Backup stop: when a held stock has traded under
    its stop for 15 s and TWS has not sold (seen on a paper account: a stop that never triggered while the price fell
    13% under it), the app cancels the bracket and sells at market, and logs the stop order's TWS status. Nothing is closed until TWS has sent positions and
    orders after a (re)connect, and an open trade TWS shows no shares for keeps its stop. Exits act only on trades of
    the connected account. A minute read more than 10 s late, or from before a reconnect, is not traded.
  - Limits (Auto → Limits): money in positions, most in one, risk per trade, daily loss stop, trades an hour and a day,
    open positions, the pause after a loss, the minimum net profit, the hold limit, and the fee plan. When the daily
    loss stop is reached every auto position is sold and the auto-bots stay off until the next day, restarts included.
  - Hold limits compared (Auto → Backtest, open a run): each test also replays the same days at 5, 10, 15, 20, 30, 45
    and 60 minutes (`holdSweep` in `src/core/autoBacktest.ts`) and shows each one's result and where its trades
    ended, so you can see whether the hold limit is what loses money or the trades just move to their stops. Runs
    saved before this show it after the test is run again.
  - Two pools: approval bots and auto-bots are judged only on their own trades (`trades.mode`). The approval daily
    loss stop, money total, caps, loss rules, wash-sale blocks, trades a day and day-trade count leave auto trades out,
    and the approval daily loss stop now uses the approval trades' own P&L instead of TWS's whole-account figure.
    Nothing caps the two together. Flatten and the kill switch still cover both; Flatten and Auto → Stop all also switch
    the auto-bots off (the daily loss stop pauses them for the day without switching them off). A settings save never
    changes the auto settings: they change only on the Auto page.
  - Live: auto-bots trade a live account only when live trading is unlocked in Settings, "Let auto-bots trade live" is
    on (type AUTO LIVE), and the account holds at least $25,000 (day-trade rule). A bot can only be switched on for
    live with a backtest in the last 30 days that made money after fees and 5 paper trading days that made money; this
    is checked again before every live entry.
    Frequent losing trades on a live account create wash sales for tax purposes.
  - Backtest (Auto → Backtest): the last 20 weekdays of 1-minute history from TWS, read 10 s apart (IBKR pacing), with
    the live sizing and fee check, half the list's spread limit as the spread, and the stop assumed when a bar touches
    both stop and target.
- News (`src/core/news.ts`, `server/news.ts`, News tab): every 15 minutes on weekdays from 7 am to 4:30 pm ET the
  app reads Yahoo Finance's free headline feed for the market (S&P 500, Dow, Nasdaq), the market movers (Settings),
  every held stock and the stocks the bots watch (40 a round, in turn), plus the crypto mood (alternative.me Fear &
  Greed, CoinGecko prices). Headlines are kept 14 days. Each headline scores the sum of the news rules it matches
  (Settings → News rules: words or phrases with a weight from −5 to +5, whole words, any case). A stock with a
  headline at or below the bad-news score (−3 to start) in the last day (on Mondays, since Friday) is skipped by every bot, and approving one
  of its proposals is blocked, naming the headline.
- The outlook dial (News tab, Dashboard tile): Bullish, Neutral, Cautious or Risk-off. Bullish and Neutral trade as
  usual. Cautious scales risk per trade and the largest position (50% to start) and pauses bots styled Aggressive.
  Risk-off makes no new proposals and blocks approvals; open trades keep their stops and targets. The market score
  (market-wide headlines of the last day plus the crypto mood) suggests a level; you set it. With "Move toward
  caution on its own" ticked, the app lowers the dial when the news suggests a more careful level, and logs why. It
  never raises the dial by itself. Backtests ignore news.
- AI advisor (`src/core/advice.ts`, `server/advisor.ts`, Advisor tab): with your own key for one of Claude
  (Anthropic), OpenAI, Google Gemini, xAI, Mistral, DeepSeek, Groq, or OpenRouter (Settings → AI
  advisor; `src/core/aiProviders.ts` lists them; Claude goes through Anthropic's SDK, the others through their
  OpenAI-style chat API, with plain JSON when a model can't take the answer's schema; a key is kept in the database
  on this PC, sent only to its own service, never sent back to the page or logged), it reads
  each bot's settings, its trades and proposals as totals (swing bots: the last 90 days; intraday bots: the last 10, so the stretch they are tested on stays unseen), your recent backtests, the limits, the
  outlook and headlines, and its own earlier advice, then suggests changes: a bot's numbers, risk share, style,
  groups, exits, budget or on/off, or a limit. Each change to how a bot trades is backtested next to the bot as it is
  on an older stretch the AI wasn't shown (intraday: 60 to 10 days ago; swing: 5 to 2 years ago). Nothing changes
  until you press Apply; a change that loosens risk (a bigger limit or cap, a larger risk share, a bot turned on,
  stocks let back in or added, a protective exit turned off) asks once more and says by how much.
  It reads the auto-bots too: their numbers and limits, their closed trades by exit (30 days), and each one's latest
  20-day test with its exits and the hold limits compared. It can suggest an auto-bot's number, its on/off switch or
  an auto limit (never the master switch or live trading); these are applied the way the Auto tab applies them. No
  older 1-minute history is kept, so such a change is replayed on the same stock-days as the bot's latest 20-day
  test, the days the AI read, and the card says so: it shows what the change does there, not that it holds up.
  Every answer has a Hold limit section the app works out itself (`src/core/holdAdvice.ts`), so the AI can't skip it:
  the auto-bots switched on (all of them when none is) replayed together at each hold limit on those same stock-days.
  It recommends another limit only when that one did better in both the older and the newer half of the days, with an
  Apply button, and says so when the bots still lose at it. Under 20 trades or 4 days it judges nothing. The replay
  ignores the most open positions, which longer holds keep filled for longer.
- `server/ib.ts`: TWS socket API via `@stoqey/ib`. `server/yahoo.ts`: Yahoo Finance bars (unofficial) for backtests
  and as the fallback when TWS isn't connected, and dividends: income bots read each symbol's last two years of
  dividends from Yahoo once a day, and skip a symbol whose dividends can't be read.
- `data/microtrader.db`: settings, proposals, trades and their fills, P&L points, headlines, saved backtests, advice, the advisor keys, log (not in git). Before a database upgrade the old file is
  copied to `data/backup-<day>-v<version>.db`.

Not investment advice. Backtests over a short, unusual stretch don't predict results. Orders go out only when you
approve a proposal, except the exits you set up in advance: stops and targets, the 3:55 pm intraday exit, swing exits,
"Sell when the setup fails", and loss rules with "Also sell".
