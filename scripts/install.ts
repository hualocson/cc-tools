#!/usr/bin/env bun
// install.ts — symlink the cc-* tools into a bin dir on your PATH (default ~/bin).
// Symlinks (not copies) so edits here are live. Bun resolves the symlink before
// resolving imports, so linking the entry files directly is enough.
//
//   bun run scripts/install.ts [dest-dir]
//   bun run setup            (package.json script)

import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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
