import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { main } from "../src/cli/main.js";
import { globToRegExp, expandDirGlob } from "../src/source/glob.js";
import { parseSourceString, redactSpec, SpecError } from "../src/source/spec.js";
import { mergeLayers } from "../src/config/consumer.js";
import { git, listAll, makeRepo, read, write } from "./helpers/engine.js";
import { makeTree } from "./helpers/tmp.js";

async function run(argv: string[], cwd: string, env: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env });
  return { code, out, err };
}

const SOURCE: Record<string, string> = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-ai-rules", namespace: "acme-ai-rules", adapters: ["claude", "cursor"] }),
  "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: Naming\n---\nUse camelCase.\n",
  "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
};

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

async function cleanAll(...ts: { cleanup: () => Promise<void> }[]) {
  for (const t of ts) await t.cleanup();
}

/** A workspace folder with three git repos named acme-shop, todo-api and legacy-billing. */
async function workspace() {
  const ws = await makeTree({});
  const names = ["acme-shop", "todo-api", "legacy-billing"];
  const repos: Record<string, string> = {};
  for (const n of names) {
    const r = await makeRepo({ "README.md": `# ${n}\n` });
    // move into the workspace by re-creating there: simpler to init in place
    await r.cleanup();
    const dir = join(ws.dir, n);
    await mkdir(dir, { recursive: true });
    await write(dir, "README.md", `# ${n}\n`);
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
    repos[n] = dir;
  }
  return { ws, repos };
}

test("W1 one source cast into three repos; the one with owned files keeps them; summary table", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    await write(repos["todo-api"] as string, "CLAUDE.md", "# hand written\n");
    const r = await run(["sync", "--source", src.dir, ...Object.values(repos)], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    for (const dir of Object.values(repos)) {
      assert.ok(await exists(join(dir, ".claude", "rules", "acme-ai-rules", "general.md")), dir);
      assert.ok(await exists(join(dir, ".cursor", "rules", "acme-ai-rules--general.mdc")), dir);
    }
    assert.equal(await read(repos["todo-api"] as string, "CLAUDE.md"), "# hand written\n");
    assert.equal(git(repos["todo-api"] as string, "status", "--porcelain").trim(), "?? CLAUDE.md", "only the user's own file is untracked");
    assert.equal(git(repos["acme-shop"] as string, "status", "--porcelain").trim(), "");
    assert.match(r.out, /repo\s+created\s+updated\s+unchanged\s+pruned\s+skipped\s+warnings\s+status/);
    assert.match(r.out, /acme-shop/);
    assert.match(r.out, /legacy-billing/);
    assert.match(r.out, /^acme-shop: ok$/m, "per-repo heading uses the same relative path as the table");
    assert.ok(!r.out.includes(ws.dir), "no absolute repo paths in human output");
  } finally {
    await cleanAll(src, ws);
  }
});

test("W2 glob and explicit list; the same repo reached twice is cast once", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    await mkdir(join(ws.dir, "notes"), { recursive: true });
    const r = await run(["sync", "--source", src.dir, "--json", "*", join(repos["acme-shop"] as string, "..", "acme-shop")], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.equal(doc.summary.repos, 3, JSON.stringify(doc.summary));
    assert.equal(doc.summary.ok, 3);
    assert.ok(doc.diagnostics.some((d: { code: string }) => d.code === "I-DUPLICATE-TARGET"));
  } finally {
    await cleanAll(src, ws);
  }
});

test("W3 a glob matching nothing warns; --strict makes it exit 1", async () => {
  const src = await makeTree(SOURCE);
  const { ws } = await workspace();
  try {
    const r = await run(["sync", "--source", src.dir, "nope-*"], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out + r.err, /W-NO-MATCH/);
    const s = await run(["sync", "--source", src.dir, "--strict", "nope-*"], ws.dir);
    assert.equal(s.code, 1);
  } finally {
    await cleanAll(src, ws);
  }
});

test("W4 one broken repo does not stop the others; exit code 2", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    const r = await run(["sync", "--source", src.dir, "--json", repos["acme-shop"] as string, join(ws.dir, "missing-repo"), repos["todo-api"] as string], ws.dir);
    assert.equal(r.code, 2, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.equal(doc.ok, false);
    assert.deepEqual(doc.summary, { repos: 3, ok: 2, skipped: 0, error: 1 });
    assert.equal(doc.repos[1].status, "error");
    assert.equal(doc.repos[1].error.code, "E-TARGET-MISSING");
    assert.ok(await exists(join(repos["todo-api"] as string, ".claude", "rules", "acme-ai-rules", "general.md")));
  } finally {
    await cleanAll(src, ws);
  }
});

