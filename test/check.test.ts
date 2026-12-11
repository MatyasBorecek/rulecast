import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import type { AdapterRegistry } from "../src/adapter.js";
import { agentsmdAdapter, claudeAdapter } from "../src/adapters/index.js";
import { main } from "../src/cli/main.js";
import { checkRepo, classifyPlan } from "../src/engine/check.js";
import type { PlanEntry } from "../src/engine/plan.js";
import { sourceTreeHash, syncRepo } from "../src/engine/sync.js";
import { loadSource } from "../src/source/load.js";
import { redactText } from "../src/source/spec.js";
import { DEFAULT_SOURCE, FLAGS, git, makeRepo, makeSource, read, registry, write } from "./helpers/engine.js";
import { makeTree } from "./helpers/tmp.js";

const G = ".fake/rules/rulecast/general.md";
const N = ".fake/rules/rulecast/style/naming.md";

async function run(argv: string[], cwd: string, env: Record<string, string> = {}, reg: AdapterRegistry = registry) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env, registry: reg });
  return { code, out, err, doc: () => JSON.parse(out) };
}

/** A synced repo plus its source; `check()` runs `rulecast check --json` on it. */
async function synced(files: Record<string, string> = DEFAULT_SOURCE) {
  const src = await makeSource(files);
  const repo = await makeRepo();
  const s = await run(["sync", "--source", src.dir, repo.dir], repo.dir);
  assert.equal(s.code, 0, s.out + s.err);
  const check = async (...extra: string[]) => run(["check", "--source", src.dir, "--json", ...extra, repo.dir], repo.dir);
  return { src, repo, check, cleanup: async () => { await src.cleanup(); await repo.cleanup(); } };
}

