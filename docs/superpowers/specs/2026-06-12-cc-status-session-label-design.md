# cc-status: protected-key session labels with branch middle-truncation

**Date:** 2026-06-12
**Status:** Approved

## Problem

The SESSION column in `cc-status` left-aligns each session name into a fixed
30-cell field (`SESS_W`) and truncates the overflow with a trailing `…`. Session
names follow the orchestrator convention `<alias>#<number>--<branch>`, e.g.
`bp#712--dev-chore-enhance-spec-721`. The branches share boilerplate
(`dev-chore-`) and the distinguishing part sits at the **end** (a spec number, a
short description). End-truncation therefore burns the column's width on repeated
boilerplate and cuts off exactly the part that tells one session from another:

```
bp#704--dev-chore-improve-pag…
bp#712--dev-chore-enhance-spe…
bp#718--dev-chore-fix-unwrapp…
bp#721--dev-chore-fix-categor…
```

Every row reads the same for the first ~18 cells, then gets cut before the useful
suffix.

## Goal

Make the SESSION column legible at a glance by keeping **both** the stable lookup
key (`bp#712`) and the distinguishing **tail** of the branch visible, compactly.

## Approach

Render (display-only) each session label as a protected key plus a
prefix-stripped, middle-truncated branch:

```
bp#712  enhance-spec-721
bp#704  improve-page-load
bp#718  fix-unwrapping
betterprompt-next
```

### Rules

1. **Split on the first `--`.** Left part is the **key** (`bp#712`); the rest is
   the **branch**. The `--` is the orchestrator's separator; branches don't
   contain it, so a first-occurrence split is safe.
2. **Key is a protected anchor** — shown intact, never middle-cut. The `--`
   separator renders as a **2-cell gap** (`bp#712␣␣branch`) so the key visually
   pops. `--` and `␣␣` are both 2 cells, so the substitution does not change any
   column width math.
3. **Strip a leading `dev-<type>-` prefix from the branch when present.** Branches
   follow `dev-<type>-<description>` (e.g. `dev-chore-enhance-spec-721`,
   `dev-feat-…`). When the branch matches `^dev-<type>-<rest>` with a non-empty
   `<rest>`, drop the `dev-<type>-` prefix and keep `<rest>`
   (`dev-chore-enhance-spec-721` → `enhance-spec-721`). The match is one regex,
   `^dev-[^-]+-(?=.)`, applied to the branch only. Branches that don't match
   (no `dev-` head, or nothing after the type segment) are left untouched. With
   the boilerplate gone, most branches now fit the column with no truncation at
   all.
4. **Branch is middle-truncated** to the remaining width: `head…tail`. This keeps
   the branch type (head) and the distinguishing suffix such as a spec number
   (tail). When the budget is odd, the extra cell goes to the **tail** (more
   distinguishing).
5. **Off-convention names** (no `--`, e.g. `betterprompt-next`) fall back to plain
   whole-string middle-truncation — and only when they exceed the field; short
   names render whole. (No `dev-<type>-` stripping is applied to the whole-string
   fallback; the prefix rule is branch-only.)
6. **Graceful degradation** — if the key alone exceeds the field width
   (pathological long alias), it is end-truncated with `…` so the line never
   overflows.
7. **Render-only.** The underlying `Row.label` / `Pane.session` strings stay
   literal `bp#712--…`. `resolveTarget`, sorting, and pane-tracked navigation are
   untouched; only the displayed name field changes.

### Width accounting

`SESS_W` stays 30. For a parsed label: `keyPart = key + "  "` (2-cell gap). The
branch budget is `SESS_W - len(keyPart)`. If the branch fits, it is shown whole;
otherwise middle-truncated to that budget. The helper always returns exactly
`width` cells (pad on the right when short), matching the current `fit` contract.

## Components

All changes are in `bin/cc-status.ts`; no new tunables, `SESS_W` unchanged.

- **`truncateMiddle(s, n): string`** — new pure helper. Returns `s` when it fits;
  otherwise `head + "…" + tail` totaling `n` cells, with the odd cell biased to
  the tail. Operates on display codepoints like the existing `truncate`.
- **`stripBranchPrefix(branch): string`** — new pure helper. Strips a leading
  `dev-<type>-` via `^dev-[^-]+-(?=.)`; returns the branch unchanged when it
  doesn't match. (Kept separate so it is trivially unit-testable and easy to tweak
  if the convention changes.)
- **`fitSessionLabel(label, width): string`** — new pure helper. Splits on the
  first `--`; if found, emits `key` + 2-space gap + `truncateMiddle(stripBranchPrefix(branch),
  budget)`, degrading to an end-truncated key if the key alone overflows; if not
  found, returns `truncateMiddle(label, width)`. Right-pads to exactly `width`.
- **`formatRow`** — flat path swaps `fit(r.label, SESS_W)` →
  `fitSessionLabel(r.label, SESS_W)`. Grouped children (`w<n>`) are unchanged;
  their branch is shown on the group header.
- **`formatHeader`** — applies `fitSessionLabel`-style key-protect +
  branch-middle-truncate to the session name before appending the `(tally)`, so
  multi-pane group headers match the flat rows. (The screenshot is all flat rows,
  but consistency across both paths matters.)

## Testing

Pure-function unit tests in `tests/`, mirroring the existing `formatRow` /
`stateText` style.

`truncateMiddle`:
- under-width → returned whole
- exact fit boundary
- over-width → `head…tail`, length === n, head and tail both preserved
- odd budget → extra cell on the tail

`stripBranchPrefix`:
- `dev-chore-enhance-spec-721` → `enhance-spec-721`
- `dev-feat-x` → `x`
- no `dev-` head (`enhance-spec-721`) → unchanged
- nothing after the type segment (`dev-chore`, `dev-chore-`) → unchanged

`fitSessionLabel`:
- `dev-<type>-` prefix stripped before the gap/branch is built
- under-width branch → `key␣␣branch`, no ellipsis, padded to width
- over-width branch (after stripping) → `key␣␣head…tail`, length === width, key
  intact, tail preserved
- off-convention (no `--`) → whole-string middle-truncate, no prefix stripping
- pathological long key → key end-truncated, no overflow
- branch containing further `--` → split on the first only

## Out of scope

- No *general* boilerplate detection. Only the fixed, structural `dev-<type>-`
  prefix is stripped; the rejected alternatives were dynamic longest-common-prefix
  (jitters as the visible set changes) and an open-ended configured prefix list
  (upkeep churn). The `dev-<type>-` rule is a single regex tied to the known
  branch convention.
- No dynamic/auto-sizing of `SESS_W`.
- The existing dead `⟨w<n>⟩` label suffix (never reaches the flat render path
  because multi-pane sessions go through the grouped header) is left as-is.
