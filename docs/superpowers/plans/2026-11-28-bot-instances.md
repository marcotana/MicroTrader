# Your own bots and new strategies: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split strategies (code) from bots (the owner's instances). Let the owner create, duplicate, edit and delete bots, each with a style label and a risk multiplier. Add five new strategies across the aggressive, conservative and income styles. Make swing bots' exit rules run live.

**Architecture:**
- `Strategy` (renamed from `Bot`) stays code in `src/core/`.
- `Settings.bots` becomes a record of bot instances keyed by instance id. Each instance names its strategy. The five existing bots keep their ids (`orb`, `vwap`, `pullback`, `rsi2`, `rebound`), so every existing proposal and trade row still points at the right bot.
- The engine loops over instances instead of strategies.
- Proposals and trades also record the strategy id.
- Dividends come from Yahoo's chart endpoint, as a `div` field on daily bars.

**Tech Stack:** Vue 3 + TypeScript, Node server inside Vite, `node:sqlite`, `@stoqey/ib`, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-groups-bots-charts-news-advisor-design.md`, section 2.

## Global Constraints

- Long only; every entry is a proposal the owner approves. Global limits in `src/core/risk.ts` cap every bot.
- Style labels are exactly `aggressive`, `balanced`, `conservative` and `income`. On screen they read Aggressive, Balanced, Conservative and Income.
- Risk multiplier: 0.25 to 1, step 0.05. Shares are sized at `riskPerTrade × riskMult`, and `checkOrder` still checks the global `riskPerTrade`.
- Deleting a bot with a working or open trade is refused until that trade closes.
- The existing five bots keep their ids, numbers, groups and on/off state, with risk multiplier 1.
- Swing rule exits (owner's decision, 2026-11-28) run at 3:50 pm ET. A trade whose strategy's `exitAt` fired, or that has been held `maxHold` days, has its bracket cancelled and is sold at market. This matches the backtest and the intraday 3:55 pm exit.
- TWS pacing: the intraday and swing scan limits come from Settings (Task 4b; defaults 100 and 100) and are counted across all bot instances. After the first read of the day, a scan asks only for the newest bars.
- Before running vitest, `cd "E:/Projects/microtrader/code"` with a capital `E:`.
- Edit files with the line-ending-preserving helper (the repo is LF).

## Review Focus

1. **Upgrading saved settings:** the five bots keep their ids, numbers, groups and enabled state, with `riskMult` 1. The five new starter bots are added once, turned off. A starter bot the owner deletes does not come back on restart. Test in Task 2.
2. **Deleting a bot that is trading:** refused, with 409 naming the bot and symbol, when it has a working or open trade. When the delete succeeds, its open proposals are marked rejected with the note "Bot deleted". Test in Task 4.
3. **Two bots on the same strategy and symbol:** both may propose, because proposal de-duplication is per instance. The existing one-trade-per-symbol guard blocks the second approval. Test in Task 4.
4. **Swing rule exit:** fires once per trade, only for filled (`open`) trades, never on the entry day, and never while TWS is disconnected. It cancels the bracket, then sells `min(position, trade shares)`. Test in Task 7.
5. **Dividends unavailable:** when the Yahoo dividend read fails, the income bot skips that symbol with a warning, and never treats an unknown yield as zero or as passing. Test in Task 6.

---

### Task 0: Branch and ledger

- [ ] Branch `feature/bots` from `master` (done). Create the workspace with `sdd-workspace`, then the ledger with its first line naming this plan.

### Task 1: Strategies and styles

**Files:**
- Modify: `src/core/types.ts` (rename `Bot` to `Strategy`; add `Profile`, `suggests`, `presets`, `needsDividends`; add `div?` to `Bar`)
- Create: `src/core/strategies.ts`
- Modify: `src/core/bots.ts`, `src/core/backtest.ts` (type rename only)
- Test: `src/core/strategies.test.ts`

**Interfaces:**
- Produces:
  - `type Profile = 'aggressive' | 'balanced' | 'conservative' | 'income'`
  - `PROFILES: Profile[]`
  - `PROFILE_LABEL: Record<Profile, string>`
  - `STRATEGIES: Strategy[]` (the five existing first, then the new ones as Tasks 5 and 6 add them)
  - `strategyById(id): Strategy | undefined`
  - `strategyParams(s, saved?)`, which is `botParams` renamed (keep `botParams` as an alias until Task 4 removes the last use)
  - `startingBot(s: Strategy, profile: Profile): { params: Record<string, number>; riskMult: number }`
  - `DEFAULT_RISK_MULT: Record<Profile, number> = { aggressive: 1, balanced: 1, conservative: 0.5, income: 0.75 }`
- `Strategy` adds:
  - `suggests: Profile`
  - `presets?: Partial<Record<Profile, Record<string, number>>>`
  - `needsDividends?: true`
- `Bar` adds `div?: number`, the cash dividend whose ex-date is this bar's day.

The existing five get `suggests` values and presets as follows:

| id | suggests | aggressive | conservative |
|---|---|---|---|
| orb | aggressive | volMult 1.3, rr 2.5, lastEntry 180 | volMult 2, atrStop 1.5, marketFilter 1, lastEntry 90 |
| vwap | balanced | rr 2.5, endMin 330 | dipAtr 2, marketFilter 1 |
| pullback | balanced | rr 2.5 | slow 30, marketFilter 1 |
| rsi2 | balanced | rsiMax 15, rr 2.5 | trendFilter 1, rsiMax 5, atrStop 3 |
| rebound | aggressive | drawdownPct 30, rr 3 | drawdownPct 40, volMult 1.5 |

- [ ] **Step 1: Write the failing tests**
  - `every preset value is a known parameter within its range`: for every strategy, profile and key, `params.find(key)` exists and `min ≤ v ≤ max`.
  - `startingBot applies the style's numbers and risk`: `startingBot(rsi2, 'conservative')` gives `{ params: { ...rsi2Dip.defaults, trendFilter: 1, rsiMax: 5, atrStop: 3 }, riskMult: 0.5 }`. `startingBot(rsi2, 'balanced').params` equals the defaults.
  - `strategy ids are unique`.
