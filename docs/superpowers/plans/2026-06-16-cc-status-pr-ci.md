# cc-status PR/CI status per worktree — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each worktree's open-PR CI health in the cc-status monitor as a compact `✓#704 / ✗#704 / ●#704 / #704 / (blank)` fragment in the row-1 metrics cluster.

**Architecture:** A separate `prState`/`prCache`/`sweepPr` stack parallel to the existing git stack, on a dedicated 30s timer, gated by two cheap fields (`hasUpstream`, `originUrl`) folded into the existing git sweep so `gh` is never called for unpushed or non-GitHub worktrees. Pure helpers (`collapseRollup`, `repoSlug`, `formatPrState`) are unit-tested; the `gh` network wrapper mirrors `gitState`'s null-on-failure stance and is not exercised against live GitHub.

**Tech Stack:** TypeScript run by Bun; `gh` CLI; tmux; `bun:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-06-16-cc-status-pr-ci-design.md`

---

## File structure

- **`src/glyphs.ts`** — add `GLYPHS.ci.{pass,fail,pending}`.
- **`src/claude-tmux.ts`** — extend `GitState` (`hasUpstream`, `originUrl`) and `gitState()`; add `CiState`, `PrState`, `collapseRollup`, `repoSlug`, `prState`, `formatPrState`.
- **`bin/cc-status.ts`** — `PR_REFRESH_MS`, `state.prCache/prSweepAt/prSweeping`, `sweepPr`, `Row.pr`, the `DisplayItem` header `pr` field, refresh + timer wiring, `ciColor`, `styleRow1` `pr` paint param, render in `formatRow` (flat) and `formatHeader` (grouped).
- **`tests/claude-tmux.test.ts`** — `collapseRollup`, `repoSlug`, `formatPrState`.
- **`tests/cc-status.test.ts`** — `formatRow`/`formatHeader` PR rendering.

The PR fragment renders on **flat rows** and on **session-group headers**. Grouped child rows omit it (they already omit git/branch — those live on the header). On rows it is colored via `styleRow1`'s paint mechanism; on headers it is uncolored (the `✓/✗/●` glyph carries the state — headers are bold and pre-truncated, so injecting color escapes there would corrupt the width math; the glyph distinction is sufficient).

---

## Task 1: `collapseRollup` — collapse a gh statusCheckRollup to one CiState

**Files:**
- Modify: `src/claude-tmux.ts` (add after `formatGitState`, near line 45)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (and add `collapseRollup`, `type CiState` to the existing import from `../src/claude-tmux.ts`):

```ts
test("collapseRollup: empty array → none (PR exists, no CI)", () => {
  expect(collapseRollup([])).toBe("none");
});

test("collapseRollup: all success → pass", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "StatusContext", state: "SUCCESS" },
  ])).toBe("pass");
});

test("collapseRollup: neutral/skipped count as success", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "NEUTRAL" },
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
  ])).toBe("pass");
});

test("collapseRollup: any failure dominates, even amid successes", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" },
    { __typename: "StatusContext", state: "PENDING" },
  ])).toBe("fail");
});

test("collapseRollup: pending beats pass but not fail", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "IN_PROGRESS" },
    { __typename: "StatusContext", state: "SUCCESS" },
  ])).toBe("pending");
});

test("collapseRollup: StatusContext ERROR is a fail", () => {
  expect(collapseRollup([{ __typename: "StatusContext", state: "ERROR" }])).toBe("fail");
});

test("collapseRollup: queued CheckRun (no conclusion yet) is pending", () => {
  expect(collapseRollup([{ __typename: "CheckRun", status: "QUEUED" }])).toBe("pending");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "collapseRollup"`
Expected: FAIL — `collapseRollup is not defined`.

- [ ] **Step 3: Implement `collapseRollup`**

Add to `src/claude-tmux.ts` after `formatGitState` (after line 45):

