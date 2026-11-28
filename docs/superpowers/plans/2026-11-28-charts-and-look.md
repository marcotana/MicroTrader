# Live Charts and the CryptoTrade Look Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record each trade's fills and P&L, keep P&L history per bot, and show it on a redesigned Dashboard: tiles, a P&L-over-time chart and a card per bot. The whole app takes on CryptoTrade's look.

**Architecture:**
- **Fills.** TWS executions are read every minute and matched to trades by `orderRef` (`mt:<id8>`, `mt:<id8>:exit`, `mt:<id8>:close`). They are stored once each, keyed by `execId`.
- **P&L math.** Pure functions in `src/core/pnl.ts` turn fills into P&L per trade and per bot.
- **History.** The engine saves a P&L point every 5 minutes while the market is open, plus one after the close. Points are kept per account.
- **Page.** It keeps polling `/api/state` every 5 s, which now carries live P&L. The chart reads `/api/pnl` once a minute.
- **Charts.** SVG components ported from CryptoTrade to TypeScript.

**Tech Stack:** Vue 3 + TS, Node server inside Vite, SQLite (`node:sqlite`), `@stoqey/ib`, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-groups-bots-charts-news-advisor-design.md`, section "3. Live charts and the CryptoTrade look".

## Global Constraints

- Nothing sends an order without the owner's approval. This project adds no order paths.
- P&L history is kept per account, so paper and live results never mix.
- Realised P&L is computed after IBKR fixed commissions. Use the commission TWS reports for an execution when there is one. Otherwise estimate it as `max(1, 0.005 × shares)`, from `BACKTEST_DEFAULTS` in `src/core/backtest.ts`.
- No extra TWS historical-data requests. Executions and commission reports are account requests, not historical data.
- Stack stays as is. There are no new npm dependencies; charts are hand-written SVG.
- The look comes from CryptoTrade:
  - Tokens and component styles from `E:\Projects\CryptoTrade\code\src\client\src\style.css`.
  - Light and dark themes follow `prefers-color-scheme`.
- Design each screen with the ui-ux-playbook skill (brand `none`, using CryptoTrade's tokens):
  - text contrast of at least 4.5:1, checked with its contrast checker in both themes;
  - no horizontal scroll at 360px;
  - touch targets of at least 44px under 640px wide.
- Copy is plain English, in the voice of the existing pages.
- Don't break any existing test or the safety checks in `src/core/risk.ts`.

## Review Focus

1. **A fill the app never saw.** This happens when the app or TWS was down all day, because TWS only returns today's executions. The trade must show "Fill not recorded". It must not count as $0 in Booked, in win rate, or in the chart. (Tests in Tasks 1 and 3.)
2. **Partial fills.** An entry filled for 30 of 50 shares and then cancelled has P&L on 30 shares. An exit sold in two pieces gives one average exit price. (Test in Task 1.)
3. **Paper vs live.**
   - Points, Booked and the bot cards only count trades and points of the account connected now.
   - With TWS off, the page shows the last connected account's history and says which account it is.
   (Test in Task 3.)
4. **Executions that aren't ours:** a manual trade in TWS, or an `orderRef` from another app. Ignore them. Polling the same executions every minute must store each one only once. (Test in Task 3.)
5. **A deleted bot, or no data.**
   - A bot deleted after it traded keeps its line and its Booked total under its last known name.
   - A chart with no points, or a single point, shows an empty-state sentence, not a broken SVG.
   (Tests in Tasks 1 and 5.)

---

### Task 0: Branch and ledger

- [ ] Branch `feature/charts` from `master`.
- [ ] Create the workspace with `sdd-workspace`, and the ledger with its first line naming this plan.

### Task 1: P&L math (`src/core/pnl.ts`)

**Files:**
- Create: `src/core/pnl.ts`
- Test: `src/core/pnl.test.ts`

**Interfaces:**
- Produces:
  - `interface Fill { execId: string; tradeId: string; side: 'BUY' | 'SELL'; shares: number; price: number; at: number; commission: number | null }`
  - `estCommission(shares: number): number`. Returns `max(minCommission, shares × commissionPerShare)` from `BACKTEST_DEFAULTS`.
  - `interface TradeResult { bought: number; sold: number; entryPrice: number | null; exitPrice: number | null; enteredAt: number | null; exitedAt: number | null; commission: number; realized: number | null }`
    - Prices are share-weighted averages.
    - `commission` sums reported commissions, or estimates per fill when a fill has none.
    - `realized` is set only when `bought > 0 && sold >= bought`, and equals `sold × exitPrice − bought × entryPrice − commission`.
  - `tradeResult(fills: Fill[]): TradeResult`
  - `openPnl(r: TradeResult, marketPrice: number | null): number | null`. Returns `(marketPrice − entryPrice) × (bought − sold) − commission`, or null when either price is missing.
  - `interface BotPnl { booked: number; open: number; total: number; closed: number; wins: number; unknown: number; openTrades: number }`
    - `closed` counts trades whose P&L is known.
    - `unknown` counts closed trades with no fills recorded.
  - `summarize(trades: { bot: string; status: string; result: TradeResult; marketPrice: number | null }[]): Record<string, BotPnl>`
    - Every bot that appears in `trades` gets an entry.
    - A `closed` trade with `realized === null` adds 1 to `unknown`, and nothing else.
  - `type Range = '1D' | '1W' | '1M' | 'All'`
  - `rangeStart(range: Range, now: number, first: number | null): number`
    - 1D is 9:30 am ET today, or the last trading day's 9:30 when today has no session yet.
    - 1W and 1M are now minus 7 and 30 days.
    - All is `first`, or `now − 1 day` when there are no points.
    - Use `et()` and `OPEN_MIN` from `indicators.ts`.

- [ ] **Step 1: Write the failing tests** in `src/core/pnl.test.ts`:
  - `a round trip books P&L after commissions`:
    - buy 50 @ 10 (commission 1), sell 50 @ 11 (commission null) → `realized` = 50 − 1 − 1 = 48;
    - `entryPrice` 10, `exitPrice` 11.
  - `a partial entry counts only the shares bought`: buy 30 @ 10, then sells 20 @ 12 and 10 @ 13 → `bought` 30, `sold` 30, `exitPrice` (20×12 + 10×13)/30, `realized` uses 30 shares.
  - `an open trade has no realized P&L, and open P&L uses the market price`: buy 10 @ 20 → `realized` null; `openPnl(r, 21)` = 10 − 1.
  - `a closed trade with no fills is unknown, not zero`: `summarize([{ bot: 'a', status: 'closed', result: tradeResult([]), marketPrice: null }])` → `{ a: { booked: 0, closed: 0, unknown: 1, wins: 0, ... } }`.
  - `summarize adds booked, open and wins per bot`: two bots, one win, one loss, one open trade → exact `BotPnl` objects.
  - `rangeStart`:
    - 1D on Tuesday at 11 am ET → that day at 9:30 ET;
    - 1D on Saturday → Friday at 9:30 ET;
    - All with no points → now − 1 day.
- [ ] **Step 2: Run** `npx vitest run src/core/pnl.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/core/pnl.ts` to the interfaces above.
- [ ] **Step 4: Run** `npx vitest run src/core/pnl.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** "P&L math for trades and bots".

