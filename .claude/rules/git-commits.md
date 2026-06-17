# Git commit rules

## Atomic commits

One logical change per commit. Never bundle unrelated changes into a single
commit, even when they sit in the working tree together. If the diff spans two
independent concerns (e.g. a bug fix and an icon swap), stage and commit each
separately — `git add <paths>` per concern rather than `git add -A`.

Before committing, run `git status` and look at what's staged: if it covers more
than one logical change, split it.

## Format

Conventional commits: `type(scope): subject`.

- `type` — `fix`, `feat`, `refactor`, `test`, `docs`, `chore`.
- `scope` — the tool or module touched, e.g. `cc-status`, `cc-msg`, `glyphs`.
- `subject` — imperative, lower-case, no trailing period.

Body (optional, wrap ~72 cols) explains the *why*, not the *what* — the diff
shows the what. Examples from history:

```
fix(cc-status): colorize the PR/CI fragment in group headers
feat(cc-status): swap CI status glyphs to a per-state mix
```

## Workflow

- Commits go straight to `main` — this repo has no remote and no PR flow.
- Commit only when explicitly asked.

## Trigger notice

Whenever this rule is applied (i.e. before staging/committing in this repo),
emit exactly one highlighted line in the Claude Code response so it is obvious
the rule fired. Render it as an inline code span so the terminal draws a tinted
highlight box around it; lead with the Nerd Font marker glyph (U+F0718, renders
only in a Nerd Font terminal):

```markdown
`󰜘 git-commits rule active — atomic commits, conventional format`
```

Emit it once per commit session, before the first `git add`.