- [ ] **Step 2:** Run `npx vitest run src/core/strategies.test.ts`. Expected: FAIL, because the module is missing.
- [ ] **Step 3:** Implement `strategies.ts`, the type changes and the presets.
- [ ] **Step 4:** Run `npx vitest run` and `npm run typecheck`. Expected: all pass.
- [ ] **Step 5:** Commit: "Strategies with style labels and starting numbers".

### Task 2: Bot instances in settings

**Files:**
- Modify: `src/core/settings.ts`
- Test: `src/core/core.test.ts`

**Interfaces:**
- Consumes: Task 1's `STRATEGIES`, `strategyById`, `strategyParams`, `startingBot`, `Profile`.
- Produces:
  - `interface BotSettings extends Universe { name: string; strategy: string; profile: Profile; enabled: boolean; params: Record<string, number>; riskMult: number }`
  - `Settings.bots: Record<string, BotSettings>`, keyed by instance id (`/^[a-z0-9-]{1,40}$/`, at most 30 bots)
  - `STARTER_BOTS: Record<string, Pick<BotSettings, 'groups'>>` for the new strategies: momentum → `['d-volume']`, gapgo → `['d-gappers']`, sma50pull, trend200 and dividend → `['sp500']`
  - `botName(s: Settings, id: string, strategy?: string): string`. It returns the instance name, else the strategy name, else the id.

Rules for `cleanSettings(raw, knownGroups?)`:
- **Missing `bots`:** the default ten bots. The five existing ones are on and watch `mine`. The five starters are off and watch their `STARTER_BOTS` groups. Each starter's params and riskMult come from `startingBot(strategy, suggests)`.
- **Legacy shape** (no entry has a `strategy` field):
  - Each key that is a strategy id becomes that strategy's bot, named after the strategy, with `profile = suggests`, `riskMult = 1` and its saved params, groups and enabled state.
  - Missing original five are added with the current defaults.
  - Then the starter bots are added, off.