### Task 2: Executions from TWS, and the database

**Files:**
- Modify: `server/ib.ts`
- Modify: `server/db.ts` (migration 4, `TradeRow.account`, new methods)
- Test: `server/db.test.ts`

**Interfaces:**
- Consumes: `Fill` from Task 1.
- Produces:
  - **`ib.executions(): Promise<IbExecution[]>`**
    - `IbExecution = { execId: string; orderRef: string; symbol: string; side: 'BUY' | 'SELL'; shares: number; price: number; at: number; commission: number | null }`.
    - Built from `getExecutionDetails({})` and `getCommissionReport({})`, joined on `execId`.
    - IBKR's side is `BOT`/`SLD`; map it to `BUY`/`SELL`.
    - `time` looks like `"20261201  10:31:05"` in the account's time zone, or with a zone suffix. Parse it with a `parseExecTime(s: string): number` helper exported for tests. It falls back to `Date.now()` when unparseable.
    - Rejects when not connected.
  - **Migration 4:**
    - `CREATE TABLE fills (exec_id TEXT PRIMARY KEY, trade_id TEXT NOT NULL, side TEXT NOT NULL, shares REAL NOT NULL, price REAL NOT NULL, at INTEGER NOT NULL, commission REAL)`
    - `ALTER TABLE trades ADD COLUMN account TEXT NOT NULL DEFAULT ''`
    - `CREATE TABLE pnl_points (account TEXT NOT NULL, at INTEGER NOT NULL, by_bot TEXT NOT NULL, names TEXT NOT NULL, PRIMARY KEY (account, at))`
  - `TradeRow.account: string`. `addTrade` stores it.
  - **db methods:**
    - `addFill(f: Fill): boolean`. INSERT OR IGNORE; true when new.
    - `fillsFor(tradeIds: string[]): Map<string, Fill[]>`
    - `tradeByRef(prefix8: string): TradeRow | undefined`. Matches `id LIKE prefix || '%'`; when more than one matches, returns undefined.
    - `addPnlPoint(account: string, at: number, byBot: Record<string, number>, names: Record<string, string>): void`
    - `pnlPoints(account: string, from: number): { at: number; byBot: Record<string, number>; names: Record<string, string> }[]`. Ascending by `at`.
    - `lastAccount(): string | null`. The account of the newest point, else of the newest trade.