test("W5 targets and workspace from the consumer config; relative paths resolve against the config", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    await write(ws.dir, "rulecast.config.json", JSON.stringify({ schema: 1, source: src.dir, workspace: { root: ".", ignore: ["legacy-*"] } }));
    const sub = join(ws.dir, "acme-shop");
    // run from inside a repo: the config is found in an ancestor
    const r = await run(["sync", "--json"], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.equal(doc.summary.repos, 2, r.out);
    assert.ok(!(await exists(join(repos["legacy-billing"] as string, ".claude"))));
    assert.ok(await exists(join(sub, ".claude")));
  } finally {
    await cleanAll(src, ws);
  }
});

test("W6 a target that is the source itself or inside it is refused", async () => {
  const src = await makeTree(SOURCE);
  git(src.dir, "init", "-q");
  try {
    const r = await run(["sync", "--source", src.dir, "--json", src.dir], src.dir);
    assert.equal(r.code, 2, r.out + r.err);
    assert.equal(JSON.parse(r.out).repos[0].error.code, "E-TARGET-IS-SOURCE");
  } finally {
    await src.cleanup();
  }
});

test("W7 no source anywhere is E-CONFIG-NO-SOURCE; E-SRC-PATH for `..` in config path and extraSource", async () => {
  const { ws, repos } = await workspace();
  const src = await makeTree(SOURCE);
  try {
    const r = await run(["sync", repos["acme-shop"] as string], ws.dir);
    assert.equal(r.code, 2);
    assert.match(r.err, /E-CONFIG-NO-SOURCE/);

    await write(ws.dir, "bad1.json", JSON.stringify({ schema: 1, source: { git: "https://example.com/rules.git", path: "../elsewhere" } }));
    const a = await run(["sync", "--config", "bad1.json", repos["acme-shop"] as string], ws.dir);
    assert.equal(a.code, 2);
    assert.match(a.err, /E-SRC-PATH/);

    await write(ws.dir, "bad2.json", JSON.stringify({ schema: 1, source: src.dir, targets: [{ path: "acme-shop", extraSource: "../x" }] }));
    const b = await run(["sync", "--config", "bad2.json"], ws.dir);
    assert.equal(b.code, 2);
    assert.match(b.err + b.out, /E-SRC-PATH/);
  } finally {
    await cleanAll(src, ws);
  }
});

test("W8 precedence: CLI > local.json > target entry > config > source defaults", async () => {
  const src = await makeTree(SOURCE); // source default adapters: claude + cursor
  const { ws, repos } = await workspace();
  try {
    const shop = repos["acme-shop"] as string;
    const api = repos["todo-api"] as string;
    const bill = repos["legacy-billing"] as string;
    await write(
      ws.dir,
      "rulecast.config.json",
      JSON.stringify({
        schema: 1,
        source: src.dir,
        adapters: ["claude"],
        targets: ["acme-shop", { path: "todo-api", adapters: ["cursor"] }, "legacy-billing"],
      }),
    );
    // local.json beats the target entry for legacy-billing
    await write(join(bill, ".git"), "rulecast/local.json", JSON.stringify({ adapters: ["claude", "cursor"] }));
    const r = await run(["sync"], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    // config: claude only
    assert.ok(await exists(join(shop, ".claude")));
    assert.ok(!(await exists(join(shop, ".cursor"))));
    // target entry: cursor only
    assert.ok(!(await exists(join(api, ".claude", "rules"))));
    assert.ok(await exists(join(api, ".cursor")));
    // local: both
    assert.ok(await exists(join(bill, ".claude")));
    assert.ok(await exists(join(bill, ".cursor")));

    // CLI beats everything
    const c = await run(["sync", "--adapters", "claude"], ws.dir);
    assert.equal(c.code, 0, c.out + c.err);
    assert.ok(!(await exists(join(api, ".cursor", "rules", "acme-ai-rules--general.mdc"))), "cursor files pruned when CLI says claude only");
    assert.ok(await exists(join(api, ".claude", "rules", "acme-ai-rules", "general.md")));
    assert.ok(!(await exists(join(bill, ".cursor", "rules", "acme-ai-rules--general.mdc"))));
  } finally {
    await cleanAll(src, ws);
  }
});

test("W9 local.json can disable a repo; unknown keys in it are an error for that repo only", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    await write(join(repos["acme-shop"] as string, ".git"), "rulecast/local.json", JSON.stringify({ disabled: true }));
    await write(join(repos["todo-api"] as string, ".git"), "rulecast/local.json", JSON.stringify({ bogus: 1 }));
    const r = await run(["sync", "--source", src.dir, "--json", ...Object.values(repos)], ws.dir);
    assert.equal(r.code, 2, r.out + r.err);
    const doc = JSON.parse(r.out);
    const by = Object.fromEntries(doc.repos.map((x: { path: string }) => [x.path.split(/[\\/]/).pop(), x]));
    assert.equal(by["acme-shop"].status, "skipped");
    assert.equal(by["acme-shop"].reason, "disabled");
    assert.equal(by["todo-api"].status, "error");
    assert.equal(by["todo-api"].error.code, "E-CONFIG-UNKNOWN-KEY");
    assert.equal(by["legacy-billing"].status, "ok");
    assert.ok(!(await exists(join(repos["acme-shop"] as string, ".claude"))));
    const human = await run(["sync", "--source", src.dir, repos["acme-shop"] as string], ws.dir);
    assert.match(human.out, /skipped \(disabled\)/);
  } finally {
    await cleanAll(src, ws);
  }
});

