# Limits, Wash Sales, Backtest Periods and Most-Traded Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Spending caps and loss rules for all bots and per bot, a wash-sale option that replaces blocked stocks, a
backtest period picker with a summary on top, "N most traded" index groups, and optional trailing stops and intraday
reversal exits.

**Architecture:** New settings fields are validated in `src/core/settings.ts`. All limit arithmetic is pure, in a new
`src/core/limits.ts` shared by server and page. The engine (`server/engine.ts`) calls it when scanning, approving and on
every tick; rule state that must survive restarts is kept in the settings table under the key `ruleState`. Backtest
options grow in `src/core/backtest.ts`; most-traded ranking is pure in `src/core/groups.ts`.

**Tech Stack:** Vue 3 + TypeScript, Node API inside Vite, SQLite (`node:sqlite`), `@stoqey/ib`, Vitest. Commands run from
`E:/Projects/microtrader/code`; tests from PowerShell (`npx vitest run`).

**Spec:** `docs/superpowers/specs/2026-11-28-limits-backtest-mosttraded-design.md`

## Global Constraints

- Orders are sent only after the owner approves, except: stops/targets of approved trades, the 3:55 pm intraday exit,
  swing exits, reversal exits of bots the owner switched on, and "also sell" of rules the owner set.
- "Also sell" goes out only during regular hours; each rule sells at most once per window.
- Windows are calendar windows in New York time: day from midnight ET, week from Monday, month from the 1st.
- New money = shares × limit price, counted when the entry is sent; unfilled cancelled entries count 0; partly filled
  count filled shares × average entry; sells give nothing back.
- Caps and rules count per IBKR account (trades with account `''` count for every account, as `pnl()` does).
- Wash-sale block: 31 calendar days after an app trade closes at a loss (unknown or incomplete fills count as a loss
  unless the exit average is at or above the entry average).
- Most traded: 20-session average of close × volume, from Yahoo daily bars, N ∈ {25, 50, 100}, index ∈ {sp500, sp400,
  sp600}. TWS is not used.
- Backtest periods: intraday 5, 10, 30, 60 days (default 10); swing 6 months, 1, 2, 5 years (default 2 years).
- Trailing stop trail = entry − stop. Stop stays stop-market otherwise; no stop-limit orders.
- Copy shown to the owner is plain English, as in the spec. Not tax advice wording for the wash-sale setting.
- Tests never touch `data/microtrader.db` (use `openDb(':memory:')`).

## Review Focus

1. A rule saved while already reached: the engine must not sell before the owner confirmed (the confirm is client-side;
   the server sells on the next tick) — Task 4 test "a rule saved while reached sells only after the owner confirmed"
   pins that the server refuses `PUT /settings` adding a reached sell-rule without `confirmSell: true`.
2. Restarts mid-window: a rule that already sold today must not sell again after a restart — Task 4 test "sells at most
   once per window across restarts".
3. Partly filled entry then cancelled: counts only the filled shares as spent — Task 2 test "a partly filled cancelled
   entry counts its filled shares".
4. Week window on a Monday before the open and on a Sunday — Task 2 test "week starts on Monday ET".
5. Every stock of a fixed group wash-blocked: the bot scans nothing and says so instead of erroring — Task 3 test
   "a fully blocked group scans nothing and logs once".

---

### Task 1: Settings fields

**Files:**
- Modify: `src/core/types.ts` (Limits), `src/core/settings.ts` (BotSettings, Settings, cleanSettings, cleanBot)
- Test: `src/core/core.test.ts` (append a `describe('settings: limits and rules')`)

**Interfaces:**
- Produces:
  - `Limits` gains `newPerDay: number | null; newPerWeek: number | null; newPerMonth: number | null` (default null).
  - `export interface BotCaps { budget: number | null; perDay: number | null; perWeek: number | null; perMonth: number | null; maxOpen: number | null; maxTradesDay: number | null }`; `export const NO_CAPS: BotCaps` (all null).
  - `BotSettings` gains `caps: BotCaps; trailing: boolean; exitOnReversal: boolean` (defaults NO_CAPS, false, false).
  - `export type LossWindow = 'day' | 'week' | 'month'`; `export interface LossRule { id: string; on: boolean; scope: 'all' | 'bot' | 'symbol'; target: string; window: LossWindow; maxLoss: number; sell: boolean; count: 'window' | 'whole' }`.
  - `Settings` gains `lossRules: LossRule[]` (max 30) and `avoidWashSales: boolean` (default false).