/** Every file below `root`, `.git` included, with its bytes: the "check never writes" witness. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r);
      else out.set(r, (await readFile(join(root, r))).toString("base64"));
    }
  };
  await walk("");
  return out;
}

const kinds = (doc: { repos: { issues: { kind: string; path: string }[] }[] }, i = 0) => doc.repos[i]!.issues.map((x) => `${x.kind} ${x.path}`);

// ---- pure classification -----------------------------------------------------------------------------------------

test("C1 classifyPlan maps every plan action to its drift kind", () => {
  const e = (action: PlanEntry["action"], path: string) => ({ action, path, adapter: "claude" }) as PlanEntry;
  const entries = [
    e("unchanged", "a"), e("create", "b"), e("update", "c"), e("prune", "d"), e("skip-prune-modified", "e"),
    e("skip-modified", "f"), e("skip-modified", "g"), e("skip-collision", "h"), e("skip-exists", "i"),
    e("skip-shadow", "j"), e("skip-block", "k"), e("forget", "l"),
  ];
  const rec = { f: {} } as never;
  const present = classifyPlan(entries, "present", rec, new Map());
  assert.deepEqual(present.issues, [
    { kind: "missing", path: "b", adapter: "claude" },
    { kind: "stale", path: "c", adapter: "claude" },
    { kind: "orphaned", path: "d", adapter: "claude" },
    { kind: "orphaned", path: "e", adapter: "claude", locallyModified: true },
    { kind: "modified", path: "f", adapter: "claude" },
    { kind: "collision", path: "g", adapter: "claude" },
    { kind: "collision", path: "h", adapter: "claude" },
  ]);
  assert.deepEqual(present.files.filter((f) => f.status !== "drift").map((f) => `${f.status} ${f.path}`), ["skipped g", "skipped h", "ok a", "skipped i", "skipped j", "skipped k"].sort((x, y) => present.files.findIndex((f) => f.path === x.split(" ")[1]) - present.files.findIndex((f) => f.path === y.split(" ")[1])));
  assert.deepEqual(present.files.find((f) => f.path === "h"), { path: "h", adapter: "claude", status: "skipped", kind: "collision" });
  assert.ok(!present.files.some((f) => f.path === "l"), "forget is not listed");

  const disk = new Map([["h", "identical" as const]]);
  const absent = classifyPlan([e("skip-collision", "h"), e("skip-collision", "x"), e("skip-modified", "g")], "absent", {}, new Map([...disk, ["x", "absent" as const]]));
  assert.deepEqual(absent.issues.map((i) => `${i.kind} ${i.path}`), ["missing x", "diverged g"]);
  assert.equal(absent.files.find((f) => f.path === "h")?.status, "ok");
});

// ---- the six kinds through the CLI ---------------------------------------------------------------------------------

test("C2 clean repo exits 0 with the frozen JSON shape", async () => {
  const t = await synced();
  try {
    const r = await t.check();
    assert.equal(r.code, 0, r.out + r.err);
    const doc = r.doc();
    assert.deepEqual(Object.keys(doc), ["schema", "ok", "source", "repos", "summary", "diagnostics"]);
    assert.deepEqual(doc, {
      schema: 1,
      ok: true,
      source: { spec: t.src.dir, resolved: null },
      repos: [{
        path: ".",
        status: "clean",
        manifest: "present",
        issues: [],
        files: [
          { path: ".fake/rules/rulecast/general.md", adapter: "claude", status: "ok" },
          { path: ".fake/rules/rulecast/style/naming.md", adapter: "claude", status: "ok" },
          { path: "CLAUDE.md", adapter: "claude", status: "ok" },
        ].sort((a, b) => (a.path < b.path ? -1 : 1)),
        diagnostics: [],
        error: null,
      }],
      summary: { repos: 1, clean: 1, drift: 0, error: 0 },
      diagnostics: [],
    });
    assert.deepEqual(Object.keys(r.doc().repos[0]), ["path", "status", "manifest", "issues", "files", "diagnostics", "error"]);
  } finally {
    await t.cleanup();
  }
});

test("C3 missing: a deleted managed file → exit 1", async () => {
  const t = await synced();
  try {
    await rm(join(t.repo.dir, G));
    const r = await t.check();
    assert.equal(r.code, 1);
    const doc = r.doc();
    assert.equal(doc.ok, false);
    assert.deepEqual(kinds(doc), [`missing ${G}`]);
    assert.deepEqual(doc.summary, { repos: 1, clean: 0, drift: 1, error: 0 });
  } finally {
    await t.cleanup();
  }
});

test("C4 modified: a user-edited managed file → exit 1; the human table names it", async () => {
  const t = await synced();
  try {
    await write(t.repo.dir, G, "Hand edit.\n");
    const r = await t.check();
    assert.equal(r.code, 1);
    assert.deepEqual(kinds(r.doc()), [`modified ${G}`]);
    assert.equal(r.doc().repos[0].diagnostics.length, 0, "W-MODIFIED-SKIPPED is not repeated as a diagnostic");
    const h = await run(["check", "--source", t.src.dir, t.repo.dir], t.repo.dir);
    assert.equal(h.code, 1);
    assert.match(h.out + h.err, /modified\s+\.fake\/rules\/rulecast\/general\.md/);
    assert.match(h.out + h.err, /repo\s+missing\s+modified\s+stale\s+orphaned\s+collision\s+diverged\s+status/);
  } finally {
    await t.cleanup();
  }
});

test("C5 stale: the source changed since the last sync → exit 1", async () => {
  const t = await synced();
  try {
    await write(t.src.dir, "rules/general.md", "---\nalwaysApply: true\n---\nChanged.\n");
    const r = await t.check();
    assert.equal(r.code, 1);
    assert.deepEqual(kinds(r.doc()), [`stale ${G}`]);
  } finally {
    await t.cleanup();
  }
});

test("C6 orphaned: a rule removed from the source; locallyModified when the copy was edited", async () => {
  const t = await synced();
  try {
    await rm(join(t.src.dir, "rules", "style", "naming.md"));
    let r = await t.check();
    assert.equal(r.code, 1);
    assert.deepEqual(r.doc().repos[0].issues, [{ kind: "orphaned", path: N, adapter: "claude" }]);
    await write(t.repo.dir, N, "Edited.\n");
    r = await t.check();
    assert.equal(r.code, 1);
    assert.deepEqual(r.doc().repos[0].issues, [{ kind: "orphaned", path: N, adapter: "claude", locallyModified: true }]);
  } finally {
    await t.cleanup();
  }
});

test("C7 collision: a hand-made file at a new planned path → exit 0, 1 with --strict", async () => {
  const t = await synced();
  try {
    await write(t.src.dir, "rules/extra.md", "Extra.\n");
    await write(t.repo.dir, ".fake/rules/rulecast/extra.md", "Mine.\n");
    let r = await t.check();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(kinds(r.doc()), ["collision .fake/rules/rulecast/extra.md"]);
    assert.equal(r.doc().repos[0].status, "clean");
    assert.equal(r.doc().ok, true);
    r = await t.check("--strict");
    assert.equal(r.code, 1);
    assert.equal(r.doc().ok, false);
  } finally {
    await t.cleanup();
  }
});

test("C8 diverged: no manifest, one file differs, the others identical → exit 1", async () => {
  const t = await synced();
  try {
    await rm(join(t.repo.dir, ".git", "rulecast", "manifest.json"));
    await write(t.repo.dir, G, "Different.\n");
    const r = await t.check();
    assert.equal(r.code, 1);
    const doc = r.doc();
    assert.equal(doc.repos[0].manifest, "absent");
    assert.deepEqual(kinds(doc), [`diverged ${G}`]);
    assert.ok(doc.repos[0].diagnostics.some((d: { code: string }) => d.code === "I-CHECK-NO-MANIFEST"));
  } finally {
    await t.cleanup();
  }
});

test("C9 never synced: manifest absent, everything missing → exit 1", async () => {
  const src = await makeSource();
  const repo = await makeRepo();
  try {
    const r = await run(["check", "--source", src.dir, "--json", repo.dir], repo.dir);
    assert.equal(r.code, 1);
    const doc = r.doc();
    assert.equal(doc.repos[0].manifest, "absent");
    assert.deepEqual(kinds(doc), [`missing ${G}`, `missing ${N}`, "missing CLAUDE.md"].sort((a, b) => (a.split(" ")[1]! < b.split(" ")[1]! ? -1 : 1)));
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

test("C10 an edited seed is not drift", async () => {
  const t = await synced();
  try {
    await write(t.repo.dir, "CLAUDE.md", "# my own notes\n");
    const r = await t.check();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.doc().repos[0].issues, []);
  } finally {
    await t.cleanup();
  }
});

test("C11 a CRLF checkout of the managed files is clean", async () => {
  const t = await synced();
  try {
    for (const p of [G, N]) await write(t.repo.dir, p, (await read(t.repo.dir, p)).replace(/\n/g, "\r\n"));
    const r = await t.check();
    assert.equal(r.code, 0, r.out);
  } finally {
    await t.cleanup();
  }
});

test("C12 check never writes: the whole tree, .git included, is byte-identical before and after", async () => {
  const t = await synced();
  try {
    await rm(join(t.repo.dir, G));
    await write(t.repo.dir, N, "Edited.\n");
    await write(t.src.dir, "rules/extra.md", "Extra.\n");
    const before = await snapshot(t.repo.dir);
    const r = await t.check();
    assert.equal(r.code, 1);
    await run(["check", "--source", t.src.dir, t.repo.dir], t.repo.dir);
    const after = await snapshot(t.repo.dir);
    assert.deepEqual([...after.keys()], [...before.keys()]);
    for (const [k, v] of before) assert.equal(after.get(k), v, k);
  } finally {
    await t.cleanup();
  }
});

test("C13 multi-repo: one clean, one drifting, one broken → exit 2, all reported in order", async () => {
  const t = await synced();
  const drifting = await makeRepo();
  try {
    const missing = join(t.repo.dir, "no-such-repo");
    const r = await run(["check", "--source", t.src.dir, "--json", t.repo.dir, drifting.dir, missing], t.repo.dir);
    assert.equal(r.code, 2, r.out + r.err);
    const doc = r.doc();
    assert.equal(doc.ok, false);
    assert.deepEqual(doc.repos.map((x: { status: string }) => x.status), ["clean", "drift", "error"]);
    assert.match(doc.repos[2].error.code, /^E-/);
    assert.deepEqual(doc.summary, { repos: 3, clean: 1, drift: 1, error: 1 });
  } finally {
    await t.cleanup();
    await drifting.cleanup();
  }
});

test("C14 a tracked managed file in stealth mode surfaces W-TRACKED-MANAGED; --strict turns it into exit 1", async () => {
  const t = await synced();
  try {
    git(t.repo.dir, "add", "-f", G);
    git(t.repo.dir, "commit", "-qm", "track");
    let r = await t.check();
    assert.equal(r.code, 0, r.out);
    assert.ok(r.doc().repos[0].diagnostics.some((d: { code: string }) => d.code === "W-TRACKED-MANAGED"));
    r = await t.check("--strict");
    assert.equal(r.code, 1);
  } finally {
    await t.cleanup();
  }
});

test("C15 a disabled repo (local.json) and a plain folder are reported, not inspected", async () => {
  const t = await synced();
  const plain = await makeRepo({ "README.md": "x\n" }, false);
  try {
    await write(t.repo.dir, ".git/rulecast/local.json", JSON.stringify({ disabled: true }));
    await rm(join(t.repo.dir, G));
    const r = await run(["check", "--source", t.src.dir, "--json", t.repo.dir, plain.dir], t.repo.dir);
    const doc = r.doc();
    assert.equal(doc.repos[0].status, "clean");
    assert.equal(doc.repos[0].reason, "disabled");
    if (doc.repos[1].status !== "error") assert.equal(doc.repos[1].reason, "not-a-repo");
  } finally {
    await t.cleanup();
    await plain.cleanup();
  }
});

// ---- block entries -----------------------------------------------------------------------------------------------

test("C16 block mode: an edit inside the region is modified; user text outside the block is not drift", async () => {
  const blockRegistry: AdapterRegistry = new Map([["claude", claudeAdapter], ["agentsmd", agentsmdAdapter]]);
  const src = await makeSource({
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["agentsmd"] }),
    "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  });
  const repo = await makeRepo({ "AGENTS.md": "# acme-shop\n\nHand-written notes.\n" });
  try {
    const model = await loadSource(src.dir);
    const base = {
      target: repo.dir,
      model,
      registry: blockRegistry,
      adapters: ["agentsmd"],
      source: { spec: "./src", kind: "path" as const, resolved: null, treeHash: sourceTreeHash(model) },
      allowNonGit: false,
      mode: "commit" as const,
      adapterOptions: { agentsmd: { mode: "block" } },
    };
    const s = await syncRepo({ ...base, dryRun: false, flags: FLAGS, lock: { waitMs: 300 } });
    assert.equal(s.status, "ok");
    assert.equal((await checkRepo(base)).status, "clean");

    const synced = await read(repo.dir, "AGENTS.md");
    await write(repo.dir, "AGENTS.md", synced.replace("Hand-written notes.", "Rewritten by the team.") + "\nFooter.\n");
    const outside = await checkRepo(base);
    assert.equal(outside.status, "clean", JSON.stringify(outside.issues));

    await write(repo.dir, "AGENTS.md", synced.replace("Be kind to todo-api users.", "Tweaked inside."));
    const inside = await checkRepo(base);
    assert.equal(inside.status, "drift");
    assert.deepEqual(inside.issues.map((i) => i.kind), ["modified"]);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});

// ---- source resolution ---------------------------------------------------------------------------------------------

test("C17 --require-pinned: a path source and a tag pass; a branch is E-SOURCE-FLOATING (exit 2)", async () => {
  const work = await makeTree(DEFAULT_SOURCE);
  const bare = await makeTree({});
  const cache = await makeTree({});
  const repo = await makeRepo();
  try {
    git(work.dir, "init", "-q");
    git(work.dir, "config", "user.email", "t@example.com");
    git(work.dir, "config", "user.name", "T");
    git(work.dir, "add", "-A");
    git(work.dir, "commit", "-qm", "v1");
    git(work.dir, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
    git(work.dir, "branch", "-M", "main");
    execFileSync("git", ["clone", "-q", "--bare", work.dir, bare.dir]);
    const env = { RULECAST_CACHE: cache.dir };
    const url = pathToFileURL(bare.dir).href;
    const path = await run(["check", "--source", work.dir, "--require-pinned", "--json", repo.dir], repo.dir, env);
    assert.equal(path.code, 1, path.out + path.err); // pinned; never synced → missing
    const tag = await run(["check", "--source", `git+${url}#v1.0.0`, "--require-pinned", "--json", repo.dir], repo.dir, env);
    assert.equal(tag.code, 1, tag.out + tag.err);
    const branch = await run(["check", "--source", `git+${url}#main`, "--require-pinned", "--json", repo.dir], repo.dir, env);
    assert.equal(branch.code, 2, branch.out + branch.err);
    assert.equal(branch.doc().ok, false);
    assert.equal(branch.doc().error.code, "E-SOURCE-FLOATING");
    const loose = await run(["check", "--source", `git+${url}#main`, "--json", repo.dir], repo.dir, env);
    assert.equal(loose.code, 1, loose.out + loose.err);
  } finally {
    for (const x of [work, bare, cache, repo]) await x.cleanup();
  }
});

test("C18 an unresolvable source is exit 2 with one JSON error document", async () => {
  const repo = await makeRepo();
  try {
    const r = await run(["check", "--source", join(repo.dir, "nope"), "--json", repo.dir], repo.dir);
    assert.equal(r.code, 2);
    const doc = r.doc();
    assert.equal(doc.ok, false);
    assert.match(doc.error.code, /^E-/);
  } finally {
    await repo.cleanup();
  }
});

test("C19 workspace discovery skips the source repo (I-SKIP-SOURCE) instead of failing", async () => {
  const ws = await makeTree({});
  try {
    for (const [name, files] of [["rules-src", DEFAULT_SOURCE], ["todo-api", { "README.md": "# todo-api\n" }]] as const) {
      for (const [p, text] of Object.entries(files)) await write(join(ws.dir, name), p, text);
      git(join(ws.dir, name), "init", "-q");
    }
    await write(ws.dir, "rulecast.config.json", JSON.stringify({ schema: 1, source: "./rules-src", workspace: { root: "." } }));
    const r = await run(["check", "--json", "--verbose"], ws.dir);
    assert.equal(r.code, 1, r.out + r.err); // todo-api was never synced
    const doc = r.doc();
    assert.deepEqual(doc.repos.map((x: { path: string }) => x.path), ["todo-api"]);
    assert.ok(doc.diagnostics.some((d: { code: string }) => d.code === "I-SKIP-SOURCE"), JSON.stringify(doc.diagnostics));
  } finally {
    await ws.cleanup();
  }
});

test("C20 redactText strips userinfo and query strings from URLs in error text", () => {
  const t = redactText("fatal: could not read from https://bob:s3cret@git.example.com/acme/todo-api.git?token=abc and ssh://deploy@host/x");
  assert.ok(!t.includes("s3cret") && !t.includes("bob") && !t.includes("token=abc") && !t.includes("deploy@"), t);
  assert.match(t, /https:\/\/git\.example\.com\/acme\/todo-api\.git/);
  assert.equal(redactText("at https://bob:p@ss@git.example.com/x"), "at https://git.example.com/x");
});

test("C21 sync and check report the same relative repo path", async () => {
  const t = await synced();
  try {
    const s = await run(["sync", "--source", t.src.dir, "--json", t.repo.dir], t.repo.dir);
    const c = await t.check();
    assert.equal(s.doc().repos[0].path, c.doc().repos[0].path);
    assert.equal(c.doc().repos[0].path, ".");
    assert.ok((await stat(join(t.repo.dir, ".git", "rulecast", "manifest.json"))).isFile());
  } finally {
    await t.cleanup();
  }
});
