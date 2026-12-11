import assert from "node:assert/strict";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { Adapter, AdapterRegistry, PlannedFile } from "../src/adapter.js";
import { parseManifest, serializeManifest } from "../src/engine/manifest.js";
import { fakeAdapter, makeRepo, makeSource, read, sync } from "./helpers/engine.js";

const has = (p: string) => stat(p).then(() => true, () => false);

test("crashed run: directories created before the crash are pruned once their files go", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    const model = await src.load();
    const crashed = await sync(repo.dir, model, {
      afterWrite: (n) => {
        if (n === 2) throw new Error("boom");
      },
    });
    assert.equal(crashed.status, "error");
    assert.ok(await has(join(repo.dir, ".fake/rules/rulecast/style/naming.md")));

    await rm(join(src.dir, "rules/style/naming.md"));
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.status, "ok", JSON.stringify(r.error));
    assert.equal(await has(join(repo.dir, ".fake/rules/rulecast/style")), false, "directory rulecast created must not linger");
    assert.equal(await has(join(repo.dir, ".fake/rules/rulecast/general.md")), true);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("dry-run validates the exclude markers like a real run", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    await mkdir(join(repo.dir, ".git/info"), { recursive: true });
    await writeFile(join(repo.dir, ".git/info/exclude"), "# >>> rulecast managed block (do not edit; run `rulecast sync`) >>>\n/x\n");
    const r = await sync(repo.dir, await src.load(), { dryRun: true });
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-EXCLUDE-MARKERS");
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

function planning(id: string, files: Omit<PlannedFile, "excludeFromGit" | "origin">[]): Adapter {
  return { id, capabilities: {}, plan: () => ({ files: files.map((f) => ({ ...f, origin: "x", excludeFromGit: true })), diagnostics: [] }) };
}
const two = (a: Adapter, b: Adapter): AdapterRegistry => new Map([["claude", a], ["cursor", b]]);

test("two adapters planning the same path with identical bytes collapse to one file", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    const doc: Omit<PlannedFile, "excludeFromGit" | "origin"> = { path: ".rulecast/docs/a.md", content: "# a\n", ownership: "managed" };
    const r = await sync(repo.dir, await src.load(), { registry: two(planning("claude", [doc]), planning("cursor", [doc])), adapters: ["claude", "cursor"] });
    assert.equal(r.status, "ok", JSON.stringify(r.error));
    assert.equal(r.entries.filter((e) => e.path === ".rulecast/docs/a.md").length, 1);
    assert.equal(await read(repo.dir, ".rulecast/docs/a.md"), "# a\n");
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("two adapters planning the same path with different bytes fail with E-PLAN-DUPLICATE, nothing written", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    const mk = (content: string) => planning("x", [{ path: ".shared/a.md", content, ownership: "managed" }]);
    const r = await sync(repo.dir, await src.load(), { registry: two(mk("one\n"), mk("two\n")), adapters: ["claude", "cursor"] });
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-PLAN-DUPLICATE");
    assert.equal(await has(join(repo.dir, ".shared")), false);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("manifest: the seed tombstone `deleted` flag survives parse/serialize and stays schema 1", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    const model = await src.load();
    await sync(repo.dir, model, { registry: new Map([["claude", fakeAdapter]]) });
    await rm(join(repo.dir, "CLAUDE.md"));
    await sync(repo.dir, model);
    const text = await read(repo.dir, ".git/rulecast/manifest.json");
    const m = parseManifest(text, "test");
    assert.equal(m.files["CLAUDE.md"]?.deleted, true);
    assert.equal(m.schema, 1);
    assert.equal(parseManifest(serializeManifest(m), "test").files["CLAUDE.md"]?.deleted, true);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});