```ts
/** CI health of a PR's checks, collapsed from a gh statusCheckRollup. */
export type CiState = "pass" | "fail" | "pending" | "none";

/** One gh statusCheckRollup node: a CheckRun (status+conclusion) or StatusContext (state). */
interface RollupNode {
  status?: string; // CheckRun: QUEUED | IN_PROGRESS | COMPLETED
  conclusion?: string; // CheckRun (COMPLETED): SUCCESS | FAILURE | NEUTRAL | ...
  state?: string; // StatusContext: SUCCESS | FAILURE | PENDING | ERROR | ...
}

// Conclusion/state strings that mean a check failed, vs is still running. Anything
// else (SUCCESS/NEUTRAL/SKIPPED/empty) is treated as success.
const CI_FAIL = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const CI_PENDING = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "EXPECTED", "REQUESTED"]);

/** Normalize a rollup node to one status string (CheckRun conclusion, or StatusContext state). */
function rollupNodeStatus(n: RollupNode): string {
  if (n.state) return n.state; // StatusContext
  if (n.status && n.status !== "COMPLETED") return n.status; // CheckRun still running
  return n.conclusion ?? ""; // COMPLETED CheckRun
}

/**
 * Collapse a gh `statusCheckRollup` array to one CiState with fail-dominant
 * precedence: any failing check → "fail"; else any still-running → "pending"; else
 * "pass". An empty array (PR exists but no CI configured) → "none". Pure.
 */
export function collapseRollup(checks: RollupNode[]): CiState {
  if (!checks || checks.length === 0) return "none";
  const states = checks.map(rollupNodeStatus);
  if (states.some((s) => CI_FAIL.has(s))) return "fail";
  if (states.some((s) => CI_PENDING.has(s))) return "pending";
  return "pass";
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "collapseRollup"`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): collapseRollup — gh statusCheckRollup → CiState"
```

---

## Task 2: `repoSlug` — derive owner/repo from a git remote URL

**Files:**
- Modify: `src/claude-tmux.ts` (add after `collapseRollup`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (add `repoSlug` to the import):

```ts
test("repoSlug: scp-style ssh remote", () => {
  expect(repoSlug("git@github.com:owner/repo.git")).toBe("owner/repo");
});

test("repoSlug: https remote with and without .git", () => {
  expect(repoSlug("https://github.com/owner/repo.git")).toBe("owner/repo");
  expect(repoSlug("https://github.com/owner/repo")).toBe("owner/repo");
});

test("repoSlug: ssh:// URL", () => {
  expect(repoSlug("ssh://git@github.com/owner/repo.git")).toBe("owner/repo");
});

test("repoSlug: trailing slash tolerated", () => {
  expect(repoSlug("https://github.com/owner/repo/")).toBe("owner/repo");
});

