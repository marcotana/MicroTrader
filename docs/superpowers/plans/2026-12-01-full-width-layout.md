# Full-Width Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use the full window width, lay cards in responsive grids, and split long pages into sub-tabs that survive reload, so most pages fit one screen at 1280×800.

**Architecture:**
- **SubTabs component:** one presentational `SubTabs.vue` (ARIA tablist).
- **Navigation logic:** one pure module, `src/core/nav.ts`, that reads and writes `#page/sub` in the URL hash.
- **App.vue:** owns the hash and the main tabs, and passes each page its current sub-tab.
- **Views:** each view wraps its existing sections in sub-tab panels or grid areas. No section's content or behaviour changes.

**Tech Stack:** Vue 3 `<script setup>` + TS, plain CSS with the tokens in `src/style.css`, Vitest for the pure nav logic, Playwright MCP for visual checks.

**Spec:** `docs/superpowers/specs/2026-12-01-auto-bots-and-layout-design.md` (Part 1). Follow `anthropic-skills:ui-ux-playbook` with `brand=none`.

## Global Constraints

- `.main` has no max-width; side padding is 20 px, or 12 px under 640 px. Paragraph text stays at most about 75 characters wide (`max-width: 75ch` on `p` inside cards).
- Grid breakpoints: 1 column under 768 px, 2 columns from 768 px, 3 to 4 columns from 1280 px where content allows. Tables span the full row.
- Sub-tabs:
  - ARIA `tablist`, `tab` and `tabpanel`;
  - Left and Right arrows move between tabs, and Home and End jump to the first and last;
  - at least 44 px tall;
  - they scroll sideways under 640 px.
- The chosen sub-tab is kept in the URL hash as `#<page>/<sub>`, so reload and Back return to it.
- No horizontal scroll at 320 px. Every async card keeps its loading, empty and error states.
- Use the existing tokens only (`--surface`, `--surface-2`, `--line`, `--accent`, `--text-1`, `--text-2`, `--tap`, and so on). Never hard-code a color.
- CRLF files (App.vue, Dashboard.vue, SettingsView.vue, style.css) keep CRLF. Use the Edit tool, which preserves line endings.
- Run tests from PowerShell: `npx vitest run` redirected to `$env:TEMP\vt.txt`.
- Browser checks run only on the scratch copy at port 5199 (see the session notes), never on the real DB.

## Review Focus

1. **Bad hash** (`#settings/nope` or `#zzz`): fall back to the page's first sub-tab, or to the Dashboard. Covered by the nav tests in Task 1.
2. **Sub-tab changes:** switching a sub-tab must not unmount a form with unsaved edits without warning. Settings forms keep their state in the view, outside the panel, as they do today: the panels use `v-show`, not `v-if`, in SettingsView and BotsView (Task 4).
3. **Badges at 320 px:** the Proposals badge and the sub-tab strip must not push the header wider than 320 px. Checked in Task 5's 320 px pass.
4. **Back button:** after changing tabs, Back returns to the previous tab or sub-tab. Hash writes use `history.pushState` for user clicks, never `replaceState`. Covered by the nav tests in Task 1.
5. **Dashboard with no TWS:** with TWS off and the Positions card empty, the Dashboard grid must still fit with no empty holes. Checked in Task 2's screenshot.

---

### Task 1: Hash navigation and the SubTabs component

**Files:**
- Create: `src/core/nav.ts`, `src/core/nav.test.ts`, `src/components/SubTabs.vue`
- Modify: `src/App.vue` (the tab state comes from the hash), `src/style.css` (`.main` width, grid utilities)