- [ ] **Step 1: Write the failing tests** in `server/db.test.ts`:
  - `fills are stored once`: two `addFill` calls with the same execId → second returns false; `fillsFor` has one.
  - `finds a trade by its order reference`: an id starting `ab12cd34` is found by `tradeByRef('ab12cd34')`; an unknown prefix gives undefined.
  - `keeps P&L points per account`:
    - points for `DU1` and `U2`;
    - `pnlPoints('DU1', 0)` returns only DU1's, ascending;
    - `lastAccount()` is the newest point's account.
  - `migration 4 keeps existing trades, with an empty account`: in a temp directory, build a v3 file by running `MIGRATIONS.slice(0, 3)` with `DatabaseSync` and setting `PRAGMA user_version = 3`, insert a trade row, then `openDb` it → the trade is there with `account: ''`.
  - In a new `server/ib.test.ts`: `parseExecTime reads TWS execution times` for `"20261201  10:31:05 US/Eastern"` → `Date.parse('2026-12-01T15:31:05Z')`.
- [ ] **Step 2: Run** `npx vitest run server/db.test.ts server/ib.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** migration 4, the db methods, `executions()` and `parseExecTime`.
  - When the time string has no zone, treat it as US/Eastern. The paper account's TWS runs on the PC's zone, but the app assumes ET throughout.
  - Ledger the ruling.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all PASS. Run `npm run typecheck`. It fails only where `addTrade` callers lack `account`; fix those in `server/engine.ts` with `ib.state.account ?? ''`.
- [ ] **Step 5: Commit** "Store fills and P&L points per account".

### Task 3: Engine and API: fills, live P&L, history

**Files:**
- Modify: `server/engine.ts`, `server/api.ts`, `src/api.ts`
- Test: `server/engine.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces:
  - **`engine.recordFills(): Promise<number>`**
    - Reads `ib.executions()` and keeps those whose `orderRef` matches `/^mt:([0-9a-f-]{8})(:exit|:close)?$/`.
    - Finds each trade with `tradeByRef` and stores new fills. Returns how many were new.
    - Runs from `tick` at most once a minute while connected. Runs once more right after `syncTrades` closes a trade.
    - A failure logs a warning once per hour.
  - **`engine.pnl(account?: string): PnlView`**
    - `PnlView = { account: string | null; byBot: Record<string, BotPnl & { name: string }>; total: BotPnl; trades: Record<string, TradeResult> }`
    - Uses `ib.state.account` when connected, else `db.lastAccount()`.
    - Only that account's trades count; trades with `account === ''` count for every account. Ledger this as a ruling: trades from before this project have no account.
    - Market prices come from `ib.state.positions`.
    - Names come from `botName(settings, id, strategy)`. For a bot no longer in settings, the name comes from the newest stored point's `names`, else "Deleted bot".
  - **`engine.snapshotPnl(now = Date.now()): void`**
    - Stores `{ [botId]: total }` plus `names` for the current account.
    - Runs from `tick` when the market is open and the 5-minute slot changed. Runs once per day at the first tick at or after 4:00 pm ET on a weekday.
    - Does nothing when no account is known.
  - **API:**
    - `state()` gains `pnl: PnlView`.
    - `GET /api/pnl?range=1D|1W|1M|All` returns `{ account: string | null; from: number; to: number; points: { at: number; byBot: Record<string, number> }[]; names: Record<string, string> }`.
      - `from` comes from `rangeStart`.
      - The response includes the newest point before `from` (so lines start at the left edge) and appends a live point at `to = now`.
  - `src/api.ts`: `AppState.pnl`, and the types above.

