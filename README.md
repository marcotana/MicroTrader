# Microtrader

Local-only trading bots for an Interactive Brokers account, through Trader Workstation (TWS). Bots scan the ticker groups
you pick for them and **propose** bracket orders (a limit buy with a stop and a target attached); nothing is bought until you press
Approve. Paper account first: orders to a live account are blocked until you unlock it in Settings.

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
(not elevated) and also starts the server at logon. Every step checks what's already there, so it's safe to run again.

The deployed server and `npm run dev` each run the bots engine and connect to TWS with the same client id: run one of
them at a time. The site refuses requests that don't come from this PC (IIS rule and the API's host check).

## How it works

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
  9:35 and 10:30 am ET, 5–50 rows each), and index lists (S&P 500 with its 11 sectors, S&P 400, S&P 600).
  Settings → Scan limits caps the symbols scanned (100 intraday and 100 swing by default, at most 200): the
  intraday limit is shared by every intraday bot that's on, a daily list counts at its size, and Save is refused
  over it. Swing bots keep a morning shortlist that ranks the whole universe on Yahoo daily bars by how close each
  stock is to a setup. To stay inside IBKR's request pacing, each symbol's bars are read in full once a day; later
  scans ask only for the last hour (5-minute bars) or the last 5 days (daily bars) and merge them in.
- `server/indexes.ts`: downloads index members from Wikipedia, at most once a day and only when a list is over 30
  days old. A failed or short download keeps the previous list and says so.
- `src/core/backtest.ts`: replays a bot on past bars (entry at the next bar's open, stop before target inside a bar,
  slippage and IBKR fixed commissions). Backtest tab.
- `src/core/risk.ts`: position size and the hard limits, enforced on the server before every order: per position,
  total, risk per trade, daily loss, trades per day, proposal age (swing proposals expire at 3:58 pm ET) and
  price drift, one trade per symbol, the
  pattern-day-trader rule, paper-only unless unlocked, kill switch.
- `server/engine.ts`: scanner (every 5 minutes in market hours; swing bots after 3:30 pm ET), approvals, trade
  tracking against TWS, intraday exits at 3:55 pm ET, kill switch (cancels unfilled entries, keeps stops), Flatten.
  Swing exits at 3:50 pm ET: a swing trade held since an earlier day is sold at market when its strategy's exit
  rule fires on today's bar, or once it has been held its most days (the same rules the backtest uses). Its stop
  and target are cancelled first. These run whatever the kill switch says, and an exit that didn't fill is sent
  again the next day. A check missed while the app or TWS was down is not made up later.
- Results: `src/core/pnl.ts` turns fills into each trade's average entry and exit and its P&L after IBKR fixed
  commissions (what TWS reports, else $0.005 a share with a $1 minimum). Every minute the engine reads today's
  executions from TWS and keeps those whose order reference is the app's (`mt:<trade>`, `mt:<trade>:exit`,
  `mt:<trade>:close`), each once. Open trades are valued at the market price TWS sends with its portfolio updates (about every 3 minutes); while an open trade has no price (TWS off, or just connected) no point is saved and the chart's right-hand end shows the last saved point. A trade is booked only when the shares sold match the shares bought; otherwise it shows "Fills incomplete" and is left out. Flatten sells each trade under its own order reference, so its fills are recorded too. A point with each bot's P&L is saved
  every 5 minutes while the market is open and once after the close, per IBKR account, so paper and live never mix;
  `GET /api/pnl?range=1D|1W|1M|All` serves them to the Dashboard's chart. TWS only reports a day's executions that
  same day: a trade that filled while the app was off shows "Fill not recorded" and is left out of the totals.
- Dashboard: tiles (P&L of all bots, today, open positions, account), your proposals, the P&L chart with a line per
  bot plus "All bots", and a card per bot with its week's trend, booked and open P&L, win rate and trades. The look
  (colours, light and dark themes, tiles, tabs) comes from CryptoTrade; the tokens are in `src/style.css`.
- `server/ib.ts`: TWS socket API via `@stoqey/ib`. `server/yahoo.ts`: Yahoo Finance bars (unofficial) for backtests
  and as the fallback when TWS isn't connected, and dividends: income bots read each symbol's last two years of
  dividends from Yahoo once a day, and skip a symbol whose dividends can't be read.
- `data/microtrader.db`: settings, proposals, trades and their fills, P&L points, log (not in git). Before a database upgrade the old file is
  copied to `data/backup-<day>-v<version>.db`.

Not investment advice. Backtests over a short, unusual stretch don't predict results.
