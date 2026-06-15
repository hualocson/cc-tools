#!/usr/bin/env bun
// install.ts — symlink the cc-* tools into a bin dir on your PATH (default ~/bin).
// Symlinks (not copies) so edits here are live. Bun resolves the symlink before
// resolving imports, so linking the entry files directly is enough.
//
//   bun run scripts/install.ts [dest-dir]
//   bun run setup            (package.json script)

import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The five Claude Code hooks cc-status reads, as (event, matcher, state-arg) rows. */
const HOOK_SPECS: Array<{ event: string; matcher: string; arg: string }> = [
  { event: "UserPromptSubmit", matcher: "", arg: "busy" },
  { event: "Notification", matcher: "permission_prompt", arg: "waiting" },
  { event: "PreToolUse", matcher: "AskUserQuestion", arg: "waiting" },
  { event: "Stop", matcher: "", arg: "idle" },
  { event: "SessionStart", matcher: "", arg: "idle" },
];

// Matches a command that invokes the cc-hook tool: the basename `cc-hook`
// (bare or path-prefixed) followed by whitespace + its state arg. Tighter than a
// bare substring so an unrelated command merely containing "cc-hook" (e.g.
// `my-cc-hook-linter`) doesn't make us think the event is already wired.
const CC_HOOK_CMD_RE = /(^|\/)cc-hook\s/;

/**
 * Merge the cc-hook entries into a parsed settings.json object. Idempotent:
 * an event that already has a cc-hook command (matched by CC_HOOK_CMD_RE) is left
 * untouched; existing unrelated hooks are preserved. Returns the mutated settings
 * plus the list of events a new entry was added to. Pure apart from mutating (and
 * returning) the passed object.
 */
export function mergeHooks(
  settings: any,
  ccHookPath: string,
): { settings: any; added: string[] } {
  const s = settings ?? {};
  s.hooks = s.hooks ?? {};
  const added: string[] = [];
  for (const { event, matcher, arg } of HOOK_SPECS) {
    const list: any[] = (s.hooks[event] = s.hooks[event] ?? []);
    const already = list.some((e) =>
      (e?.hooks ?? []).some((h: any) => typeof h?.command === "string" && CC_HOOK_CMD_RE.test(h.command)),
    );
    if (already) continue;
    list.push({ matcher, hooks: [{ type: "command", command: `${ccHookPath} ${arg}` }] });
    added.push(event);
  }
  return { settings: s, added };
}

if (import.meta.main) {
  const repo = resolve(import.meta.dir, "..");
  const binDir = join(repo, "bin");
  const dest = Bun.argv[2] ?? join(homedir(), "bin");
  mkdirSync(dest, { recursive: true });

  const entries = readdirSync(binDir).filter((f) => f.endsWith(".ts"));
  for (const f of entries) {
    const name = f.replace(/\.ts$/, ""); // cc-msg.ts -> cc-msg
    const link = join(dest, name);
    const target = join(binDir, f);
    chmodSync(target, 0o755); // a Write-created tool may lack +x; the link must be runnable
    rmSync(link, { force: true }); // force: also clears a dangling/old symlink
    symlinkSync(target, link);
    console.log(`linked ${link} -> ${target}`);
  }

  console.log(`\n${entries.length} tool(s) linked into ${dest}`);
  if (!(process.env.PATH ?? "").split(":").includes(dest)) {
    console.log(`NOTE: ${dest} is not on your PATH — add it to your shell rc.`);
  }

  // ── merge cc-hook lifecycle hooks into ~/.claude/settings.json (idempotent) ──
  const settingsPath = join(homedir(), ".claude", "settings.json");
  let settings: any = {};
  let raw: string | null = null;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch {
    raw = null; // absent (first install) → start from an empty object
  }
  let canMerge = true;
  if (raw !== null) {
    try {
      settings = JSON.parse(raw);
    } catch {
      // A present-but-unparseable file may still hold settings the user wants —
      // never overwrite it. Skip the merge and tell them how to finish by hand.
      canMerge = false;
      console.error(`\ncc-hook: ${settingsPath} is not valid JSON — leaving it untouched.`);
      console.error("Fix the file and re-run `bun run setup`, or add the cc-hook hooks manually.");
    }
  }
  if (canMerge) {
    const ccHookPath = join(dest, "cc-hook");
    const { settings: merged, added } = mergeHooks(settings, ccHookPath);
    if (added.length > 0) {
      mkdirSync(join(homedir(), ".claude"), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + "\n");
      console.log(`\nadded cc-hook to ${settingsPath} for: ${added.join(", ")}`);
      console.log("(hooks load dynamically — running Claude sessions report on their next event)");
    } else {
      console.log(`\ncc-hook already wired into ${settingsPath} (no change)`);
    }
  }
}
