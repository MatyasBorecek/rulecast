import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cli, DEFAULT_SOURCE, FLAGS, git, listAll, makeRepo, makeSource, read, sync, write } from "./helpers/engine.js";

const has = (p: string) => stat(p).then(() => true, () => false);
const actions = (r: { entries: { action: string; path: string }[] }) => r.entries.map((e) => `${e.action} ${e.path}`);
const manifest = async (dir: string) => JSON.parse(await read(dir, ".git/rulecast/manifest.json")) as { files: Record<string, { pendingHash?: string; deleted?: boolean }> };
const G = ".fake/rules/rulecast/general.md";
const N = ".fake/rules/rulecast/style/naming.md";

/** Runs `body` with a fresh source folder and git repo, always cleaning up. */
async function withEnv(body: (e: { src: Awaited<ReturnType<typeof makeSource>>; repo: Awaited<ReturnType<typeof makeRepo>> }) => Promise<void>, repoFiles?: Record<string, string>): Promise<void> {
  const src = await makeSource();
  const repo = await makeRepo(repoFiles);
  try {
    await body({ src, repo });
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
}

test("H1 create: first sync writes managed files and seed, hides them from git", () =>
  withEnv(async ({ src, repo }) => {
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.status, "ok", JSON.stringify(r.error));
    assert.deepEqual(actions(r), [`create ${G}`, `create ${N}`, "create CLAUDE.md"]);
    assert.equal(await read(repo.dir, G), "Be kind to todo-api users.\n");
    assert.equal(git(repo.dir, "status", "--porcelain"), "");
    const m = await manifest(repo.dir);
    assert.equal(m.files[G]?.pendingHash, undefined);
    const ex = await read(repo.dir, ".git/info/exclude");
    assert.match(ex, /rulecast managed block/);
    assert.match(ex, /^\/CLAUDE\.md$/m);
  }));

test("H2 idempotent: second sync changes nothing, not even the manifest or exclude file", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await sync(repo.dir, model);
    const before = await read(repo.dir, ".git/rulecast/manifest.json");
    const exBefore = await read(repo.dir, ".git/info/exclude");
    const r = await sync(repo.dir, model);
    assert.equal(r.counts.created + r.counts.updated + r.counts.pruned + r.counts.skipped, 0);
    assert.equal(r.counts.unchanged, 3);
    assert.equal(await read(repo.dir, ".git/rulecast/manifest.json"), before);
    assert.equal(await read(repo.dir, ".git/info/exclude"), exBefore);
  }));

test("H3/H4 source change updates; removed rule is pruned together with the dir rulecast created", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(src.dir, "rules/general.md", "---\nalwaysApply: true\n---\nNew text.\n");
    await rm(join(src.dir, "rules/style"), { recursive: true });
    const r = await sync(repo.dir, await src.load());
    assert.deepEqual(actions(r).filter((a) => !a.startsWith("unchanged")), [`update ${G}`, `prune ${N}`]);
    assert.equal(await read(repo.dir, G), "New text.\n");
    assert.equal(await has(join(repo.dir, ".fake/rules/rulecast/style")), false);
    assert.equal(await has(join(repo.dir, ".fake/rules/rulecast")), true);
    assert.doesNotMatch(await read(repo.dir, ".git/info/exclude"), /naming/);
  }));

test("H5 hand-written CLAUDE.md stays byte-identical and is never tracked", () =>
  withEnv(async ({ src, repo }) => {
    const original = "# mine\r\nhand written\r\n";
    await write(repo.dir, "CLAUDE.md", original);
    const model = await src.load();
    const r = await sync(repo.dir, model);
    assert.ok(actions(r).includes("skip-exists CLAUDE.md"), actions(r).join("\n"));
    await sync(repo.dir, model);
    assert.equal(await readFile(join(repo.dir, "CLAUDE.md"), "utf8"), original);
    assert.equal((await manifest(repo.dir)).files["CLAUDE.md"], undefined);
  }));

