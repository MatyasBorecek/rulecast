import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli/main.js";
import { git, listAll } from "./helpers/engine.js";

const EXAMPLES = fileURLToPath(new URL("../examples", import.meta.url));
const REPOS = ["todo-api", "notes-web"];

async function run(cwd: string, ...argv: string[]) {
  let out = "";
  let err = "";
  // The real adapter registry (no injected fakes): this is what users get.
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env: {} });
  return { code, out, err };
}

async function freshWorkspace(): Promise<{ root: string; ws: string }> {
  const root = await mkdtemp(join(tmpdir(), "rulecast-ex-"));
  await cp(EXAMPLES, join(root, "examples"), { recursive: true });
  const ws = join(root, "examples", "workspace");
  for (const r of REPOS) {
    const dir = join(ws, "repos", r);
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    git(dir, "config", "core.autocrlf", "false");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
  }
  return { root, ws };
}

describe("examples/", () => {
  let root: string;
  let ws: string;
  before(async () => ({ root, ws } = await freshWorkspace()));
  after(() => rm(root, { recursive: true, force: true }));

  test("sync casts both repos, leaves git clean, check is clean, re-sync is idempotent", async () => {
    const s = await run(ws, "sync");
    assert.equal(s.code, 0, s.err + s.out);
    for (const r of REPOS) {
      const dir = join(ws, "repos", r);
      assert.equal(git(dir, "status", "--porcelain").trim(), "", `${r}: stealth mode must keep git status clean`);
      const files = await listAll(dir);
      assert.ok(files.some((f) => f.startsWith(".claude/rules/acme-ai-rules/")), `${r}: claude rules`);
      assert.ok(files.some((f) => f.startsWith(".claude/skills/")), `${r}: claude skill`);
      assert.ok(files.some((f) => f.endsWith(".mdc")), `${r}: cursor rules`);
      assert.ok(files.includes("AGENTS.md"), `${r}: AGENTS.md`);
      assert.ok(files.some((f) => f.startsWith(".github/instructions/")), `${r}: copilot instructions`);
    }
    const c = await run(ws, "check");
    assert.equal(c.code, 0, c.out + c.err);

    const dir = join(ws, "repos", "todo-api");
    const manifest = () => readFile(join(dir, ".git", "rulecast", "manifest.json"), "utf8");
    const exclude = () => readFile(join(dir, ".git", "info", "exclude"), "utf8");
    const before = [await manifest(), await exclude(), (await listAll(dir)).join("\n")];
    const again = await run(ws, "sync");
    assert.equal(again.code, 0, again.err);
    assert.deepEqual([await manifest(), await exclude(), (await listAll(dir)).join("\n")], before);
    assert.equal((await run(ws, "check", "--strict")).code, 0);
  });

  test("check --json reports ok for both repos", async () => {
    const c = await run(ws, "check", "--json");
    const j = JSON.parse(c.out);
    assert.equal(c.code, 0);
    assert.equal(j.ok, true);
    assert.equal(j.repos.length, 2);
  });

  test("a hand edit of a managed file is drift (exit 1) and sync does not overwrite it", async () => {
    const f = join(ws, "repos", "notes-web", ".claude", "rules", "acme-ai-rules", "general.md");
    const original = await readFile(f, "utf8");
    await writeFile(f, original + "\nlocal edit\n");
    const c = await run(ws, "check");
    assert.equal(c.code, 1, c.out + c.err);
    assert.match(c.out + c.err, /modified/);
    await run(ws, "sync");
    assert.match(await readFile(f, "utf8"), /local edit/, "sync must skip a modified managed file");
    // restore for later tests
    await writeFile(f, original);
    assert.equal((await run(ws, "check")).code, 0);
  });

  test("a broken target makes check exit 2 (and the healthy repo is still reported)", async () => {
    const mf = join(ws, "repos", "todo-api", ".git", "rulecast", "manifest.json");
    const good = await readFile(mf, "utf8");
    await writeFile(mf, "{ not json");
    const c = await run(ws, "check", "--json");
    assert.equal(c.code, 2, c.out + c.err);
    const j = JSON.parse(c.out);
    assert.equal(j.ok, false);
    const states = Object.fromEntries(j.repos.map((r: { path: string; status: string }) => [r.path.split("/").pop(), r.status]));
    assert.equal(states["notes-web"], "clean");
    assert.equal(states["todo-api"], "error");
    await writeFile(mf, good);
    assert.equal((await run(ws, "check")).code, 0);
  });
});

describe("README quickstart (init, sync, check)", () => {
  test("init in an empty folder, then sync and check a sibling repo", async () => {
    const root = await mkdtemp(join(tmpdir(), "rulecast-qs-"));
    try {
      const rules = join(root, "ai-rules");
      const app = join(root, "my-app");
      await mkdir(rules);
      await mkdir(app);
      git(app, "init", "-q");
      const i = await run(rules, "init");
      assert.equal(i.code, 0, i.err + i.out);
      const s = await run(rules, "sync", "../my-app");
      assert.equal(s.code, 0, s.err + s.out);
      assert.ok((await listAll(app)).some((f) => f.startsWith(".claude/")));
      const c = await run(rules, "check", "../my-app");
      assert.equal(c.code, 0, c.err + c.out);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
