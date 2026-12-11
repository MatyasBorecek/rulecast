import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { expectGolden, expectGoldenJson, expectGoldenTree } from "./helpers/golden.js";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "rulecast-golden-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("golden file: match, mismatch and missing", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "a.txt"), "one\n");
    await expectGolden("a.txt", "one\n", dir);
    await expectGolden("a.txt", "one\r\n", dir); // line endings are normalised
    await assert.rejects(expectGolden("a.txt", "two\n", dir), /golden mismatch/);
    await assert.rejects(expectGolden("nope.txt", "x", dir), /golden file missing/);
  });
});

test("golden json uses stable pretty printing", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "v.json"), '{\n  "a": [\n    1\n  ]\n}\n');
    await expectGoldenJson("v.json", { a: [1] }, dir);
  });
});

test("golden tree: detects changed, extra and missing files", async () => {
  await withDir(async (dir) => {
    await mkdir(join(dir, "t", "sub"), { recursive: true });
    await writeFile(join(dir, "t", "x.md"), "x");
    await writeFile(join(dir, "t", "sub", "y.md"), "y");
    await expectGoldenTree("t", { "x.md": "x", "sub/y.md": "y" }, dir);
    await assert.rejects(expectGoldenTree("t", { "x.md": "changed", "sub/y.md": "y" }, dir), /golden mismatch/);
    await assert.rejects(expectGoldenTree("t", { "x.md": "x" }, dir), /file list differs/);
    await assert.rejects(expectGoldenTree("t", { "x.md": "x", "sub/y.md": "y", "z.md": "z" }, dir), /file list differs/);
  });
});

test("UPDATE_GOLDEN=1 rewrites files and removes stale tree files", async () => {
  await withDir(async (dir) => {
    await mkdir(join(dir, "t"), { recursive: true });
    await writeFile(join(dir, "t", "stale.md"), "old");
    await writeFile(join(dir, "f.txt"), "old");
    process.env["UPDATE_GOLDEN"] = "1";
    try {
      await expectGolden("f.txt", "new", dir);
      await expectGoldenTree("t", { "fresh.md": "f" }, dir);
    } finally {
      delete process.env["UPDATE_GOLDEN"];
    }
    assert.equal(await readFile(join(dir, "f.txt"), "utf8"), "new");
    await expectGoldenTree("t", { "fresh.md": "f" }, dir);
  });
});