**Interfaces:**
- Produces:
  - `PAGES: Record<PageId, readonly string[]>`, the sub-tab ids per page, where an empty array means no sub-tabs. The ids are:
    - `dash: []`
    - `proposals: []`
    - `auto: ['overview','bots','limits','backtest']`
    - `bots: ['intraday','swing','new']`
    - `groups: ['mine','daily','top','index']`
    - `backtest: []`
    - `news: ['outlook','headlines','skipped']`
    - `advisor: []`
    - `trades: ['trades','log']`
    - `settings: ['limits','rules','news','scanning','connection']`
  - `type PageId = 'dash'|'proposals'|'auto'|'bots'|'groups'|'backtest'|'news'|'advisor'|'trades'|'settings'`
  - `parseHash(hash: string): { page: PageId; sub: string | null }`
  - `toHash(page: PageId, sub: string | null): string`
  - `SubTabs.vue`:
    - props `{ tabs: { id: string; label: string }[]; modelValue: string; label: string }`;
    - emits `update:modelValue`;
    - renders `role="tablist"` with `aria-label=label`;
    - each tab button has `id="tab-<id>"` and `aria-controls="panel-<id>"`.
  - The views that host panels give each panel `role="tabpanel" id="panel-<id>" aria-labelledby="tab-<id>"`.
  - CSS utilities in `style.css`:
    - `.grid`: auto-fit columns, `minmax(320px, 1fr)`, gap 16 px;
    - `.span-all`: `grid-column: 1 / -1`;
    - `.split`: two columns from 1024 px, with a 1 : 2 ratio when the `.split--narrow-left` modifier is set.
- Consumes: nothing. The `auto` page id is reserved now; until Part 2 lands, its tab is hidden.

- [ ] **Step 1: Write the failing test** `src/core/nav.test.ts`

```ts
describe('hash navigation', () => {
  it('reads page and sub-tab', () => {
    expect(parseHash('#settings/rules')).toEqual({ page: 'settings', sub: 'rules' })
    expect(parseHash('#groups')).toEqual({ page: 'groups', sub: 'mine' })
    expect(parseHash('#dash')).toEqual({ page: 'dash', sub: null })
  })
  it('falls back on anything unknown', () => {
    expect(parseHash('')).toEqual({ page: 'dash', sub: null })
    expect(parseHash('#zzz/x')).toEqual({ page: 'dash', sub: null })
    expect(parseHash('#settings/nope')).toEqual({ page: 'settings', sub: 'limits' })
  })
  it('writes what it reads', () => {
    expect(toHash('news', 'headlines')).toBe('#news/headlines')
    expect(toHash('dash', null)).toBe('#dash')
    expect(parseHash(toHash('trades', 'log'))).toEqual({ page: 'trades', sub: 'log' })
  })
})
```

- [ ] **Step 2: Run it.** Expected: FAIL, because the module isn't found.

- [ ] **Step 3: Implement `nav.ts` and `SubTabs.vue`, and wire App.vue.**
  - In `App.vue`:
    - `tab` and a `sub` ref come from `parseHash(location.hash)` on load and on `popstate`.
    - A user click calls `history.pushState(null, '', toHash(page, sub))`.
    - A page with sub-tabs gets `:sub="sub"` and `@sub="setSub"`.
  - Remove `max-width: 1200px` from `.main`, and add the `.grid`, `.span-all` and `.split` utilities.

- [ ] **Step 4: Run** `npx vitest run src/core/nav.test.ts`, then `npx vue-tsc --noEmit`. Expected: PASS, and tsc clean.

- [ ] **Step 5: Commit** `git commit -m "Hash navigation and a sub-tab component; the page uses the full width"`

### Task 2: Dashboard, Proposals, Backtest and Advisor (grids, no sub-tabs)

**Files:** Modify `src/views/Dashboard.vue`, `src/views/ProposalsView.vue`, `src/views/BacktestView.vue`, `src/views/AdvisorView.vue`

**Interfaces:** Consumes `.grid`, `.span-all` and `.split` from Task 1.

- [ ] **Step 1: Dashboard.** P&L, Bots, Limits and Connection go in one `.grid` (four columns at 1280 px or wider). Positions goes in `.span-all` under them.
- [ ] **Step 2: Proposals.** A `.split`: the Scanner card and open proposals on the left, Recent decisions on the right.
- [ ] **Step 3: Backtest.** A `.split.split--narrow-left`: the run settings on the left, the summary and per-bot results on the right.
- [ ] **Step 4: Advisor.** A `.split`: the advice on the left, earlier advice on the right.
- [ ] **Step 5: Verify.**
  - Run `npx vue-tsc --noEmit`, then `npx vitest run`. Expected: clean, all pass.
  - Sync the scratch copy and screenshot each page at 1280×800 and 375×800 into `e:/Projects/microtrader/.playwright-mcp/`.
  - Expected:
    - at 1280×800 the Dashboard has no vertical scroll, even with TWS off and Positions empty;
    - no horizontal scroll at 375 px.
