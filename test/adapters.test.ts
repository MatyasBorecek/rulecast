import assert from "node:assert/strict";
import { test } from "node:test";
import type { Adapter, AdapterOptions, AdapterResult } from "../src/adapter.js";
import { claudeAdapter, cursorAdapter } from "../src/adapters/index.js";
import { loadSource } from "../src/source/load.js";
import type { OnUnsupported } from "../src/source/model.js";
import { expectGoldenJson, expectGoldenTree } from "./helpers/golden.js";
import { makeTree } from "./helpers/tmp.js";

const SOURCE: Record<string, string | Uint8Array> = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-ai-rules", adapters: ["claude", "cursor"] }),
  "rules/general.md": "---\ndescription: Team basics\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: Naming\nglobs: src/**/*.ts, test/**/*.ts\n---\nUse camelCase.\n",
  "rules/api/design.md": "---\ndescription: Use when designing HTTP endpoints\n---\nPrefer nouns.\n",
  "rules/manual-only.md": "Only on request.\n",
  "rules/tuned.md": "---\nalwaysApply: true\nclaude:\n  paths:\n    - nope\n  custom: 1\ncursor:\n  extra: true\n---\nTuned.\n",
  "rules/collide.md": "---\nglobs: lib/**\nclaude:\n  paths: [other]\n---\nC.\n",
  "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
  "skills/release-notes/templates/entry.md": "- entry\n",
  "skills/release-notes/assets/logo.bin": new Uint8Array([0, 255, 1, 2]),
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n",
  "docs/README.md": "# Docs\n",
  "seed/CLAUDE.md": "# acme-shop\n",
};

function opts(over: Partial<AdapterOptions> = {}): AdapterOptions {
  return { namespace: "acme-ai-rules", enabledAdapters: ["claude", "cursor"], skillPrefix: "", mode: "stealth", onUnsupported: "warn", options: {}, ...over };
}

async function run(adapter: Adapter, files: Record<string, string | Uint8Array>, over: Partial<AdapterOptions> = {}): Promise<AdapterResult> {
  const t = await makeTree(files);
  try {
    return adapter.plan(await loadSource(t.dir), opts(over));
  } finally {
    await t.cleanup();
  }
}

const text = (c: string | Uint8Array): string => (typeof c === "string" ? c : Buffer.from(c).toString("utf8"));

async function golden(name: string, adapter: Adapter, files: Record<string, string | Uint8Array>, over: Partial<AdapterOptions> = {}): Promise<AdapterResult> {
  const r = await run(adapter, files, over);
  const tree: Record<string, string> = {};
  for (const f of r.files) tree[f.path] = text(f.content);
  await expectGoldenTree(`${adapter.id}/${name}/expected`, tree);
  await expectGoldenJson(`${adapter.id}/${name}/diagnostics.json`, r.diagnostics.map((d) => ({ code: d.code, severity: d.severity, origin: d.origin })));
  return r;
}

const codes = (r: AdapterResult): string[] => r.diagnostics.map((d) => d.code);

test("claude golden: full source", async () => {
  const r = await golden("full", claudeAdapter, SOURCE);
  const paths = r.files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort());
  assert.ok(paths.includes(".claude/skills/release-notes/assets/logo.bin"));
  const bin = r.files.find((f) => f.path.endsWith("logo.bin"));
  assert.deepEqual(Array.from(bin?.content as Uint8Array), [0, 255, 1, 2]);
  assert.equal(r.files.find((f) => f.path === "CLAUDE.md")?.ownership, "seed");
  assert.ok(!paths.some((p) => p.includes("manual-only")));
  assert.ok(codes(r).includes("W-RULE-UNSUPPORTED"));
  assert.ok(codes(r).includes("W-RULE-DEGRADED"));
  assert.ok(codes(r).includes("W-RULE-PASSTHROUGH-IGNORED"));
});