- [ ] **Step 1: Write failing tests**

```ts
it('cleans caps, toggles and rules', () => {
  const s = cleanSettings({ version: 2, limits: { newPerDay: 1000, newPerWeek: -5 }, avoidWashSales: true,
    bots: { orb: { strategy: 'orb', caps: { budget: 3000, perDay: 'x', maxOpen: 2.6 }, trailing: true } },
    lossRules: [{ id: 'r1', on: true, scope: 'bot', target: 'orb', window: 'week', maxLoss: 200, sell: true, count: 'whole' },
      { id: 'r2', scope: 'planet', window: 'day', maxLoss: 50 }, { id: 'r3', scope: 'symbol', target: 'soun', window: 'year', maxLoss: 0 }] })
  expect(s.limits).toMatchObject({ newPerDay: 1000, newPerWeek: null, newPerMonth: null })
  expect(s.avoidWashSales).toBe(true)
  expect(s.bots.orb).toMatchObject({ caps: { budget: 3000, perDay: null, maxOpen: 3, perWeek: null }, trailing: true, exitOnReversal: false })
  expect(s.lossRules).toEqual([
    { id: 'r1', on: true, scope: 'bot', target: 'orb', window: 'week', maxLoss: 200, sell: true, count: 'whole' },
    { id: 'r3', on: true, scope: 'symbol', target: 'SOUN', window: 'day', maxLoss: 1, sell: false, count: 'window' },
  ])
})
it('defaults: no caps, no rules, wash sales allowed', () => {
  const s = cleanSettings({})
  expect(s.limits.newPerDay).toBeNull()
  expect(s.lossRules).toEqual([])
  expect(s.avoidWashSales).toBe(false)
  expect(Object.values(s.bots).every((b) => b.caps.budget === null && !b.trailing && !b.exitOnReversal)).toBe(true)
})
```

- [ ] **Step 2: Run, expect FAIL** — `npx vitest run src/core/core.test.ts` (properties undefined).
- [ ] **Step 3: Implement.** Cap values: a positive finite number clamped to [1, 1_000_000] (counts `maxOpen`,
  `maxTradesDay` rounded, [1, 50]); anything else null. A rule with unknown scope is dropped; unknown window → 'day';
  `maxLoss` clamped [1, 100_000]; `target` for 'bot' must be a bot id in the cleaned bots (else dropped), for 'symbol'
  passes `cleanSymbols`, for 'all' is ''. `id` kept if `/^[a-z0-9-]{1,40}$/i`, else dropped. `on` defaults true.
  `firstBot`/`starterBot` include the new defaults.
- [ ] **Step 4: Run** `npx vitest run` → all pass (fix literal `BotSettings` objects in existing tests by spreading the
  new defaults if typecheck needs it; `npm run typecheck` clean).
- [ ] **Step 5: Commit** `Settings: spending caps, loss rules, wash-sale and exit toggles`.

### Task 2: Limit arithmetic (pure)

