# Microtrader: news and market outlook, AI advisor

Date: 2026-11-29. Builds projects 4 and 5 of `2026-11-28-groups-bots-charts-news-advisor-design.md`. The owner asked
to "build AI, news and outlook"; that spec's sections 4 and 5, its anti-goals and its decisions stand. This document
records how they are built and the calls Claude made where that spec left them to the builder.

## Why

News moves the market: when a mega-cap leader or the Fed makes headlines, every bot is exposed at once. The owner
wants the app to read the news, suggest how careful the bots should be, skip stocks with bad news, and have an AI read
the bots' record and suggest changes it has tested, all without the app ever trading or loosening risk on its own.

## Goals

1. Free headlines for watched and held stocks, plus market-wide and crypto mood, scored by rules the owner can edit.
2. A market-outlook dial (Bullish, Neutral, Cautious, Risk-off) that the bots obey. The app suggests a change and the
   owner confirms; with "Move toward caution on its own" on, it may lower the dial by itself, never raise it.
3. A stock with bad news in the last day is skipped by the bots, and the News tab says why.
4. An AI advisor (Claude with the owner's Anthropic key, or GitHub Models with a GitHub token) that answers with
   concrete suggestions, each backtested on a stretch of time it was not shown, with Apply and Dismiss.

## Non-goals

- Paid news feeds, news in backtests (no historical headlines; the Backtest page says so), sentiment models.
- The advisor changing anything by itself, or suggesting loss rules, news rules or connection settings.

## Anti-goals

- An order sent without approval because of news or advice. The dial and the advisor can only make bots more careful
  on their own.
- A key leaving this PC other than to its own provider, being sent to the page after saving, or written to the log.
- A suggestion shown as tested on the same data it was tuned on.

## Constraints

- Yahoo's RSS headline feed (`feeds.finance.yahoo.com/rss/2.0/headline?s=SYM`) is unofficial and gives no symbol per
  item when several are asked at once, so each stock is its own read, paced like the other Yahoo reads.
- CoinGecko (BTC and ETH 24-hour change, trending coins) and alternative.me (crypto Fear & Greed) are free and keyless.
- Claude is called through the official `@anthropic-ai/sdk`; GitHub Models is OpenAI-compatible and called with fetch.

## Approaches considered

1. **Server modules beside the engine (chosen).** `server/news.ts` and `server/advisor.ts` own their schedules,
   tables and API routes; pure scoring, dial and suggestion logic lives in `src/core/news.ts` and
   `src/core/advice.ts` with unit tests; the engine asks one function, `newsGate()`, what the dial and bad news allow.
   Keeps `engine.ts` (1,265 lines) from growing much and keeps the logic testable without TWS or the network.
2. Everything inside the engine. Rejected: the engine is already the largest file, and news and the advisor share
   nothing with order handling except the gate.
3. Run the advisor through the Claude Agent SDK with tools to read the database. Rejected: the context fits in one
   request, one call is cheaper and easier to test, and tool access to the database adds risk for no gain.

## Design

### News

- **What is read:** every 15 minutes on weekdays from 7:00 am to 4:30 pm ET, and on "Refresh now": the stocks with
  open trades, then the stocks the enabled bots watch (intraday lists, swing shortlists), at most 40 per round,
  rotating through the rest on later rounds; the market feed (`^GSPC,^DJI,^IXIC`); one feed per "market mover"
  (default NVDA, AAPL, MSFT, AMZN, GOOGL, META, TSLA); and the crypto mood. Headlines are kept 14 days.
- **Rules** (Settings → News rules, up to 60): a word or phrase (whole words, any case) and a weight from −5 to +5.
  Defaults include downgrade −2, guidance cut −3, misses estimates −2, SEC probe −3, investigation −2, halt −3,
  lawsuit −1, recall −2, bankruptcy −5, upgrade +2, beats estimates +2, raises guidance +2, record revenue +1,
  rate cut +2, rate hike −2, recession −3, tariff −2, plus "Fed" and the movers' names as market words. A headline's
  score is the sum of the rules it matches, each rule once.
- **Market-wide headlines:** every headline from the market feed or a mover's feed, and any headline that matches a
  rule marked "market". The market score is the sum of the last 24 hours' market-wide scores plus the crypto part:
  Fear & Greed under 25 counts −1 and over 75 counts +1, and BTC down more than 5% in 24 hours counts −1, each times a
  crypto weight (default 1, 0 to turn crypto off).
- **Suggested dial** from the market score, thresholds editable: +4 or more Bullish, above −4 Neutral, above −10
  Cautious, else Risk-off.
- **Bad news:** a stock with a headline scoring −3 or lower (editable) in the last 24 hours is skipped by every bot
  and blocked at approval, with the headline as the reason.

### Outlook dial

- Stored apart from Settings (like the kill switch), with its history: when, the level, who set it (you, or the app
  moving toward caution), and the market score then.
- Effects: Bullish and Neutral change nothing. Cautious scales the per-trade risk and the largest position by 50%
  (editable, 10–90%) and pauses bots styled Aggressive. Risk-off makes no new proposals. Open trades keep their stops
  and targets either way. Approval re-checks: under Risk-off nothing is approved; under Cautious an Aggressive bot's
  proposal, or one bigger than the scaled size, is blocked with the reason.
- When the suggestion differs from the dial the News tab and the Dashboard tile show "Suggested: Cautious (market
  score −6)" with Apply. With "Move toward caution on its own" on (off by default), a suggestion more careful than the
  dial is applied at once and logged; a less careful one always waits for the owner.