test("H6 seed lifecycle: updates while untouched, adopted once edited, not recreated once deleted", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(src.dir, "seed/CLAUDE.md", "# acme-shop v2\n");
    const r = await sync(repo.dir, await src.load());
    assert.ok(actions(r).includes("update CLAUDE.md"));
    assert.equal(await read(repo.dir, "CLAUDE.md"), "# acme-shop v2\n");

    await rm(join(repo.dir, "CLAUDE.md"));
    const r3 = await sync(repo.dir, await src.load());
    assert.ok(!actions(r3).includes("create CLAUDE.md"), actions(r3).join("\n"));
    assert.equal(await has(join(repo.dir, "CLAUDE.md")), false, "not recreated in the run that notices the deletion");
    assert.equal((await manifest(repo.dir)).files["CLAUDE.md"]?.deleted, true, "a tombstone remembers the deletion");
    assert.doesNotMatch(await read(repo.dir, ".git/info/exclude"), /CLAUDE/);

    // The next runs must not recreate it either (design §5 seed table).
    for (let i = 0; i < 2; i++) {
      const again = await sync(repo.dir, await src.load());
      assert.ok(!actions(again).includes("create CLAUDE.md"), actions(again).join("\n"));
      assert.equal(await has(join(repo.dir, "CLAUDE.md")), false);
    }

    // Re-creating the file by hand makes it the user's: the tombstone is dropped and the file is never touched.
    await write(repo.dir, "CLAUDE.md", "# mine again\n");
    await sync(repo.dir, await src.load());
    assert.equal((await manifest(repo.dir)).files["CLAUDE.md"], undefined);
    assert.equal(await read(repo.dir, "CLAUDE.md"), "# mine again\n");
  }));

test("H6b seed adoption: a user-edited seed is never touched again and leaves the exclude block", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(repo.dir, "CLAUDE.md", "# my edits\n");
    await write(src.dir, "seed/CLAUDE.md", "# acme-shop v3\n");
    await sync(repo.dir, await src.load());
    assert.equal(await read(repo.dir, "CLAUDE.md"), "# my edits\n");
    assert.equal((await manifest(repo.dir)).files["CLAUDE.md"], undefined, "adopted: no longer tracked");
    assert.doesNotMatch(await read(repo.dir, ".git/info/exclude"), /CLAUDE/);
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.counts.created + r.counts.updated + r.counts.pruned, 0);
    assert.equal(await read(repo.dir, "CLAUDE.md"), "# my edits\n");
  }));

test("A1 collision: an unmanaged file at a managed path is left alone", () =>
  withEnv(async ({ src, repo }) => {
    await write(repo.dir, G, "mine\n");
    const r = await sync(repo.dir, await src.load());
    assert.ok(actions(r).includes(`skip-collision ${G}`));
    assert.ok(r.diagnostics.some((d) => d.code === "W-COLLISION"));
    assert.equal(await read(repo.dir, G), "mine\n");
  }));

test("A2 modified managed file is skipped; --overwrite-modified backs it up, then replaces it", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(repo.dir, G, "locally edited\n");
    await write(src.dir, "rules/general.md", "---\nalwaysApply: true\n---\nUpstream.\n");
    const model2 = await src.load();

    let r = await sync(repo.dir, model2);
    assert.ok(actions(r).includes(`skip-modified ${G}`));
    assert.ok(r.diagnostics.some((d) => d.code === "W-MODIFIED-SKIPPED"));
    assert.equal(await read(repo.dir, G), "locally edited\n");

    r = await sync(repo.dir, model2, { flags: { ...FLAGS, overwriteModified: true } });
    assert.ok(actions(r).includes(`update ${G}`));
    assert.ok(r.diagnostics.some((d) => d.code === "W-OVERWROTE-MODIFIED"));
    assert.equal(await read(repo.dir, G), "Upstream.\n");
    const backups = await listAll(join(repo.dir, ".git/rulecast/backup"), []);
    assert.equal(backups.length, 1);
    assert.ok((backups[0] as string).endsWith(`/${G}`), backups[0]);
    assert.equal(await readFile(join(repo.dir, ".git/rulecast/backup", backups[0] as string), "utf8"), "locally edited\n");
  }));

