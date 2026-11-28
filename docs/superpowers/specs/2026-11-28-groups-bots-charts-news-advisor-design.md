# Microtrader: ticker groups, your own bots, live charts, news outlook, AI advisor

Date: 2026-11-28. Status: draft for approval.

## Why

Microtrader today has five fixed bots, a hand-typed watchlist of up to 30 symbols, and no view of how the bots are doing
over time. The owner wants the app to do more of the legwork while they keep the final say:

- point bots at whole groups of stocks (an ETF's holdings, an index) instead of typing each symbol;
- add their own bots, including more aggressive, more conservative and income-oriented ones;
- see live charts of what is happening and the trend of each bot;
- let news (stock and crypto) shift the market outlook, because events like the NVIDIA CEO news move the whole market;
- have an AI advisor (Claude, or GitHub's models through a GitHub token) analyze the bots' performance over time and
  suggest changes, including to risk limits, that could give better returns.

The owner likes CryptoTrade's interface (`E:\Projects\CryptoTrade\code\src\client`) and wants it reused where it fits,
designed with their ui-ux-playbook skill.

## Goals

1. Ticker groups the bots can scan, built-in and user-made.
2. Bots as user-created instances of strategies, with style labels and new strategies for each style.
3. A dashboard with live charts: P&L over time per bot and for all bots, and a card per bot with its trend.
4. A news feed and a market-outlook dial that the bots obey.
5. An AI advisor that reads performance, backtests its own suggestions, and offers one-click Apply.

## Non-goals

- Options (covered calls and the like). "Income" means dividend-paying stocks, bought with the existing bracket orders.
- Short selling. Bots stay long only.
- Paid data feeds. Everything works on free sources; a paid news key may be added later.
- Running on the network. The site stays this-PC-only.
- Replacing the backend with CryptoTrade's .NET stack, or merging the two apps.

## Anti-goals (would make this a failure even if it works)

- Anything that sends an order without the owner's approval. Every entry stays a proposal the owner approves; the
  outlook dial and the advisor can only make the bots more careful on their own, never less.
- The advisor changing settings by itself. It suggests; the owner clicks Apply on each suggestion.
- Suggestions tuned to look great on the past that are presented as reliable. The advisor must test on a different
  stretch of time than it tuned on and say plainly when the evidence is thin.
- Breaking the existing safety checks in `src/core/risk.ts` or the paper-first lock.
- Exceeding TWS's historical-data pacing so that TWS starts refusing requests during market hours.

## Constraints

- Stack stays as is: Vue 3 + TypeScript front end, Node server running inside `vite preview` (`server/*.ts`),
  SQLite through `node:sqlite` in `data/microtrader.db`, deployed with `deploy/deploy-iis.ps1`.
- TWS historical data pacing: about 60 requests per 10 minutes. Yahoo's chart endpoint is unofficial and rate-limits.
- Intraday bots scan every 5 minutes; swing bots read daily bars near the close (after 3:30 pm ET).
- The trades table has no fill prices today (`server/db.ts`). TWS order status carries `avgFillPrice`
  (`server/ib.ts`), so fills can be recorded.
- API keys stay on this PC. They are never sent to the browser after saving (the page only learns whether a key is set).

## Approaches considered

1. **Extend Microtrader in place (chosen).** Keep one Vue + Node app; port CryptoTrade's LineChart, Sparkline,
   BotCard, BotEditor and AdvisorPanel from JavaScript to TypeScript, and its colour tokens from `style.css`. Least
   work, keeps the existing risk checks and tests, and the IIS deploy is unchanged.
2. Rebuild on CryptoTrade's .NET backend to share the advisor and loss-limit code. Rejected: rewrites the TWS
   connection, bots and backtester before any new feature exists, and discards the existing tests.
3. Merge into CryptoTrade as one app. Rejected: two brokers and two market calendars in one process; a fault in one
   stops both.

The owner picked approach 1.

## Design

Built in this order; each part ships and works on its own.

### 1. Ticker groups

- A group has an id, a name, a kind (`builtin`, `custom` or `daily`), its symbols, and when it was last refreshed.
- **Daily groups (owner's decision):** made fresh each trading morning from TWS's market scanner (which doesn't count
  against the historical-data pacing), for example top % gainers with a gap at the open and hot-by-volume, filtered by
  price and average volume the owner can set. Rebuilt shortly after 9:30 ET and again mid-morning; capped at the top
  30. Meant for the aggressive intraday bots. The scan budget counts a daily group at its cap, so the Bots page check
  works even though its members change. When TWS isn't connected, the daily group keeps the previous day's list and
  says so. Each day's list is kept, so backtests and the advisor can see what the bot was looking at.
- Built-in groups ship as saved lists: Dow 30, QQQ top holdings, S&P 500, the S&P sector ETFs' holdings (XLK, XLF,
  XLE, XLV, …), and a few themes (for example AI and chips, small-cap movers, dividend payers). A Refresh button
  updates a built-in group from the fund issuer's published holdings file where one exists; if refresh fails, the
  saved list stays.
- Custom groups are made and edited by the owner: type symbols, or start from a built-in group and edit.
- The old free-typed watchlist becomes one custom group, "My watchlist", migrated from the saved settings.
- A bot watches one or more groups plus any extra symbols, minus any excluded symbols.
- **Scan budget.** Intraday bots together may scan at most about 30 distinct symbols per 5-minute scan; the Bots page
  shows the count and refuses to save a selection over budget, with the reason.
- **Large groups for swing bots (two-stage, Claude's call).** Swing bots still decide near the close on today's bar.
  Stage 1, overnight or before the open: read the completed daily bars for every symbol in the bot's groups (once per
  day per symbol, spread out to stay inside the pacing limits; cached) and shortlist the symbols within reach of a
  setup (for example RSI already low, price near the 50-day average). Stage 2, from 3:30 pm ET: fetch fresh bars only
  for the shortlist, capped at about 40 symbols across all swing bots, and evaluate as today. The Bots page shows the
  shortlist and how many symbols it was cut from.
- **Swing proposals stay open until 3:58 pm ET** on the day they are made, instead of the general proposal expiry, so a
  batch of near-close proposals can be read and approved. Price-drift checks still apply at approval.
- QQQ stays the market gauge and is not traded unless a bot lists it explicitly.

### 2. Your own bots and new strategies

- Split "strategy" (code: rules, parameters, evaluate) from "bot" (owner's instance: name, strategy, style label,
  parameters, groups/symbols, enabled). The five existing bots become five bot instances of their strategies, keeping
  their current settings.
- The Bots page gets **New bot**: pick a strategy, name it, adjust numbers, choose groups. Bots can be duplicated,
  edited and deleted. Deleting a bot with open trades is refused until they close.
- Every bot carries a style label: **aggressive**, **balanced**, **conservative** or **income**. A strategy suggests
  a style and starting numbers per style (aggressive: tighter entries, larger reward multiple, more trades;
  conservative: trend filter required, wider stops, smaller size).
- New strategies, at least one per style:
  - aggressive: momentum breakout on relative volume (intraday), gap-and-go continuation (intraday);
  - conservative: pullback to the 50-day average in an uptrend (swing), 200-day trend-following (swing);
  - income: buy quality dividend payers on a pullback in an uptrend, held for days to weeks (swing), using dividend
    yield as a filter where the data source provides it.
- Each bot may have its own risk multiplier (0.25× to 1×) applied to the global risk per trade, so a conservative bot
  risks less. Global limits in `risk.ts` always cap every bot.
- Proposals and trades record the bot instance id, so performance is per bot.

### 3. Live charts and the CryptoTrade look

- Record fills: when an entry or exit fills, store the fill price and time on the trade (from TWS `avgFillPrice`) and
  compute realised P&L after IBKR fixed commissions. Open trades show unrealised P&L from TWS positions.
- Store a P&L point per bot every few minutes during market hours (and one at each close), so charts show history.
- Dashboard: tiles (P&L, booked, open positions, market outlook), a P&L-over-time line chart with a line per bot plus
  "All bots" and ranges 1D / 1W / 1M / All, and a card per bot with a sparkline, P&L, win rate, trade count and open
  trades. Data updates live while the page is open (polling `/api/state` as today, or server-sent events; builder's
  call).
- Visual style from CryptoTrade: its colour tokens, light and dark themes, tiles, tabs, cards and series colours.
  Design each screen with the ui-ux-playbook skill.
- Tabs: Dashboard, Bots, Groups, Backtest, News, Advisor, Trades & log, Settings.

### 4. News and market outlook

- Sources (free): Yahoo Finance headlines per symbol (RSS) for symbols the bots watch and hold; market-wide headlines;
  crypto mood from CoinGecko trending coins and price moves for BTC and ETH, and the crypto Fear & Greed index.
  Fetched on a schedule (every 10–15 minutes in market hours) and cached in the database.
- Heuristics turn headlines into signals: keyword and source rules with weights the owner can edit (for example
  "downgrade", "guidance cut", "SEC", "halt" as negative for that symbol; mega-cap leaders such as NVIDIA, Apple,
  Microsoft and the Fed as market-wide). The rules and their weights live in Settings.
- **Market outlook dial:** Bullish, Neutral, Cautious, Risk-off. Effects:
  - Bullish and Neutral: normal sizes.
  - Cautious: position size and risk per trade scaled down (default 50%, adjustable); aggressive bots paused.
  - Risk-off: no new proposals; open trades keep their stops and targets.
- The app **suggests** a dial change when the heuristics cross a threshold; the owner confirms it with one click. The
  app may move the dial toward caution on its own only if the owner turns that on; it never moves it toward risk on
  its own.
- **Symbol-specific bad news** (a negative headline score for that symbol within the last day): bots skip that symbol
  automatically, and the skip shows on the News tab with the headline.
- News tab: headlines with their scores and which rule matched, the dial with its history, and the crypto mood.
- Backtests ignore news (no historical headlines); the page says so.

### 5. AI advisor

- Providers: **Claude** (Anthropic API, owner's key) and **GitHub Models** (GitHub token with models access). The
  owner pastes keys in Settings and picks a provider and model from a list; the model list comes from each provider
  where it can be fetched, with a built-in fallback list.
- Keys are stored in the local database, never returned to the browser, and never written to logs.
- On request (an Ask button, like CryptoTrade), the server gathers: each bot's settings and style, its trades and P&L
  over time, approved and rejected proposals, saved backtests, the current limits, the outlook dial history and recent
  news signals, and the advisor's own earlier suggestions and how they turned out.
- The advisor answers with structured suggestions, each one a concrete change (a bot parameter, a bot's groups or
  symbols, enabling or pausing a bot, a style change, a risk limit) plus its reasoning.
- Before showing a suggestion that changes a bot's numbers, the server backtests the change against the current
  settings on a period it was not tuned on, and shows before-and-after numbers. Suggestions it cannot test (risk
  limits, news rules) are marked "not tested".
- Each suggestion has **Apply** and **Dismiss**. Apply goes through the same settings validation as a manual change.
  A suggestion that loosens a risk limit asks for an extra confirmation stating the larger possible loss.
- The advisor says when there are too few trades to judge, and states that its advice is not a promise of profit.
- History of advice and what was applied is kept and shown, as in CryptoTrade's Advisor tab.

## Decided by the owner

- Approach 1 (extend in place).
- Build order: groups, bots, charts and look, news and outlook, advisor.
- The advisor may suggest risk-limit changes.
- News: outlook dial; app suggests, owner confirms; symbol bad news skips that symbol automatically.
- Reuse CryptoTrade's UI; design with the ui-ux-playbook skill.
- Aggressive bots scan a fresh daily list from TWS's market scanner, not only saved lists.

## Calls made by Claude (owner may correct)

- Built-in groups as saved lists with Refresh, not live lookups.
- Intraday scan budget of about 30 symbols; swing bots may scan large groups.
- Income = dividend payers on stock, no options.
- Free news sources only; editable keyword heuristics.
- Copilot through GitHub Models with a GitHub token.
- Keys stored in the local database, not a file.
- Big groups for swing bots: overnight shortlist, then fresh bars from 3:30 pm for at most about 40 symbols.
- Swing proposals stay open until 3:58 pm ET on their day.
- P&L history is kept per account, so paper and live results never mix.

## Left to the builder

- Exact strategy rules and default numbers for the new strategies, within the styles above.
- Database schema and migration of existing settings, proposals and trades to bot instances.
- Polling vs server-sent events for live updates; chart implementation (port CryptoTrade's SVG charts).
- The heuristic scoring formula and thresholds, as long as they are visible and editable.
- The advisor prompt and the structured-output format; which period to tune on and which to test on.
- How built-in group lists are refreshed (which issuer files, how parsed).
