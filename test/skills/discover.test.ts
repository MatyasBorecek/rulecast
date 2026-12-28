// S9 discovery tests: T-SKL-01, 02, 04, 05, 06, 07, 08 (design §17.14).
import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { discover } from "../../src/skills/discover.js";
import type { Inventory, SkillEntry } from "../../src/skills/model.js";
import { scanSkillsDirFull, SCAN_LIMITS } from "../../src/skills/scan.js";
import { toPosix } from "../../src/skills/paths.js";
import { makeClaudeHome, runSkillsCli, skillMd, tmpSkillsEnv, type TmpSkillsEnv } from "../helpers/skills.js";

const NOW = "2026-12-13T00:00:00.000Z";

async function setup(t: TestContext): Promise<TmpSkillsEnv> {
  const e = await tmpSkillsEnv({ RULECAST_NOW: NOW });
  t.after(() => e.cleanup());
  return e;
}

async function repo(e: TmpSkillsEnv, name: string, files: Record<string, string>): Promise<string> {
  const dir = join(e.root, "work", name);
  await mkdir(join(dir, ".git"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split("/"));
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

const inv = (e: TmpSkillsEnv, cwd: string, extra: { roots?: string[]; plugins?: string[] } = {}): Promise<Inventory> =>
  discover({ cwd: toPosix(cwd), roots: (extra.roots ?? []).map((r) => toPosix(r)), plugins: (extra.plugins ?? []).map((r) => toPosix(r)) }, e.skills);

const names = (i: Inventory, scope?: string): string[] => i.entries.filter((x) => scope === undefined || x.scope === scope).map((x) => x.name).sort();
const byName = (i: Inventory, name: string, scope?: string): SkillEntry => {
  const f = i.entries.find((x) => x.name === name && (scope === undefined || x.scope === scope));
  assert.ok(f, `entry ${name} missing; have ${names(i).join(", ")}`);
  return f;
};
const codes = (x: SkillEntry): string[] => x.diagnostics.map((d) => d.code);

async function trySymlink(target: string, path: string, t: TestContext): Promise<boolean> {
  try {
    await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    t.skip("cannot create links here");
    return false;
  }
}

test("T-SKL-01 each scope is discovered, plugins via installPath, synced and skills-dir, enabled flags, managed seam", async (t) => {
  const e = await setup(t);
  const r = await repo(e, "acme-web", { ".claude/skills/lint/SKILL.md": skillMd("lint", "Lints."), ".claude/commands/ship.md": "---\ndescription: Ships it\n---\nGo.\n" });
  const v1 = join(e.claudeHome, "plugins", "cache", "mk", "tools", "1.0.0");
  const v2 = join(e.claudeHome, "plugins", "cache", "mk", "tools", "2.0.0");
  const off = join(e.claudeHome, "plugins", "cache", "mk", "quiet", "1.0.0");
  const dflt = join(e.claudeHome, "plugins", "cache", "mk", "lazy", "1.0.0");
  const skillsDirRoot = join(e.root, "skillsdir");
  await makeClaudeHome(e, {
    "skills/deploy/SKILL.md": skillMd("deploy", "Deploys."),
    "commands/review.md": "---\ndescription: Reviews\n---\nReview.\n",
    "plugins/installed_plugins.json": JSON.stringify({
      version: 2,
      plugins: {
        "tools@mk": [{ scope: "user", installPath: v2, version: "2.0.0" }],
        "quiet@mk": [{ scope: "user", installPath: off }],
        "lazy@mk": [{ scope: "user", installPath: dflt }],
      },
    }),
    "plugins/synced/mirror/skills/echo/SKILL.md": skillMd("echo", "Echoes."),
    "settings.json": JSON.stringify({ enabledPlugins: { "quiet@mk": false } }),
  });
  for (const [dir, n, extra] of [[v1, "tools", {}], [v2, "tools", {}], [off, "quiet", {}], [dflt, "lazy", { defaultEnabled: false }]] as const) {
    await mkdir(join(dir, ".claude-plugin"), { recursive: true });
    await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: n, ...extra }));
    await mkdir(join(dir, "skills", `${n}-run`), { recursive: true });
    await writeFile(join(dir, "skills", `${n}-run`, "SKILL.md"), skillMd(`${n}-run`, `Runs ${n} ${dir === v1 ? "old" : "new"}.`));
  }
  await mkdir(join(skillsDirRoot, "extra", ".claude-plugin"), { recursive: true });
  await writeFile(join(skillsDirRoot, "extra", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "extra" }));
  await mkdir(join(skillsDirRoot, "extra", "skills", "x1"), { recursive: true });
  await writeFile(join(skillsDirRoot, "extra", "skills", "x1", "SKILL.md"), skillMd("x1", "Extra one."));
  await mkdir(join(e.root, "managed", ".claude", "skills", "policy"), { recursive: true });
  await writeFile(join(e.root, "managed", ".claude", "skills", "policy", "SKILL.md"), skillMd("policy", "Org policy."));

  const i = await inv(e, r, { plugins: [skillsDirRoot] });
  assert.deepEqual(names(i, "managed"), ["policy"]);
  assert.deepEqual(names(i, "personal"), ["deploy", "review"]);
  assert.equal(byName(i, "review").kind, "command");
  assert.deepEqual(names(i, "project"), ["lint", "ship"]);
  const plug = names(i, "plugin");
  assert.deepEqual(plug, ["extra:x1", "lazy:lazy-run", "mirror:echo", "quiet:quiet-run", "tools:tools-run"].sort());
  const tools = i.entries.filter((x) => x.name === "tools:tools-run");
  assert.equal(tools.length, 1, "only the active version is listed");
  assert.match(tools[0]!.description ?? "", /new/);
  assert.equal(byName(i, "quiet:quiet-run").enabled, false);
  assert.equal(byName(i, "lazy:lazy-run").enabled, false);
  assert.equal(byName(i, "tools:tools-run").enabled, true);
  assert.equal(byName(i, "mirror:echo").writable, false);
  assert.equal(byName(i, "policy").writable, false);
  assert.equal(byName(i, "policy").scope, "managed");
  assert.equal(byName(i, "deploy").writable, true);
  const root = toPosix(await realpath(r));
  assert.ok(i.repos.some((x) => x.root === root));
});