- **New shape:**
  - An entry whose `strategy` is unknown is dropped.
  - `name` is trimmed to 40 characters, falling back to the strategy name.
  - `profile` must be valid, else the strategy's `suggests`.
  - `riskMult` is clamped to 0.25–1 and defaults to 1.
  - Starters are never re-added.
- **In both shapes:** an invalid id is dropped, and entries past 30 are dropped.

`migrateLegacy` keeps working on the old `watchlist` shape and runs first.

- [ ] **Step 1: Write the failing tests**
  - `upgrades saved bots to instances and adds the new starter bots once, turned off`: legacy `{ bots: { orb: { enabled: false, groups: ['mine'], extra: [], exclude: [], params: { rr: 3 } } } }` gives:
    - `bots.orb` equal to `{ name: 'Opening-range breakout', strategy: 'orb', profile: 'aggressive', enabled: false, riskMult: 1, … }`, with `params.rr` 3;
    - `bots.rsi2.enabled` true;
    - `bots.momentum` equal to `{ strategy: 'momentum', enabled: false, groups: ['d-volume'] }`.
  - `a deleted starter bot stays deleted`: `cleanSettings(cleanSettings({...}))` with `momentum` removed has no `momentum`.
  - `keeps two bots on the same strategy`: entries `a` and `b`, both with `strategy: 'rsi2'`, survive with their own params.
  - `clamps the risk multiplier and drops unknown strategies`: `riskMult` 3 gives 1, and 0.1 gives 0.25. `strategy: 'nope'` is dropped.
  - Update the existing settings and migration tests for the new shape.
- [ ] **Step 2:** Run `npx vitest run src/core/core.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. This step needs Task 5's and Task 6's strategy ids. Register placeholder entries for the five new ids now, with a working `evaluate` that returns null, and fill them in Tasks 5 and 6. Ledger this as a ruling.
- [ ] **Step 4:** Run `npx vitest run` and `npm run typecheck`. Expected: pass. Engine and view type errors from the new shape are fixed in Tasks 4 and 8, so typecheck is only required clean for `src/core` here. Ledger it.
- [ ] **Step 5:** Commit: "Bots are instances of strategies".

### Task 3: Strategy column on proposals and trades

**Files:**
- Modify: `server/db.ts`
- Test: `server/db.test.ts`

**Interfaces:**
- Produces:
  - Migration 3: `ALTER TABLE proposals ADD COLUMN strategy TEXT NOT NULL DEFAULT ''; UPDATE proposals SET strategy = bot;`, and the same for `trades`.
  - `ProposalRow.strategy: string`
  - `TradeRow.strategy: string`
  - `addProposal` and `addTrade` write it.

- [ ] **Step 1: Write the failing test** `old rows get their bot as the strategy`. Open a database at `user_version` 2 with a proposal and a trade whose `bot` is `rsi2`. Reopen it, and both rows read `strategy: 'rsi2'`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run`. Expected: pass.
- [ ] **Step 5:** Commit: "Record the strategy on proposals and trades".

### Task 4: Engine runs bot instances

**Files:**
- Modify: `server/engine.ts`
- Test: `server/engine.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: an internal `instances(s): { id: string; bs: BotSettings; strat: Strategy }[]`, covering the bots whose strategy is known. The following move to it:
  - `intradayUniverses`
  - `needsShortlist`, `swingCandidates`, `buildShortlist` (`byBot` keyed by instance id)
  - `scan`
  - `deleteGroup` (names the bots by `bs.name`)
  - `approve` (the trade copies `strategy`)

Changes:
- `scan` sizes with `{ ...limits, riskPerTrade: limits.riskPerTrade * bs.riskMult }`. Proposals carry `bot: id` and `strategy: strat.id`. Logs use `bs.name`.
- `saveSettings`: for an instance id that is in the current settings but not in the next, an active trade gives `fail(409, "<name> has an open trade in <SYM>. Delete it once that trade closes.")`. Otherwise the deleted bots' open proposals are decided `rejected` with the note "Bot deleted".
- Remove `botParams` and the `BOTS` imports outside `src/core`.

- [ ] **Step 1: Write the failing tests**
  - `sizes a bot's proposals with its risk multiplier`: `rsi2` with `riskMult` 0.5 and limits `riskPerTrade` 150 gives `shares ≤ floor(75 / (entry − stop))`. Use `dailyBars(true)` and `fetchBars`.
  - `two bots on one strategy each propose`: instances `a` and `b`, both `rsi2` and both watching `c-x` `['AAA']`, with dip bars, give 2 open proposals with bots `a` and `b` and strategy `rsi2`.
  - `refuses to delete a bot with an open trade`: add an `open` trade for bot `rsi2` with symbol `AAA`. Saving settings without `rsi2` throws `/Oversold snap-back \(RSI 2\) has an open trade in AAA/`.
  - `deleting a bot rejects its open proposals`: one open proposal for `vwap`, then save without `vwap`, and the proposal is `rejected` with the note `Bot deleted`.
  - Update the existing tests that use `only()` to the instance shape (keep `only` keyed by instance id).