- [ ] **Step 1: Write the failing tests** (`describe('engine: P&L')`), with a fake ib whose `executions` returns a list:
  - `records a trade's fills from its order references`: a trade `ab12cd34-…`; executions with refs `mt:ab12cd34` (BUY 50 @ 10) and `mt:ab12cd34:exit` (SELL 50 @ 11) → `recordFills()` returns 2; `pnl().byBot.rsi2.booked` = 48.
  - `ignores executions that aren't the app's and stores each once`:
    - add refs `''` and `other:1`;
    - call `recordFills` twice → second call returns 0;
    - `fillsFor` holds 2.
  - `a closed trade with no fills counts as unknown` → `byBot.rsi2.unknown` 1, `booked` 0.
  - `counts only the connected account's trades`: trades on `DU1` and `U2`, connected as `DU1` → only DU1's P&L.
  - `shows the last account's history when TWS is off`: a point saved for `DU1`, then disconnected → `pnl().account` is `DU1`.
  - `keeps a deleted bot's name from the history`: snapshot with bot `b-1` named "Steady payers", delete it from settings → `pnl().byBot['b-1'].name` is "Steady payers".
  - `saves a point every 5 minutes and one after the close`: call `snapshotPnl` at 10:01, 10:03, 10:06, 16:00:30 and 16:05 ET on a Tuesday → 3 points (10:01, 10:06, 16:00:30). `snapshotPnl(now)` decides from `now` itself whether a point is due.
- [ ] **Step 2: Run** `npx vitest run server/engine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `tick`, keep the order: `syncTrades`, exits, `recordFills`, `snapshotPnl`.
- [ ] **Step 4: Run** `npx vitest run` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** "Record fills and keep P&L history per bot".

### Task 4: The CryptoTrade look

**Files:**
- Modify: `src/style.css`, `src/App.vue`
- Light touch-ups in the views only where a token was renamed.

**Interfaces:**
- Produces: global tokens and classes that Tasks 5 and 6 use.
  - **Tokens** from CryptoTrade (light and dark): `--page --surface --surface-2 --text-1 --text-2 --text-3 --line --line-strong --grid --accent --accent-ink --up --down --danger --danger-bg --warn-bg --warn-ink --ok-bg --series-1…8 --radius`.
  - **Aliases** keep today's names working, so views change little: `--bg: var(--page)`, `--sunken: var(--surface-2)`, `--text: var(--text-1)`, `--muted: var(--text-2)`, `--border: var(--line-strong)`, `--primary: var(--accent)`, `--primary-text: var(--accent-ink)`, `--gain: var(--up)`, `--loss: var(--down)`, `--warn: var(--warn-ink)`, `--loss-bg: var(--danger-bg)`, `--gain-bg: var(--ok-bg)`.
  - **Classes:** `.tiles .tile .label .value .sub`, `.seg` (segmented control), `.chart` with its `.grid .zero .cross .dot .tick`, `.tip`, `.legend`, `.swatch`, `.facts`, and `.up/.down` as synonyms of `.gain/.loss`.

- [ ] **Step 1:** Load the ui-ux-playbook skill. Write its 3-line brief in the ledger.
- [ ] **Step 2:** Replace the token block and base styles in `src/style.css`.
  - Buttons follow CryptoTrade: 7px radius, weight 500, quiet borders. Keep `min-height: 36px`, and `44px` under `@media (max-width: 640px)`.
  - The header becomes CryptoTrade's single bar: brand, status pills, tabs as rounded buttons with `.on` styling, and the Kill switch on the right.
  - Tabs stay these six. News and Advisor arrive with projects 4 and 5; don't add empty tabs. Ledger this as a ruling.
- [ ] **Step 3:** Run the contrast checker on every text/background token pair in both themes: `--text-1/2/3`, `--up`, `--down`, `--warn-ink` and `--accent-ink` on their backgrounds.
  - `--text-3` is used only for decoration and disabled text. If it fails 4.5:1, keep it off any readable text, and say where it is used.
  - Fix or report each failure.
- [ ] **Step 4:** Check the build in the browser on a scratch copy of the database.
  - Every tab in light at 1280px and dark at 360px.
  - No horizontal scroll at 360px; the header wraps cleanly.
  - `npm run build` passes.
- [ ] **Step 5: Commit** "CryptoTrade look: tokens, header and tabs".

### Task 5: Chart components

**Files:**
- Create: `src/components/LineChart.vue`, `src/components/Sparkline.vue`, `src/components/BotCard.vue`, `src/core/chart.ts`
- Test: `src/core/chart.test.ts`

**Interfaces:**
- Consumes: `BotPnl` (Task 1), `PnlView` and the `/api/pnl` response (Task 3).
- Produces:
  - `src/core/chart.ts`:
    - `niceTicks(min: number, max: number, count: number): number[]`, ported from CryptoTrade's `LineChart.vue`.
    - `linePath(points: [number, number][], x: (t: number) => number, y: (v: number) => number): string`
    - `seriesFrom(points: { at: number; byBot: Record<string, number> }[], names: Record<string, string>, colors: (id: string) => string): Series[]`
      - `Series = { id: string; name: string; color: string; total: boolean; points: [number, number][] }`.
      - First comes "All bots" (`id: 'all'`, `total: true`, colour `var(--text-1)`), the sum per point. Then one series per bot, in the order of `names`.
    - `botColor(index: number): string`, returning `var(--series-${(index % 8) + 1})`.
  - **`LineChart.vue`:** the CryptoTrade chart in TS.
    - Props: `{ series: Series[]; from: number; to: number }`.
    - Hover crosshair and tooltip, legend, zero line.
    - Empty sentence when no series has 2 or more points: "The chart starts after the first 5-minute point while the market is open."
    - Add keyboard access: the chart wrapper is focusable (`tabindex="0"`), and Left/Right move the hover point. Escape clears it.
  - **`Sparkline.vue`:** props `{ values: number[]; label: string }`. Renders nothing under 2 values. The stroke is `var(--up)` when the last value ≥ the first, else `var(--down)`.
  - **`BotCard.vue`:** props `{ id: string; name: string; color: string; pnl: BotPnl; spark: number[]; on: boolean; strategy: string }`.
    - Header: swatch, name, an On/Off status dot, and the strategy name.
    - Right side: the total P&L, big and signed.
    - Facts: Booked, Open, Win rate (`wins/closed`, shown "–" when `closed` is 0), Trades (`closed + openTrades`).
    - When `unknown > 0`: "N trades without recorded fills aren't counted."

- [ ] **Step 1: Write the failing tests** in `src/core/chart.test.ts`:
  - `niceTicks(-12, 48, 4)` → `[-10, 0, 10, 20, 30, 40]`.
  - `seriesFrom` with two points and bots `a`, `b` → "All bots" first with sums, then `a` and `b`.
  - A bot missing from an earlier point is absent from that point's series, not 0.
  - `linePath` of one point is `M…`, with no `L`.
- [ ] **Step 2: Run** `npx vitest run src/core/chart.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `chart.ts` and the three components.
- [ ] **Step 4: Run** `npx vitest run` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** "Chart, sparkline and bot card components".

