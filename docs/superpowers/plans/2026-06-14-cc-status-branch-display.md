# cc-status Branch Display Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each session's real git HEAD branch in the `cc-status` TUI, sourced from git rather than inferred from the tmux session-name string.

**Architecture:** A branch is a worktree-level fact shared by every pane in a session, exactly like the `✎↑↓` git state. So branch gets the same home: the dim right-aligned metrics cluster on flat rows and the group header for multi-panes. The library (`src/claude-tmux.ts`) captures the raw branch in `GitState`; the presentation layer (`bin/cc-status.ts`) strips/truncates and renders it. The identity column (`fitSessionLabel`) stops painting the branch, so it's never shown twice.

**Tech Stack:** TypeScript run directly by Bun; `bun:test`; tmux/git CLIs. No build step.

**Spec:** `docs/superpowers/specs/2026-06-14-cc-status-branch-display-design.md`

---

### Task 1: Capture the branch in `GitState` (library)

**Files:**
- Modify: `src/claude-tmux.ts:23-27` (`GitState` interface), `src/claude-tmux.ts:47-70` (`gitState`)
- Test: `tests/claude-tmux.test.ts` (add after the existing `gitState` tests, ~line 491)

- [ ] **Step 1: Write the failing tests**

Add these two tests to `tests/claude-tmux.test.ts` after the `"gitState: counts dirty entries in a git work tree"` test. They reuse the same `mkdtempSync`/`Bun.spawn` pattern already in the file.

```ts
test("gitState: reports the current branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-branch-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["checkout", "-q", "-b", "feat-test"]); // names the (unborn) branch deterministically
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.branch).toBe("feat-test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitState: branch is null on a detached HEAD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-detached-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["config", "user.email", "t@t"]);
    await git(["config", "user.name", "t"]);
    writeFileSync(join(dir, "a.txt"), "x");
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", "init"]);
    await git(["checkout", "-q", "--detach", "HEAD"]);
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.branch).toBe(null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test tests/claude-tmux.test.ts -t "gitState"`
Expected: the two new tests FAIL — `g!.branch` is `undefined`, not `"feat-test"` / `null`.

- [ ] **Step 3: Add the `branch` field to the `GitState` interface**

In `src/claude-tmux.ts`, change the interface (currently lines 23-27):

```ts
/** A worktree's git working-tree status: branch, changed-file count, ahead/behind base. */
export interface GitState {
  branch: string | null; // `git branch --show-current`; null on detached HEAD
  dirty: number; // count of `git status --porcelain` entries (staged + unstaged + untracked)
  ahead: number; // commits on HEAD not in the base branch (main/master)
  behind: number; // commits on the base branch not in HEAD
}
```

- [ ] **Step 4: Read the branch in `gitState`**

In `src/claude-tmux.ts`, inside `gitState`, after the `status === null` early-return (line 49) add the branch read, and include it in the returned object (line 69):

```ts
  // (after: const dirty = status.split("\n")...)
  const branchOut = await run(["git", "-C", path, "branch", "--show-current"]);
  const branch = branchOut && branchOut.trim() ? branchOut.trim() : null; // empty = detached HEAD
```

```ts
  return { branch, dirty, ahead, behind };
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test tests/claude-tmux.test.ts -t "gitState"`
Expected: PASS (all `gitState` tests, including the two new ones).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: capture current branch in GitState"
```

---

### Task 2: Add the `formatBranch` presentation helper

**Files:**
- Modify: `bin/cc-status.ts` (add near `stripBranchPrefix`, ~line 90)
- Test: `tests/cc-status.test.ts` (add after the `stripBranchPrefix` tests, ~line 276; add `formatBranch` to the import block at line 5-19)

This helper is pure and exported but not yet wired into any row — so nothing else changes behavior in this task.

- [ ] **Step 1: Write the failing tests**

Add `formatBranch` to the import in `tests/cc-status.test.ts` (the `from "../bin/cc-status.ts"` block), then add:

```ts
test("formatBranch: null/empty yields no token", () => {
  expect(formatBranch(null)).toBe("");
  expect(formatBranch(undefined)).toBe("");
});

test("formatBranch: prefixes a plain branch with the ⎇ glyph", () => {
  expect(formatBranch("main")).toBe("⎇ main");
});

test("formatBranch: strips the dev-<type>- prefix", () => {
  expect(formatBranch("dev-chore-enhance-spec-721")).toBe("⎇ enhance-spec-721");
});

