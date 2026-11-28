# Ticker Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bots scan groups of stocks (index lists, the owner's own lists, and a fresh daily list from TWS's market scanner) instead of a hand-typed watchlist.

**Architecture:** A pure `src/core/groups.ts` module (types, resolving a bot's symbols, the scan budget, parsing index lists) shared by server and page. Groups live in SQLite (`groups`, `daily_lists`). The engine resolves each bot's symbols from its groups at scan time, rebuilds daily groups from the TWS scanner after the open, refreshes index groups from Wikipedia monthly, and gives swing bots a pre-market shortlist so large groups fit the data limits. Swing proposals get a 3:58 pm ET deadline.

**Tech Stack:** TypeScript, Vue 3, Node (inside `vite preview`), `node:sqlite`, `@stoqey/ib`, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-groups-bots-charts-news-advisor-design.md`, section "1. Ticker groups" (this plan covers only that section; bots, charts, news and advisor get their own plans).

## Global Constraints

- Never send an order without the owner's approval; nothing in this plan creates orders.
- Do not weaken any check in `src/core/risk.ts`; the proposal-age check changes only to use the new deadline.
- Intraday bots together scan at most **30** distinct symbols per 5-minute scan (`INTRADAY_BUDGET = 30`).
- Swing bots evaluate at most **40** distinct symbols near the close (`SWING_CAP = 40`).
- A daily group counts toward the intraday budget at its row cap (`scan.rows`), default **15**, max **30**.
- Swing proposals stay open until **3:58 pm ET** on the day they are made.
- QQQ (`MARKET_SYMBOL`) is the market gauge and is never scanned unless a bot lists it in `extra`.
- Symbols are stored uppercase in the form `^[A-Z][A-Z.]{0,5}$` (e.g. `BRK.B`). Yahoo gets `-` for `.`; TWS gets a space.
- Index lists come from Wikipedia raw wikitext:
  `https://en.wikipedia.org/w/index.php?title=<page>&action=raw`, pages `List_of_S%26P_500_companies`,
  `List_of_S%26P_400_companies`, `List_of_S%26P_600_companies`. Rows look like `|| {{NyseSymbol|MMM}}` then
  `|| [[3M]]` then `|| Industrials` (the GICS sector, third cell). `NasdaqSymbol` appears too. Send a generic
  User-Agent `microtrader-local/0.1`; never anything that identifies the owner.
- The site stays this-PC-only; no new network listeners.
- UI work follows the ui-ux-playbook skill (`anthropic-skills:ui-ux-playbook`): load it before Task 8.

## Review Focus

1. **Overlapping groups and exclusions:** a symbol in two groups, or in both `extra` and `exclude`, is scanned once, and `exclude` always wins. Test in Task 1.
2. **Bad index download:** Wikipedia returns an error page, a changed table, or a partial list. The old list stays and the group's note says why; a list shorter than its minimum (S&P 500 ≥ 480, 400 ≥ 380, 600 ≥ 570) is rejected. Test in Task 4.
3. **TWS not connected or the scanner returns nothing at 9:35:** the daily group keeps its last list, and its note names the day that list is from. Test in Task 5.
4. **Upgrading an existing database:** the saved `watchlist` becomes "My watchlist", every bot keeps exactly the symbols it watched, and this happens once. Test in Task 2.
5. **Deleting or editing a group that bots use:** deleting is refused with the bots' names. An edit that would push the intraday bots over 30 symbols is refused with the count. Test in Tasks 1 and 7.

---

## File Structure

- Create `src/core/groups.ts`: group types, `resolveUniverse`, `intradayLoad`, `checkBudget`, `parseIndexWikitext`, `INDEX_SOURCES`, `SECTORS`, `cleanSymbols`, symbol mapping helpers.
- Create `src/core/groups.test.ts`.
- Modify `src/core/settings.ts`: `BotSettings` gets a universe instead of `symbols`; `watchlist` leaves `Settings`; `migrateLegacy`.
- Modify `src/core/risk.ts`: `proposalExpiry`; `GuardInput.expiresAt` replaces the age check.
- Modify `src/core/types.ts`: optional `Bot.nearSetup`.
- Modify `src/core/bots.ts`: `nearSetup` for `rsi2` and `rebound`.
- Modify `server/db.ts`: migration 2 (`groups`, `daily_lists`, `proposals.expires_at`), group functions.
- Create `server/db.test.ts`.
- Create `server/indexes.ts`: download and build index groups.
- Create `server/indexes.test.ts` with fixture `server/fixtures/sp500-sample.txt`.
- Modify `server/ib.ts`: `scan(sub)`; `.` to space in `stock()`.
- Modify `server/yahoo.ts`: `.` to `-` in the URL.
- Modify `server/engine.ts`: universes, daily rebuild, index refresh, swing shortlist, expiry.
- Create `server/engine.test.ts` (fake `ib`, fake `fetchBars`, `:memory:` db).
- Modify `server/api.ts`: group routes, budget check on settings, backtest symbols.
- Modify `src/api.ts`: `Group` type, `loadGroups()`.
- Create `src/views/GroupsView.vue`; modify `src/views/BotsView.vue`, `src/views/SettingsView.vue`, `src/App.vue` (new tab).
- Modify `README.md`.

---

### Task 0: Baseline commit

The repo has uncommitted work from earlier sessions (deploy script, API changes).

- [ ] **Step 1:** Run `git status --short`. Confirm the changes are the deploy folder, README, package.json, server/api.ts, vite.config.ts, docs. Show the list to the owner and ask before committing.
- [ ] **Step 2:** `npm test` and `npm run typecheck`. Expected: both pass. Record any failure before changing anything.
- [ ] **Step 3:** With the owner's OK: `git add -A && git commit -m "IIS deploy script, design spec and groups plan"`.

---

### Task 1: Core groups module

**Files:** Create `src/core/groups.ts`, `src/core/groups.test.ts`.

**Interfaces:**
- Consumes: `MARKET_SYMBOL` from `src/core/settings.ts` (move it to `groups.ts` and re-export from settings to avoid an import cycle).
- Produces:
  ```ts
  export type GroupKind = 'index' | 'custom' | 'daily'
  export type ScanCode = 'TOP_OPEN_PERC_GAIN' | 'TOP_PERC_GAIN' | 'HOT_BY_VOLUME'
  export interface DailyScan { scanCode: ScanCode; abovePrice: number; belowPrice: number; aboveVolume: number; rows: number }
  export interface Group { id: string; name: string; kind: GroupKind; symbols: string[]; refreshedAt: number | null; note: string | null; scan: DailyScan | null }
  export interface Universe { groups: string[]; extra: string[]; exclude: string[] }
  export const INTRADAY_BUDGET = 30
  export const SWING_CAP = 40
  export const MARKET_SYMBOL = 'QQQ'
  export function cleanSymbols(raw: unknown, max = 600): string[]
  export function resolveUniverse(u: Universe, groups: ReadonlyMap<string, Group>): string[]
  export function intradayLoad(universes: Universe[], groups: ReadonlyMap<string, Group>): number
  export function checkBudget(universes: Universe[], groups: ReadonlyMap<string, Group>): string | null
  export interface IndexSource { id: string; name: string; page: string; min: number }
  export const INDEX_SOURCES: IndexSource[]   // sp500, sp400, sp600
  export const SECTORS: string[]              // the 11 GICS sector names exactly as Wikipedia writes them
  export const sectorGroupId: (sector: string) => string   // 'sp500-' + slug, e.g. 'sp500-information-technology'
  export function parseIndexWikitext(text: string): { symbol: string; sector: string }[]
  export const DAILY_SEEDS: Group[]           // d-gappers, d-gainers, d-volume
  ```

- [ ] **Step 1: Write the failing tests** in `src/core/groups.test.ts`:

```ts
const g = (id: string, symbols: string[], kind: GroupKind = 'custom', rows = 15): Group =>
  ({ id, name: id, kind, symbols, refreshedAt: null, note: null, scan: kind === 'daily' ? { scanCode: 'TOP_PERC_GAIN', abovePrice: 2, belowPrice: 200, aboveVolume: 500_000, rows } : null })
const map = (...gs: Group[]) => new Map(gs.map((x) => [x.id, x]))

it('resolves groups, extras and exclusions once, exclude wins, QQQ only when listed', () => {
  const m = map(g('a', ['SOUN', 'RXRX', 'QQQ']), g('b', ['RXRX', 'IONQ']))
  expect(resolveUniverse({ groups: ['a', 'b'], extra: ['RKLB', 'IONQ'], exclude: ['IONQ'] }, m)).toEqual(['RKLB', 'RXRX', 'SOUN'])
  expect(resolveUniverse({ groups: ['a'], extra: ['QQQ'], exclude: [] }, m)).toContain('QQQ')
  expect(resolveUniverse({ groups: ['missing'], extra: [], exclude: [] }, m)).toEqual([])
})
it('counts daily groups at their row cap and refuses over 30', () => {
  const m = map(g('a', Array.from({ length: 20 }, (_, i) => `S${String.fromCharCode(65 + i)}`)), g('d', [], 'daily', 15))
  expect(intradayLoad([{ groups: ['a'], extra: [], exclude: [] }, { groups: ['d'], extra: [], exclude: [] }], m)).toBe(35)
  expect(checkBudget([{ groups: ['a', 'd'], extra: [], exclude: [] }], m)).toMatch(/35 symbols.*limit is 30/)
  expect(checkBudget([{ groups: ['d'], extra: [], exclude: [] }], m)).toBeNull()
})
it('cleans symbols', () => {
  expect(cleanSymbols(['soun', ' brk.b ', 'bad symbol!', 'SOUN', 7])).toEqual(['SOUN', 'BRK.B'])
})
it('parses index wikitext rows with sectors', () => {
  const text = '|-\n|| {{NyseSymbol|MMM}}\n|| [[3M]]\n|| Industrials \n|| x\n|-\n|| {{NasdaqSymbol|AAPL}}\n|| [[Apple Inc.]]\n|| Information Technology\n'
  expect(parseIndexWikitext(text)).toEqual([{ symbol: 'MMM', sector: 'Industrials' }, { symbol: 'AAPL', sector: 'Information Technology' }])
})
```

- [ ] **Step 2:** `npx vitest run src/core/groups.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/core/groups.ts`.** `resolveUniverse` returns sorted, de-duplicated symbols; drops `MARKET_SYMBOL` unless it is in `extra`. `intradayLoad` counts distinct symbols from non-daily groups plus extras minus excludes, plus `scan.rows` once per distinct daily group. `checkBudget` message: `` `Intraday bots would scan ${n} symbols; the limit is ${INTRADAY_BUDGET}. Remove a group or lower a daily list's size.` ``. `parseIndexWikitext`: for each `{{(Nyse|Nasdaq)Symbol|X}}`, the sector is the second `||` cell after it; keep only sectors in `SECTORS`. `INDEX_SOURCES`: `{ id: 'sp500', name: 'S&P 500', page: 'List_of_S%26P_500_companies', min: 480 }`, `{ id: 'sp400', name: 'S&P MidCap 400', …, min: 380 }`, `{ id: 'sp600', name: 'S&P SmallCap 600', …, min: 570 }`. `DAILY_SEEDS`: "Opening gappers" (`TOP_OPEN_PERC_GAIN`), "Top % gainers" (`TOP_PERC_GAIN`), "Hot by volume" (`HOT_BY_VOLUME`); all `abovePrice: 2, belowPrice: 200, aboveVolume: 500_000, rows: 15`, `symbols: []`, `note: 'Built from the TWS scanner after the open'`.
- [ ] **Step 4:** `npx vitest run src/core/groups.test.ts`. Expected: PASS.
- [ ] **Step 5:** `git add src/core/groups.ts src/core/groups.test.ts && git commit -m "Groups core: universes, scan budget, index parsing"`

---

### Task 2: Settings use universes; legacy watchlist migrates

**Files:** Modify `src/core/settings.ts`, `src/core/core.test.ts`; minimal edits to `src/views/BotsView.vue`, `src/views/SettingsView.vue`, `server/api.ts` so the typecheck stays green (full UI comes in Task 8).

**Interfaces:**
- Consumes: `Universe`, `cleanSymbols`, `MARKET_SYMBOL` from Task 1.
- Produces:
  ```ts
  export interface BotSettings extends Universe { enabled: boolean; params: Record<string, number> }
  export interface Settings { /* as today, minus watchlist */ }
  export const MY_WATCHLIST = 'mine'
  export function cleanSettings(raw: unknown, knownGroups?: ReadonlySet<string>): Settings  // unknown group ids dropped when knownGroups given
  export function migrateLegacy(raw: unknown): { raw: unknown; watchlist: string[] | null }
  ```
  Defaults: every bot `{ groups: ['mine'], extra: [], exclude: [] }`. `START_WATCHLIST` stays as the seed of "My watchlist".

- [ ] **Step 1: Write the failing tests** in `src/core/core.test.ts` (replace the watchlist assertions of the existing settings test):

```ts
it('migrates the old watchlist into My watchlist without changing what bots watch', () => {
  const old = { watchlist: ['SOUN', 'RXRX', 'IONQ'], bots: { orb: { enabled: true, symbols: ['SOUN', 'RXRX', 'IONQ'] }, rsi2: { enabled: false, symbols: ['SOUN'] } } }
  const { raw, watchlist } = migrateLegacy(old)
  expect(watchlist).toEqual(['SOUN', 'RXRX', 'IONQ'])
  const s = cleanSettings(raw)
  expect(s.bots.orb).toMatchObject({ groups: ['mine'], extra: [], exclude: [] })
  expect(s.bots.rsi2).toMatchObject({ enabled: false, groups: [], extra: ['SOUN'] })
  expect('watchlist' in s).toBe(false)
  expect(migrateLegacy(raw).watchlist).toBeNull() // second run does nothing
})
it('drops unknown groups when the known set is given', () => {
  const s = cleanSettings({ bots: { orb: { groups: ['mine', 'gone'], extra: ['soun'], exclude: [] } } }, new Set(['mine']))
  expect(s.bots.orb).toMatchObject({ groups: ['mine'], extra: ['SOUN'] })
})
```

- [ ] **Step 2:** `npx vitest run src/core/core.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `migrateLegacy` (a bot whose old `symbols` equals the old watchlist as a set gets `groups: ['mine']`, otherwise `extra: symbols`) and the new `cleanSettings`. Minimal view and api edits: SettingsView loses the watchlist box (replace it with the line "Symbols now live in groups: Groups tab."); BotsView temporarily lists `draft[b.id].extra`; `server/api.ts` backtest default symbols become `[]` until Task 7.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Settings: bots watch groups; migrate the old watchlist"`.

---

### Task 3: Database: groups, daily lists, proposal deadline

**Files:** Modify `server/db.ts`; create `server/db.test.ts`.

**Interfaces:**
- Consumes: `Group` from Task 1.
- Produces on the `Db` object:
  ```ts
  listGroups(): Group[]
  getGroup(id: string): Group | null
  putGroup(g: Group): void              // insert or replace
  deleteGroup(id: string): void
  putDailyList(groupId: string, day: string, symbols: string[]): void
  dailyList(groupId: string, day: string): string[] | null
  expireProposals(now: number): number  // was (before); now uses expires_at
  ```
  `ProposalRow` gains `expiresAt: number`.

Migration 2 (append to `MIGRATIONS`):
```sql
CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, symbols TEXT NOT NULL, refreshed_at INTEGER, note TEXT, scan TEXT);
CREATE TABLE daily_lists (group_id TEXT NOT NULL, day TEXT NOT NULL, symbols TEXT NOT NULL, PRIMARY KEY (group_id, day));
ALTER TABLE proposals ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
UPDATE proposals SET expires_at = created_at + 600000;
```

- [ ] **Step 1: Write the failing tests** (`openDb(':memory:')`): put/get/list/delete a group round-trips every field including `scan`; `putDailyList` then `dailyList` returns the list and `null` for another day; a proposal with `expiresAt = 1000` is expired by `expireProposals(1001)` and not by `expireProposals(999)`.
- [ ] **Step 2:** `npx vitest run server/db.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update `addProposal`/`prop()` for `expires_at`.
- [ ] **Step 4:** `npx vitest run server/db.test.ts && npm run typecheck`. Expected: PASS (engine call site of `expireProposals` updated to pass `Date.now()`; real deadlines come in Task 6).
- [ ] **Step 5:** Commit: `"DB: groups, daily lists, proposal deadlines"`.

---

### Task 4: Index groups from Wikipedia

**Files:** Create `server/indexes.ts`, `server/indexes.test.ts`, `server/fixtures/sp500-sample.txt` (about 10 real rows copied from the page, plus one header). Modify `server/yahoo.ts`, `server/ib.ts` (symbol mapping only).

**Interfaces:**
- Consumes: `INDEX_SOURCES`, `SECTORS`, `sectorGroupId`, `parseIndexWikitext`, `Group` (Task 1).
- Produces:
  ```ts
  export async function downloadIndexGroups(prev: ReadonlyMap<string, Group>, f: typeof fetch = fetch, now = Date.now()): Promise<{ groups: Group[]; errors: string[] }>
  export const yahooSymbol = (s: string) => s.replace(/\./g, '-')   // in yahoo.ts
  ```
  Returns groups for sp500, the 11 sector groups (named e.g. "S&P 500 · Energy"), sp400 and sp600. A source that fails or parses fewer than `min` rows returns its previous group unchanged with `note: 'Refresh failed <date>: <reason>; showing the list from <date>'`, and an entry in `errors`. Sector groups follow sp500's success or failure.

- [ ] **Step 1: Write the failing tests:** with a fake fetch returning the fixture for sp500 and `min` lowered via a test-only override (pass `sources` as an optional 4th parameter), sp500 and its sector groups come back with `refreshedAt = now`. A fake fetch returning `<!DOCTYPE html>` keeps the previous group and its symbols, and sets the "Refresh failed" note. A fake fetch rejecting does the same. `yahooSymbol('BRK.B') === 'BRK-B'`.
- [ ] **Step 2:** `npx vitest run server/indexes.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Request timeout 30 s; header `User-Agent: microtrader-local/0.1`. In `ib.ts`, `stock()` maps `.` to a space; in `yahoo.ts` the URL uses `yahooSymbol`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then one manual live check: `npx tsx -e "import('./server/indexes.ts').then(async m => { const r = await m.downloadIndexGroups(new Map()); console.log(r.errors, r.groups.map(g => g.id + ' ' + g.symbols.length)) })"` (use `node --experimental-strip-types` if tsx isn't present). Expected: no errors; sp500 about 500, sp400 about 400, sp600 about 600, and 11 sector groups that add up to the sp500 count.
- [ ] **Step 5:** Commit: `"Index groups: S&P 500, sectors, 400 and 600 from Wikipedia"`.

---

### Task 5: Daily groups from the TWS market scanner

**Files:** Modify `server/ib.ts`, `server/engine.ts`; create `server/engine.test.ts`.

**Interfaces:**
- Consumes: `DailyScan`, `Group`, `DAILY_SEEDS` (Task 1); db group functions (Task 3).
- Produces:
  ```ts
  // ib.ts
  scan(sub: DailyScan): Promise<string[]>   // first emission of getMarketScanner, rows ranked; instrument 'STK', locationCode 'STK.US.MAJOR'; unsubscribes; rejects after 15 s or when not connected
  // engine.ts
  rebuildDaily(now?: number): Promise<void>  // every daily group
  ```
  The engine rebuilds at the first tick at or after **9:35** and again at **10:30** ET on trading days (track `lastDailySlot` per day so each runs once). Success: `symbols = cleanSymbols(rows).slice(0, scan.rows)`, `refreshedAt = now`, `note = null`, `putDailyList(id, day, symbols)`. Failure, or zero rows: keep symbols and set `note = 'TWS scanner unavailable at 9:35; showing the list from <day of last refreshedAt>'`.

- [ ] **Step 1: Write the failing tests** in `server/engine.test.ts`. Build a fake `ib` (`state.status`, `scan`, `bars`, `price`, positions and orders empty) and `openDb(':memory:')`, seed `DAILY_SEEDS`, then:
  - connected and `scan` resolves `['AAA','BBB']`: after `rebuildDaily(at 9:36 ET)` the group has `['AAA','BBB']` and `dailyList(id, day)` matches;
  - not connected: symbols from the day before are kept, and the note contains that day.
- [ ] **Step 2:** `npx vitest run server/engine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `ib.scan` with `@stoqey/ib`'s `getMarketScanner` and `ScanCode`; read the symbols from `contract.symbol` of each row in rank order. Implement `rebuildDaily` plus its slot in `tick()`. On engine start, insert `DAILY_SEEDS` and the index-group placeholders (empty, note "Not downloaded yet") that are missing, and "My watchlist" (from `migrateLegacy` or `START_WATCHLIST`).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `"Daily groups from the TWS market scanner"`.

---

### Task 6: Swing proposals stay open until 3:58 pm ET

**Files:** Modify `src/core/risk.ts`, `src/core/core.test.ts`, `server/engine.ts`.

**Interfaces:**
- Produces:
  ```ts
  export function proposalExpiry(style: 'intraday' | 'swing', createdAt: number, ttlMin: number): number
  // GuardInput: replace nothing, add `expiresAt: number`; the age check becomes `now > expiresAt`
  ```
  Intraday: `createdAt + ttlMin * 60_000`. Swing: 3:58 pm ET on the ET day of `createdAt`. If that has already passed (a forced scan after 3:58), use `createdAt + ttlMin * 60_000`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('gives swing proposals until 3:58 pm ET', () => {
  const at = Date.parse('2026-12-01T20:35:00Z') // 3:35 pm EST
  expect(proposalExpiry('swing', at, 10)).toBe(Date.parse('2026-12-01T20:58:00Z'))
  expect(proposalExpiry('intraday', at, 10)).toBe(at + 600_000)
  const late = Date.parse('2026-12-01T21:00:00Z')
  expect(proposalExpiry('swing', late, 10)).toBe(late + 600_000)
})
```
  Update the guard test: `ok` gets `expiresAt: 600_000`; `b({ now: 11 * 60_000 })` still matches `/minutes old/`; add `checkOrder({ ...ok, style: 'swing', now: 20 * 60_000, expiresAt: 30 * 60_000 }, DEFAULT_LIMITS).ok === true`.
- [ ] **Step 2:** `npx vitest run src/core/core.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Swing message: `"The proposal expired at 3:58 pm ET. Scan again tomorrow."`; the intraday message stays as it is. The engine sets `expiresAt` in `addProposal` and passes it to `checkOrder`; `tick()` calls `db.expireProposals(Date.now())`.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Swing proposals stay open until 3:58 pm ET"`.

---

### Task 7: The engine scans universes; swing shortlist; group API

**Files:** Modify `src/core/types.ts`, `src/core/bots.ts`, `server/engine.ts`, `server/api.ts`, `src/api.ts`, `server/engine.test.ts`.

**Interfaces:**
- Consumes: everything above.
- Produces:
  ```ts
  // types.ts, on Bot:
  nearSetup?(bars: Bar[], i: number, p: Record<string, number>): number | null  // null = not close; lower = closer; 0 = would signal now
  // engine.ts
  groupMap(): Map<string, Group>
  buildShortlist(now?: number): Promise<void>     // stage 1
  shortlist: { day: string; byBot: Record<string, { from: number; symbols: string[] }> } | null
  ```
  API (in `server/api.ts`, listed in its header comment):
  ```
  GET    /api/groups                     { groups: Group[] }
  POST   /api/groups      {name, symbols}            create a custom group (id 'c-' + 8 random hex)
  PUT    /api/groups/:id  {name?, symbols?, scan?}   custom: name and symbols; daily: name and scan; index: name only
  DELETE /api/groups/:id                              custom only; 409 naming the bots that use it
  POST   /api/groups/:id/refresh                      index: downloadIndexGroups; daily: rebuildDaily
  ```
  `PUT /api/settings` and `PUT /api/groups/:id` return 400 with the `checkBudget` message when intraday bots would exceed 30. `src/api.ts` exports `Group` (re-exported from core) and `loadGroups(): Promise<Group[]>`.

Rules:
- **Intraday scan:** symbols = `resolveUniverse(bot, groupMap())`. If the union across intraday bots exceeds 30 (a daily list grew, say), keep the first 30 by sorted order, and log once per day: `` `Intraday scan cut to 30 of ${n} symbols` ``.
- **Stage 1 (`buildShortlist`):** once per trading day, at the first tick from **6:00 to 9:25 ET**, for each enabled swing bot whose universe has more than 40 symbols. Read daily bars from Yahoo (`opts.fetchBars`), at most one request every 1.5 s. Score with `bot.nearSetup` at the last completed bar. A bot without `nearSetup` keeps every symbol, ranked by name. Also do it on engine start when today's shortlist is missing and the time is before 3:30 pm ET. Store it in `db.putSetting('shortlist', …)`.
- **Stage 2:** at the swing scan, each bot's candidates are its shortlist when it has one today, otherwise its universe. The union across swing bots is ranked by best score and cut to 40. Without a shortlist today and a universe over 40, use the first 40 by name and log `` `No shortlist today for ${bot.name} (the server wasn't running before the open); scanning 40 of ${n}` ``.
- **Index refresh:** in `tick()`, once per day, run `downloadIndexGroups` when any index group's `refreshedAt` is null or older than 30 days. Log any errors.
- **nearSetup:** `rsi2`: `null` if RSI(2) > `rsiMax + 25`, or if the trend filter is on and the close is under the 200-day average; otherwise `max(0, rsi − rsiMax)`. `rebound`: `null` if the decline is under 80% of `drawdownPct`; otherwise `max(0, drawdownPct − decline)`, with the decline measured the way `evaluate` measures it.
- **Backtest:** default symbols = the bot's universe, cut to 40 by name; the response adds `note` when cut.

- [ ] **Step 1: Write the failing tests** in `server/engine.test.ts`:
  - an intraday bot watching custom group `['AAA','BBB']` plus `exclude: ['BBB']` asks `fetchBars` only for `AAA` (and QQQ for the gauge) during a forced `scan(true)`;
  - a swing bot with a 60-symbol group and a shortlist of 5 evaluates only those 5;
  - with two swing bots whose shortlists total 70 distinct symbols, at most 40 are read in stage 2;
  - `nearSetup` for `rsi2` returns `null` on a steady uptrend and a number ≤ 25 after five down days (bars built like the existing RSI-2 test).
- [ ] **Step 2:** `npx vitest run server/engine.test.ts src/core/core.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the engine rules and `nearSetup`, then the API routes (manual check below).
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS. Then `npm run dev` and check with `curl -s http://127.0.0.1:5190/api/groups` (lists the seeds, My watchlist and the index placeholders), and `curl -s -X POST -H "Content-Type: application/json" -d "{}" http://127.0.0.1:5190/api/groups/sp500/refresh` (sp500 fills). The API's same-origin check may need the page's Origin header; use the page's own fetch from the browser console if curl is refused.
- [ ] **Step 5:** Commit: `"Engine scans groups; swing shortlist; group API"`.

---

### Task 8: Groups tab and the bot group picker

Load the `anthropic-skills:ui-ux-playbook` skill first and follow it. The CryptoTrade restyle is project 3; here, match the current Microtrader styles (`src/style.css`, `.card`, `.chip`, `.btn`).

**Files:** Create `src/views/GroupsView.vue`; modify `src/views/BotsView.vue`, `src/views/SettingsView.vue`, `src/App.vue`.

**Interfaces:**
- Consumes: `loadGroups`, the `/api/groups` routes, `intradayLoad`, `checkBudget`, `resolveUniverse`, `INTRADAY_BUDGET`, `SWING_CAP`.

What the owner sees:
- **Groups tab** (between Bots and Backtest), three sections:
  - **Your groups:** a card per group with its name, symbol count and the symbols. Edit (name plus a symbol box taking commas or spaces), Delete (shows the server's 409 message when bots use it) and New group. New can start from any group's symbols.
  - **Index groups:** name, count, "updated <date>" and note, a Refresh button, and the symbols collapsed in a `<details>`.
  - **Daily lists:** today's symbols in rank order, the note, Refresh now, and editable filters (minimum price, maximum price, minimum volume, size 5–30).
- **Bots tab:** each bot's "Watches" area becomes:
  - group checkboxes with counts (daily lists marked "changes daily");
  - "Also watch" and "Never watch" symbol boxes;
  - a line "Watches N symbols".
  
  Intraday bots show a shared meter at the top of the page, "Intraday bots: 27 of 30 symbols", and Save is disabled with the `checkBudget` message when over. Swing bots over 40 show "N symbols; each morning the 40 closest to a setup are kept for the 3:30 pm check" and, once a shortlist exists, "Today's shortlist: 12 of 503".
- **Settings tab:** the watchlist box is gone, replaced by a link to the Groups tab.

- [ ] **Step 1:** Implement the three views and the tab.
- [ ] **Step 2:** `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 3:** `npm run dev`, then use the browser (Playwright tools) at `http://127.0.0.1:5190`:
  - create a group, add it to the Opening-range bot and save;
  - refresh S&P 500 and confirm about 500 symbols;
  - add the S&P 500 to an intraday bot and confirm Save is refused with the 30-symbol message;
  - delete a group a bot uses and confirm the refusal names the bot.
  
  Take screenshots of the Groups and Bots tabs in light and dark themes, check them against the playbook, and fix what it flags.
- [ ] **Step 4:** Commit: `"Groups tab and group picker on bots"`.

---

### Task 9: README and deploy

**Files:** Modify `README.md`.

- [ ] **Step 1:** In "How it works", add `src/core/groups.ts` and `server/indexes.ts`, the daily lists, the 30-symbol intraday budget, the swing shortlist and the 3:58 pm swing deadline. Remove every mention of the watchlist.
- [ ] **Step 2:** `npm test && npm run build`. Expected: PASS.
- [ ] **Step 3:** Ask the owner to run `.\deploy\deploy-iis.ps1` from an elevated PowerShell and open https://dev.microtrader.com/ (this needs elevation, so it can't be run from the session).
- [ ] **Step 4:** Commit: `"README: groups"`.