- [ ] **Step 2:** Run `npx vitest run server/engine.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run`. Expected: pass. Run `npm run typecheck`: `server/` is clean.
- [ ] **Step 5:** Commit: "Engine runs bot instances with their own risk".

### Task 4b: Higher scan limits with incremental bar reads (owner request, 2026-11-28)

**Why:** the owner found the 30-symbol intraday budget too tight: 5 bots can't each use a daily list. Per IBKR's docs, the hard limit of 60 requests in 10 minutes applies only to bars of 30 seconds or less. For 1-minute bars and larger it was lifted, and a soft throttle remains for heavy requests, plus a cap of 50 simultaneous open requests (https://interactivebrokers.github.io/tws-api/historical_limitations.html).

**Files:** `src/core/groups.ts`, `src/core/settings.ts`, `server/ib.ts`, `server/engine.ts`, `src/views/SettingsView.vue`, `src/views/BotsView.vue`, `src/views/GroupsView.vue` (copy), tests.

**Interfaces:**
- `Settings.scanLimits: { intraday: number; swing: number }`. Defaults are 100 and 100. Intraday is clamped to 30–200 and swing to 40–200. The constants `INTRADAY_BUDGET` (30) and `SWING_CAP` (40) become the minimums.
- `checkBudget(universes, groups, limit)`. Its message uses `limit`.
- `intradayAllowed`, `swingCandidates`, `buildShortlist`, `needsShortlist` and the backtest cut read `settings.scanLimits`.
- `ib.bars(symbol, tf, duration?: string)`. When `duration` is omitted, the request is the full read (`'10 D'` for 5m, `'2 Y'` for 1d).

**Incremental reads in `engine.bars`:** there is one full TWS read per symbol, timeframe and ET day. Later TWS reads ask for `'3600 S'` (5m) or `'5 D'` (1d) and merge into the cached series by `t`: a bar with the same `t` is replaced, newer bars are appended, and the series stays sorted. A failed tail read falls back to the existing Yahoo path. Yahoo reads stay full.

**Scan watchdog:** a scan that takes over 4 minutes logs a warning once a day: "A scan took <m> min for <n> symbols; lower the scan limits in Settings if this keeps happening."

**Copy:** the Bots meter reads "Intraday bots: N of <limit> symbols". The Settings page gets a "Scan limits" card with the two numbers. Hints:
- Intraday: "Symbols all intraday bots together read every 5 minutes. Higher = more TWS requests."
- Swing: "Symbols swing bots read near the close."

- [ ] **Step 1: Write the failing tests**
  - `reads the full history once a day, then only the latest bars`: the fake `ib.bars` records `duration`. The first `engine.bars('AAA','5m',0)` passes `undefined`, and the second passes `'3600 S'`. A tail bar with an existing `t` replaces it, and a new `t` is appended.
  - `uses the scan limit from settings`: with `scanLimits.intraday` 100, saving bots that load 60 symbols is accepted. With 50, it is refused with `/limit is 50/`.
  - `swing cap follows the setting`: a 60-symbol swing universe with `scanLimits.swing` 100 scans all 60 and builds no shortlist.
  - Update the tests that relied on 30 and 40 to set `scanLimits` to 30 and 40.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run` and `npm run typecheck` (`server/` and `src/core` clean).
- [ ] **Step 5:** Commit: "Scan limits in Settings; read only new bars after the first read".

### Task 5: Aggressive intraday strategies

**Files:**
- Create: `src/core/bots-more.ts` (imports the helpers from `bots.ts`, exported there)
- Modify: `src/core/strategies.ts` (replace the placeholders)
- Test: `src/core/bots-more.test.ts`

**`momentum`** ("Momentum on heavy volume"; intraday, 5m; suggests aggressive)
- Signal at the close of bar i, between `startMin` and `endMin` minutes after the open, when all of these hold:
  - the close is above every earlier high today (a new high of day);
  - the close is above the session VWAP;
  - the close is in the top `closeRange` of the bar's range: `(c − l) / (h − l) ≥ closeRange`;
  - the bar's volume is at least `volMult` × the average of the 20 bars before it;
  - the market filter passes when on.
- Stop: the higher of the bar's low and `entry − atrStop × ATR14`. Target: `rr` × risk.
- Params and defaults:

  | param | default | range |
  |---|---|---|
  | volMult | 2.5 | 1.5–6 |
  | closeRange | 0.7 | 0.5–1 |
  | atrStop | 1 | 0.5–3 |
  | rr | 2.5 | 1–5 |
  | startMin | 15 | 5–120 |
  | endMin | 240 | 60–360 |
  | marketFilter | 1 | 0–1 |

- Presets: conservative `{ volMult: 3.5, rr: 2, endMin: 120 }`. Balanced: `{ volMult: 3, rr: 2 }`.

**`gapgo`** ("Gap and go"; intraday, 5m; suggests aggressive)
- The day's first bar must start at 9:30 ET. The gap is `(first open − previous session's last close) / previous close × 100`, and must fall within `gapPct`–`maxGapPct`.
- Signal at the close of bar i, within `lastEntry` minutes, when all of these hold:
  - the close breaks above the first bar's high for the first time today;
  - the close is above the previous close and the session VWAP;
  - the bar's volume is at least the average of today's earlier bars.
- Stop: the higher of the first bar's low and the VWAP, minus 0.05; null if not below the entry. Target: `rr` × risk.
- Params and defaults:

  | param | default | range |
  |---|---|---|
  | gapPct | 4 | 2–20 |
  | maxGapPct | 30 | 10–100 |
  | rr | 2 | 1–5 |
  | lastEntry | 60 | 15–180 |
  | marketFilter | 0 | 0–1 |

- Presets: conservative `{ gapPct: 6, marketFilter: 1, lastEntry: 30 }`.

Both need `rules` and `summary` copy in the style of the existing bots (plain language, says what it buys and when).

- [ ] **Step 1: Write the failing tests** on built 5-minute bars:
  - `momentum signals a new high of day on heavy volume above VWAP`;
  - `momentum stays quiet on a new high on ordinary volume`;
  - `gapgo buys the first break of the opening bar after a 5% gap`, building the prior session too;
  - `gapgo ignores a 1% gap`;
  - `gapgo ignores a second break the same day`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run`. Expected: pass.
- [ ] **Step 5:** Commit: "Momentum and gap-and-go strategies".

### Task 6: Conservative and income swing strategies, and dividends

**Files:**
- Modify: `src/core/bots-more.ts`, `src/core/strategies.ts`, `server/yahoo.ts`, `server/engine.ts`
- Test: `src/core/bots-more.test.ts`, `server/engine.test.ts`

**Interfaces:**
- `yahooBars(symbol, '1d')` adds `&events=div` and sets `div` on the bar whose ET day equals the dividend's day. A dividend on a day with no bar goes on the next bar.
- `yahooDividends(symbol, f = fetch): Promise<{ t: number; amount: number }[]>` reads `range=2y&interval=1d&events=div`.
- `withDividends(bars, divs)` is pure and exported from `server/yahoo.ts`.
- `trailingYield(bars, i): number` (percent) is exported from `bots-more.ts`. It sums `div` over the bars with `t > bars[i].t − 365 days`, divided by `bars[i].c`.
- `engine.bars(symbol, tf, maxAgeMs, { dividends })`: when `dividends` is set and the bars came from TWS, it merges `yahooDividends` (cached per symbol per ET day). When the read fails, it throws `Error("Dividends for <SYM> couldn't be read (<reason>)")`. `scan`, the backtest and `buildShortlist` pass `dividends: strat.needsDividends`. In `scan` the throw goes to the existing per-symbol catch, which logs a warning.

**`sma50pull`** ("Pullback to the 50-day average"; swing, 1d; suggests conservative)
- Trend: `sma50 > sma200`, `c > sma200`, and `sma50[i] > sma50[i − 10]`.
- Signal: `low ≤ sma50 × (1 + touchPct/100)`, `c > sma50` and `c > c[i−1]`.
- Stop: `min(low, sma50) − atrStop × ATR14`. Target: `rr` × risk.
- `exitAt`: a close below `sma50 − ATR14` gives "Closed well below the 50-day average".
- `maxHold`: `hold`.
- `nearSetup`: null when the trend fails or `(low − sma50)/sma50 × 100 − touchPct > 8`; otherwise `max(0, that)`.
- Params and defaults: touchPct 1.5 (0–5), atrStop 1.5 (0.5–4), rr 2 (1–5), hold 20 (5–60).
- Presets: aggressive `{ touchPct: 3, rr: 2.5 }`.

**`trend200`** ("200-day trend follower"; swing, 1d; suggests conservative)
- Signal: `c > sma200`, `sma200[i] > sma200[i − 20]`, and `c` above the highest close of the `breakout` days before i.
- Stop: `entry − atrStop × ATR14`. Target: `rr` × risk.
- `exitAt`: a close below `sma(exitSma)` gives "Closed below the <n>-day average".
- `maxHold`: `hold`.
- `nearSetup`: null unless `c > sma200`; otherwise `(highest close − c)/c × 100`, null when over 10.
- Params and defaults: breakout 55 (20–120), atrStop 3 (1.5–6), rr 3 (1.5–6), exitSma 50 (20–100), hold 60 (20–120).
- Presets: aggressive `{ breakout: 20, rr: 4 }`.

**`dividend`** ("Dividend payer on a pullback"; swing, 1d; suggests income; `needsDividends`)
- Signal when all of these hold:
  - `trailingYield` is between `minYield` and `maxYield`;
  - `c > sma200`;
  - `c ≤ (1 − pullPct/100) ×` the highest close of the last 20 days;
  - `c > c[i−1]`.
- Stop: `entry − atrStop × ATR14`. Target: `rr` × risk.
- `exitAt`: a close at or above the highest close of the 20 days before i gives "Back at its 20-day high".
- `maxHold`: `hold`.
- `nearSetup`: null unless the yield is in range and `c > sma200`; otherwise `max(0, pullPct − drop%)`.
- The `why` text names the yield: "Pays about 3.1% a year in dividends".
- Params and defaults: minYield 2.5 (0–8), maxYield 12 (6–20), pullPct 5 (2–15), atrStop 2.5 (1–5), rr 2 (1–4), hold 30 (10–60).
- Presets: conservative `{ minYield: 3, atrStop: 3 }`.

- [ ] **Step 1: Write the failing tests**
  - One signal test and one quiet test per strategy, on built daily bars of at least 260 bars.
  - `trailingYield sums a year of dividends`: four `div` values of 0.25 at a close of 40 give 2.5.
  - `withDividends puts a dividend on its day, or the next bar after a holiday`.
  - Engine test `an income bot skips a symbol whose dividends can't be read`, with TWS connected, `ib.bars` returning bars, and the dividend fetch rejecting: no proposal, and the log contains "Dividends for AAA couldn't be read". Inject `opts.fetchDividends`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run` and `npm run typecheck`. Expected: pass (views excepted until Task 8).
- [ ] **Step 5:** Commit: "Conservative and income strategies; dividends from Yahoo".

### Task 7: Swing rule exits run live

**Files:**
- Modify: `server/engine.ts`
- Test: `server/engine.test.ts`

**Interfaces:**
- `swingExits(now = Date.now())` is exported on the engine object and called from `tick()`. Constant: `SWING_EXIT_MIN = 15 * 60 + 50`.

It acts when the market is open, `clock.min ≥ SWING_EXIT_MIN` and TWS is connected, on each active trade where:
- `style === 'swing'` and `status === 'open'`;
- `!timeExitSent`, and `day !== clock.day`;
- it hasn't been checked today (an in-memory set keyed by `${day}:${id}`).

For each such trade:
1. Find its bot. If the instance is gone, use the strategy with defaults.
2. Read daily bars, with dividends when the strategy needs them.
3. `i` is the last bar and `k` is the index of the bar whose ET day is `trade.day`.
4. `why = strat.exitAt?.(bars, i, p, trade.limit)`. If there is none and `i − k ≥ maxHold`, `why = "Held <n> days"`.
5. If `why` is set: cancel `orderIds`, sell `min(position, trade.shares)` at market with ref `mt:<id8>:exit`, then `updateTrade(id, { timeExitSent: true, exitNote: why })`, then log `order`: "Swing exit: <SYM>, <why>, sold <n> at market".
6. A failed bar read logs a warning and retries on the next tick, so the trade is not marked checked.

- [ ] **Step 1: Write the failing tests**, using a fake `ib` that records `cancel` and `sellMarket` calls and has a position of 40 AAA:
  - `sells a swing trade whose exit rule fired`: an `rsi2` trade opened yesterday, at 3:51 pm ET, with bars whose last close is above the 5-day average, gives one cancel per order id, `sellMarket('AAA', 40, …)`, and the note `Closed above the 5-day average`.
  - `sells after the holding limit`.
  - `leaves a trade opened today alone`.
  - `does nothing when TWS is not connected`.
  - `sells once`: two calls give one sale.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run`. Expected: pass.
- [ ] **Step 5:** Commit: "Swing bots' exit rules run live at 3:50 pm".

### Task 8: API and pages

**Files:**
- Modify: `server/api.ts`, `src/api.ts`, `src/views/BotsView.vue`, `src/views/Dashboard.vue`, `src/views/TradesView.vue`, `src/views/BacktestView.vue`

**API:**
- `POST /backtest { bot }` takes an instance id. It uses that bot's params and universe, sizes with `riskPerTrade × riskMult`, and passes `dividends`.
- `GET /bots` returns `{ strategies: [{ id, name, style, suggests }] }`.
- `ProposalRow` and `TradeRow` types gain `strategy`.

**Bots page** (design with the ui-ux-playbook; reuse the existing card, chips and buttons):

- **New bot**, a card above the list:
  - Strategy select, grouped by suggested style (Aggressive, Balanced, Conservative, Income), with the strategy's summary below.
  - Style select, which defaults to the strategy's `suggests`.
  - Name, which defaults to the strategy name.
  - **Add bot** creates the bot in the draft, turned off, with `startingBot(strategy, style)` and groups from `STARTER_BOTS` or `['mine']`, and scrolls to it. The owner then saves.
- **Each bot card:**
  - A name field.
  - A style chip and select. The strategy name is shown, so you can tell which code it runs.
  - Risk multiplier as a number field, 0.25–1, step 0.05. The hint reads "Risks <$> a trade (<mult> × your <$> limit)".
  - **Use <style> starting numbers** sets the params and riskMult from `startingBot`.
  - **Duplicate** copies the bot as "<name> (copy)", turned off.
  - **Delete** removes it from the draft and shows "Deleted <name>. Save to confirm, or Undo." The server's 409 is shown as the save error.
- The intraday budget meter counts the draft's enabled intraday bots, as today.
- New ids: `b-` plus 8 hex characters from `crypto.getRandomValues`.

**Other pages:**
- Dashboard and Trades show names with `botName(settings, row.bot, row.strategy)`.
- Backtest loops over the bot instances in settings order and labels each with its name and style.

- [ ] **Step 1:** Implement the API change, with a test that `POST /backtest` with an unknown bot gives 400 "Unknown bot", if `api.ts` already has tests. If it has none, ledger that the API is covered by the engine tests and the browser checks below.
- [ ] **Step 2:** Implement the pages. Run `npm run typecheck`. Expected: clean.
- [ ] **Step 3:** Browser checks on the dev server, in light at 1280px and dark at 360px:
  - Add a bot, then save.
  - Duplicate, change the style and apply its starting numbers.
  - Delete, then Undo.
  - Delete and save.
  - Confirm the 409 path shows its message: use a test trade in a copy of the database, never the real one.
  - Run the ui-ux-playbook contrast checker on any new colour pairs.
- [ ] **Step 4:** Run `npx vitest run`. Expected: pass.
- [ ] **Step 5:** Commit: "New bot, duplicate, delete, styles and risk on the Bots page".

### Task 9: README

- [ ] In "How it works", document:
  - `src/core/strategies.ts`;
  - bots as instances, with style labels and the risk multiplier;
  - the five new strategies, one line each;
  - live swing exits at 3:50 pm;
  - dividends from Yahoo.
- [ ] Run `npm test` and `npm run build`. Expected: PASS.
- [ ] Commit: "README: your own bots".

---

## Amendments from the Fable plan review (2026-11-28). They override the task text above.

**Task 2:**
- `Settings.version = 2` is written by `cleanSettings`. The legacy path runs only when `version` is absent; the shape is never guessed.
- In version 2, an empty `bots` stays empty: a deleted starter, or every bot deleted, never comes back.
- `engine.saveSettings` with `bots` absent keeps the current bots, not the defaults.
- Tests: `an empty bots list stays empty` and `a save without bots keeps them`.

**Task 3:**
- `openDb` copies the database file to `data/backup-<ET day>-v<from>.db` before running any migration on an existing file (not `:memory:`, and not when `user_version` is 0).
- Test: run it in a temp directory.

**Task 4b:** the scan limits are a union across all bot instances, never per instance.

**Task 5, `momentum`:**
- The day's first bar must start at 9:30.
- Volume baseline: the average volume of the bar at the same minute of the day over the prior sessions in the series, needing at least 3. With fewer than 3, no signal.
- First signal today only: no earlier bar today met every condition.
- Tests: `momentum signals once a day` and `momentum needs three prior sessions`.

**Task 5, `gapgo`:**
- New param `volMult`: default 0.8, range 0.3–3.
- The baseline is the average of today's bars before i, excluding the first bar. With none, the volume check is skipped.
- Stop: `max(first low, VWAP) − 0.1 × ATR14`. If `entry − stop < 0.5 × ATR14`, the stop becomes `entry − 0.5 × ATR14`.

**Task 6:**
- `engine.bars` cache key includes the dividends flag (`symbol:tf:div`), so cached bars without dividends never reach an income bot.
- `trailingYield(bars, i)` sums only `j ≤ i`, and returns `null` when `bars[i].t − bars[0].t < 365 days`. A `dividend` signal needs a non-null yield.
- `minYield` range is 0.5–8.
- Test: `trailingYield ignores later dividends and short histories`.

**Task 6, `sma50pull`:**
- New param `extPct`: default 3, range 0–10. A signal needs the highest close of the 10 days before i to be at least `sma50 × (1 + extPct/100)`.
- `nearSetup` returns null when `c < sma50`.

**Task 6, `dividend`:** `exitAt` fires on "Back at its 20-day high" only when `c > entry` too.

**Task 7:**
- An in-flight guard, like `building`, makes a second call return at once while one runs. The trade is marked checked before the first await.
- Cancels are wrapped in try/catch. `timeExitSent` and the note are set only after `sellMarket` resolves. A throw logs an `error` and retries on the next tick.
- Unfilled exit: a swing trade with `timeExitSent` true whose position is still held on a later ET day gets an `error` log, "Swing exit for <SYM> didn't fill; selling again", and one resend that day.
- Skip with a warning when `k < 0` (no bar for the entry day), or when the last bar's ET day is not today.
- Exits run whatever the kill switch, scanner and bot on/off state.
- Tests:
  - `sells once when two checks overlap`: two concurrent calls with a slow fake `bars`;
  - `resends an exit that didn't fill`;
  - `skips when the bars are stale`.

**Task 8:** a bot card hint: "Changing the hold or exit numbers also changes them for this bot's open trades."

**Deferred (ledgered):** a startup notice for swing trades whose 3:50 pm check was missed while the app or TWS was down.
