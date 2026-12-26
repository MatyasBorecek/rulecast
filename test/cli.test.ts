import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli/main.js";
import { parseCommandLine } from "../src/cli/options.js";
import { VERSION } from "../src/index.js";

interface Result {
  code: number;
  out: string;
  err: string;
}

async function run(...argv: string[]): Promise<Result> {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd: process.cwd(), env: {} });
  return { code, out, err };
}

const COMMANDS = ["sync", "check", "init", "import", "skills", "audit", "repeats", "ui"] as const;
const minimal = (c: string): string[] => (c === "import" ? [c, "--to", "out"] : c === "skills" ? [c, "list"] : [c]);

test("--version and -v print the plain semver", async () => {
  for (const flag of ["--version", "-v"]) {
    const r = await run(flag);
    assert.deepEqual(r, { code: 0, out: `${VERSION}\n`, err: "" });
  }
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

test("--version works after a command and with an unknown command", async () => {
  assert.equal((await run("sync", "--version")).out, `${VERSION}\n`);
  assert.equal((await run("nonsense", "--version")).code, 0);
});

test("--help, -h and no arguments show top-level help on stdout", async () => {
  for (const argv of [["--help"], ["-h"], []]) {
    const r = await run(...argv);
    assert.equal(r.code, 0);
    assert.match(r.out, /Usage: rulecast <command>/);
    for (const c of COMMANDS) assert.match(r.out, new RegExp(`\\b${c}\\b`));
    assert.equal(r.err, "");
  }
});

test("each command has its own --help listing its flags", async () => {
  const flags: Record<string, string[]> = {
    sync: ["--source", "--adapters", "--mode", "--dry-run", "--no-prune", "--overwrite-modified", "--force", "--rebuild-manifest", "--allow-non-git", "--offline", "--concurrency", "--strict"],
    check: ["--source", "--adapters", "--mode", "--offline", "--strict", "--require-pinned"],
    init: ["--config-only", "--workspace", "--source"],
    import: ["--to", "--dry-run"],
    skills: ["list", "show", "doctor", "cost", "move", "copy", "disable", "enable", "restore", "usage"],
    audit: ["--since", "--until"],
    repeats: ["--since", "--until", "--min-sessions"],
    ui: ["--port", "--open"],
  };
  for (const c of COMMANDS) {
    for (const h of ["--help", "-h"]) {
      const r = await run(c, h);
      assert.equal(r.code, 0);
      assert.match(r.out, new RegExp(`Usage: rulecast ${c}`));
      for (const f of flags[c] as string[]) assert.ok(r.out.includes(f), `${c} help lists ${f}`);
      for (const g of ["--config", "--cwd", "--json", "--no-color", "--quiet", "--verbose"]) assert.ok(r.out.includes(g));
    }
  }
});

test("help flag may precede the command", async () => {
  const r = await run("--help", "sync");
  assert.match(r.out, /Usage: rulecast sync/);
});

test("unknown command is a usage error (exit 2) with a usage line on stderr", async () => {
  const r = await run("frobnicate");
  assert.equal(r.code, 2);
  assert.equal(r.out, "");
  assert.match(r.err, /^E-USAGE: unknown command: frobnicate/);
  assert.match(r.err, /Usage: rulecast <command>/);
});

test("unknown flag is a usage error (exit 2)", async () => {
  for (const c of COMMANDS) {
    const r = await run(...minimal(c), "--bogus");
    assert.equal(r.code, 2, c);
    assert.match(r.err, /E-USAGE/);
    assert.match(r.err, new RegExp(`Usage: rulecast ${c}`));
    assert.equal(r.out, "");
  }
});

test("unknown flag without a command is a usage error", async () => {
  const r = await run("--bogus");
  assert.equal(r.code, 2);
  assert.match(r.err, /E-USAGE/);
});

test("a flag from another command is unknown here", async () => {
  assert.equal((await run("check", "--dry-run")).code, 2);
  assert.equal((await run("init", "--force")).code, 2);
});

test("check without a source prints one JSON error document to stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rulecast-cli-"));
  try {
    const r = await run("check", "--json", "--cwd", dir);
    assert.equal(r.code, 2);
    const doc = JSON.parse(r.out) as { schema: number; ok: boolean; error: { code: string; message: string } };
    assert.equal(doc.schema, 1);
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, "E-CONFIG-NO-SOURCE");
    assert.equal(r.out.trim().split("\n").length, 1);
    assert.match(r.err, /E-CONFIG-NO-SOURCE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all documented sync flags parse", () => {
  const p = parseCommandLine([
    "sync", "../a", "../b", "--source", "./src", "--adapters", "claude,cursor", "--mode", "commit", "--dry-run",
    "--no-prune", "--overwrite-modified", "--force", "--rebuild-manifest", "--allow-non-git", "--offline",
    "--concurrency", "4", "--strict", "--json", "--no-color", "--config", "c.json", "--cwd", "/x", "--verbose",
  ]);
  assert.equal(p.kind, "run");
  if (p.kind !== "run") return;
  assert.deepEqual(p.positionals, ["../a", "../b"]);
  assert.equal(p.options["no-prune"], true);
  assert.equal(p.options["dry-run"], true);
  assert.equal(p.options["concurrency"], "4");
  assert.equal(p.options["mode"], "commit");
  assert.deepEqual(p.global, { json: true, noColor: true, quiet: false, verbose: true, config: "c.json", cwd: "/x" });
});

