import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";
import { loadSource } from "../src/source/load.js";
import { git, listAll, makeRepo, read, write } from "./helpers/engine.js";
import { makeTree } from "./helpers/tmp.js";

/** Real CLI, real default registry. */
async function real(argv: string[], cwd: string) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env: {} });
  return { code, out, err };
}

const FOUR: Record<string, string> = {
  "README.md": "# legacy-billing\n",
  "CLAUDE.md": "# legacy-billing\n\nHand-written Claude notes.\n",
  "AGENTS.md": "# Agents\n\nHand-written agent notes.\n",
  ".github/copilot-instructions.md": "Repo-wide copilot text.\n",
  ".claude/rules/general.md": "Be kind to todo-api users.\n",
  ".claude/rules/ts/naming.md": "---\npaths:\n  - src/**/*.ts\n---\nUse camelCase.\n",
  ".claude/skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
  ".claude/skills/release-notes/templates/entry.md": "- entry\n",
  ".claude/agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n",
  ".cursor/rules/general.mdc": "---\ndescription: General\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  ".cursor/rules/api.mdc": "---\ndescription: Use when designing HTTP endpoints\nalwaysApply: false\n---\nPrefer nouns.\n",
  ".cursor/rules/only-here.mdc": "---\nglobs: lib/**\nalwaysApply: false\n---\nLibrary layout.\n",
  ".github/instructions/tests.instructions.md": "---\napplyTo: \"test/**/*.ts,spec/**/*.ts\"\n---\nWrite small tests.\n",
};

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of await listAll(root)) out[f] = await readFile(join(root, ...f.split("/")), "utf8");
  return out;
}

