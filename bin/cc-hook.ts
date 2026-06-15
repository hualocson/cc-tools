#!/usr/bin/env bun
// cc-hook — record Claude session state into tmux pane options (called from Claude Code hooks).
//
// Wire one entry per lifecycle event in ~/.claude/settings.json (see `bun run
// setup`): UserPromptSubmit→busy, Notification[permission_prompt]→waiting,
// PreToolUse[AskUserQuestion]→waiting, Stop→idle, SessionStart→idle. The state
// word is the single argument; the event→state mapping stays declarative in
// settings.json. Keyed on $TMUX_PANE (the pane Claude runs in), so cc-status
// reads it back per-pane. A no-op outside tmux. Never throws into Claude's turn:
// exits 0 on any error so a hook can never block or fail a turn.

import { setPaneState, setPaneTranscript, transcriptPathFromEvent } from "../src/claude-tmux.ts";

const VALID = new Set(["busy", "waiting", "idle"]);

async function main(): Promise<void> {
  const state = Bun.argv[2];
  const pane = process.env.TMUX_PANE;
  if (!pane || !state || !VALID.has(state)) return; // outside tmux / bad arg → no-op
  // Read the event JSON Claude sends on stdin; used to stamp the transcript path.
  let event = "";
  try {
    event = await new Response(Bun.stdin.stream()).text();
  } catch {
    /* no stdin is fine */
  }
  await setPaneState(pane, state);
  const path = transcriptPathFromEvent(event);
  if (path) await setPaneTranscript(pane, path);
}

main()
  .then(() => process.exit(0))
  .catch(() => process.exit(0)); // a hook must never break a turn