test("A3 pruning a modified file is refused and de-listed; --force deletes it after a backup", async () => {
  await withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(repo.dir, N, "mine now\n");
    await rm(join(src.dir, "rules/style"), { recursive: true });
    const r = await sync(repo.dir, await src.load());
    assert.ok(actions(r).includes(`skip-prune-modified ${N}`));
    assert.ok(r.diagnostics.some((d) => d.code === "W-PRUNE-MODIFIED"));
    assert.equal(await read(repo.dir, N), "mine now\n");
    assert.equal((await manifest(repo.dir)).files[N], undefined, "de-listed");
  });
  await withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(repo.dir, N, "mine now\n");
    await rm(join(src.dir, "rules/style"), { recursive: true });
    const r = await sync(repo.dir, await src.load(), { flags: { ...FLAGS, force: true } });
    assert.equal(await has(join(repo.dir, N)), false);
    assert.ok(r.diagnostics.some((d) => d.code === "W-OVERWROTE-MODIFIED"));
    assert.equal((await listAll(join(repo.dir, ".git/rulecast/backup"), [])).length, 1);
    assert.equal((await manifest(repo.dir)).files[N], undefined);
  });
});

test("--no-prune keeps orphans, lists them in the manifest and reports them", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await rm(join(src.dir, "rules/style"), { recursive: true });
    const r = await sync(repo.dir, await src.load(), { flags: { ...FLAGS, noPrune: true } });
    assert.equal(r.counts.pruned, 0);
    assert.ok(r.diagnostics.some((d) => d.code === "W-ORPHAN"));
    assert.equal(await has(join(repo.dir, N)), true);
    assert.ok((await manifest(repo.dir)).files[N]);
  }));

test("A4 a user file next to managed files is never touched, and keeps its directory alive", () =>
  withEnv(async ({ src, repo }) => {
    await sync(repo.dir, await src.load());
    await write(repo.dir, ".fake/rules/rulecast/style/mine.md", "user file\n");
    await rm(join(src.dir, "rules/style"), { recursive: true });
    await sync(repo.dir, await src.load());
    assert.equal(await read(repo.dir, ".fake/rules/rulecast/style/mine.md"), "user file\n");
    assert.equal(await has(join(repo.dir, N)), false);
  }));

test("exclude block rewrite keeps user lines (CRLF too) and disappears when nothing is managed", () =>
  withEnv(async ({ src, repo }) => {
    const exFile = join(repo.dir, ".git/info/exclude");
    await mkdir(join(repo.dir, ".git/info"), { recursive: true });
    await writeFile(exFile, "# user\r\n*.log\r\n/scratch/\r\n");
    await sync(repo.dir, await src.load());
    let ex = await readFile(exFile, "utf8");
    assert.ok(ex.startsWith("# user\r\n*.log\r\n/scratch/\r\n"), JSON.stringify(ex));
    assert.match(ex, /\/\.fake\/rules\/rulecast\/general\.md/);
    await rm(join(src.dir, "rules"), { recursive: true });
    await rm(join(src.dir, "seed"), { recursive: true });
    await sync(repo.dir, await src.load());
    ex = await readFile(exFile, "utf8");
    assert.equal(ex, "# user\r\n*.log\r\n/scratch/\r\n");
  }));

test("A7 unbalanced exclude markers: error, nothing written", () =>
  withEnv(async ({ src, repo }) => {
    await mkdir(join(repo.dir, ".git/info"), { recursive: true });
    await writeFile(join(repo.dir, ".git/info/exclude"), "# >>> rulecast managed block (do not edit; run `rulecast sync`) >>>\n/x\n");
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-EXCLUDE-MARKERS");
    assert.equal(await has(join(repo.dir, ".fake")), false);
  }));

test("H8 commit mode moves the manifest to .rulecast/, drops the exclude block; the mode sticks and can switch back", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await sync(repo.dir, model);
    assert.ok(await has(join(repo.dir, ".git/rulecast/manifest.json")));
    const r = await sync(repo.dir, model, { mode: "commit" });
    assert.equal(r.mode, "commit");
    assert.ok(await has(join(repo.dir, ".rulecast/manifest.json")));
    assert.equal(await has(join(repo.dir, ".git/rulecast/manifest.json")), false);
    assert.doesNotMatch(await read(repo.dir, ".git/info/exclude").catch(() => ""), /rulecast managed block/);
    const r2 = await sync(repo.dir, model);
    assert.equal(r2.mode, "commit");
    assert.equal(r2.counts.created + r2.counts.updated, 0);
    await sync(repo.dir, model, { mode: "stealth" });
    assert.ok(await has(join(repo.dir, ".git/rulecast/manifest.json")));
    assert.equal(await has(join(repo.dir, ".rulecast/manifest.json")), false);
    assert.match(await read(repo.dir, ".git/info/exclude"), /rulecast managed block/);
  }));