test("cursor golden: full source", async () => {
  const r = await golden("full", cursorAdapter, SOURCE);
  assert.ok(codes(r).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(!r.files.some((f) => f.path.includes("skills")));
  assert.ok(r.files.every((f) => f.path.startsWith(".cursor/") || f.path.startsWith(".rulecast/")));
  assert.ok(!r.files.some((f) => f.ownership === "seed"));
});

test("claude: no seed stub imports AGENTS.md only when agentsmd is enabled", async () => {
  const bare = { "rulecast.source.json": JSON.stringify({ schema: 1, name: "x" }), "rules/a.md": "---\nalwaysApply: true\n---\nA\n" };
  const without = await run(claudeAdapter, bare, { enabledAdapters: ["claude"] });
  const withAgents = await run(claudeAdapter, bare, { enabledAdapters: ["claude", "agentsmd"] });
  const seed = (r: AdapterResult): string => text(r.files.find((f) => f.path === "CLAUDE.md")?.content ?? "");
  assert.doesNotMatch(seed(without), /@AGENTS\.md/);
  assert.match(seed(withAgents), /@AGENTS\.md/);
});

test("claude: skillPrefix renames only the folder, SKILL.md bytes untouched", async () => {
  const r = await run(claudeAdapter, SOURCE, { skillPrefix: "rc-" });
  const skill = r.files.find((f) => f.path === ".claude/skills/rc-release-notes/SKILL.md");
  assert.ok(skill);
  assert.equal(text(skill.content), SOURCE["skills/release-notes/SKILL.md"]);
});

test("claude: requestable=skip drops the degraded rule silently", async () => {
  const r = await run(claudeAdapter, SOURCE, { options: { requestable: "skip" } });
  assert.ok(!r.files.some((f) => f.path.endsWith("api/design.md")));
  assert.ok(!codes(r).includes("W-RULE-DEGRADED"));
});

for (const mode of ["warn", "silent", "error"] as OnUnsupported[]) {
  test(`onUnsupported=${mode} (claude manual rule, cursor skill)`, async () => {
    const c = await run(claudeAdapter, SOURCE, { onUnsupported: mode });
    const u = await run(cursorAdapter, SOURCE, { onUnsupported: mode });
    if (mode === "warn") {
      assert.ok(codes(c).includes("W-RULE-UNSUPPORTED"));
      assert.ok(codes(u).includes("W-SKILL-UNSUPPORTED"));
    } else if (mode === "silent") {
      assert.ok(!codes(c).includes("W-RULE-UNSUPPORTED"));
      assert.ok(!codes(u).includes("W-SKILL-UNSUPPORTED"));
      assert.ok(c.files.length > 0);
    } else {
      assert.equal(c.files.length, 0);
      assert.equal(u.files.length, 0);
      assert.ok(c.diagnostics.some((d) => d.severity === "error"));
      assert.ok(u.diagnostics.some((d) => d.severity === "error"));
    }
  });
}

test("targets filter keeps a rule away from an adapter", async () => {
  const files = {
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "x" }),
    "rules/only-claude.md": "---\nalwaysApply: true\ntargets: [claude]\n---\nC\n",
    "rules/not-cursor.md": "---\nalwaysApply: true\ntargets:\n  exclude: [cursor]\n---\nN\n",
    "rules/both.md": "---\nalwaysApply: true\n---\nB\n",
  };
  const c = await run(claudeAdapter, files);
  const u = await run(cursorAdapter, files);
  assert.equal(c.files.filter((f) => f.path.startsWith(".claude/rules/")).length, 3);
  assert.deepEqual(u.files.filter((f) => f.path.startsWith(".cursor/rules/")).map((f) => f.path), [".cursor/rules/acme-ai-rules--both.mdc"]);
});

test("every rule file carries the managed marker after the frontmatter", async () => {
  for (const a of [claudeAdapter, cursorAdapter]) {
    const r = await run(a, SOURCE);
    for (const f of r.files.filter((x) => /\.(md|mdc)$/.test(x.path) && x.ownership === "managed" && (x.path.startsWith(".claude/rules/") || x.path.startsWith(".cursor/rules/")))) {
      assert.match(text(f.content), /<!-- managed by rulecast; edit the source, not this file -->/, f.path);
    }
  }
});

test("adapters are pure: same input, identical output", async () => {
  const a = await run(claudeAdapter, SOURCE);
  const b = await run(claudeAdapter, SOURCE);
  assert.deepEqual(a, b);
});

test("cursor: description with quotes is emitted as valid JSON-quoted scalar", async () => {
  const r = await run(cursorAdapter, { "rulecast.source.json": JSON.stringify({ schema: 1, name: "x" }), "rules/q.md": '---\ndescription: "say \\"hi\\": now"\nglobs: "*.ts"\n---\nBody\n' });
  const f = r.files.find((x) => x.path.endsWith(".mdc"));
  assert.match(text(f?.content ?? ""), /description: "say \\"hi\\": now"/);
});
