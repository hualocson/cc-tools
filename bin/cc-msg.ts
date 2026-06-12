#!/usr/bin/env bun
// cc-msg — discover and message Claude Code instances living in tmux sessions.

import {
  CcError,
  ambiguousSessionError,
  ccPaste,
  claudePanes,
  paneIsIdle,
  requireTmux,
  resolveTarget,
  selfSession,
} from "../src/claude-tmux.ts";

const PROG = "cc-msg";
const die = (msg: string): never => {
  console.error(`${PROG}: ${msg}`);
  process.exit(1);
};

const HELP = `cc-msg — discover and message Claude Code instances living in tmux sessions.

  cc-msg ls                     list every tmux pane currently running Claude Code
  cc-msg send <target> <msg…>   paste <msg> into the target's Claude and submit it
  cc-msg send <target> -        read the message from stdin (multi-line safe)
  cc-msg resolve <target>       print the full session name a target resolves to

send flags (before <target>):
  --if-idle        only deliver if the target Claude is idle; else skip (exit 0)
  --wait <sec>     with --if-idle, poll up to <sec>s for it to go idle, then send
  --no-submit      paste the message but don't press Enter (leave it unsent)

<target> matches, in priority order:
  1. an exact session name            bp#704--dev-chore-improve-page-load…
  2. a lookup-key prefix              bp#704      (the orchestrator's canonical handle)
  3. a unique substring of the name   704, page-load
  4. a raw tmux pane id               %37

Detection: a pane is "Claude" when pane_current_command looks like a version
(e.g. 2.1.170). Shell panes report zsh/bash and are ignored.

A session with more than one Claude (split panes / multiple windows) is
ambiguous for send — cc-msg refuses and lists the panes; use the %paneid.`;

async function cmdLs(): Promise<void> {
  const [self, panes] = await Promise.all([selfSession(), claudePanes()]);
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(`${pad("SESSION", 50)} ${pad("PANE", 6)} ${pad("VER", 8)} TITLE`);
  for (const p of panes) {
    const mark = p.session === self ? " (you)" : "";
    console.log(`${pad(p.session, 50)} ${pad(p.paneId, 6)} ${pad(p.cmd, 8)} ${p.title}${mark}`);
  }
}

async function cmdResolve(args: string[]): Promise<void> {
  const target = args[0];
  if (!target) die("usage: cc-msg resolve <target>");
  console.log(await resolveTarget(target));
}

async function cmdSend(args: string[]): Promise<void> {
  // Optional leading flags: --if-idle [--wait <sec>] [--no-submit].
  let ifIdle = false;
  let waitSec = 0;
  let submit = true;
  while (args[0]?.startsWith("--")) {
    const flag = args.shift()!;
    if (flag === "--if-idle") {
      ifIdle = true;
    } else if (flag === "--wait") {
      ifIdle = true;
      const v = args.shift();
      if (v === undefined) die("--wait needs <seconds>");
      if (!/^[0-9]+$/.test(v!)) die("--wait must be a whole number of seconds");
      waitSec = Number(v);
    } else if (flag === "--no-submit") {
      submit = false;
    } else {
      die(`unknown flag ${flag}`);
    }
  }

  if (args.length < 2) {
    die("usage: cc-msg send [--if-idle] [--wait <sec>] [--no-submit] <target> <message…|->");
  }
  const target = args.shift()!;
  const msg = args[0] === "-" ? await Bun.stdin.text() : args.join(" ");
  if (!msg) die("empty message");

  const dest = await resolveTarget(target);
  // A session can hold more than one Claude (split panes / multiple windows).
  // resolveTarget yields a session name, and send-keys -t <session> only reaches
  // its ACTIVE pane — so refuse rather than silently deliver to the wrong Claude.
  // (A raw %paneid target, dest starting with "%", is already precise — skip it.)
  if (!dest.startsWith("%")) {
    const err = ambiguousSessionError(dest, await claudePanes());
    if (err) throw new CcError(err);
  }
  if (dest === (await selfSession())) die(`refusing to message your own session (${dest})`);

  // --if-idle: only deliver when the target Claude is at its prompt. With --wait,
  // poll until idle or the deadline; otherwise skip immediately when busy.
  if (ifIdle) {
    const deadline = Date.now() + waitSec * 1000;
    while (!(await paneIsIdle(dest))) {
      if (Date.now() >= deadline) {
        const waited = waitSec > 0 ? ` (waited ${waitSec}s)` : "";
        console.log(`${PROG}: SKIPPED — ${dest} is busy, not delivered${waited}`);
        return;
      }
      await Bun.sleep(1000);
    }
  }

  await ccPaste(dest, msg, submit);
  console.log(`${PROG}: ${submit ? "delivered" : "pasted (not submitted)"} to ${dest}`);
}

async function main(): Promise<void> {
  const [sub, ...rest] = Bun.argv.slice(2);
  switch (sub) {
    case "ls":
    case "list":
      return cmdLs();
    case "send":
    case "tell":
      return cmdSend(rest);
    case "resolve":
      return cmdResolve(rest);
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return;
    default:
      die(`unknown command "${sub}" (try: cc-msg help)`);
  }
}

// require_tmux first, then dispatch; CcError is the user-facing failure channel.
requireTmux()
  .then(main)
  .catch((e) => {
    if (e instanceof CcError) die(e.message);
    throw e;
  });
