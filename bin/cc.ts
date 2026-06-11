#!/usr/bin/env bun
// cc — dispatcher for the cc-* Claude Code tmux tools (git-style subcommands).
//
// `cc <name>` runs bin/cc-<name>.ts; `cc help` lists tools by scanning bin/.
// Adding a tool needs no edit here — drop a cc-<name>.ts in this dir and re-run
// the installer. Each tool also runs standalone as cc-<name>.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const BIN_DIR = import.meta.dir; // real path even when invoked via a symlink

interface Tool {
  name: string;
  file: string;
  desc: string;
}

function tools(): Tool[] {
  return readdirSync(BIN_DIR)
    .map((f) => /^cc-(.+)\.ts$/.exec(f))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const file = join(BIN_DIR, m[0]);
      // First header line carrying "name — description".
      const line = readFileSync(file, "utf8").split("\n").find((l) => l.includes("—"));
      return { name: m[1], file, desc: line ? line.replace(/^[^—]*—\s*/, "").trim() : "" };
    });
}

const sub = Bun.argv[2] ?? "help";

if (["help", "-h", "--help"].includes(sub)) {
  console.log("cc — Claude Code tmux tools\n");
  console.log("usage: cc <command> [args]   (or run cc-<command> directly)\n");
  console.log("commands:");
  for (const t of tools()) console.log(`  ${t.name.padEnd(12)} ${t.desc}`);
  process.exit(0);
}

const tool = tools().find((t) => t.name === sub);
if (!tool) {
  console.error(`cc: unknown command '${sub}' (try: cc help)`);
  process.exit(1);
}

const proc = Bun.spawn(["bun", tool.file, ...Bun.argv.slice(3)], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await proc.exited);
