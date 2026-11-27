# Microtrader

Local-only trading bots for an Interactive Brokers account, through Trader Workstation (TWS). Bots scan a watchlist
and **propose** bracket orders (a limit buy with a stop and a target attached); nothing is bought until you press
Approve. Paper account first: orders to a live account are blocked until you unlock it in Settings.

## Run

```
npm install
npm run dev        # http://127.0.0.1:5190 (this PC only)
npm test
```

TWS: log in with **Paper Trading**, then Configure → API → Settings: tick "Enable ActiveX and Socket Clients", socket
port 7497, untick "Read-Only API", trusted IP 127.0.0.1. Press **Connect** on the Dashboard.

## How it works

- `src/core/bots.ts`: the five bots (opening-range breakout, VWAP reclaim, intraday trend pullback, RSI-2 snap-back,
  rebound after a deep decline). Long only; every number is a setting on the Bots tab.
- `src/core/backtest.ts`: replays a bot on past bars (entry at the next bar's open, stop before target inside a bar,
  slippage and IBKR fixed commissions). Backtest tab.
- `src/core/risk.ts`: position size and the hard limits, enforced on the server before every order: per position,
  total, risk per trade, daily loss, trades per day, proposal age and price drift, one trade per symbol, the
  pattern-day-trader rule, paper-only unless unlocked, kill switch.
- `server/engine.ts`: scanner (every 5 minutes in market hours; swing bots after 3:30 pm ET), approvals, trade
  tracking against TWS, intraday exits at 3:55 pm ET, kill switch (cancels unfilled entries, keeps stops), Flatten.
- `server/ib.ts`: TWS socket API via `@stoqey/ib`. `server/yahoo.ts`: Yahoo Finance bars (unofficial) for backtests
  and as the fallback when TWS isn't connected.
- `data/microtrader.db`: settings, proposals, trades, log (not in git).

Not investment advice. Backtests over a short, unusual stretch don't predict results.