test("H9 non-git directory needs --allow-non-git, then keeps its manifest in .rulecast/", async () => {
  const src = await makeSource();
  const dir = await makeRepo({ "notes.txt": "x\n" }, false);
  try {
    const model = await src.load();
    let r = await sync(dir.dir, model);
    assert.equal(r.status, "skipped");
    assert.equal(await has(join(dir.dir, ".fake")), false);
    r = await sync(dir.dir, model, { allowNonGit: true });
    assert.equal(r.status, "ok", JSON.stringify(r.error));
    assert.ok(r.diagnostics.some((d) => d.code === "W-NOT-GIT"));
    assert.ok(await has(join(dir.dir, ".rulecast/manifest.json")));
    const r2 = await sync(dir.dir, model, { allowNonGit: true });
    assert.equal(r2.counts.unchanged, 3);
  } finally {
    await src.cleanup();
    await dir.cleanup();
  }
});

test("A17 lock contention fails with E-LOCK and writes nothing; a dead owner's lock is taken over", () =>
  withEnv(async ({ src, repo }) => {
    await mkdir(join(repo.dir, ".git/rulecast"), { recursive: true });
    await writeFile(join(repo.dir, ".git/rulecast/lock"), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-LOCK");
    assert.equal(await has(join(repo.dir, ".fake")), false);
    await writeFile(join(repo.dir, ".git/rulecast/lock"), JSON.stringify({ pid: 2 ** 22 + 12345, started: new Date().toISOString() }));
    const r2 = await sync(repo.dir, await src.load());
    assert.equal(r2.status, "ok", JSON.stringify(r2.error));
    assert.equal(await has(join(repo.dir, ".git/rulecast/lock")), false, "released");
  }));

test("A14 interrupted apply: the next sync converges from the write-ahead manifest", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    const r = await sync(repo.dir, model, {
      afterWrite: (n) => {
        if (n === 2) throw new Error("boom");
      },
    });
    assert.equal(r.status, "error");
    const m = await manifest(repo.dir);
    assert.ok(Object.values(m.files).some((e) => e.pendingHash), "write-ahead markers remain");
    const r2 = await sync(repo.dir, model);
    assert.equal(r2.status, "ok", JSON.stringify(r2.error));
    assert.equal(r2.counts.skipped, 0, actions(r2).join("\n"));
    assert.equal(await read(repo.dir, N), "Use camelCase.\n");
    assert.ok(Object.values((await manifest(repo.dir)).files).every((e) => !e.pendingHash));
    const r3 = await sync(repo.dir, model);
    assert.equal(r3.counts.created + r3.counts.updated, 0);
  }));

test("A9 CRLF in a managed file is not drift", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await sync(repo.dir, model);
    await write(repo.dir, G, "Be kind to todo-api users.\r\n");
    const r = await sync(repo.dir, model);
    assert.equal(r.counts.skipped + r.counts.updated, 0);
  }));

test("A18 two planned paths that differ only by case are rejected before anything is written", () =>
  withEnv(async ({ src, repo }) => {
    const clash = {
      id: "claude",
      capabilities: {},
      plan: () => ({
        files: [
          { path: ".fake/Rules/a.md", content: "x\n", ownership: "managed" as const, origin: "rules/a.md", excludeFromGit: true },
          { path: ".fake/rules/A.md", content: "y\n", ownership: "managed" as const, origin: "rules/b.md", excludeFromGit: true },
        ],
        diagnostics: [],
      }),
    };
    const r = await sync(repo.dir, await src.load(), { registry: new Map([["claude", clash]]) });
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-PLAN-CASE-COLLISION");
    assert.equal(await has(join(repo.dir, ".fake")), false);
  }));

