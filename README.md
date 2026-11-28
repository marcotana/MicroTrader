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

- `src/core/bots.ts`: the five bots (opening-range breakout, VWAP reclaim, intraday trend pullback, RSI-2 snap-back,
  rebound after a deep decline). Long only; every number is a setting on the Bots tab.
- `src/core/groups.ts`: ticker groups (Groups tab). Each bot watches groups plus "Also watch" and minus "Never
  watch" symbols. Three kinds: your own lists, daily lists (today's movers from the TWS market scanner, rebuilt at
  9:35 and 10:30 am ET), and index lists (S&P 500 with its 11 sectors, S&P 400, S&P 600). Intraday bots share a
  budget of 30 symbols (TWS market-data lines); a daily list counts at its size, and Save is refused over it. Swing
  bots scan at most 40 symbols: a morning shortlist ranks the whole universe on Yahoo daily bars by how close each
  stock is to a setup.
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
- `server/ib.ts`: TWS socket API via `@stoqey/ib`. `server/yahoo.ts`: Yahoo Finance bars (unofficial) for backtests
  and as the fallback when TWS isn't connected.
- `data/microtrader.db`: settings, proposals, trades, log (not in git).

Not investment advice. Backtests over a short, unusual stretch don't predict results.
