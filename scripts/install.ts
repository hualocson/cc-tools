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

/**
 * Merge the cc-hook entries into a parsed settings.json object. Idempotent:
 * an event that already has a cc-hook command (matched by the command containing
 * "cc-hook") is left untouched; existing unrelated hooks are preserved. Returns
 * the mutated settings plus the list of events a new entry was added to. Pure
 * apart from mutating (and returning) the passed object.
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
      (e?.hooks ?? []).some((h: any) => typeof h?.command === "string" && h.command.includes("cc-hook")),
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
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    // absent or unparseable → start from an empty object (we never clobber valid JSON below)
  }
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