test("nested discovery skips only over-depth branches and reports the limiting budget", async (t) => {
  const e = await setup(t);
  const deep = "a/".repeat(SCAN_LIMITS.maxDepth);
  const r = await repo(e, "depth", {
    [`${deep}.claude/skills/edge/SKILL.md`]: skillMd("edge", "At limit."),
    [`${deep}extra/.claude/skills/beyond/SKILL.md`]: skillMd("beyond", "Too deep."),
    "z/.claude/skills/later/SKILL.md": skillMd("later", "Later sibling."),
  });
  const i = await inv(e, r);
  assert.deepEqual(names(i, "project").sort(), [`${deep.slice(0, -1)}:edge`, "z:later"]);
  const warnings = i.diagnostics.filter((d) => d.code === "W-SCAN-TRUNCATED");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!.message, /depth/);
  const saved = { ...SCAN_LIMITS };
  try {
    for (const [limit, reason] of [["maxEntries", "entries"], ["maxMs", "time"]] as const) {
      Object.assign(SCAN_LIMITS, saved, { [limit]: 0 });
      const limited = await inv(e, r);
      assert.deepEqual(names(limited, "project"), []);
      assert.ok(limited.diagnostics.some((d) => d.path === limited.repos[0]!.root && d.message.includes(reason)));
    }
  } finally {
    Object.assign(SCAN_LIMITS, saved);
  }
});