### Task 6: The Dashboard and the trade list

**Files:**
- Modify: `src/views/Dashboard.vue`, `src/views/TradesView.vue`

**Interfaces:**
- Consumes: Tasks 3–5.

**Dashboard, top to bottom.** Proposals stay second, because approving them is the owner's main job.
1. Tiles:
   - **P&L, all bots:** total, signed, with "Booked $X · Open $Y" below.
   - **Today:** `ib.dayPnl`.
   - **Open positions:** count and exposure, "of $maxTotal".
   - **Account:** the account id, Paper/Live, and "History of <account>" when TWS is off.
   - The outlook tile arrives with project 4; ledger it.
2. Proposals, as today.
3. "Profit and loss":
   - a range control `.seg` (1D / 1W / 1M / All, default 1D);
   - a `LineChart` fed by `GET /api/pnl?range=`, refetched on range change and every 60 s while the tab is shown;
   - loading shows the previous data. A failed fetch shows the error under the chart, with "Try again".
4. "Bots": a grid of `BotCard`s for every bot in settings, plus any bot in `pnl.byBot`.
   - The order is On bots first, then the rest, in settings order.
   - The sparkline is that bot's values from the 1W points.
5. Connection, Limits and Scanner, as today, but in the new tile and card styles.

**Trades & log:** add the columns Entry (avg fill), Exit (avg fill) and P&L, signed and coloured. A closed trade without fills shows "Fill not recorded" in the P&L cell.

- [ ] **Step 1:** Implement both views.
- [ ] **Step 2:** Browser checks on a scratch copy of the database. Insert fake fills and P&L points into the scratch copy only.
  - 1280px light and 360px dark.
  - Every range.
  - Hover and keyboard on the chart.
  - Empty states with no points.
  - A deleted bot's line.
  - "Fill not recorded".
- [ ] **Step 3:** Run `npm run build` and the full tests. Expected: PASS.
- [ ] **Step 4: Commit** "Dashboard with P&L chart, tiles and bot cards".

### Task 7: README

- [ ] In "How it works", document:
  - fills from TWS executions and `orderRef`;
  - P&L after commissions;
  - P&L points every 5 minutes and at the close, per account;
  - `/api/pnl`;
  - the new look.
- [ ] Note the limit: TWS returns only today's executions, so a trade filled while the app was off shows "Fill not recorded".
- [ ] Run `npm test` and `npm run build`. Expected: PASS.
- [ ] Commit "README: charts and fills".