- [ ] **Step 6: Commit** `git commit -m "Dashboard, Proposals, Backtest and Advisor use the full width"`

### Task 3: Groups, News and Trades & log sub-tabs

**Files:** Modify `src/views/GroupsView.vue`, `src/views/NewsView.vue`, `src/views/TradesView.vue`, `src/App.vue` (pass `sub`)

**Interfaces:** Consumes `SubTabs.vue` and `PAGES` from Task 1. Each view takes `props.sub: string` and emits `sub` with the new id.

- [ ] **Step 1: Groups.** Sub-tabs Your groups (`mine`) | Daily lists (`daily`) | Most traded (`top`) | Index lists (`index`). Each panel lays its group cards in `.grid`.
- [ ] **Step 2: News.** Sub-tabs Outlook (`outlook`: market outlook, dial history and crypto mood, in a `.grid`) | Headlines (`headlines`) | Skipped for bad news (`skipped`).
- [ ] **Step 3: Trades & log.** Sub-tabs Bot trades (`trades`) | Activity log (`log`).
- [ ] **Step 4: Verify.**
  - Run `npx vue-tsc --noEmit` and `npx vitest run`.
  - In the browser:
    - each sub-tab opens from its hash;
    - Back returns to the previous sub-tab;
    - Left and Right arrows move focus and selection along the strip.
- [ ] **Step 5: Commit** `git commit -m "Groups, News and Trades & log split into sub-tabs"`

### Task 4: Bots and Settings sub-tabs

**Files:** Modify `src/views/BotsView.vue`, `src/views/SettingsView.vue`, `src/App.vue`

**Interfaces:** Same as Task 3. The panels use `v-show` (not `v-if`), so unsaved edits in one sub-tab survive switching.

- [ ] **Step 1: Bots.** Sub-tabs Intraday (`intraday`: bots whose strategy style is intraday) | Swing (`swing`) | New bot (`new`: the existing New bot form). Bot cards go in `.grid`, 2 to 3 columns. Each sub-tab label shows its count, for example "Intraday 4".
- [ ] **Step 2: Settings.** Sub-tabs:
  - Limits and caps (`limits`: Hard limits, Spending caps);
  - Loss rules (`rules`);
  - News rules (`news`);
  - Scanning (`scanning`: Scan limits);
  - Connection and live (`connection`: Connection, Live trading).

  The single Save keeps working across panels, because the form state already lives in the view.
- [ ] **Step 3: Verify.**
  - Run `npx vue-tsc --noEmit` and `npx vitest run`.
  - In the browser (scratch copy):
    - edit a number in Limits, switch to Loss rules and back: the edit is still there;
    - Save works.
- [ ] **Step 4: Commit** `git commit -m "Bots and Settings split into sub-tabs"`

### Task 5: Playbook audit

**Files:** Modify only what the audit finds.

- [ ] **Step 1: Contrast.** Run the playbook's contrast checker on the tokens that sub-tabs and grids use, light and dark: `python check_contrast.py --tokens src/style.css --bg <surface> --bg <surface-2>`. Expected: body text at least 4.5:1, focus ring and UI at least 3:1. Fix or list each failure.
- [ ] **Step 2: Keyboard and width.**
  - Keyboard pass: tab order, visible focus on sub-tabs, arrow keys.
  - Width pass at 320 px: no horizontal scroll on any page or sub-tab.
  - Check prefers-reduced-motion if any transition was added.
- [ ] **Step 3: Docs and checks.**
  - Update the README's page list: sub-tabs and the hash links.
  - Run `npm run build`. Expected: success.
- [ ] **Step 4: Commit** `git commit -m "Layout audit fixes and README"`