test("T-SKL-02 nested skills are namespaced and the walk goes from cwd to the toplevel", async (t) => {
  const e = await setup(t);
  const r = await repo(e, "acme-web", {
    ".claude/skills/root-skill/SKILL.md": skillMd("root-skill", "Root."),
    "apps/web/.claude/skills/deploy/SKILL.md": skillMd("deploy", "Deploy web."),
    "apps/web/src/.claude/skills/deep/SKILL.md": skillMd("deep", "Deep."),
    "apps/api/.claude/skills/deploy/SKILL.md": skillMd("deploy", "Deploy api."),
  });
  const i = await inv(e, join(r, "apps", "web", "src"));
  const n = names(i, "project");
  assert.ok(n.includes("root-skill"));
  assert.ok(n.includes("apps/web:deploy"), n.join(","));
  assert.ok(n.includes("apps/api:deploy"));
  assert.ok(n.includes("apps/web/src:deep"));
  assert.equal(byName(i, "apps/web:deploy").namespace, "apps/web");
  assert.equal(byName(i, "root-skill").repo, toPosix(await realpath(r)));
  assert.ok(!i.entries.some((x) => x.dir.includes("/.git/")));
});

test("T-SKL-04 managedBy from the stealth and the commit manifest, modified", async (t) => {
  const e = await setup(t);
  const fileHash = (await import("../../src/engine/hash.js")).hashBytes;
  const body = skillMd("stealthy", "From rulecast.");
  const bytes = new TextEncoder().encode(body);
  const r = await repo(e, "todo-api", {
    ".claude/skills/stealthy/SKILL.md": body,
    ".claude/skills/committed/SKILL.md": skillMd("committed", "Also managed."),
    ".claude/skills/own/SKILL.md": skillMd("own", "Hand written."),
  });
  const mk = (files: Record<string, unknown>, mode = "stealth") =>
    JSON.stringify({ schema: 1, generation: 1, tool: { name: "rulecast", version: "1.0.0" }, mode, source: { spec: "./rules", kind: "path", resolved: null, treeHash: "sha256:x" }, adapters: ["claude"], files, dirs: [] });
  await mkdir(join(r, ".git", "rulecast"), { recursive: true });
  await writeFile(
    join(r, ".git", "rulecast", "manifest.json"),
    mk({ ".claude/skills/stealthy/SKILL.md": { kind: "managed", hash: fileHash("SKILL.md", bytes), adapter: "claude", origin: "skills/stealthy/SKILL.md" } }),
  );
  await mkdir(join(r, ".rulecast"), { recursive: true });
  await writeFile(
    join(r, ".rulecast", "manifest.json"),
    mk({ ".claude/skills/committed/SKILL.md": { kind: "managed", hash: "sha256:" + "1".repeat(64), adapter: "claude", origin: "skills/committed/SKILL.md" } }, "commit"),
  );
  const i = await inv(e, r);
  const s = byName(i, "stealthy");
  assert.equal(s.managedBy?.tool, "rulecast");
  assert.equal(s.managedBy?.origin, "skills/stealthy");
  assert.equal(s.managedBy?.manifest, ".git/rulecast/manifest.json");
  assert.equal(s.managedBy?.modified, false);
  assert.equal(s.writable, false);
  const c = byName(i, "committed");
  assert.equal(c.managedBy?.manifest, ".rulecast/manifest.json");
  assert.equal(c.managedBy?.modified, true);
  assert.equal(byName(i, "own").managedBy, undefined);
  assert.equal(byName(i, "own").writable, true);
});

test("T-SKL-05 frontmatter problems are listed with W-SKILL-FRONTMATTER", async (t) => {
  const e = await setup(t);
  await makeClaudeHome(e, {
    "skills/late/SKILL.md": "# Title\n\n---\nname: late\ndescription: Too late.\n---\nBody\n",
    "skills/badyaml/SKILL.md": "---\nname: badyaml\ndescription: [unclosed\n---\nBody\n",
    "skills/unclosed/SKILL.md": "---\nname: unclosed\ndescription: never ends\n" + "x: y\n".repeat(20000),
    "skills/fine/SKILL.md": skillMd("fine", "Fine."),
  });
  const i = await inv(e, e.root);
  for (const n of ["late", "badyaml", "unclosed"]) assert.ok(codes(byName(i, n)).includes("W-SKILL-FRONTMATTER"), n);
  assert.ok(!codes(byName(i, "fine")).includes("W-SKILL-FRONTMATTER"));
});

