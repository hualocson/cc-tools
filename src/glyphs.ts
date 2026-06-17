// glyphs — the single source of truth for every display icon used by the cc-* tools.
//
// Grouped by where each icon appears so a reviewer can see (and tweak) the whole
// icon set in one place. Nerd Font PUA codepoints (U+F….) only render with a Nerd
// Font installed; the rest are plain Unicode and render everywhere. Pure data — no
// logic lives here, so changing an icon never risks changing behavior.

export const GLYPHS = {
  // STATE column — one icon per pane lifecycle state (see classifyState/reconcileState).
  state: {
    busy: "\u{F0AC4}", // Nerd Font PUA  actively working
    waiting: "\u{F0A4F}", // Nerd Font PUA  blocked on a prompt — needs you
    idle: "\u{F0A50}", // Nerd Font PUA  settled idle
    fresh: "\u{F04B2}", //Nerd Font PUA  just finished (rendered green)
    unknown: "\u{F128}", // Nerd Font PUA  first frame, still classifying
  },

  // Git metrics cluster (branch token here; ✎↑↓ are emitted by formatGitState).
  git: {
    branch: "\u{F062C}", // Nerd Font PUA  branch token prefix
    dirty: "✎", //   U+270E  uncommitted-change count prefix
    ahead: "↑", //   U+2191  commits-ahead count prefix
    behind: "↓", //  U+2193  commits-behind count prefix
  },

  // CI status mark, prefixed to the PR number in the metrics cluster (color applied by the row renderer).
  ci: {
    pass: "\u{F407}", //    Nerd Font PUA  check circle — all checks passing
    fail: "\u{EBDA}", //    Nerd Font PUA  error — a check failing
    pending: "\u{F192}", // Nerd Font PUA  dot circle — checks in progress
  },

  // Pull-request marker, prefixed to the PR number in the metrics cluster (replaces a bare '#').
  pr: "\u{EA64}", // U+EA64  nf-cod-git_pull_request

  // Row chrome.
  marker: "\u{F0A4}", // Nerd Font PUA  selection marker
  ephemeral: "\u{EEFE}", // Nerd Font PUA  cc-status-spawned auto-close session marker
  prompt: "\u{EDC5}", // Nerd Font PUA  user/prompt glyph, shown before a gap prompt
  context: "\u{F487}", // Nerd Font PUA  context-window usage prefix, before the pct
  scrollUp: "▲", // U+25B2  more rows above
  scrollDown: "▼", //U+25BC  more rows below

  // Braille loading spinner, animated on the busy doing-line.
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
} as const;