test("A22 files lost to a clean are restored by the next sync", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await sync(repo.dir, model);
    await rm(join(repo.dir, ".fake"), { recursive: true });
    const r = await sync(repo.dir, model);
    assert.equal(r.counts.created, 2);
    assert.equal(await read(repo.dir, G), "Be kind to todo-api users.\n");
  }));

test("A13 a tracked managed path gets a warning", () =>
  withEnv(
    async ({ src, repo }) => {
      const r = await sync(repo.dir, await src.load(), { flags: { ...FLAGS, rebuildManifest: true } });
      assert.ok(r.diagnostics.some((d) => d.code === "W-TRACKED-MANAGED"), JSON.stringify(r.diagnostics));
    },
    { [G]: "Be kind to todo-api users.\n" },
  ));

test("A5 --rebuild-manifest adopts byte-identical files and leaves different ones alone", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await sync(repo.dir, model);
    await rm(join(repo.dir, ".git/rulecast/manifest.json"));
    await write(repo.dir, N, "different\n");
    const r = await sync(repo.dir, model, { flags: { ...FLAGS, rebuildManifest: true } });
    assert.ok(actions(r).includes(`unchanged ${G}`), actions(r).join("\n"));
    assert.ok(actions(r).includes(`skip-collision ${N}`));
    assert.equal(await read(repo.dir, N), "different\n");
  }));

test("A6 corrupt and newer manifests are reported, nothing is written", () =>
  withEnv(async ({ src, repo }) => {
    const model = await src.load();
    await mkdir(join(repo.dir, ".git/rulecast"), { recursive: true });
    await writeFile(join(repo.dir, ".git/rulecast/manifest.json"), "{not json");
    let r = await sync(repo.dir, model);
    assert.equal(r.error?.code, "E-MANIFEST-CORRUPT");
    await writeFile(join(repo.dir, ".git/rulecast/manifest.json"), JSON.stringify({ schema: 99 }));
    r = await sync(repo.dir, model);
    assert.equal(r.error?.code, "E-MANIFEST-NEWER");
    assert.equal(await has(join(repo.dir, ".fake")), false);
  }));

test("A8 hostile manifest paths cannot steer deletes outside the repo", () =>
  withEnv(
    async ({ src, repo }) => {
      await mkdir(join(repo.dir, ".git/rulecast"), { recursive: true });
      const m = {
        schema: 1,
        generation: 1,
        tool: { name: "rulecast", version: "0.0.0" },
        mode: "stealth",
        source: { spec: "x", kind: "path", resolved: null, treeHash: "sha256:0" },
        adapters: ["claude"],
        files: { "../keep.txt": { kind: "managed", hash: "sha256:0", adapter: "fake", origin: "x" } },
        dirs: [],
      };
      await writeFile(join(repo.dir, ".git/rulecast/manifest.json"), JSON.stringify(m));
      const r = await sync(repo.dir, await src.load());
      assert.equal(r.status, "error");
      assert.equal(await read(repo.dir, "keep.txt"), "keep\n");
    },
    { "keep.txt": "keep\n" },
  ));

