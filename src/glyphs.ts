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

  // Git metrics cluster (branch token here; the dirty glyph is emitted by formatGitState).
  git: {
    branch: "\u{F062C}", // Nerd Font PUA  branch token prefix
    dirty: "\u{EB43}", // codicon (nf-cod) — uncommitted-change count prefix
  },

  // CI status mark, prefixed to the PR number in the metrics cluster (color applied by the row
  // renderer). Mixed Nerd Font families — one glyph chosen per state for legibility.
  ci: {
    pass: "\u{F407}", //    octicon (nf-oct) — all checks passing
    fail: "\u{EBDA}", //    codicon (nf-cod) — a check failing
    pending: "\u{F0996}", // Material Design (nf-md) — checks in progress
  },

  // Context-compact (handoff → clear → resume) affordance. `arm` marks a row whose
  // context is past the offer threshold (color graded by ctxBand at render time);
  // `error` marks a stalled/paused sequence. In-flight steps reuse GLYPHS.spinner.
  compact: {
    arm: "\u{F00E2}", // nf-md-broom — "ready to compact"
    error: "\u{F0026}", // nf-md-alert — sequence paused/failed
  },

  // Row chrome.
  marker: "\u{F0A4}", // Nerd Font PUA  selection marker
  ephemeral: "\u{EEFE}", // Nerd Font PUA  cc-status-spawned auto-close session marker
  prompt: "\u{EDC5}", // Nerd Font PUA  user/prompt glyph, shown before a gap prompt
  context: "\u{F487}", // Nerd Font PUA  context-window usage prefix, before the pct
  scrollUp: "▲", // U+25B2  more rows above
  scrollDown: "▼", //U+25BC  more rows below

  // Braille loading spinner, animated on the busy doing-line.
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],

  // Distinct spinner for an in-flight compact sequence (handoff→clear→resume), so a
  // compacting pane reads differently from a normally-busy one. Plain Unicode half-
  // circles, width 1, no Nerd Font needed.
  compactSpinner: ["◐", "◓", "◑", "◒"], // U+25D0 U+25D3 U+25D1 U+25D2 — clockwise fill

  // Live background-task counts (rendered beside the ctx slot by cc-status). One
  // icon per in-session background primitive: a run_in_background shell, and a
  // Monitor watch. Nerd Font PUA — render only with a Nerd Font installed.
  bg: {
    shell: "\u{F0BC2}", // Nerd Font (nf-md-console_line) — background shell count
    monitor: "\u{F0379}", // Nerd Font (nf-md-monitor_eye) — active Monitor count
  },
} as const;