test("T-SKL-05 invalid YAML with a description is reported as unreadable for other tools, not as a missing description", async (t) => {
  const e = await setup(t);
  await makeClaudeHome(e, {
    "skills/colon/SKILL.md": "---\r\nname: colon\r\ndescription: Deploys the shop. Use for: staging, production\r\n---\r\nBody\r\n",
    "skills/quotes/SKILL.md": '---\nname: quotes\ndescription: "Say "deploy" to start"\n---\nBody\n',
    "skills/nodesc/SKILL.md": "---\nname: nodesc\nnote: Use for: nothing\n---\ndescription: this line is body text\n",
    "skills/quoted/SKILL.md": "---\nname: quoted\ndescription: 'Deploys the shop. Use for: staging'\n---\nBody\n",
  });
  const i = await inv(e, e.root);
  for (const n of ["colon", "quotes"]) {
    const entry = byName(i, n);
    assert.deepEqual(codes(entry), ["W-SKILL-FRONTMATTER"], n);
    const d = entry.diagnostics[0]!;
    assert.match(d.message, /not valid YAML/);
    assert.match(d.message, /strict YAML parsers and other tools cannot/);
    assert.doesNotMatch(d.message, /cannot decide/);
    assert.match(d.hint ?? "", /quotes/);
    assert.equal(d.line, 3);
  }
  assert.deepEqual(codes(byName(i, "nodesc")).sort(), ["W-SKILL-FRONTMATTER", "W-SKILL-NO-DESCRIPTION"]);
  assert.deepEqual(codes(byName(i, "quoted")), []);
});

test("T-SKL-06 case clash, reserved names, name characters", async (t) => {
  const e = await setup(t);
  await makeClaudeHome(e, {
    "skills/Deploy/SKILL.md": skillMd("Deploy", "Upper."),
    "skills/deploy/SKILL.md": skillMd("deploy", "Lower."),
    "skills/.trash/gone/SKILL.md": skillMd("gone", "Trashed."),
    "skills/synced/inside/SKILL.md": skillMd("inside", "Synced."),
    "skills/anthropic-skills/SKILL.md": skillMd("anthropic-skills", "Reserved."),
    "skills/badchars/SKILL.md": skillMd("bad<name>", "Angle brackets."),
  });
  const i = await inv(e, e.root);
  // On case-insensitive file systems the two folders cannot both exist; accept either outcome.
  const clash = i.entries.filter((x) => codes(x).includes("W-SKILL-CASE-CLASH"));
  if (names(i, "personal").includes("Deploy") && names(i, "personal").includes("deploy")) assert.equal(clash.length, 2);
  assert.ok(!i.entries.some((x) => x.dir.includes("/.trash/")));
  const inside = byName(i, "inside");
  assert.equal(inside.writable, false);
  assert.ok(codes(byName(i, "anthropic-skills")).includes("W-SKILL-RESERVED-NAME"));
  assert.ok(codes(byName(i, "bad<name>")).includes("W-SKILL-NAME-CHARS"));
});