test("A11 an existing hand-made skill folder is skipped as a whole", async () => {
  const files = {
    ...DEFAULT_SOURCE,
    "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
    "skills/release-notes/extra.md": "x\n",
  };
  const src = await makeSource(files);
  const repo = await makeRepo({ ".fake/skills/release-notes/SKILL.md": "mine\n" });
  try {
    const r = await sync(repo.dir, await src.load());
    assert.ok(actions(r).includes("skip-collision .fake/skills/release-notes/SKILL.md"), actions(r).join("\n"));
    assert.ok(actions(r).includes("skip-collision .fake/skills/release-notes/extra.md"), actions(r).join("\n"));
    assert.equal(await has(join(repo.dir, ".fake/skills/release-notes/extra.md")), false);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("A12 a link escaping the repo is refused", async (t) => {
  const src = await makeSource();
  const repo = await makeRepo();
  const outside = await makeRepo({}, false);
  try {
    try {
      await symlink(outside.dir, join(repo.dir, ".fake"), "junction");
    } catch {
      t.skip("cannot create links here");
      return;
    }
    const r = await sync(repo.dir, await src.load());
    assert.equal(r.status, "error");
    assert.equal(r.error?.code, "E-UNSAFE-PATH");
    assert.deepEqual(await listAll(outside.dir), []);
  } finally {
    await src.cleanup();
    await repo.cleanup();
    await outside.cleanup();
  }
});

test("A19 worktrees: the exclude block is the union of every worktree's manifest", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  const wtParent = await makeRepo({}, false);
  try {
    const wt = join(wtParent.dir, "wt");
    git(repo.dir, "worktree", "add", "-q", "-b", "feature", wt);
    await sync(repo.dir, await src.load());
    await rm(join(src.dir, "seed"), { recursive: true });
    const r = await sync(wt, await src.load());
    assert.equal(r.status, "ok", JSON.stringify(r.error));
    const ex = await read(repo.dir, ".git/info/exclude");
    assert.match(ex, /^\/CLAUDE\.md$/m, "main repo's seed line survives the worktree's rewrite");
    assert.match(ex, /^\/\.fake\/rules\/rulecast\/general\.md$/m);
    assert.equal(git(wt, "status", "--porcelain"), "");
    git(repo.dir, "worktree", "remove", "--force", wt);
  } finally {
    await src.cleanup();
    await repo.cleanup();
    await wtParent.cleanup();
  }
});

test("dry-run writes nothing and reports the plan", () =>
  withEnv(async ({ src, repo }) => {
    const before = await listAll(repo.dir);
    const r = await sync(repo.dir, await src.load(), { dryRun: true });
    assert.equal(r.counts.created, 3);
    assert.deepEqual(await listAll(repo.dir), before);
    assert.equal(await has(join(repo.dir, ".git/rulecast")), false);
  }));

test("cli: --dry-run prints plan lines; --json emits one document; failure isolation; exit codes", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  const plain = await makeRepo({}, false);
  try {
    let r = await cli(["sync", repo.dir, "--source", src.dir, "--dry-run"], repo.dir);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\+ create +\.fake\/rules\/rulecast\/general\.md/);
    assert.equal(await has(join(repo.dir, ".fake")), false);

    r = await cli(["sync", repo.dir, "--source", src.dir, "--dry-run", "--json"], repo.dir);
    const doc = JSON.parse(r.out);
    assert.equal(r.out.trim().split("\n").length, 1);
    assert.equal(doc.ok, true);
    assert.equal(doc.dryRun, true);
    assert.equal(doc.repos[0].counts.created, 3);
    assert.deepEqual(Object.keys(doc.repos[0].actions[0]), ["op", "path", "adapter"]);
    assert.match(r.err, /create/);

    r = await cli(["sync", plain.dir, repo.dir, "--source", src.dir, "--json"], repo.dir);
    assert.deepEqual(JSON.parse(r.out).summary, { repos: 2, ok: 1, skipped: 1, error: 0 });
    assert.equal(r.code, 0);
    assert.equal(await has(join(repo.dir, G)), true);

    r = await cli(["sync", join(repo.dir, "nope"), "--source", src.dir, "--json"], repo.dir);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.out).repos[0].status, "error");

    r = await cli(["sync", repo.dir, "--source", join(src.dir, "missing")], repo.dir);
    assert.equal(r.code, 2);
    assert.match(r.err, /E-SRC-MISSING-ROOT/);
    r = await cli(["sync", repo.dir], repo.dir);
    assert.match(r.err, /E-CONFIG-NO-SOURCE/);
    r = await cli(["sync", repo.dir, "--source", src.dir, "--adapters", "nope"], repo.dir);
    assert.match(r.err, /E-ADAPTER-UNKNOWN/);
  } finally {
    await src.cleanup();
    await repo.cleanup();
    await plain.cleanup();
  }
});

test("cli: --strict turns warnings into exit 1", () =>
  withEnv(
    async ({ src, repo }) => {
      const strict = await cli(["sync", repo.dir, "--source", src.dir, "--strict"], repo.dir);
      assert.equal(strict.code, 1, strict.err);
      const lax = await cli(["sync", repo.dir, "--source", src.dir], repo.dir);
      assert.equal(lax.code, 0, lax.err);
    },
    { [G]: "mine\n" },
  ));
