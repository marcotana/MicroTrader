# News, outlook and AI advisor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Headlines scored by editable rules, an outlook dial the bots obey, bad-news skips, and an AI advisor whose
suggestions are backtested on held-out data and applied only by the owner.

**Architecture:** Pure logic in `src/core/news.ts` and `src/core/advice.ts`; network, schedule and tables in
`server/news.ts` and `server/advisor.ts`; the engine reads one gate for the dial and bad news. Backtesting moves from
`server/api.ts` into `server/backtests.ts` so the advisor can reuse it.

**Tech Stack:** Vue 3 + TypeScript, Node `node:sqlite`, Vitest, `@anthropic-ai/sdk` (new dependency).

**Spec:** `docs/superpowers/specs/2026-11-29-news-outlook-advisor-design.md`

## Global Constraints

- Never send an order without approval; the dial and advisor only make bots more careful on their own.
- Keys never returned to the page, never logged, never in Settings.
- Tests never touch `data/microtrader.db`; run with `npx vitest run` from PowerShell.
- Copy is plain words; persisted text in normal prose.

## Review Focus

1. A feed that answers with HTML, nothing, or malformed XML: the round keeps going and logs once.
2. A model answer that is not valid JSON or names unknown bots/keys: dropped with a count, never applied.
3. Apply after settings changed since the answer: rebuilt on current settings, same validation.
4. A key that is empty, revoked or rate-limited: a plain error on the tab, no stack in the log with the key.
5. The dial set to Risk-off while proposals are open: approval blocks them.

---

### Task 1: News scoring and dial logic (`src/core/news.ts`)

**Produces:** `NewsRule {id, words, weight, market}`, `NewsSettings {rules, movers, badScore, cautiousScale,
autoCaution, cryptoWeight, thresholds:{bullish, cautious, riskoff}}`, `DEFAULT_NEWS`, `cleanNews(raw)`,
`parseRss(xml): {title, link, at, source}[]`, `scoreHeadline(title, rules): {score, matched: string[], market: boolean}`,
`CryptoMood {fng: number|null, btc24h: number|null, eth24h: number|null, trending: string[]}`,
`cryptoScore(m, weight)`, `marketScore(headlines, crypto, s, now)`, `Outlook = 'bullish'|'neutral'|'cautious'|'riskoff'`,
`suggestOutlook(score, thresholds)`, `moreCareful(a, b)`, `badNews(headlines, s, now): Map<symbol, headline>`,
`outlookLimits(level, limits, s)`.

Tests (`src/core/news.test.ts`): rule matching whole words any case and each rule once; parseRss with CDATA and
entities; market score from market-wide headlines in 24 h plus crypto; thresholds; bad news within 24 h only;
cautious scales risk and position; cleanNews clamps and drops bad rules.

### Task 2: Tables, news service, engine gate

**Files:** `server/db.ts` (migration 6: `news`, `outlook_log`, `backtests`, `advice`), `server/news.ts`,
`server/engine.ts`, `server/api.ts`.

**Produces:** `createNews(db, engine, opts)` with `refresh()`, `view()`, `setOutlook(level, by)`, `gate()`;
engine option `gate?: () => {outlook, badNews, scale}` read in `scan` (Risk-off none, Cautious skips Aggressive bots and
sizes with `outlookLimits`, bad-news symbols skipped) and `approveNow` (same blocks). Routes: `GET /api/news`,
`POST /api/news/refresh`, `POST /api/outlook {level}`.

Tests: migration adds tables; refresh stores scored headlines from a fake fetch, once per link; auto caution lowers
and never raises; scan makes no proposals under Risk-off; skips Aggressive bots and halves size under Cautious; skips a
bad-news symbol; approval blocks under Risk-off.

### Task 3: Shared backtests with an end date

**Files:** `src/core/backtest.ts` (`to` option), `server/backtests.ts` (`runBotBacktest`), `server/api.ts`.

**Produces:** `runBotBacktest(engine, bs, {from, to, days, symbols?}) => {overall, rows, ...}` and a saved record per
Backtest-page run (`db.addBacktest`, `db.listBacktests`). `tuneWindow(style, now)` and `holdoutWindow(style, now)`.

Tests: trades entered at or after `to` aren't counted; a page run is saved; windows as in the spec.

### Task 4: Advice logic (`src/core/advice.ts`)

**Produces:** `ADVICE_SCHEMA`, `Suggestion {kind, bot, key, value, reason, confidence}`, `applySuggestion(settings, s)
=> Settings | string` (error), `loosens(before, after, s) => string | null`, `testable(s)`, `describe(s, settings)`,
`buildPrompt(ctx)`, `INSTRUCTIONS`.

Tests: each kind applies; unknown bot/key/group returns an error; values cleaning would change are refused; loosening
messages for limit up, cap removed, risk share up, bot turned on, Aggressive; tightening is not loosening.

### Task 5: Advisor service

**Files:** `server/advisor.ts`, `server/api.ts`, `package.json`.

**Produces:** `createAdvisor(db, engine, news, opts: {ask?})` with `status()`, `setKey(provider, key|null)`,
`models(provider)`, `start({provider, model})`, `apply(id, i, confirm)`, `dismiss(id, i)`. Routes `GET /api/advisor`,
`PUT /api/advisor/keys`, `GET /api/advisor/models`, `POST /api/advisor/ask`, `POST /api/advisor/:id/:i/apply|dismiss`.

Tests (fake `ask`): keys never in status; a reply is checked, tested and stored; a bad suggestion is dropped and
counted; apply saves through validation; loosening asks first; one ask at a time; a provider error becomes the status
error without the key.

### Task 6: Pages and README

News tab, Advisor tab, Settings sections (news rules and outlook options, AI advisor keys and model), Dashboard
outlook tile, Backtest "ignores news" note, README. Checked in a scratch copy with a faked advisor reply.

### Task 7: Final review and fixes
