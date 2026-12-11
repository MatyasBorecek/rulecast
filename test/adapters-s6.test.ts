import assert from "node:assert/strict";
import { test } from "node:test";
import type { Adapter, AdapterOptions, AdapterResult } from "../src/adapter.js";
import { agentsmdAdapter, applyToOf, copilotAdapter } from "../src/adapters/index.js";
import { loadSource } from "../src/source/load.js";
import { expectGoldenJson, expectGoldenTree } from "./helpers/golden.js";
import { makeTree } from "./helpers/tmp.js";

const SOURCE: Record<string, string | Uint8Array> = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-ai-rules", adapters: ["agentsmd", "copilot"] }),
  "rules/general.md": "---\ndescription: Team basics\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: Naming\nglobs: src/**/*.ts, test/**/*.ts\n---\nUse camelCase.\n",
  "rules/api/design.md": "---\ndescription: Use when designing HTTP endpoints\n---\nPrefer nouns.\n",
  "rules/manual-only.md": "Only on request.\n",
  "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n",
  "docs/README.md": "# Docs\n",
};

function opts(over: Partial<AdapterOptions> = {}): AdapterOptions {
  return { namespace: "acme-ai-rules", enabledAdapters: ["agentsmd", "copilot"], skillPrefix: "", mode: "stealth", onUnsupported: "warn", options: {}, ...over };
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
const codes = (r: AdapterResult): string[] => r.diagnostics.map((d) => d.code);

async function golden(name: string, adapter: Adapter, files: Record<string, string | Uint8Array>, over: Partial<AdapterOptions> = {}): Promise<AdapterResult> {
  const r = await run(adapter, files, over);
  const tree: Record<string, string> = {};
  for (const f of r.files) tree[f.path] = text(f.content);
  await expectGoldenTree(`${adapter.id}/${name}/expected`, tree);
  await expectGoldenJson(`${adapter.id}/${name}/diagnostics.json`, r.diagnostics.map((d) => ({ code: d.code, severity: d.severity, origin: d.origin })));
  return r;
}

test("agentsmd golden: full source, seed mode", async () => {
  const r = await golden("full", agentsmdAdapter, SOURCE);
  assert.deepEqual(r.files.map((f) => f.path), [".rulecast/docs/README.md", "AGENTS.md"]);
  const agents = r.files.find((f) => f.path === "AGENTS.md");
  assert.equal(agents?.ownership, "seed");
  assert.ok(codes(r).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(codes(r).includes("W-AGENT-UNSUPPORTED"));
  assert.ok(codes(r).includes("W-RULE-UNSUPPORTED"));
  assert.ok(!text(agents?.content ?? "").includes("Only on request"));
});

test("agentsmd golden: block mode in commit mode", async () => {
  const r = await golden("block", agentsmdAdapter, SOURCE, { mode: "commit", options: { mode: "block" } });
  const f = r.files.find((x) => x.path === "AGENTS.md");
  assert.equal(f?.ownership, "block");
  assert.equal(f?.block?.id, "rulecast");
  assert.equal(f?.excludeFromGit, false);
});

test("agentsmd: block mode degrades to seed in stealth mode", async () => {
  const r = await run(agentsmdAdapter, SOURCE, { mode: "stealth", options: { mode: "block" } });
  assert.equal(r.files.find((x) => x.path === "AGENTS.md")?.ownership, "seed");
  assert.ok(codes(r).includes("I-AGENTSMD-BLOCK-DEGRADED"));
});

test("agentsmd: a seed/AGENTS.md in the source wins over generated content", async () => {
  const r = await run(agentsmdAdapter, { ...SOURCE, "seed/AGENTS.md": "# Mine\n" });
  assert.equal(text(r.files.find((x) => x.path === "AGENTS.md")?.content ?? ""), "# Mine\n");
});

test("copilot golden: full source", async () => {
  const r = await golden("full", copilotAdapter, SOURCE);
  const paths = r.files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort());
  assert.ok(paths.includes(".github/instructions/acme-ai-rules/general.instructions.md"));
  assert.ok(paths.includes(".github/instructions/acme-ai-rules/style/naming.instructions.md"));
  assert.ok(codes(r).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(codes(r).includes("W-AGENT-UNSUPPORTED"));
  assert.ok(!paths.some((p) => p.includes("manual-only")));
  assert.ok(!paths.some((p) => p.includes(".agent.md")));
});

test("copilot applyTo mapping: always, scoped, requestable", async () => {
  const r = await run(copilotAdapter, SOURCE);
  const get = (p: string): string => text(r.files.find((f) => f.path === `.github/instructions/acme-ai-rules/${p}.instructions.md`)?.content ?? "");
  assert.match(get("general"), /applyTo: "\*\*"/);
  assert.match(get("style/naming"), /applyTo: "src\/\*\*\/\*\.ts,test\/\*\*\/\*\.ts"/);
  assert.match(get("api/design"), /applyTo: "\*\*"/);
  assert.ok(codes(r).includes("W-RULE-DEGRADED"));
});

test("copilot: requestable=skip drops requestable rules", async () => {
  const r = await run(copilotAdapter, SOURCE, { options: { requestable: "skip" } });
  assert.ok(!r.files.some((f) => f.path.includes("api/design")));
});

test("copilot: agents flag copies custom agents verbatim and says it is unverified", async () => {
  const r = await run(copilotAdapter, SOURCE, { options: { agents: true } });
  const a = r.files.find((f) => f.path === ".github/agents/acme-ai-rules--reviewer.agent.md");
  assert.ok(a);
  assert.equal(text(a.content), "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n");
  assert.ok(codes(r).includes("I-COPILOT-AGENTS-UNVERIFIED"));
});

test("copilot: stealth mode warns that the instructions are inert for others", async () => {
  const r = await run(copilotAdapter, SOURCE, { mode: "stealth" });
  assert.ok(codes(r).includes("I-STEALTH-INERT"));
  const c = await run(copilotAdapter, SOURCE, { mode: "commit" });
  assert.ok(!codes(c).includes("I-STEALTH-INERT"));
});

test("applyToOf strips ./ and joins with commas", () => {
  assert.equal(applyToOf(["./src/**", "lib/*.{ts,js}"]), "src/**,lib/*.{ts,js}");
  assert.equal(applyToOf([]), "");
});

test("onUnsupported=silent is silent suppresses degraded warnings", async () => {
  const skip = await run(agentsmdAdapter, SOURCE, { onUnsupported: "silent" });
  assert.ok(!codes(skip).includes("W-RULE-DEGRADED"));
});