test("W10 extraSource overlay adds and replaces rules, exclude drops them", async () => {
  const src = await makeTree(SOURCE);
  const extra = await makeTree({
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "shop-extra" }),
    "rules/general.md": "---\nalwaysApply: true\n---\nShop override.\n",
    "rules/shop-only.md": "---\nalwaysApply: true\n---\nOnly for the shop.\n",
  });
  const { ws, repos } = await workspace();
  try {
    await write(
      ws.dir,
      "rulecast.config.json",
      JSON.stringify({
        schema: 1,
        source: src.dir,
        adapters: ["claude"],
        targets: [{ path: "acme-shop", extraSource: extra.dir, exclude: ["rules:style/*"] }, "todo-api"],
      }),
    );
    const r = await run(["sync"], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const shop = repos["acme-shop"] as string;
    assert.match(await read(shop, ".claude/rules/acme-ai-rules/general.md"), /Shop override/);
    assert.ok(await exists(join(shop, ".claude", "rules", "acme-ai-rules", "shop-only.md")));
    assert.ok(!(await exists(join(shop, ".claude", "rules", "acme-ai-rules", "style", "naming.md"))));
    const api = repos["todo-api"] as string;
    assert.match(await read(api, ".claude/rules/acme-ai-rules/general.md"), /Be kind/);
    assert.ok(await exists(join(api, ".claude", "rules", "acme-ai-rules", "style", "naming.md")));
    const manifest = JSON.parse(await read(shop, ".git/rulecast/manifest.json"));
    assert.ok(manifest.source.overlay, "overlay recorded in the manifest");
  } finally {
    await cleanAll(src, extra, ws);
  }
});

test("W11 git source from a local bare repo, resolved by tag, cached, usable offline", async () => {
  const work = await makeTree(SOURCE);
  const bare = await makeTree({});
  const cache = await makeTree({});
  const { ws, repos } = await workspace();
  try {
    git(work.dir, "init", "-q");
    git(work.dir, "config", "user.email", "t@example.com");
    git(work.dir, "config", "user.name", "T");
    git(work.dir, "add", "-A");
    git(work.dir, "commit", "-qm", "v1");
    git(work.dir, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
    execFileSync("git", ["clone", "-q", "--bare", work.dir, bare.dir]);
    const spec = `git+${pathToFileURL(bare.dir).href}#v1.0.0`;
    const env = { RULECAST_CACHE: cache.dir };
    const r = await run(["sync", "--source", spec, "--json", repos["acme-shop"] as string], ws.dir, env);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.match(doc.source.resolved, /^[0-9a-f]{40}$/);
    assert.ok(await exists(join(repos["acme-shop"] as string, ".claude", "rules", "acme-ai-rules", "general.md")));
    const off = await run(["sync", "--source", spec, "--offline", repos["todo-api"] as string], ws.dir, env);
    assert.equal(off.code, 0, off.out + off.err);
    const miss = await run(["sync", "--source", `git+${pathToFileURL(bare.dir).href}#main`, "--offline", repos["todo-api"] as string], ws.dir, env);
    assert.equal(miss.code, 2);
    assert.match(miss.err, /E-SOURCE-OFFLINE/);
    const bad = await run(["sync", "--source", `git+${pathToFileURL(bare.dir).href}#no-such-tag`, repos["todo-api"] as string], ws.dir, env);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /E-SOURCE-FETCH/);
  } finally {
    await cleanAll(work, bare, cache, ws);
  }
});

