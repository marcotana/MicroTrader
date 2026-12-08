# Trade reasons Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each row in Trades says why the bot bought and why the trade ended.

**Architecture:** The buy reasons are saved on the trade row when the order is placed (a new `trades.why` column,
filled for past trades from their proposals). A pure function in `src/core` turns a trade and its fill result into
the two lines, working out from the sell price which side of the bracket filled. `TradesView.vue` prints them.

**Tech Stack:** TypeScript, Vue 3, node:sqlite, Vitest. `npm test`, `npm run typecheck`.

**Spec:** `docs/superpowers/specs/2026-12-08-trade-reasons-design.md`

## Global Constraints

- No change to what a bot decides, to the proposal card, or to the Activity log.
- The stored `exit_note` text is not rewritten.
- No AI-written text.

## Review Focus

- A trade from before this change with no proposal (the one auto trade): no Bought line, nothing breaks. (Task 2 test)
- A stop that slipped past its price, or a target that filled above it: still named correctly. (Task 2 test)
- A closed bracket trade whose sell fill was never recorded: stays "Stop or target filled". (Task 2 test)
- A cancelled trade (entry never filled): its line says Cancelled, not Sold. (Task 2 test)
- A database already at the current schema version: backed up, then migrated, with reasons copied only onto trades
  whose id is a proposal's. (Task 1 test)

---

### Task 1: Save the buy reasons on the trade

**Files:**
- Modify: `server/db.ts` (`TradeRow`, `MIGRATIONS`, `trade()`, `addTrade`)
- Modify: `server/engine.ts:1005`, `server/auto.ts:361` (the two `db.addTrade` calls)
- Test: `server/db.test.ts`

**Interfaces:**
- Produces: `TradeRow.why?: string[]` (optional when written, so existing callers and fixtures still compile; always
  an array when read). `/api/state` already sends `db.listTrades()` as `trades`, so the page receives it.

- [ ] **Step 1: Failing tests** in `server/db.test.ts`:
  - `'keeps a trade\'s reasons'`: `addTrade({ ...trade('t1'), why: ['A', 'B'] })` → `listTrades()[0].why` equals
    `['A', 'B']`; a trade added without `why` reads back `[]`; `updateTrade('t1', { status: 'closed' })` leaves `why`
    as it was.
  - `'copies a proposal\'s reasons onto its trade'`: build a file at `MIGRATIONS.length - 1`, insert a proposal
    `p1` with `why = '["Above its 200-day average"]'`, a trade with id `p1` and a trade `t2` with no proposal;
    after `openDb`, the first has `['Above its 200-day average']`, the second `[]`.
- [ ] **Step 2:** `npm test -- server/db.test.ts` fails on both.
- [ ] **Step 3:** Add the migration
  `ALTER TABLE trades ADD COLUMN why TEXT NOT NULL DEFAULT '[]'; UPDATE trades SET why = (SELECT p.why FROM proposals p WHERE p.id = trades.id) WHERE id IN (SELECT id FROM proposals);`
  then `why` in `TradeRow`, `trade()` and `addTrade` (`JSON.stringify(t.why ?? [])`). `updateTrade` doesn't touch it.
- [ ] **Step 4:** Pass `why: p.why` in `engine.ts` and `why: sig.why` in `auto.ts`.
- [ ] **Step 5:** `npm test` passes.

### Task 2: The two lines

**Files:**
- Create: `src/core/tradeWhy.ts`, `src/core/tradeWhy.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // Sold: a sale is recorded. Selling: an exit was sent, trade still open. Ended: closed with no sale recorded.
  export interface TradeWhy { bought: string | null; ended: { label: 'Sold' | 'Selling' | 'Ended' | 'Cancelled'; text: string } | null }
  export function tradeWhy(
    t: { status: string; stop: number; target: number; exitNote: string | null; why?: string[] },
    r?: { sold: number; exitPrice: number | null } | null,
  ): TradeWhy
  ```

- [ ] **Step 1: Failing tests** (`T = { status: 'closed', stop: 9.52, target: 9.97, exitNote: 'Stop or target filled', why: [] }`):
  - bought joins the reasons with `'; '` and drops the line that starts `Stop $` (the one `bots.ts` appends):
    `['Pulled back to VWAP', 'Market above VWAP', 'Stop $9.52 (risk $0.17 a share), target $9.97 (2× the risk)']` →
    `'Pulled back to VWAP; Market above VWAP'`. `why` missing or `[]` → `null`.
  - exit 9.50 → `{ label: 'Sold', text: 'Stop hit: sold at $9.50' }`; exit 10.01 → `'Target reached: sold at $10.01'`;
    exit 9.60 → stop; exit 9.90 → target; exactly halfway (9.745) → stop.
  - `r` missing, or `exitPrice: null` → text `'Stop or target filled'`.
  - `exitNote: 'Closed at 3:55 pm (intraday)'`, exit 65.84 → `'Closed at 3:55 pm (intraday): sold at $65.84'`;
    without a sell price, the note alone.
  - `status: 'open'`, `exitNote: null` → `ended` is `null`. `status: 'open'` with a note (an exit was sent) →
    `{ label: 'Sold', text: note }`.
  - `status: 'cancelled'`, `exitNote: 'Entry never filled'`, nothing sold → `{ label: 'Cancelled', text: 'Entry never filled' }`;
    cancelled with `sold > 0` → label `'Sold'`.
- [ ] **Step 2:** `npm test -- src/core/tradeWhy.test.ts` fails.
- [ ] **Step 3:** Implement. Prices as `$` with two decimals (`money` from `./bots`). "Stop or target filled" is the
  exact note text `engine.ts` writes; compare against it.
- [ ] **Step 4:** Tests pass.

### Task 3: Show them in Trades

**Files:**
- Modify: `src/api.ts` (`Trade`: add `why: string[]`), `src/views/TradesView.vue`, `README.md` (the Trades paragraph)

**Interfaces:**
- Consumes: `tradeWhy` from Task 2; `res(t.id)` in `TradesView.vue` is the trade's `TradeResult`.

- [ ] **Step 1:** Drop the Note column. After each trade's row add a second row, one cell spanning the table, with
  `Bought: …` and `Sold: …` / `Cancelled: …` (each only when present; no second row when both are absent). Muted,
  small, wrapping text; the pair of rows reads as one trade (no rule between them).
- [ ] **Step 2:** `npm run typecheck`, `npm test`, `npm run build` pass.
- [ ] **Step 3:** Load the page against the running data and check an approval trade closed by its bracket, one
  closed at 3:55 pm, an open one, and the auto trade.