test("T-SKL-07 walk limits, link loops, escaping links, symlinked skill folder, unreadable", async (t) => {
  const e = await setup(t);
  const root = join(e.root, "scan");
  const make = async (rel: string, name = rel.split("/").pop() ?? "x") => {
    await mkdir(join(root, ...rel.split("/")), { recursive: true });
    await writeFile(join(root, ...rel.split("/"), "SKILL.md"), skillMd(name, "D."));
  };
  for (const n of ["a", "b", "c", "d"]) await make(n);
  const saved = { ...SCAN_LIMITS };
  try {
    SCAN_LIMITS.maxEntries = 3;
    const r1 = await scanSkillsDirFull(toPosix(root), "personal", {});
    assert.ok(r1.diagnostics.some((d) => d.code === "W-SCAN-TRUNCATED"), "entries");
    Object.assign(SCAN_LIMITS, saved);
    SCAN_LIMITS.maxMs = 0;
    const r2 = await scanSkillsDirFull(toPosix(root), "personal", {});
    assert.ok(r2.diagnostics.some((d) => d.code === "W-SCAN-TRUNCATED"), "time");
    Object.assign(SCAN_LIMITS, saved);
    SCAN_LIMITS.maxDepth = 0;
    await mkdir(join(root, "group", "inner"), { recursive: true });
    await writeFile(join(root, "group", "inner", "SKILL.md"), skillMd("inner", "D."));
    const r3 = await scanSkillsDirFull(toPosix(root), "personal", {});
    assert.ok(r3.diagnostics.some((d) => d.code === "W-SCAN-TRUNCATED"), "depth");
  } finally {
    Object.assign(SCAN_LIMITS, saved);
  }
  const clean = await scanSkillsDirFull(toPosix(root), "personal", {});
  assert.ok(!clean.diagnostics.some((d) => d.code === "W-SCAN-TRUNCATED"));
});

test("T-SKL-07 a symlinked skill folder is followed once with linkedTo, loops and escapes are not followed", async (t) => {
  const e = await setup(t);
  const outside = join(e.root, "outside", "shared-skill");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "SKILL.md"), skillMd("shared-skill", "Shared."));
  const root = join(e.claudeHome, "skills");
  await mkdir(root, { recursive: true });
  if (!(await trySymlink(outside, join(root, "shared-skill"), t))) return;
  await mkdir(join(root, "real"), { recursive: true });
  await writeFile(join(root, "real", "SKILL.md"), skillMd("real", "Real."));
  // a loop: a link inside a skill pointing back at the root
  await trySymlink(root, join(root, "real", "loop"), t);
  // a nested link below the root that leaves it (not a skill folder level)
  await mkdir(join(root, "group"), { recursive: true });
  await trySymlink(join(e.root, "outside"), join(root, "group", "escape"), t);
  const i = await inv(e, e.root);
  const shared = byName(i, "shared-skill");
  assert.ok(shared.linkedTo, "linkedTo set");
  assert.equal(i.entries.filter((x) => x.name === "shared-skill").length, 1);
  const real = byName(i, "real");
  assert.equal(real.hasLinks, true);
  assert.ok(!i.entries.some((x) => x.dir.includes("/loop/")));
  assert.ok(!i.entries.some((x) => x.dir.includes("/escape/")));
});

test("T-SKL-07 an unreadable entry gives I-SKILL-UNREADABLE", async (t) => {
  const e = await setup(t);
  await makeClaudeHome(e, { "skills/ok/SKILL.md": skillMd("ok", "Fine.") });
  // A dangling link cannot be resolved.
  await mkdir(join(e.root, "gone"), { recursive: true });
  const target = join(e.root, "gone", "x");
  await mkdir(target);
  if (!(await trySymlink(target, join(e.claudeHome, "skills", "dangling"), t))) return;
  await (await import("node:fs/promises")).rm(target, { recursive: true });
  const i = await inv(e, e.root);
  assert.ok(names(i, "personal").includes("ok"));
  const all = [...i.diagnostics, ...i.entries.flatMap((x) => x.diagnostics)];
  assert.ok(all.some((d) => d.code === "I-SKILL-UNREADABLE"), JSON.stringify(all.map((d) => d.code)));
});