**Files:**
- Create: `src/core/limits.ts`, `src/core/limits.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `TradeResult`, `tradeResult`, `Fill` from `src/core/pnl.ts`; `et` from `indicators`.
- Produces:
  - `export function windowStart(w: LossWindow, now: number): number` — ET midnight of today / Monday / the 1st.
  - `export const windowKey = (w: LossWindow, now: number) => string` — e.g. `day:2026-12-01`, `week:2026-11-30`, `month:2026-12`.
  - `export interface LimitTrade { id: string; symbol: string; bot: string; status: string; shares: number; limit: number; openedAt: number; result: TradeResult; marketPrice: number | null; fills: Fill[] }`
  - `export function spentSince(trades: LimitTrade[], from: number): number` — sum over trades opened at/after `from`:
    working → shares × limit; otherwise bought × entryPrice (0 when nothing bought).
  - `export function inMarket(trades: LimitTrade[]): number` — working: shares × limit; open: (bought − sold) × entryPrice.
  - `export interface WindowLoss { pnl: number; leftOut: number; unpriced: number }`
  - `export function windowLoss(trades: LimitTrade[], from: number, count: 'window' | 'whole', refPrice: (symbol: string) => number | null): WindowLoss`
  - `export function washBlocks(trades: LimitTrade[], now: number): Map<string, { until: number; soldAt: number }>`
  - `export interface CapUse { label: string; used: number; cap: number; lifts: number | null }` and
    `export function capUses(trades: LimitTrade[], caps: { perDay: number | null; perWeek: number | null; perMonth: number | null }, now: number): CapUse[]` (only caps that are set; `lifts` = next window start).

`windowLoss` with `count: 'window'`, per trade:
```
start = enteredAt < from ? refPrice(symbol) : entry average   (refPrice null → leftOut++, skip)
closed (exitedAt >= from, realized known):  pnl += sold × exitPrice − bought × start − commissions of fills at >= from
open (status open):  marketPrice null → unpriced++; else pnl += (bought − sold) × (marketPrice − start) − commissions at >= from
                     (sold shares of a partly exited open trade: + sold × (exitPrice − start) when exitedAt >= from)
closed with realized null and exitedAt >= from → leftOut++
```
`count: 'whole'`: closed with exitedAt ≥ from → realized (null → leftOut++); open → `openPnl` (null with shares held → unpriced++).
"Closed" means status `closed`, or `cancelled` with bought > 0 (as `summarize` does).

- [ ] **Step 1: Write failing tests** (ET times built with a helper `at('2026-12-01', 10, 0)`; Dec is EST, UTC−5):

```ts
it('week starts on Monday ET', () => {
  expect(windowStart('week', at('2026-12-06', 12, 0))).toBe(at('2026-11-30', 0, 0)) // Sunday → previous Monday
  expect(windowStart('week', at('2026-11-30', 8, 0))).toBe(at('2026-11-30', 0, 0)) // Monday before the open
  expect(windowStart('month', at('2026-12-01', 0, 30))).toBe(at('2026-12-01', 0, 0))
  expect(windowKey('day', at('2026-12-01', 23, 59))).toBe('day:2026-12-01')
})
it('counts new money when sent, and filled shares only once done', () => { /* working 10×$20 = 200; open bought 5 @ 21 = 105; cancelled no fills = 0; trade opened before `from` = 0 → spentSince = 305 */ })
it('a partly filled cancelled entry counts its filled shares', () => { /* cancelled, bought 3 @ 10 → 30 */ })
it("window count: a swing trade bought last week counts only today's move", () => {
  // bought 50 @ 10 on Nov 24, ref close yesterday 9, price now 8.5, no commissions today → −25
})
it('whole count: the same trade counts its whole open loss', () => { /* −75 − commission */ })
it('left out and unpriced are counted, not guessed', () => { /* closed no fills → leftOut 1; open, no price → unpriced 1; ref null → leftOut */ })
it('wash sale: a loss blocks the stock for 31 days; a win does not', () => {
  // loss exited Dec 3 10:00 → until = exitedAt + 31 days; win → absent; no fills, closed → blocked
})
it('cap uses list only the caps that are set, with when they lift', () => { /* perDay 1000 used 305 lifts next midnight ET */ })
```
Write each `/* */` as concrete `LimitTrade` literals built from `tradeResult([...fills])` and exact `toBe`/`toEqual`
values (the numbers in the comments are the expected values).

- [ ] **Step 2: Run, expect FAIL** (module missing).
- [ ] **Step 3: Implement** `src/core/limits.ts` per the interfaces above.
- [ ] **Step 4: Run** `npx vitest run src/core/limits.test.ts` → PASS; full suite green.
- [ ] **Step 5: Commit** `Limits: windows, new money, window loss, wash-sale blocks`.

### Task 3: Caps and wash sales in the engine (scan, approve, lists)

**Files:**
- Modify: `server/engine.ts` (scan, approveNow, intradayAllowed, buildShortlist, rebuildDaily), `server/api.ts` (state)
- Modify: `src/api.ts` (AppState.limits view)
- Test: `server/engine.test.ts` (new `describe('engine: caps and wash sales')`)

**Interfaces:**
- Consumes: Task 2 functions; `db.allTrades`, `db.fillsFor`, `tradeResult`.
- Produces:
  - `limitTrades(account?: string): LimitTrade[]` (engine-internal) — trades of the account with results and prices.
  - `export interface LimitsView { all: CapUse[]; bots: Record<string, CapUse[]>; rules: RuleView[]; wash: { symbol: string; until: number }[] }`
    and `engine.limitsView(now?: number): LimitsView`; `state().limits = engine.limitsView()`.
    (`RuleView` is defined in Task 4; Task 3 returns `rules: []`.)
  - `engine.blockedSymbols(now?: number): Map<string, { until: number; soldAt: number }>` — empty when `avoidWashSales` is off.
  - `capRoom(botId: string, now: number): number` (engine-internal): smallest remaining dollars across the all-bots
    new-money caps, the bot's new-money caps, the bot's budget (budget − inMarket of its trades), and
    `limits.maxTotal − exposure()`; Infinity when none set.
  - Block reasons (exact copy):
    - `${botName} would spend ${usd(cost)} ${period}; its ${period === 'today' ? 'daily' : period === 'this week' ? 'weekly' : 'monthly'} cap is ${usd(cap)} (${usd(left)} left).`
      with `botName` = 'All bots' for the all-bots caps.
    - `${botName}'s budget is ${usd(budget)}; ${usd(inMarket)} is in the market and this needs ${usd(cost)}.`
    - `${botName} already has ${n} open trades (cap ${cap}).` / `${botName} already made ${n} trades today (cap ${cap}).`
    - `Buying ${symbol} now would be a wash sale: it was sold at a loss on ${date(soldAt)}; buys resume ${date(until)}.`