test("import: a repo with all four layouts becomes a loadable source; the repo is untouched", async () => {
  const repo = await makeRepo(FOUR);
  const dest = await makeTree({});
  try {
    const before = await snapshot(repo.dir);
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src")], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(await snapshot(repo.dir), before, "target repo must not change");
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "");

    const model = await loadSource(join(dest.dir, "src"));
    const byBody = new Map(model.rules.map((x) => [x.body.trim(), x]));
    // identical rule in .claude and .cursor is merged into one
    assert.equal(model.rules.filter((x) => x.body.includes("Be kind")).length, 1);
    assert.equal(byBody.get("Be kind to todo-api users.")?.meta.alwaysApply, true);
    assert.deepEqual(byBody.get("Use camelCase.")?.meta.globs, ["src/**/*.ts"]);
    assert.deepEqual(byBody.get("Library layout.")?.meta.globs, ["lib/**"]);
    assert.deepEqual(byBody.get("Write small tests.")?.meta.globs, ["test/**/*.ts", "spec/**/*.ts"]);
    const req = byBody.get("Prefer nouns.");
    assert.equal(req?.meta.alwaysApply, false);
    assert.equal(req?.meta.description, "Use when designing HTTP endpoints");
    assert.deepEqual(model.skills.map((s) => s.name), ["release-notes"]);
    assert.deepEqual(model.skills[0]?.files.map((f) => f.path).sort(), ["SKILL.md", "templates/entry.md"]);
    assert.deepEqual(model.agents.map((a) => a.name), ["reviewer"]);
    assert.equal(model.seeds["CLAUDE.md"], FOUR["CLAUDE.md"]);
    assert.equal(model.seeds["AGENTS.md"], FOUR["AGENTS.md"]);
    assert.equal(model.seeds[".github/copilot-instructions.md"], FOUR[".github/copilot-instructions.md"]);
    assert.ok(model.config.adapters?.includes("claude") && model.config.adapters.includes("cursor") && model.config.adapters.includes("copilot"));
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: dedupe merges identical rules and reports it; conflicting twins keep the stricter one", async () => {
  const repo = await makeRepo({
    ".claude/rules/a.md": "Same text.\n",
    ".cursor/rules/a.mdc": "---\nalwaysApply: true\n---\nSame text.\n",
    ".claude/rules/b.md": "---\npaths: [src/**]\n---\nTwin text.\n",
    ".cursor/rules/b.mdc": "---\nalwaysApply: true\n---\nTwin text.\n",
  });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src"), "--json"], process.cwd());
    assert.equal(r.code, 0, r.err);
    const doc = JSON.parse(r.out) as { diagnostics: Array<{ code: string }>; files: Array<{ path: string }> };
    const codes = doc.diagnostics.map((d) => d.code);
    assert.ok(codes.includes("I-IMPORT-DEDUPED"), codes.join());
    assert.ok(codes.includes("W-IMPORT-CONFLICT"), codes.join());
    const model = await loadSource(join(dest.dir, "src"));
    assert.equal(model.rules.length, 2);
    const twin = model.rules.find((x) => x.body.includes("Twin"));
    assert.deepEqual(twin?.meta.globs, ["src/**"], "scoped beats always");
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: same id with different content gets a numeric suffix", async () => {
  const repo = await makeRepo({
    ".claude/rules/style.md": "Claude flavour.\n",
    ".cursor/rules/style.mdc": "---\nalwaysApply: true\n---\nCursor flavour.\n",
  });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src"), "--json"], process.cwd());
    assert.equal(r.code, 0, r.err);
    assert.ok((JSON.parse(r.out) as { diagnostics: Array<{ code: string }> }).diagnostics.some((d) => d.code === "W-IMPORT-ID-COLLISION"));
    const model = await loadSource(join(dest.dir, "src"));
    assert.equal(new Set(model.rules.map((x) => x.id)).size, 2);
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: --dry-run writes nothing; a second import into the same source adds nothing", async () => {
  const repo = await makeRepo(FOUR);
  const dest = await makeTree({});
  const to = join(dest.dir, "src");
  try {
    const dry = await real(["import", repo.dir, "--to", to, "--dry-run"], process.cwd());
    assert.equal(dry.code, 0, dry.err);
    assert.deepEqual(await listAll(dest.dir), []);
    assert.equal((await real(["import", repo.dir, "--to", to], process.cwd())).code, 0);
    const first = await snapshot(to);
    const again = await real(["import", repo.dir, "--to", to, "--json"], process.cwd());
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(await snapshot(to), first, "existing source is never overwritten or duplicated");
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: invalid frontmatter and unmappable fields are reported, the rest still imports", async () => {
  const repo = await makeRepo({
    ".claude/rules/ok.md": "Fine.\n",
    ".claude/rules/bad.md": "---\npaths: [unterminated\n---\nBroken.\n",
    ".cursor/rules/extra.mdc": "---\nalwaysApply: true\nsomethingOdd: 1\n---\nWith extra.\n",
  });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src"), "--json"], process.cwd());
    assert.equal(r.code, 0, r.err);
    const doc = JSON.parse(r.out) as { diagnostics: Array<{ code: string }>; skipped: Array<{ path: string }> };
    const codes = doc.diagnostics.map((d) => d.code);
    assert.ok(codes.includes("W-IMPORT-SKIPPED-FILE"), codes.join());
    assert.ok(codes.includes("W-IMPORT-DROPPED-FIELD"), codes.join());
    assert.equal((await loadSource(join(dest.dir, "src"))).rules.length, 2);
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: a repo with nothing to read exits 2; a missing repo is E-TARGET-MISSING", async () => {
  const repo = await makeRepo({ "README.md": "x\n" });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src")], process.cwd());
    assert.equal(r.code, 2);
    assert.match(r.err, /E-IMPORT-NOTHING/);
    const m = await real(["import", join(dest.dir, "nope"), "--to", join(dest.dir, "src2")], process.cwd());
    assert.equal(m.code, 2);
    assert.match(m.err, /E-TARGET-MISSING/);
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: files rulecast itself wrote are not imported back (namespace + manifest + marker)", async () => {
  const srcDir = await makeTree({
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["claude", "cursor", "copilot"] }),
    "rules/general.md": "---\nalwaysApply: true\n---\nManaged rule.\n",
  });
  const repo = await makeRepo({ ".claude/rules/own.md": "Hand-written.\n" });
  const dest = await makeTree({});
  try {
    assert.equal((await real(["sync", "--source", srcDir.dir, repo.dir], process.cwd())).code, 0);
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src")], process.cwd());
    assert.equal(r.code, 0, r.err);
    const model = await loadSource(join(dest.dir, "src"));
    assert.deepEqual(model.rules.map((x) => x.body.trim()), ["Hand-written."]);
  } finally {
    await srcDir.cleanup();
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: a rulecast block in AGENTS.md is stripped from the imported seed", async () => {
  const repo = await makeRepo({
    "AGENTS.md": "# Mine\n\n<!-- rulecast:begin -->\ngenerated\n<!-- rulecast:end -->\n",
    ".claude/rules/a.md": "A.\n",
  });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src"), "--json"], process.cwd());
    assert.equal(r.code, 0, r.err);
    const model = await loadSource(join(dest.dir, "src"));
    assert.equal(model.seeds["AGENTS.md"], "# Mine\n");
    assert.ok((JSON.parse(r.out) as { diagnostics: Array<{ code: string }> }).diagnostics.some((d) => d.code === "I-IMPORT-BLOCK-STRIPPED"));
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("round trip: import then sync reproduces every rule in every layout", async () => {
  const repo = await makeRepo(FOUR);
  const dest = await makeTree({});
  const target = await makeRepo();
  const to = join(dest.dir, "src");
  try {
    assert.equal((await real(["import", repo.dir, "--to", to], process.cwd())).code, 0);
    const s = await real(["sync", "--source", to, "--adapters", "claude,cursor,agentsmd,copilot", "--mode", "commit", target.dir], process.cwd());
    assert.equal(s.code, 0, s.out + s.err);
    const out = await snapshot(target.dir);
    const all = (re: RegExp) => Object.entries(out).filter(([p]) => re.test(p)).map(([, t]) => t);
    for (const body of ["Be kind to todo-api users.", "Use camelCase.", "Prefer nouns.", "Library layout.", "Write small tests."]) {
      assert.ok(all(/^\.claude\/rules\//).some((t) => t.includes(body)), `claude has ${body}`);
      assert.ok(all(/^\.cursor\/rules\//).some((t) => t.includes(body)), `cursor has ${body}`);
      assert.ok(all(/^\.github\/instructions\//).some((t) => t.includes(body)), `copilot has ${body}`);
    }
    assert.ok(all(/\.instructions\.md$/).some((t) => /applyTo: "test\/\*\*\/\*\.ts,spec\/\*\*\/\*\.ts"/.test(t)));
    assert.equal(out[".claude/skills/release-notes/templates/entry.md"], "- entry\n");
    assert.equal(out[".claude/agents/rulecast/reviewer.md"], FOUR[".claude/agents/reviewer.md"]);
    // hand-written notes travelled as seeds
    assert.equal(out["CLAUDE.md"], FOUR["CLAUDE.md"]);
    assert.ok(out["AGENTS.md"]?.includes("Hand-written agent notes."));

    // and the cast output is stable: importing the original again yields the same source
    await mkdir(join(dest.dir, "again"), { recursive: true });
    assert.equal((await real(["import", repo.dir, "--to", join(dest.dir, "again", "src")], process.cwd())).code, 0);
    assert.deepEqual(await snapshot(join(dest.dir, "again", "src")), await snapshot(to));
  } finally {
    await repo.cleanup();
    await dest.cleanup();
    await target.cleanup();
  }
});

test("import: unquoted globs / applyTo written the way editors write them are read", async () => {
  const repo = await makeRepo({
    "README.md": "# todo-api\n",
    ".cursor/rules/a.mdc": "---\nglobs: **/*.ts\nalwaysApply: false\n---\nTS rule.\n",
    ".cursor/rules/b.mdc": "---\nglobs: *.tsx,src/**/*.{ts,js}\nalwaysApply: false\n---\nTSX rule.\n",
    ".github/instructions/e.instructions.md": "---\napplyTo: **/*.py\n---\nPython rule.\n",
  });
  const dest = await makeTree({});
  try {
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src")], process.cwd());
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(!r.out.includes("SKIPPED-FILE"), r.out);
    const model = await loadSource(join(dest.dir, "src"));
    const by = new Map(model.rules.map((x) => [x.body.trim(), x.meta.globs]));
    assert.deepEqual(by.get("TS rule."), ["**/*.ts"]);
    assert.deepEqual(by.get("TSX rule."), ["*.tsx", "src/**/*.{ts,js}"]);
    assert.deepEqual(by.get("Python rule."), ["**/*.py"]);
  } finally {
    await repo.cleanup();
    await dest.cleanup();
  }
});

test("import: an AGENTS.md seed that rulecast generated and nobody edited is not imported back", async () => {
  const repo = await makeRepo({ "README.md": "# todo-api\n" });
  const src = await makeTree({
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["agentsmd"] }),
    "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  });
  const dest = await makeTree({});
  try {
    const s = await real(["sync", "--source", src.dir, "--adapters", "agentsmd", "--mode", "commit", repo.dir], process.cwd());
    assert.equal(s.code, 0, s.out + s.err);
    assert.ok((await read(repo.dir, "AGENTS.md")).includes("Be kind"));
    const r = await real(["import", repo.dir, "--to", join(dest.dir, "src")], process.cwd());
    assert.equal(r.code, 2, r.out + r.err);
    assert.ok(!(await listAll(join(dest.dir, "src")).catch(() => [])).some((f) => f.startsWith("seed/")));
  } finally {
    await repo.cleanup();
    await src.cleanup();
    await dest.cleanup();
  }
});