test("repoSlug: non-github or null → null", () => {
  expect(repoSlug("git@gitlab.com:owner/repo.git")).toBeNull();
  expect(repoSlug(null)).toBeNull();
  expect(repoSlug("")).toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "repoSlug"`
Expected: FAIL — `repoSlug is not defined`.

- [ ] **Step 3: Implement `repoSlug`**

Add to `src/claude-tmux.ts` after `collapseRollup`:

```ts
/**
 * Extract the "owner/repo" slug from a github.com remote URL (scp-style ssh,
 * ssh://, or https, with or without a trailing ".git"/"/"). Returns null for a
 * non-github.com remote or a null/empty URL — so a non-GitHub worktree renders no
 * PR. Pure.
 */
export function repoSlug(url: string | null): string | null {
  if (!url) return null;
  const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "repoSlug"`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): repoSlug — github remote URL → owner/repo"
```

---

## Task 3: CI glyphs + `formatPrState` — render fragment

**Files:**
- Modify: `src/glyphs.ts` (add `ci` group)
- Modify: `src/claude-tmux.ts` (add `PrState` + `formatPrState` after `repoSlug`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Add the CI glyphs**

In `src/glyphs.ts`, add a `ci` group inside `GLYPHS` after the `git` group (after line 24). These are plain-Unicode marks matching the git cluster's style (✎↑↓), written as escapes with the codepoint noted:

```ts
  // CI status mark, prefixed to the PR number in the metrics cluster (color applied by the row renderer).
  ci: {
    pass: "\u{2713}", //    U+2713  check — all checks passing
    fail: "\u{2717}", //    U+2717  ballot X — a check failing
    pending: "\u{25CF}", // U+25CF  filled circle — checks in progress
  },
```

- [ ] **Step 2: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (add `formatPrState`, `type PrState` to the import; `GLYPHS` is already importable from `../src/glyphs.ts` — add that import if not present):

```ts
import { GLYPHS } from "../src/glyphs.ts";

test("formatPrState: null → blank", () => {
  expect(formatPrState(null)).toBe("");
});

test("formatPrState: pass / fail / pending prefix the glyph to #number", () => {
  expect(formatPrState({ number: 704, ci: "pass" })).toBe(`${GLYPHS.ci.pass}#704`);
  expect(formatPrState({ number: 704, ci: "fail" })).toBe(`${GLYPHS.ci.fail}#704`);
  expect(formatPrState({ number: 704, ci: "pending" })).toBe(`${GLYPHS.ci.pending}#704`);
});

test("formatPrState: none (PR, no CI) → bare #number, no glyph", () => {
  expect(formatPrState({ number: 704, ci: "none" })).toBe("#704");
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bun test -t "formatPrState"`
Expected: FAIL — `formatPrState is not defined`.

- [ ] **Step 4: Implement `PrState` + `formatPrState`**

Add to `src/claude-tmux.ts` after `repoSlug` (`GLYPHS` is already imported at the top of the file — it is used by `formatGitState`):

```ts
/** A worktree's open PR: its number and collapsed CI health. */
export interface PrState {
  number: number;
  ci: CiState;
}

/**
 * Compact PR/CI fragment for the metrics cluster: "✓#704" (pass), "✗#704" (fail),
 * "●#704" (pending), "#704" (PR but no CI), or "" when there is no open PR. Glyphs
 * from GLYPHS.ci; color is applied by the row renderer, not here. Pure.
 */
export function formatPrState(p: PrState | null): string {
  if (!p) return "";
  const tag = `#${p.number}`;
  switch (p.ci) {
    case "pass": return `${GLYPHS.ci.pass}${tag}`;
    case "fail": return `${GLYPHS.ci.fail}${tag}`;
    case "pending": return `${GLYPHS.ci.pending}${tag}`;
    case "none": return tag;
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test -t "formatPrState"`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add src/glyphs.ts src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): GLYPHS.ci + formatPrState render fragment"
```

---

## Task 4: Extend `GitState` + `gitState()` with the cheap gate fields

**Files:**
- Modify: `src/claude-tmux.ts:27-33` (interface), `:90-116` (function)

This adds `hasUpstream` and `originUrl` — computed from local git, no network — so the PR sweep can skip worktrees that cannot have a PR. `formatGitState` and its tests read only `dirty/ahead/behind` and are unaffected.

- [ ] **Step 1: Extend the `GitState` interface**

Replace `src/claude-tmux.ts:27-33`:

```ts
/** A worktree's git working-tree status: branch, changed-file count, ahead/behind base. */
export interface GitState {
  branch: string | null; // `git branch --show-current`; null on detached HEAD
  dirty: number; // count of `git status --porcelain` entries (staged + unstaged + untracked)
  ahead: number; // commits on HEAD not in the base branch (main/master)
  behind: number; // commits on the base branch not in HEAD
  hasUpstream: boolean; // an origin/<branch> tracking ref exists (gates the PR sweep)
  originUrl: string | null; // `git remote get-url origin`, or null when no origin
}
```

- [ ] **Step 2: Populate the new fields in `gitState()`**

In `src/claude-tmux.ts`, replace the final return block of `gitState()` (the lines from `let ahead = 0;` through `return { branch, dirty, ahead, behind };`, currently lines 105-115) with:

```ts
  let ahead = 0;
  let behind = 0;
  if (base) {
    const counts = await run(["git", "-C", path, "rev-list", "--left-right", "--count", `${base}...HEAD`]);
    if (counts) {
      const [b, a] = counts.trim().split(/\s+/).map(Number);
      behind = Number.isFinite(b) ? b : 0;
      ahead = Number.isFinite(a) ? a : 0;
    }
  }

  // Cheap local gate fields for the PR sweep: does origin/<branch> exist, and what
  // is origin's URL. Both are local git calls — no network.
  const hasUpstream =
    branch !== null &&
    (await run(["git", "-C", path, "rev-parse", "--verify", "--quiet", `origin/${branch}`])) !== null;
  const originUrlRaw = await run(["git", "-C", path, "remote", "get-url", "origin"]);
  const originUrl = originUrlRaw && originUrlRaw.trim() ? originUrlRaw.trim() : null;

  return { branch, dirty, ahead, behind, hasUpstream, originUrl };
```

- [ ] **Step 3: Run the full suite to verify nothing regressed**

Run: `bun test`
Expected: PASS (existing count, e.g. 238 + the new pure-helper tests from Tasks 1–3). `formatGitState` tests still pass — they read only `dirty/ahead/behind`.

- [ ] **Step 4: Commit**

```bash
git add src/claude-tmux.ts
git commit -m "feat(cc-status): GitState gains hasUpstream + originUrl (PR-sweep gate)"
```

---

## Task 5: `prState` — the gh network wrapper

**Files:**
- Modify: `src/claude-tmux.ts` (add after `formatPrState`)

Thin wrapper around `gh pr view`, mirroring `gitState`'s null-on-failure contract. Not tested against live GitHub (same stance as `gitState`'s network path).

- [ ] **Step 1: Implement `prState`**

Add to `src/claude-tmux.ts` after `formatPrState` (the `run()` helper is defined later in the file but hoisted — `gitState` above already calls it the same way):

```ts
/**
 * The open PR's number + collapsed CI health for `branch` on `repo` (an
 * "owner/repo" slug from repoSlug), via `gh pr view`. Returns null when there is no
 * open PR, gh is unavailable/unauthed, or the output can't be parsed — so a row
 * with no resolvable PR simply renders blank. Only OPEN PRs count; merged/closed
 * return null. Network; not unit-tested against live GitHub (mirrors gitState).
 */
export async function prState(branch: string, repo: string): Promise<PrState | null> {
  const out = await run(["gh", "pr", "view", branch, "--repo", repo, "--json", "number,statusCheckRollup,state"]);
  if (out === null) return null;
  let j: { number?: number; state?: string; statusCheckRollup?: RollupNode[] };
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  if (!j || j.state !== "OPEN" || typeof j.number !== "number") return null;
  return { number: j.number, ci: collapseRollup(j.statusCheckRollup ?? []) };
}
```

- [ ] **Step 2: Verify it type-checks / imports cleanly**

Run: `bun test`
Expected: PASS (no new tests; confirms the file still loads and existing tests pass).

- [ ] **Step 3: Commit**

```bash
git add src/claude-tmux.ts
git commit -m "feat(cc-status): prState — gh pr view wrapper, OPEN PRs only"
```

---

## Task 6: Wire the PR sweep into cc-status state + refresh

**Files:**
- Modify: `bin/cc-status.ts` — imports, `PR_REFRESH_MS`, `Row` (line ~54), `state` (line ~896), `DisplayItem` header (line ~499), header build (line ~520), `sweepPr`, refresh wiring (line ~1130), timer (line ~1432).

- [ ] **Step 1: Add imports**

In `bin/cc-status.ts`, add to the existing import from `../src/claude-tmux.ts` (which already imports `gitState`, `formatGitState`, `type GitState`): `prState`, `formatPrState`, `repoSlug`, `type PrState`.

- [ ] **Step 2: Add `PR_REFRESH_MS`**

After `const GIT_REFRESH_MS = 10_000;` (line 183) add:

```ts
const PR_REFRESH_MS = 30_000; // PR/CI status swept at most this often (network; slower than git)
```

- [ ] **Step 3: Add `pr` to the `Row` interface**

After the `git?:` field in the `Row` interface (line 54) add:

```ts
  pr?: PrState | null; // worktree open-PR CI status, set in refresh() from the cache; undefined/null = none
```

- [ ] **Step 4: Add PR cache fields to `state`**

In the `state` object (after the three `git*` fields, line 914) add:

```ts
  prCache: new Map<string, PrState | null>(), // worktree path → open-PR CI status (or null)
  prSweepAt: 0, // epoch ms of the last PR sweep
  prSweeping: false, // a PR sweep is in flight (prevents overlap)
```

- [ ] **Step 5: Add `pr` to the `DisplayItem` header variant + populate it**

In the `DisplayItem` union (line 499), change the header variant to include `pr`:

```ts
  | { kind: "header"; session: string; count: number; busy: number; waiting: number; git?: GitState | null; pr?: PrState | null }
```

In the header-building block (line 520), add `pr` alongside `git`:

```ts
        git: group[0].git ?? null, // all panes share one worktree → one git status
        pr: group[0].pr ?? null, // ...and one PR/CI status
```

- [ ] **Step 6: Add the `sweepPr` function**

Add after `sweepGit` (after line 1044):

```ts
/**
 * Refresh the PR/CI cache for the given worktree paths, at most once per
 * PR_REFRESH_MS and never overlapping. Reads the git cache (populated by sweepGit)
 * for each path's branch/upstream/origin; only spends a `gh` call when the worktree
 * has a pushed branch on a github.com origin — otherwise the entry is null (blank)
 * with no network call. Runs off the render path; repaints when done. Prunes
 * entries for vanished paths.
 */
async function sweepPr(now: number, paths: string[]): Promise<void> {
  if (state.prSweeping || now - state.prSweepAt < PR_REFRESH_MS) return;
  state.prSweeping = true;
  state.prSweepAt = now;
  try {
    await Promise.all(
      paths.map(async (p) => {
        const g = state.gitCache.get(p);
        const slug = g ? repoSlug(g.originUrl) : null;
        if (!g || !g.hasUpstream || !g.branch || !slug) {
          state.prCache.set(p, null); // can't have a resolvable PR → blank, no gh call
          return;
        }
        state.prCache.set(p, await prState(g.branch, slug));
      }),
    );
    const live = new Set(paths);
    for (const k of [...state.prCache.keys()]) if (!live.has(k)) state.prCache.delete(k);
  } finally {
    state.prSweeping = false;
  }
  render();
}
```

- [ ] **Step 7: Wire PR state into `refresh()`**

In `refresh()`, immediately after the existing two git lines (line 1130-1131):

```ts
  for (const r of state.rows) r.git = state.gitCache.get(paneCwd.get(r.paneId) ?? "") ?? null;
  void sweepGit(now, [...new Set(panes.map((p) => p.path))]);
```

add:

```ts
  for (const r of state.rows) r.pr = state.prCache.get(paneCwd.get(r.paneId) ?? "") ?? null;
  void sweepPr(now, [...new Set(panes.map((p) => p.path))]);
```

- [ ] **Step 8: Run the suite (rendering not changed yet — PR just won't show)**

Run: `bun test`
Expected: PASS. No rendering assertions reference `pr` yet; this step only wires data flow.

- [ ] **Step 9: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat(cc-status): wire PR sweep into state + refresh (30s, gated)"
```

---

## Task 7: Render the PR fragment (flat rows colored, headers uncolored)

**Files:**
- Modify: `bin/cc-status.ts` — `ciColor` (new, near `ctxColor` line 171), `styleRow1` (line 338), `formatRow` flat block (line 451-478), `formatHeader` (line 289-301).
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts` (import `GLYPHS` from `../src/glyphs.ts` if not already; `formatRow`/`formatHeader` are already imported there). A minimal `Row` builder likely exists in the file — reuse it; otherwise build the object inline matching the existing `Row` tests. Strip ANSI when asserting content so color escapes don't break the match:

```ts
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("formatRow: flat row shows the PR fragment after the git cluster", () => {
  const r = makeRow({ // reuse the file's Row factory; set these fields:
    state: "idle",
    git: { branch: "feat/x", dirty: 0, ahead: 2, behind: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
    pr: { number: 704, ci: "pass" },
  });
  const lines = formatRow(r, false, 120);
  expect(stripAnsi(lines[0])).toContain(`${GLYPHS.ci.pass}#704`);
  expect(stripAnsi(lines[0])).toContain("↑2"); // git cluster still present
});

test("formatRow: no PR → no fragment", () => {
  const r = makeRow({ state: "idle", git: { branch: "x", dirty: 1, ahead: 0, behind: 0, hasUpstream: false, originUrl: null }, pr: null });
  const lines = formatRow(r, false, 120);
  expect(stripAnsi(lines[0])).not.toContain("#");
});

test("formatRow: failing PR fragment is colored red", () => {
  const r = makeRow({ state: "idle", git: { branch: "x", dirty: 0, ahead: 0, behind: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" }, pr: { number: 5, ci: "fail" } });
  const line = formatRow(r, false, 120)[0];
  expect(line).toContain("\x1b[31m"); // red applied somewhere
  expect(stripAnsi(line)).toContain(`${GLYPHS.ci.fail}#5`);
});

test("formatHeader: shows the PR fragment (uncolored glyph) in the meta cluster", () => {
  const line = formatHeader(
    { session: "bp#710", count: 3, busy: 1, waiting: 0,
      git: { branch: "feat/x", dirty: 3, ahead: 2, behind: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
      pr: { number: 710, ci: "pending" } },
    120,
  );
  expect(stripAnsi(line)).toContain(`${GLYPHS.ci.pending}#710`);
});
```

> If the file has no `makeRow` factory, construct the `Row` literally with the same fields the other `formatRow` tests use, plus `git`/`pr` as above.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "PR fragment" -t "PR"` (or `bun test tests/cc-status.test.ts -t "PR"`)
Expected: FAIL — fragment/color not rendered yet.

- [ ] **Step 3: Add `ciColor`**

In `bin/cc-status.ts`, after `ctxColor` (after line 177) add:

```ts
/** ANSI color for a PR's CI state; "" for "none" (stays dim, no override). Pure. */
function ciColor(ci: CiState): string {
  switch (ci) {
    case "pass": return "\x1b[32m"; // green
    case "fail": return "\x1b[31m"; // red
    case "pending": return "\x1b[33m"; // yellow
    default: return ""; // none → no override
  }
}
```

Add `type CiState` to the `../src/claude-tmux.ts` import.

- [ ] **Step 4: Add a `pr` paint segment to `styleRow1`**

The PR fragment sits at the end of the dim metrics tail. We overpaint it: its `ansi` leads with `\x1b[0m` to clear the dim, then applies the CI color, and the segment closes with `\x1b[0m`. Because the PR fragment is the last element of the tail, this nests safely.

Change the `styleRow1` signature (line 338-344) to add a `pr` param:

```ts
function styleRow1(
  line: string,
  stateClr: string,
  stateW: number,
  metricsW: number,
  ctx?: { start: number; width: number; ansi: string },
  pr?: { start: number; width: number; ansi: string },
): string {
```

Inside the function, add a `paintPr` guard next to `paintCtx` (after line 351):

```ts
  const paintPr = !!(pr && pr.ansi && pr.width > 0 && pr.start >= 0 && pr.start + pr.width <= n);
```

In the loop body, alongside the ctx open/close, add the pr open/close (the pr segment is a nested override at the very tail end — its trailing `\x1b[0m` also closes the dim, which is harmless since nothing in the tail follows it):

```ts
  for (let i = 0; i < n; i++) {
    if (headW > 0 && i === 0) out += stateClr;
    if (paintCtx && i === ctx!.start) out += ctx!.ansi;
    if (hasTail && i === tailStart) out += "\x1b[2m";
    if (paintPr && i === pr!.start) out += pr!.ansi;
    out += a[i];
    if (headW > 0 && i === headW - 1) out += "\x1b[0m";
    if (paintCtx && i === ctx!.start + ctx!.width - 1) out += "\x1b[0m";
    if (paintPr && i === pr!.start + pr!.width - 1) out += "\x1b[0m";
  }
```

Update the doc comment's "three ranges" note (line 335) to mention the pr override:

```ts
 * ranges (STATE head, ctx slot, metrics tail) are caller-guaranteed disjoint, which
 * is what lets their open/close escape pairs nest safely in one pass; the optional
 * `pr` segment is a nested override at the tail end (its color clears the dim and its
 * trailing reset harmlessly also ends the dim, since it is the last tail element). Pure.
```

- [ ] **Step 5: Render the PR fragment in the flat `formatRow` block**

In `formatRow`'s flat block, replace the metrics construction (lines 455-457):

```ts
  const metrics = [branch, git].filter(Boolean).join("  ");
  const metricsCell = metrics ? "  " + metrics : ""; // 2-space min gap from the label
  const metricsW = [...metricsCell].length;
```

with (PR fragment appended into the dim tail; single-space gap after git, or 2-space gap from the name when git/branch are absent):

```ts
  const metrics = [branch, git].filter(Boolean).join("  ");
  const metricsCell = metrics ? "  " + metrics : ""; // 2-space min gap from the label
  const prText = formatPrState(r.pr ?? null);
  const prCell = prText ? (metricsCell ? " " + prText : "  " + prText) : "";
  const prW = [...prCell].length;
  const tailCell = metricsCell + prCell; // the whole dim tail (git cluster + PR fragment)
  const metricsW = [...tailCell].length;
```

Then replace the `l1plain` construction (line 468) so it appends `tailCell` (not `metricsCell`):

```ts
  const l1plain = truncate(fit(left, Math.max(0, cols - metricsW)) + tailCell, cols);
```

After `l1plain` is built (after line 468), compute the PR paint segment:

```ts
  // PR fragment is the last prW code points of the dim tail; overpaint it with its
  // CI color (leading reset clears the surrounding dim). Skipped for "none" (dim).
  const nLine = [...l1plain].length;
  const ciClr = r.pr ? ciColor(r.pr.ci) : "";
  const prPaint = prW > 0 && ciClr ? { start: nLine - prW, width: prW, ansi: "\x1b[0m" + ciClr } : undefined;
```

Finally pass `prPaint` to `styleRow1` (line 473-477):

```ts
  const l1styled = styleRow1(l1plain, stateColor(r.state, r.fresh), STATE_W, metricsW, {
    start: ctxStart,
    width: CTX_SLOT_W,
    ansi: ctxAnsi,
  }, prPaint);
```

- [ ] **Step 6: Render the PR fragment in `formatHeader` (uncolored)**

In `formatHeader`, change the param type (line 290) to include `pr`:

```ts
  h: { session: string; count: number; busy: number; waiting: number; git?: GitState | null; pr?: PrState | null },
```

and fold the fragment into the meta cluster (replace line 294-295):

```ts
  const git = h.git ? formatGitState(h.git) : "";
  const pr = formatPrState(h.pr ?? null);
  const meta = [branch, git, pr].filter(Boolean).join("  ");
```

Add `type PrState` to the `../src/claude-tmux.ts` import (if not already added in Task 6 Step 1 — it was; confirm it's present).

- [ ] **Step 7: Run the PR rendering tests**

Run: `bun test tests/cc-status.test.ts -t "PR"`
Expected: PASS (4 tests).

- [ ] **Step 8: Run the full suite**

Run: `bun test`
Expected: PASS (all prior tests + the new ones).

- [ ] **Step 9: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): render PR/CI fragment (colored rows, glyph headers)"
```

---

## Self-review notes (verify during execution)

- **Spec coverage:** architecture/data-flow (Tasks 4–6), gh call + OPEN-only (Task 5), rollup collapse (Task 1), gate via `hasUpstream`/`originUrl`+`repoSlug` (Tasks 2, 4, 6), render table incl. "none"=bare `#704` and blank (Tasks 3, 7), glyphs from `GLYPHS.ci` (Task 3), `Bun.stringWidth`/code-point math preserved (Task 7 uses `[...str]` counts, matching the file), error handling = null→blank (Task 5), no hard timeout (Task 5 uses plain `run`), testing split (Tasks 1–3 pure; Task 5 network untested live).
- **Type consistency:** `CiState` (Task 1), `PrState` (Task 3), `collapseRollup`/`repoSlug`/`prState`/`formatPrState`/`ciColor` names are stable across tasks. `GitState.hasUpstream`/`originUrl` (Task 4) consumed in `sweepPr` (Task 6).
- **Deviation from spec, intentional:** `prState(branch, repo)` drops the spec's `path`/cwd argument — explicit `--repo <slug>` makes a working directory unnecessary, and `repoSlug` normalizes the remote URL so `gh` always gets a clean `owner/repo`. Header PR fragment is uncolored (glyph-only) to avoid corrupting the bold header's pre-truncate width math; rows are colored as specified.
- **Manual check (optional, not a test):** run `bun bin/cc-status.ts` in a terminal attached to tmux with a worktree that has an open PR, confirm the fragment appears and recolors as CI state changes. Do NOT add live-`gh` assertions to the suite.