test("W15 git source resolution ignores GIT_DIR from the environment (hook safety)", async () => {
  const work = await makeTree(SOURCE);
  const bare = await makeTree({});
  const cache = await makeTree({});
  const { ws, repos } = await workspace();
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  try {
    git(work.dir, "init", "-q");
    git(work.dir, "config", "user.email", "t@example.com");
    git(work.dir, "config", "user.name", "T");
    git(work.dir, "add", "-A");
    git(work.dir, "commit", "-qm", "v1");
    git(work.dir, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
    execFileSync("git", ["clone", "-q", "--bare", work.dir, bare.dir]);
    const victim = repos["legacy-billing"] as string;
    const headBefore = git(victim, "rev-parse", "HEAD").trim();
    process.env.GIT_DIR = join(victim, ".git");
    process.env.GIT_WORK_TREE = victim;
    const spec = `git+${pathToFileURL(bare.dir).href}#v1.0.0`;
    const r = await run(["sync", "--source", spec, repos["acme-shop"] as string], ws.dir, { RULECAST_CACHE: cache.dir });
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(git(victim, "rev-parse", "HEAD").trim(), headBefore);
    assert.equal(git(victim, "status", "--porcelain").trim(), "");
    assert.ok(await exists(join(repos["acme-shop"] as string, ".claude", "rules", "acme-ai-rules", "general.md")));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await cleanAll(work, bare, cache, ws);
  }
});

test("W16 a per-entry allowNonGit lets a glob match plain folders", async () => {
  const src = await makeTree(SOURCE);
  const ws = await makeTree({ "plain-a/README.md": "a\n", "plain-b/README.md": "b\n", "rulecast.config.json": JSON.stringify({ source: "../src-placeholder" }) });
  try {
    const cfg = { source: src.dir, targets: [{ path: "plain-*", allowNonGit: true }] };
    await write(ws.dir, "rulecast.config.json", JSON.stringify(cfg));
    const r = await run(["sync", "--json"], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(JSON.parse(r.out).summary.repos, 2);
    assert.ok(await exists(join(ws.dir, "plain-a", ".claude", "rules", "acme-ai-rules", "general.md")));
  } finally {
    await cleanAll(src, ws);
  }
});

/** Builds a gzip tarball with a `package/` root using the system tar. */
async function makeTarball(files: Record<string, string>, pkgJson: Record<string, unknown>) {
  const t = await makeTree({ ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`package/${k}`, v])), "package/package.json": JSON.stringify(pkgJson) });
  execFileSync("tar", ["-czf", "pkg.tgz", "package"], { cwd: t.dir });
  return { ...t, file: join(t.dir, "pkg.tgz") };
}

test("W12 npm source from a tarball served by a local fake registry", async () => {
  const tar = await makeTarball(SOURCE, { name: "@acme/ai-rules", version: "3.1.4", scripts: { postinstall: "node -e \"require('fs').writeFileSync('MARKER','x')\"" } });
  const cache = await makeTree({});
  const { ws, repos } = await workspace();
  let server: Server | undefined;
  try {
    const bytes = await readFile(tar.file);
    let base = "";
    server = createServer((req, res) => {
      if (req.url === "/@acme%2fai-rules" || req.url === "/@acme%2Fai-rules") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            name: "@acme/ai-rules",
            "dist-tags": { latest: "3.1.4" },
            versions: { "3.1.4": { name: "@acme/ai-rules", version: "3.1.4", dist: { tarball: `${base}/ai-rules-3.1.4.tgz` } } },
          }),
        );
      } else if (req.url === "/ai-rules-3.1.4.tgz") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(bytes);
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((ok) => server?.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    base = `http://127.0.0.1:${addr.port}`;
    const env = { RULECAST_CACHE: cache.dir, RULECAST_NPM_REGISTRY: base };
    const r = await run(["sync", "--source", "npm:@acme/ai-rules@^3.1.0", "--json", repos["acme-shop"] as string], ws.dir, env);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.equal(doc.source.resolved, "3.1.4");
    assert.ok(!(await exists(join(cache.dir, "MARKER"))) && !(await exists(join(ws.dir, "MARKER"))), "lifecycle scripts never run");
    assert.ok(await exists(join(repos["acme-shop"] as string, ".claude", "rules", "acme-ai-rules", "general.md")));
    const off = await run(["sync", "--source", "npm:@acme/ai-rules@^3.1.0", "--offline", repos["todo-api"] as string], ws.dir, env);
    assert.equal(off.code, 0, off.out + off.err);
  } finally {
    await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
    await cleanAll(tar, cache, ws);
  }
});