test("global options may come before the command and their values are not taken for it", () => {
  const p = parseCommandLine(["--config", "check", "--cwd", "d", "sync"]);
  assert.equal(p.kind, "run");
  if (p.kind === "run") {
    assert.equal(p.command, "sync");
    assert.equal(p.global.config, "check");
    assert.equal(p.global.cwd, "d");
  }
});

test("glob-like positionals are passed through unchanged", () => {
  const p = parseCommandLine(["check", "../services/*", "repo\\win", "--strict"]);
  assert.equal(p.kind, "run");
  if (p.kind === "run") assert.deepEqual(p.positionals, ["../services/*", "repo\\win"]);
});

test("-- ends option parsing", () => {
  const p = parseCommandLine(["sync", "--", "--odd-name"]);
  assert.equal(p.kind, "run");
  if (p.kind === "run") assert.deepEqual(p.positionals, ["--odd-name"]);
});

test("option value validation", async () => {
  for (const argv of [
    ["sync", "--concurrency", "0"],
    ["sync", "--concurrency", "9"],
    ["sync", "--concurrency", "x"],
    ["sync", "--mode", "loud"],
    ["check", "--mode", "loud"],
    ["sync", "--source"],
    ["sync", "--quiet", "--verbose"],
    ["import"],
    ["import", "a", "b", "--to", "x"],
    ["init", "a", "b"],
  ]) {
    assert.equal((await run(...argv)).code, 2, argv.join(" "));
  }
  assert.equal((await run("check")).err.startsWith("E-USAGE"), false);
});

test("init and import accept their positionals and flags", () => {
  const i = parseCommandLine(["init", "./my-source", "--config-only", "--workspace", "--source", "./s"]);
  assert.equal(i.kind, "run");
  const m = parseCommandLine(["import", "../repo", "--to", "./src", "--dry-run"]);
  assert.equal(m.kind, "run");
  if (m.kind === "run") assert.deepEqual([m.positionals, m.options["to"]], [["../repo"], "./src"]);
});

test("built binary entry works as a subprocess (tsx)", () => {
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const ver = spawnSync(process.execPath, ["--import", "tsx", entry, "--version"], { encoding: "utf8" });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout, `${VERSION}\n`);
  const bad = spawnSync(process.execPath, ["--import", "tsx", entry, "sync", "--nope"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /E-USAGE/);
  const dir = mkdtempSync(join(tmpdir(), "rulecast-cli-"));
  try {
    const chk = spawnSync(process.execPath, ["--import", "tsx", entry, "check", "--json", "--cwd", dir], { encoding: "utf8" });
    assert.equal(chk.status, 2);
    const doc = JSON.parse(chk.stdout) as { schema: number; ok: boolean; error: { code: string } };
    assert.equal(doc.schema, 1);
    assert.equal(doc.ok, false);
    assert.match(doc.error.code, /^E-/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage errors also emit a JSON document with --json", async () => {
  const out: string[] = [];
  const code = await main(["sync", "--bogus", "--json"], { stdout: (s) => out.push(s), stderr: () => {}, cwd: ".", env: {} });
  assert.equal(code, 2);
  assert.equal(JSON.parse(out.join("")).error.code, "E-USAGE");
});

test("--help wins over an unknown option", async () => {
  const out: string[] = [];
  const code = await main(["sync", "--bogus", "--help"], { stdout: (s) => out.push(s), stderr: () => {}, cwd: ".", env: {} });
  assert.equal(code, 0);
  assert.match(out.join(""), /sync/);
});
