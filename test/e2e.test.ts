import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";
import { git, listAll, makeRepo, read, write } from "./helpers/engine.js";
import { makeTree } from "./helpers/tmp.js";

/** Runs the real CLI with the real default registry (no fake adapters). */
async function real(argv: string[], cwd: string) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env: {} });
  return { code, out, err };
}

const SOURCE = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-ai-rules", namespace: "acme-ai-rules", adapters: ["claude", "cursor"] }),
  "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: Naming\nglobs: src/**/*.ts\n---\nUse camelCase.\n",
  "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n",
  "seed/CLAUDE.md": "# acme-shop\n",
};

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

test("e2e: sync writes .claude and .cursor, git stays clean, second sync is a no-op", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo();
  try {
    const r = await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    const files = await listAll(repo.dir);
    assert.ok(files.includes(".claude/rules/acme-ai-rules/general.md"));
    assert.ok(files.includes(".claude/rules/acme-ai-rules/style/naming.md"));
    assert.ok(files.includes(".claude/skills/release-notes/SKILL.md"));
    assert.ok(files.includes(".claude/agents/acme-ai-rules/reviewer.md"));
    assert.ok(files.includes(".cursor/rules/acme-ai-rules--general.mdc"));
    assert.ok(files.includes(".cursor/rules/acme-ai-rules--style--naming.mdc"));
    assert.ok(files.includes("CLAUDE.md"));
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "", "git status must stay clean");
    assert.match(r.out + r.err, /release-notes/, "unsupported skill on cursor is reported");

    const before = { exclude: await read(repo.dir, ".git/info/exclude"), manifest: await read(repo.dir, ".git/rulecast/manifest.json") };
    const again = await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    assert.equal(again.code, 0, again.out + again.err);
    assert.equal(await read(repo.dir, ".git/info/exclude"), before.exclude);
    assert.equal(await read(repo.dir, ".git/rulecast/manifest.json"), before.manifest);
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "");
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("e2e: unsupported cursor skill warns (and --json carries the code)", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo();
  try {
    const r = await real(["sync", "--source", src.dir, "--json", repo.dir], process.cwd());
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /W-SKILL-UNSUPPORTED/);
    assert.equal(await exists(join(repo.dir, ".cursor", "skills")), false);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("e2e: a hand-written CLAUDE.md is never touched", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo({ "README.md": "x\n", "CLAUDE.md": "# mine\r\nhand written\r\n" });
  try {
    const r = await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(await readFile(join(repo.dir, "CLAUDE.md"), "utf8"), "# mine\r\nhand written\r\n");
    assert.doesNotMatch(await read(repo.dir, ".git/info/exclude"), /^CLAUDE\.md$/m);
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "");
    await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    assert.equal(await readFile(join(repo.dir, "CLAUDE.md"), "utf8"), "# mine\r\nhand written\r\n");
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("e2e: removing a rule from the source prunes its cast files only", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo();
  try {
    await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    await write(repo.dir, ".claude/rules/own.md", "mine\n");
    await rm(join(src.dir, "rules", "general.md"));
    const r = await real(["sync", "--source", src.dir, repo.dir], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(await exists(join(repo.dir, ".claude/rules/acme-ai-rules/general.md")), false);
    assert.equal(await exists(join(repo.dir, ".cursor/rules/acme-ai-rules--general.mdc")), false);
    assert.equal(await read(repo.dir, ".claude/rules/own.md"), "mine\n");
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("e2e: --adapters claude leaves .cursor out", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo();
  try {
    const r = await real(["sync", "--source", src.dir, "--adapters", "claude", repo.dir], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(await exists(join(repo.dir, ".cursor")), false);
    assert.equal(await exists(join(repo.dir, ".claude")), true);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("init: empty dir scaffolds a source that syncs cleanly", async () => {
  const work = await makeTree({});
  const repo = await makeRepo();
  try {
    const r = await real(["init"], work.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const files = await listAll(work.dir);
    assert.ok(files.includes("rulecast.config.json"));
    assert.ok(files.includes("rulecast-source/rulecast.source.json"));
    assert.ok(files.includes("rulecast-source/rules/general.md"));
    assert.ok(files.includes("rulecast-source/skills/release-notes/SKILL.md"));
    const s = await real(["sync", "--source", join(work.dir, "rulecast-source"), repo.dir], process.cwd());
    assert.equal(s.code, 0, s.out + s.err);
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "");
  } finally {
    await work.cleanup();
    await repo.cleanup();
  }
});

test("init: non-empty dir never overwrites existing files", async () => {
  const work = await makeTree({ "rulecast-source/rules/general.md": "MINE\n", "rulecast.config.json": '{"schema":1,"keep":true}\n', "other.txt": "x\n" });
  try {
    const r = await real(["init"], work.dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(await read(work.dir, "rulecast-source/rules/general.md"), "MINE\n");
    assert.equal(await read(work.dir, "rulecast.config.json"), '{"schema":1,"keep":true}\n');
    assert.match(r.out + r.err, /skipped/);
    assert.ok(await exists(join(work.dir, "rulecast-source", "rulecast.source.json")), "missing files are still created");
  } finally {
    await work.cleanup();
  }
});

test("init: custom dir, --config-only and --json", async () => {
  const a = await makeTree({});
  const b = await makeTree({});
  try {
    const r = await real(["init", "team-rules", "--json"], a.dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).ok, true);
    assert.ok((await listAll(a.dir)).includes("team-rules/rulecast.source.json"));
    assert.match(await read(a.dir, "rulecast.config.json"), /team-rules/);

    const c = await real(["init", "--config-only"], b.dir);
    assert.equal(c.code, 0, c.out + c.err);
    assert.deepEqual(await listAll(b.dir), ["rulecast.config.json"]);
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("init: --workspace lists sibling git repos as targets", async () => {
  const ws = await makeTree({ "team/api/.git/HEAD": "x\n", "team/web/.git/HEAD": "x\n", "team/notes/readme.md": "x\n", "team/current/readme.md": "x\n" });
  try {
    const r = await real(["init", "--workspace", "--config-only"], join(ws.dir, "team", "current"));
    assert.equal(r.code, 0, r.out + r.err);
    const cfg = JSON.parse(await read(join(ws.dir, "team", "current"), "rulecast.config.json"));
    const text = JSON.stringify(cfg.targets);
    assert.match(text, /api/);
    assert.match(text, /web/);
    assert.doesNotMatch(text, /notes/);
  } finally {
    await ws.cleanup();
  }
});