Behaviour:
- Scan: skip a bot whose open-trade or trades-today cap is reached. Size as now, then shrink: `shares = min(shares, floor(capRoom / entry))`; 0 → no proposal (logged once per bot per day: `${name}: no room left under its caps today`).
- Scan symbol lists drop `blockedSymbols()`:
  - `intradayAllowed` filters blocked symbols out **before** cutting to the limit.
  - `buildShortlist` skips blocked symbols before scoring.
  - `rebuildDaily` asks the scanner for `rows + 10` and keeps the first `rows` not blocked.
  - Fixed lists keep members; a bot whose whole universe is blocked logs once a day: `${name}: every stock it watches is blocked by the wash-sale rule`.
- Approve: the guard's blocks gain the cap and wash reasons above (checked at approval time with the proposal's shares × limit-with-buffer).

- [ ] **Step 1: Write failing tests**
  - `it('shrinks a proposal to fit the daily cap')` — all-bots `newPerDay: 500`, a working trade today of $300; a signal sized to 50 shares at $10 → proposal shares 20.
  - `it('blocks approval over the bot budget with the reason')` — expect blocks to contain `"Momentum's budget is $1,000"`-style string (use the bot's name from settings).
  - `it('blocks approval of a wash-sale stock and names the dates')`.
  - `it('drops blocked stocks before the intraday cut, so the room goes to others')` — limit 2, universe A,B,C, A blocked → scans B,C.
  - `it('daily lists skip blocked stocks and keep their size')` — scanner returns A..L, rows 3, A blocked → B,C,D.
  - `it('a fully blocked group scans nothing and logs once')`.
  - `it('wash-sale blocking is off by default')`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run full suite** → green; `npm run typecheck` clean.
- [ ] **Step 5: Commit** `Engine: spending caps, budgets and wash-sale blocks in scan and approval`.

### Task 4: Loss rules (evaluate, pause, cancel, also sell)

**Files:**
- Modify: `server/engine.ts` (tick, saveSettings, scan, approveNow), `server/api.ts` (PUT /settings)
- Test: `server/engine.test.ts` (`describe('engine: loss rules')`)

**Interfaces:**
- Consumes: Task 2 `windowLoss`, `windowStart`, `windowKey`; Task 3 `limitTrades`, `limitsView`.
- Produces:
  - `export interface RuleView { rule: LossRule; loss: number; reached: boolean; lifts: number; leftOut: number; unpriced: number; sold: boolean }` in `limitsView().rules`.
  - Rule state in `db.putSetting('ruleState', Record<ruleId, { key: string; sold: boolean; logged: boolean }>)`.
  - `refPrice(symbol, from)`: close of the last daily bar before `from` from `engine.bars(symbol, '1d', 6 * 3600_000)`; null on failure.
  - `engine.checkRules(now?: number): Promise<RuleView[]>` called by `tick()` after `recordFills`.
  - `saveSettings(next, { confirmSell?: boolean })`: when a rule that is `on` and `sell` is added, edited or turned on and is reached right now, throws 409 `This rule is already reached: it would sell ${symbols.join(', ')} now. Save again to confirm.` unless `confirmSell`. `PUT /settings` passes `body.confirmSell === true`.

Behaviour per reached rule (scope: all → every bot; bot → that bot; symbol → trades in that symbol):
- Scan makes no proposals in scope; approve blocks with
  `Loss limit reached: ${scopeName} lost ${usd(-loss)} ${period} (limit ${usd(maxLoss)}). New trades resume ${date(lifts)}.`
- Unfilled entry orders of working trades in scope are cancelled (once per window, logged).
- `sell` on, market open, not yet sold this window: for each active trade in scope, cancel its orders and
  `sellMarket(symbol, min(held, t.shares), 'mt:<id8>:close')` (same accounting as Flatten); set `sold: true`; log
  `order` `Loss limit "${scopeName} ${period}" reached: sold ${list}`. Outside regular hours nothing is sold until the open.
- Logged once per window (`logged`).

- [ ] **Step 1: Write failing tests**
  - `it('a reached bot rule stops that bot proposing and blocks approval')`.
  - `it('a reached rule cancels unfilled entries in its scope')`.
  - `it('also sell sells each trade in scope with its own reference, during market hours only')`.
  - `it('sells at most once per window across restarts')` — two engines on the same db.
  - `it('the pause lifts when the window ends')`.
  - `it('a rule saved while reached sells only after the owner confirmed')` — saveSettings throws 409 without `confirmSell`, succeeds with it.
  - `it('window count does not sell a swing trade for an earlier loss')` — trade bought last week at 10, ref close 8, price 8, day rule $50 → not reached; the same rule with `count: 'whole'` → reached.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full suite green, typecheck clean.**
- [ ] **Step 5: Commit** `Engine: loss rules pause, cancel entries and optionally sell`.

### Task 5: Most-traded groups

**Files:**
- Modify: `src/core/groups.ts` (GroupKind, Group.top, ranking), `server/engine.ts` (morning rebuild, createGroup, refreshGroup, budget count), `server/db.ts` only if Group storage needs the new field (check `putGroup`/`listGroups` serialisation)
- Test: `src/core/groups.test.ts`, `server/engine.test.ts`

**Interfaces:**
- Produces:
  - `GroupKind` gains `'top'`; `Group` gains `top: { index: 'sp500' | 'sp400' | 'sp600'; n: 25 | 50 | 100 } | null` (null for others; old rows read as null).
  - `export function rankByDollarVolume(bars: Map<string, Bar[] | null>, n: number, blocked: ReadonlySet<string>): string[]` — average of `c × v` over the last 20 bars (symbols with < 20 bars or null skipped), highest first, ties by symbol, blocked skipped, first `n`.
  - `createGroup({ kind: 'top', index, n })` → id `t-<index>-<n>`, name `${n} most traded of ${indexName}`; a duplicate id returns 409 `That group already exists.`.
  - `engine.rebuildTop(now?)`: from 6:00 am ET on weekdays, once a day, with `buildShortlist` (shares the same `read` map — refactor the map to engine scope keyed by `${day}:${symbol}`), using the index group's current members; keeps the previous list with a note on failure (`Rebuild failed ${day}: ${reason}; showing the list from ${prevDay}`) when more than 20% of reads fail.
  - Intraday budget counts a top group as `n` (update `intradayLoad`).
- [ ] **Step 1: Failing tests:** `rankByDollarVolume` ranks by 20-day dollar volume, not shares (cheap stock with huge share volume ranks below an expensive one with more dollars); skips blocked and short histories; `intradayLoad` counts a top group as n; engine `rebuildTop` builds the list from fake Yahoo bars, keeps the old list with a note when reads fail.
- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Suite green.**
- [ ] **Step 5: Commit** `Groups: N most traded of an index, rebuilt each morning`.

### Task 6: Trailing stops and reversal exits live

**Files:**
- Modify: `src/core/types.ts` (Strategy.reversalAt), `src/core/bots.ts`, `src/core/bots-more.ts`, `server/ib.ts` (placeBracket), `server/engine.ts` (approve passes trailing; reversal check after scan)
- Test: `src/core/strategies.test.ts`, `server/engine.test.ts`

**Interfaces:**
- Produces:
  - `Strategy.reversalAt?(bars: Bar[], i: number, p: Record<string, number>, entry: number): string | null` for intraday strategies:
    - orb: close back below the opening-range high → `'Back inside the opening range'`
    - vwap, momentum, gapgo: close below session VWAP → `'Closed back below VWAP'`
    - pullback: close below the slow EMA → `'Closed below the slow EMA'`
  - `placeBracket({..., trail?: number})`: with `trail`, the stop child is `OrderType.TRAIL` with `auxPrice: trail` and `trailStopPrice: stop`; otherwise unchanged.
  - Engine `reversalExits(now?)`: after each intraday scan, for open intraday trades whose bot has `exitOnReversal` and whose strategy has `reversalAt`, read the latest completed 5m bars; on a reason, cancel the trade's orders, `sellMarket(symbol, min(held, shares), 'mt:<id8>:exit')`, set `exitNote` to the reason and `timeExitSent: true`; once per trade.
  - Bots page shows the reversal toggle only for strategies with `reversalAt`.
- [ ] **Step 1: Failing tests:** each `reversalAt` fires on a constructed bar series and not before; `placeBracket` builds a TRAIL child (test the order builder: extract `bracketOrders(b, id)` pure function in ib.ts and test it); engine sells on reversal with `:exit` and only once; bots without the toggle are untouched.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: Suite green.**
- [ ] **Step 5: Commit** `Exits: trailing stops and intraday reversal exits`.

### Task 7: Backtest periods, options and summary

**Files:**
- Modify: `src/core/backtest.ts` (options), `server/yahoo.ts` (range), `server/api.ts` (runBacktest), `src/api.ts` (BacktestResult), `src/views/BacktestView.vue`
- Test: `src/core/core.test.ts` or a new `src/core/backtest.test.ts`, `server/yahoo.test.ts`

**Interfaces:**
- Produces:
  - `export type BtPeriod = '5d' | '10d' | '30d' | '60d' | '6mo' | '1y' | '2y' | '5y'`; `export const INTRADAY_PERIODS: BtPeriod[] = ['5d','10d','30d','60d']`, `SWING_PERIODS: BtPeriod[] = ['6mo','1y','2y','5y']`; `export function periodStart(p: BtPeriod, now: number): number` (days × 864e5; 6mo = 182 d, 1y = 365 d).
  - `BacktestOptions` gains `from?: number` (trades entered before it are not counted; bars before it warm up indicators), `trailing?: boolean`, `reversal?: boolean`, `washDays?: number` (after a losing trade, no new entry in that symbol for that many calendar days; applied per symbol run).
  - `yahooBars(symbol, tf, f?, range?: string)`; `range` defaults to the current values; swing 5y passes `'5y'`, 6mo/1y/2y pass `'2y'` (warm-up), intraday passes `'60d'`.
  - `POST /backtest` body gains `period?: BtPeriod`; result gains `period`, `from`, `askedDays`, `gotDays` (distinct ET days with bars at/after `from`, across symbols, max).
  - Reads: intraday ≤ 10d through `engine.bars` as now; 30d/60d from Yahoo 5m (60d range) directly. Swing: `engine.bars` for ≤ 2y (TWS gives 2 Y); 5y from Yahoo `range=5y`.
  - Backtest honours the bot's `trailing` and `exitOnReversal`, and `avoidWashSales` (washDays 31).
- Trailing in the backtest: after each bar that doesn't exit, `stop = max(stop, bar.h − (entry − initialStop))`; checked on the next bar.
- Reversal in the backtest: `reversal: true` applies the strategy's `reversalAt` (Task 6) like `exitAt`.
- View: period picker (two `.seg` groups, intraday and swing) above "Backtest every bot that's on"; a summary table at
  the top with one row per run bot: Bot, Period, Trades, Won, Total, Per trade, Worst run, Verdict; the bot name links
  to `#bt-<id>` on its card; a note per row when `gotDays < askedDays`: `asked ${askedDays} days, got ${gotDays}`.
- [ ] **Step 1: Failing tests:** `periodStart`; backtest with `from` counts only trades entered after it but uses earlier bars (a 200-bar warm-up strategy still signals on day 1 of the period); trailing stop exits at the raised stop; `washDays` skips a re-entry after a loss within 31 days; yahooBars passes `range=5y` in the URL.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: Suite green; check the page in a scratch copy at 1280 and 360 px.**
- [ ] **Step 5: Commit** `Backtest: period picker, summary table, trailing, reversal and wash-sale options`.

### Task 8: Pages and README

**Files:**
- Modify: `src/views/SettingsView.vue` (all-bots caps, wash-sale toggle, loss rules editor), `src/views/BotsView.vue` (per-bot Limits section, trailing and reversal toggles, blocked count), `src/views/Dashboard.vue` + `src/components/BotCard.vue` (Limits card bars, reached caps on cards), `src/views/GroupsView.vue` (add most-traded group, blocked marks), `README.md`

Copy fixed by the spec:
- Rule editor fields: "Applies to" (All bots / One bot / One stock), "Within" (Today / This week / This month), "Lose at most $", "Count" (Only the loss inside the window — default / Whole trade), "Also sell the trades it covers when reached".
- When "Also sell" is ticked: `The app will sell these trades at market without asking you, during market hours, at most once per ${window}. Setting this is your standing instruction, like the 3:55 pm intraday exit.`
- With "Whole trade": `A daily rule can then sell a swing trade at the start of a day for a loss made on earlier days.`
- On 409 from PUT /settings: show the server's message with "Save and sell now" (resends with `confirmSell: true`) and "Cancel".
- Wash-sale setting: label `Avoid wash sales`; hint `After an app trade closes at a loss, no bot buys that stock for 31 days, and other stocks take its place in daily, most-traded and shortlisted lists. Only this account's app trades are seen: buys by hand or in another account (an IRA) still count for the IRS. Not tax advice.`
- Dashboard Limits card: a bar per cap and rule: `${usd(used)} of ${usd(cap)} ${period}`, red when reached, `lifts ${date}`; rule rows add `${leftOut} trades left out` / `open trades not priced yet` when non-zero.
- Bots page per-bot Limits: Budget, New money a day / week / month, Most open trades, Most trades a day (empty = no cap); toggles `Trailing stop (trails by the trade's starting risk)` and `Sell when the setup fails (intraday)`; when wash sales are on: `${n} of ${total} stocks it watches are blocked by the wash-sale rule`.
- Groups: "Add a most-traded group" (index select, 25/50/100), blocked stocks shown with a `Wash-sale block until ${date}` pill.

- [ ] **Step 1:** Implement the pages; every async action has loading, empty and error states (as existing views do).
- [ ] **Step 2:** `npm run typecheck` and `npm run build` clean; full suite green.
- [ ] **Step 3:** Check in a scratch copy of the app (never the real DB) at 1280 px light and 360 px dark: Settings rule
  editor including the 409 confirm, Bots limits section, Dashboard limits card, Groups most-traded add, Backtest summary.
  Run `scratchpad/check_contrast.py` on any new colour pair.
- [ ] **Step 4:** README "How it works": caps, rules (both counts), wash sales and their limits, most-traded groups,
  backtest periods, trailing and reversal exits.
- [ ] **Step 5: Commit** `Pages: limits, loss rules, wash sales, most-traded groups; README`.