test("T-SKL-08 SKILL.md limits, encoding warnings, hash CRLF-insensitive and rawHash not", async (t) => {
  const e = await setup(t);
  const bad = Buffer.concat([Buffer.from("---\nname: latin\ndescription: caf"), Buffer.from([0xe9]), Buffer.from("\n---\nBody\n")]);
  const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("---\nname: wide\n---\nx\n", "utf16le")]);
  const big = skillMd("big", "Large.", "x".repeat(300 * 1024));
  await makeClaudeHome(e, {
    "skills/latin/SKILL.md": bad,
    "skills/wide/SKILL.md": bom,
    "skills/big/SKILL.md": big,
    "skills/lf/SKILL.md": "---\nname: lf\ndescription: Same.\n---\nline\n",
    "skills/crlf/SKILL.md": "---\r\nname: crlf\r\ndescription: Same.\r\n---\r\nline\r\n",
  });
  const i = await inv(e, e.root);
  assert.ok(codes(byName(i, "latin")).includes("W-SKILL-ENCODING"));
  assert.ok(codes(byName(i, "wide")).includes("W-SKILL-ENCODING"));
  const b = byName(i, "big");
  assert.ok(b.files.length > 0 && b.bytes >= 300 * 1024);
  assert.equal(b.description, "Large.", "the 256 KiB limit still allows metadata from the head");
  const lf = byName(i, "lf");
  const crlf = byName(i, "crlf");
  assert.notEqual(lf.name, crlf.name);
  // names differ in the frontmatter, so compare hashes over equal content written both ways
  const e2 = await setup(t);
  await makeClaudeHome(e2, {
    "skills/x/SKILL.md": "---\nname: x\ndescription: Same.\n---\nline\n",
  });
  await makeClaudeHome(e2, { "../../x2/skills/x/SKILL.md": "" });
  const a = byName(await inv(e2, e2.root), "x");
  await writeFile(join(e2.claudeHome, "skills", "x", "SKILL.md"), "---\r\nname: x\r\ndescription: Same.\r\n---\r\nline\r\n");
  const c2 = byName(await inv(e2, e2.root), "x");
  assert.equal(a.hash, c2.hash);
  assert.notEqual(a.rawHash, c2.rawHash);
});

test("I-SKILL-HASH-SKIPPED: a tree over the hash limit is listed without hashes", async (t) => {
  const e = await setup(t);
  const root = join(e.root, "scan-big");
  await mkdir(join(root, "bulky"), { recursive: true });
  await writeFile(join(root, "bulky", "SKILL.md"), skillMd("bulky", "D."));
  await writeFile(join(root, "bulky", "data.bin"), Buffer.alloc(4096, 1));
  const saved = { ...SCAN_LIMITS };
  try {
    SCAN_LIMITS.maxHashBytes = 1024;
    const r = await scanSkillsDirFull(toPosix(root), "personal", {});
    const entry = r.entries.find((x) => x.name === "bulky");
    assert.ok(entry, "entry still listed");
    assert.equal(entry.hash, null);
    assert.equal(entry.rawHash, null);
    assert.ok(entry.diagnostics.some((d) => d.code === "I-SKILL-HASH-SKIPPED"), "diagnostic emitted");
  } finally {
    Object.assign(SCAN_LIMITS, saved);
  }
  const clean = await scanSkillsDirFull(toPosix(root), "personal", {});
  assert.ok(!clean.entries.some((x) => x.diagnostics.some((d) => d.code === "I-SKILL-HASH-SKIPPED")));
  assert.notEqual(clean.entries[0]?.hash, null);
});

test("a cwd reached through a link belongs to its repo", async (t) => {
  const e = await setup(t);
  const r = await repo(e, "acme-web", { ".claude/skills/ship/SKILL.md": skillMd("ship", "Ships."), "src/a.txt": "a" });
  await makeClaudeHome(e, { "skills/ship/SKILL.md": skillMd("ship", "Ships from home.") });
  const link = join(e.root, "link");
  // A junction needs no privilege on Windows.
  await symlink(r, link, "junction");
  const direct = await runSkillsCli(["skills", "show", "ship", "--json"], { cwd: join(r, "src"), env: e.env });
  const linked = await runSkillsCli(["skills", "show", "ship", "--json"], { cwd: join(link, "src"), env: e.env });
  assert.equal(linked.code, 0, linked.stderr);
  assert.deepEqual(linked.json, direct.json);
  assert.equal((linked.json as { data: { shadowed: unknown[] } }).data.shadowed.length, 1, "both copies are seen");
  assert.deepEqual(names(await inv(e, join(link, "src")), "project"), ["ship"]);
});