### AI advisor

- **Keys and models (Settings → AI advisor):** the provider (Claude or GitHub Models), a key per provider (stored in
  the database under its own key, never in Settings, never returned: the page only learns whether each is set), and a
  model picked from the provider's list (Anthropic's models list, GitHub's model catalog), with a built-in list when
  that can't be read. Claude defaults to Claude Opus 5.5; GitHub Models to `openai/gpt-4.1`.
- **Ask** (Advisor tab) runs in the background, one at a time, up to 8 minutes. It sends: how the app trades; each bot
  with its strategy, rules, numbers and their ranges, style, risk share, caps, exits, groups and symbol count; its
  live results by 7, 30 and 90 days (trades, win rate, P&L, by exit reason) for the account shown; approved, rejected
  and expired proposal counts; the limits, caps and loss rules; the saved backtests from the recent stretch only; the
  dial history and the last day's scored headlines; and the last three answers with what was applied and each applied
  change's bot's results since.
- **Recent stretch and held-out stretch:** intraday bots are tuned on the last 10 days and tested on the 50 before
  that (days 60 to 10 ago, the most 5-minute history Yahoo gives); swing bots are tuned on the last 2 years and tested
  on the 3 before (5 to 2 years ago). Saved backtests reaching into the held-out stretch are left out of the request.
- **Answer format** (JSON schema; Claude structured outputs, GitHub `json_schema` with a plain-JSON fallback): a short
  summary, whether there is enough data to judge, what can't be told yet, and up to 8 suggestions. Each suggestion is
  one change: a bot's number, risk share, style, on/off, groups and extra symbols, trailing stop, "sell when the setup
  fails", a bot cap, or a hard limit or all-bots cap; plus the reason and how sure it is.
- **Checking:** each suggestion is applied to a copy of the current settings through the normal settings cleaning; one
  that names an unknown bot, number or group, or that cleaning would change, is dropped and the answer says how many.
- **Testing:** a change to a bot's numbers, risk share, exits or groups is backtested on the held-out stretch against
  the bot as it is, on the same bars, and shown as before and after (trades, win rate, P&L, profit factor, deepest
  fall). Other changes show "Not tested". Tests use at most 40 symbols per bot, like the Backtest page.
- **Apply** rebuilds the change on the settings as they are then and saves through `updateSettings`, so every check a
  manual save has applies. A change that loosens risk (a higher limit or cap, a cap removed, a bigger risk share, a bot
  turned on, a bot moved off the Aggressive style, which stops it pausing under Cautious) first answers 409 with what it loosens and the larger possible loss, for example
  "This raises the most a trade may lose from $150 to $300. Apply again to confirm." Dismiss marks it dismissed.
- **History:** every answer is kept with its provider, model, tokens, suggestions, test results and what happened to
  each. The tab shows the newest answer and a list of earlier ones. Every answer shows "Not a promise of profit", and
  "Too few trades to judge" when the model says so or there are fewer than 20 closed trades and backtest trades.

## Calls made by Claude (owner may correct)

- Outlook kept apart from Settings with its own route, so a Settings page left open can't change it.
- Thresholds, weights and windows above; crypto counted lightly in the market score.
- The held-out stretch is the older one, because the newest data is what the bots trade on next and what the owner's
  own backtests mostly cover.
- Loss rules, news rules and connection settings are not advisor suggestions.
- Apply re-runs the full settings validation and asks again before any loosening.

## Left to the builder

- RSS parsing, pacing and table layout; how the News and Advisor tabs are laid out (ui-ux-playbook).