test("formatBranch: middle-truncates a branch past BRANCH_MAX_W (20)", () => {
  const out = formatBranch("feature-some-really-long-branch-name");
  expect(out.startsWith("⎇ ")).toBe(true);
  const name = out.slice(2);          // drop "⎇ "
  expect([...name].length).toBe(20);  // capped
  expect(name).toContain("…");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "formatBranch"`
Expected: FAIL — `formatBranch` is not exported / not defined.

- [ ] **Step 3: Implement `formatBranch`**

In `bin/cc-status.ts`, after `stripBranchPrefix` (ends ~line 90), add:

```ts
const BRANCH_MAX_W = 20; // cap so a long branch can't dominate the metrics cluster

/**
 * The "⎇ <branch>" token for the dim metrics cluster, or "" when there is no
 * branch (detached HEAD / non-git). The name is prefix-stripped (dev-<type>-) and
 * middle-truncated to BRANCH_MAX_W so a long branch can't dominate the line. The
 * glyph is U+2387. Pure; render only.
 */
export function formatBranch(branch: string | null | undefined): string {
  if (!branch) return "";
  return "⎇ " + truncateMiddle(stripBranchPrefix(branch), BRANCH_MAX_W);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "formatBranch"`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add formatBranch token helper for cc-status"
```

---

### Task 3: Move the branch from the label into the metrics cluster

**Files:**
- Modify: `bin/cc-status.ts` — `fitSessionLabel` (lines 92-112), `formatHeader` (lines 138-148), `formatRow` flat metrics (lines 229-237) and its doc comment (lines 198-208)
- Test: `tests/cc-status.test.ts` — rewrite the `fitSessionLabel` convention tests (278-313), the `formatRow` convention test (315-320), and the `formatHeader` test (322-327)

This is the coupled change: `fitSessionLabel` stops rendering the branch, and the branch instead appears in the metrics cluster (flat rows) and the header (groups), sourced from `git.branch`.

- [ ] **Step 1: Rewrite the affected tests (red)**

In `tests/cc-status.test.ts`, replace the four convention-label tests (the ones at ~278, ~287, ~309, and the `formatRow`/`formatHeader` pair at ~315 and ~322) with:

```ts
test("fitSessionLabel: convention label shows the key only, branch dropped", () => {
  const out = fitSessionLabel("bp#712--dev-chore-enhance-spec-721", 30);
  expect([...out].length).toBe(30);              // padded to exact width
  expect(out.trimEnd()).toBe("bp#712");          // key only — branch moved to metrics
  expect(out).not.toContain("enhance-spec-721");
  expect(out).not.toContain("--");
});

test("fitSessionLabel: a key longer than the field is middle-truncated, no overflow", () => {
  const out = fitSessionLabel("verylongaliasname#999999--feat-x", 12);
  expect([...out].length).toBe(12);
  expect(out).toContain("…"); // the key itself had to be cut
  expect(out).not.toContain("feat-x"); // branch never rendered here
});

test("fitSessionLabel: splits on the first -- and keeps the key", () => {
  const out = fitSessionLabel("bp#5--dev-chore-a--b", 30);
  expect(out.trimEnd()).toBe("bp#5");
  expect(out).not.toContain("a--b");
});

test("formatRow: flat row shows the key in the label and the branch in metrics", () => {
  const [l1] = formatRow(
    row({
      session: "bp#712--dev-chore-enhance-spec-721",
      label: "bp#712--dev-chore-enhance-spec-721",
      git: { branch: "dev-chore-enhance-spec-721", dirty: 0, ahead: 0, behind: 0 },
    }),
    false,
    80,
  );
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("bp#712");           // key in the identity column
  expect(plain).toContain("⎇ enhance-spec-721"); // branch in the metrics cluster
  expect(plain).not.toContain("dev-chore");
  expect(plain.indexOf("bp#712")).toBeLessThan(plain.indexOf("⎇")); // label precedes metrics
});

test("formatHeader: header shows the key and the shared branch in the metrics", () => {
  const line = formatHeader(
    { session: "bp#712--dev-chore-enhance-spec-721", count: 2, busy: 1, waiting: 0,
      git: { branch: "dev-chore-enhance-spec-721", dirty: 3, ahead: 2, behind: 0 } },
    80,
  );
  expect(line).toContain("bp#712");
  expect(line).toContain("⎇ enhance-spec-721");
  expect(line).toContain("✎3 ↑2");          // git state still present
  expect(line).toContain("2 panes · 1 busy"); // tally still appended
  expect(line).not.toContain("dev-chore");
});
```

Keep the existing off-convention tests (`"off-convention name (no --) is whole-string middle-truncated"`) unchanged — they still pass.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "fitSessionLabel"` then `bun test tests/cc-status.test.ts -t "formatRow"` and `-t "formatHeader"`
Expected: the rewritten tests FAIL — the label still contains the stripped branch and the metrics carry no `⎇` token.

- [ ] **Step 3: Make `fitSessionLabel` render the key only**

In `bin/cc-status.ts`, replace `fitSessionLabel` (lines 92-112) with:

```ts
/**
 * Fit a session label into exactly `width` display cells for the SESSION column.
 * Convention is `<key>--<branch>` (e.g. `bp#712--dev-chore-...`). Renders the KEY
 * only — split on the FIRST `--`, drop the branch portion (the branch is shown in
 * the dim metrics cluster, sourced from git). A label with no `--` is rendered
 * whole. The key is middle-truncated if it overflows and always right-padded to
 * exactly `width`. Pure; render only — the underlying label string is unchanged.
 */
export function fitSessionLabel(label: string, width: number): string {
  const sep = label.indexOf("--");
  const key = sep === -1 ? label : label.slice(0, sep);
  return fit(truncateMiddle(key, width), width);
}
```

- [ ] **Step 4: Wire the branch token into `formatRow` (flat) metrics**

In `bin/cc-status.ts`, in the flat branch of `formatRow`, change the metrics assembly (lines 231-232) to prepend the branch token:

```ts
  const branch = formatBranch(r.git?.branch);
  const git = r.git ? formatGitState(r.git) : "";
  const metrics = [branch, git, r.timer ?? ""].filter(Boolean).join("  ");
```

Update the `formatRow` doc comment's line-1 description (around line 201-202) so it reads "a right-aligned dimmed metrics cluster (branch `⎇`, then git `✎↑↓`, then elapsed)".

- [ ] **Step 5: Wire the branch token into `formatHeader`**

In `bin/cc-status.ts`, in `formatHeader` (lines 142-146), build a combined meta cluster:

```ts
  const branch = formatBranch(h.git?.branch);
  const git = h.git ? formatGitState(h.git) : "";
  const meta = [branch, git].filter(Boolean).join("  ");
  const states = [h.busy ? `${h.busy} busy` : "", h.waiting ? `${h.waiting} waiting` : ""].filter(Boolean).join(", ");
  const tally = `${h.count} panes${states ? " · " + states : ""}`;
  const name = fitSessionLabel(h.session, SESS_W).trimEnd();
  const head = `${name}${meta ? "  " + meta : ""}  ·  ${tally}`;
```

- [ ] **Step 6: Run the rewritten tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "fitSessionLabel"` and `-t "formatRow"` and `-t "formatHeader"`
Expected: PASS.

- [ ] **Step 7: Run the full suite**

Run: `bun test`
Expected: PASS — all tests green (the pre-existing `{ dirty, ahead, behind }` git literals in other tests still run: a missing `branch` reads as `undefined` and `formatBranch(undefined)` returns `""`, so those rows show no branch token and their assertions are unaffected).

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: show git branch in cc-status metrics, drop it from the label"
```

---

### Task 4: Live render verification (manual, no TTY)

**Files:** none (verification only)

The agent cannot drive the interactive TUI (no TTY → 0-byte stdout). Verify by rendering one frame through the library, the way the prior handoff documents.

- [ ] **Step 1: Render one frame and eyeball the branch column**

Run:

```bash
bun -e '
import { claudePanes, gitState } from "./src/claude-tmux.ts";
const panes = await claudePanes();
const paths = [...new Set(panes.map(p => p.path))];
for (const p of paths) {
  const g = await gitState(p);
  console.log(p, "→", g?.branch ?? "(none)", g ? `✎${g.dirty} ↑${g.ahead} ↓${g.behind}` : "");
}
'
```

Expected: each unique worktree path prints its real current branch (or `(none)` for detached/non-git). Confirms `gitState` reads the branch correctly against the live tmux server.

- [ ] **Step 2: Confirm the interactive view (user-run)**

This step is for the user — the agent can't run it. In a real terminal:

Run: `bun bin/cc-status.ts`
Expected: flat rows show `⎇ <branch>` in the dim right cluster before `✎↑↓`; group headers show the shared branch; convention sessions show the key only in the left column (no duplicated branch).

---

## Notes for the implementer

- `Row.git` is already `GitState | null` and the `refresh()` git cache stores the whole `GitState` per worktree path, so the branch flows into rows with no extra plumbing.
- Glyph is `⎇` (U+2387). Keep it as a literal in the source, like the existing `✎ ↑ ↓` glyphs.
- `formatGitState` is intentionally left untouched — it stays the `✎↑↓` formatter; branch formatting is separate (`formatBranch`).