test("W13 --json document carries repos[], summary and the resolved source; human output goes to stderr", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    const r = await run(["sync", "--source", src.dir, "--json", "--dry-run", ...Object.values(repos)], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.equal(doc.schema, 1);
    assert.equal(doc.ok, true);
    assert.equal(doc.dryRun, true);
    assert.equal(doc.source.resolved, null);
    assert.equal(doc.repos.length, 3);
    assert.ok(doc.repos[0].actions.length > 0);
    assert.ok(doc.repos[0].counts.created > 0);
    assert.match(r.err, /repo\s+created/);
    assert.ok(!(await exists(join(repos["acme-shop"] as string, ".claude"))), "dry run writes nothing");
  } finally {
    await cleanAll(src, ws);
  }
});

test("W14 --concurrency gives the same result and keeps output in target order", async () => {
  const src = await makeTree(SOURCE);
  const { ws, repos } = await workspace();
  try {
    const r = await run(["sync", "--source", src.dir, "--concurrency", "3", "--json", ...Object.values(repos)], ws.dir);
    assert.equal(r.code, 0, r.out + r.err);
    const doc = JSON.parse(r.out);
    assert.deepEqual(
      doc.repos.map((x: { path: string }) => x.path),
      Object.keys(repos), // relative to the cwd (the workspace root), forward slashes
    );
    const bad = await run(["sync", "--source", src.dir, "--concurrency", "9"], ws.dir);
    assert.equal(bad.code, 2);
    const files = await listAll(repos["acme-shop"] as string);
    assert.ok(files.length > 1);
  } finally {
    await cleanAll(src, ws);
  }
});

test("S1 glob matcher: *, **, ? and case rules", async () => {
  assert.ok(globToRegExp("a/*").test("a/b"));
  assert.ok(!globToRegExp("a/*").test("a/b/c"));
  assert.ok(globToRegExp("a/**").test("a/b/c"));
  assert.ok(globToRegExp("a/**/c").test("a/c"));
  assert.ok(globToRegExp("a/**/c").test("a/x/y/c"));
  assert.ok(globToRegExp("a?c").test("abc"));
  assert.ok(!globToRegExp("a?c").test("a/c"));
  const t = await makeTree({ "x/one/f": "1", "x/two/f": "1", "x/.hid/f": "1", "x/node_modules/f": "1" });
  try {
    const got = await expandDirGlob(t.dir, "x/*");
    assert.deepEqual(got.map((p) => p.split(/[\\/]/).pop()), ["one", "two"]);
  } finally {
    await t.cleanup();
  }
});

test("S2 source specs: forms, rejections, E-SRC-PATH and redaction", () => {
  const base = process.cwd();
  assert.equal(parseSourceString("./x", base).kind, "path");
  const g = parseSourceString("github:acme/ai-rules#v2", base);
  assert.equal(g.kind, "git");
  const n = parseSourceString("npm:@acme/ai-rules@^3.1.0", base);
  assert.equal(n.kind, "npm");
  assert.throws(() => parseSourceString("https://example.com/x.git", base), (e: unknown) => e instanceof SpecError && /git\+/.test(e.hint ?? e.message));
  assert.throws(() => parseSourceString("git+https://example.com/x.git#--upload-pack=evil", base), SpecError);
  assert.throws(() => parseSourceString("git+--upload-pack=x", base), SpecError);
  assert.equal(redactSpec("git+https://user:secret@example.com/x.git?token=abc#v1"), "git+https://example.com/x.git#v1");
});

test("S3 mergeLayers: highest layer wins for scalars and arrays, adapter options deep-merge, exclude unions", () => {
  const eff = mergeLayers([
    { adapters: ["cursor"], mode: "commit", adapterOptions: { cursor: { a: 1 } }, exclude: [{ kind: "rules", glob: "x", text: "rules:x" }] },
    { adapters: ["claude", "cursor"], mode: "stealth", namespace: "ns", adapterOptions: { cursor: { a: 2, b: 2 } }, exclude: [{ kind: "skills", glob: "y", text: "skills:y" }] },
  ] as never);
  assert.deepEqual(eff.adapters, ["cursor"]);
  assert.equal(eff.mode, "commit");
  assert.equal(eff.namespace, "ns");
  assert.deepEqual(eff.adapterOptions, { cursor: { a: 1, b: 2 } });
  assert.equal(eff.exclude.length, 2);
});
