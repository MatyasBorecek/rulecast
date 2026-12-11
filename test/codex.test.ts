import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdapterOptions, AdapterResult } from "../src/adapter.js";
import { agentsmdAdapter, claudeAdapter, CODEX_TOML_MARKER, codexAdapter, tomlMultiline, tomlString } from "../src/adapters/index.js";
import { main } from "../src/cli/main.js";
import { loadSource } from "../src/source/load.js";
import { git, listAll, makeRepo, read } from "./helpers/engine.js";
import { expectGoldenJson, expectGoldenTree } from "./helpers/golden.js";
import { makeTree } from "./helpers/tmp.js";

const SOURCE: Record<string, string | Uint8Array> = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-ai-rules", adapters: ["claude", "codex"] }),
  "rules/general.md": "---\ndescription: Team basics\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: Naming\nglobs: src/**/*.ts\n---\nUse camelCase.\n",
  "rules/manual-only.md": "Only on request.\n",
  "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft release notes\n---\nSteps.\n",
  "skills/release-notes/scripts/collect.sh": "#!/bin/sh\ngit log --oneline\n",
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\ntools: Read, Grep\nmodel: sonnet\n---\nBe strict.\n\nCheck tests.\n",
  "docs/README.md": "# Docs\n",
};

function opts(over: Partial<AdapterOptions> = {}): AdapterOptions {
  return { namespace: "acme-ai-rules", enabledAdapters: ["claude", "codex"], skillPrefix: "", mode: "stealth", onUnsupported: "warn", options: {}, ...over };
}

async function model(files: Record<string, string | Uint8Array>) {
  const t = await makeTree(files);
  try {
    return await loadSource(t.dir);
  } finally {
    await t.cleanup();
  }
}

async function run(files: Record<string, string | Uint8Array>, over: Partial<AdapterOptions> = {}): Promise<AdapterResult> {
  return codexAdapter.plan(await model(files), opts(over));
}

const text = (c: string | Uint8Array | undefined): string => (c === undefined ? "" : typeof c === "string" ? c : Buffer.from(c).toString("utf8"));
const codes = (r: AdapterResult): string[] => r.diagnostics.map((d) => d.code);
const file = (r: AdapterResult, path: string) => r.files.find((f) => f.path === path);

/** Decodes the two TOML string forms the adapter emits (basic and multi-line basic), per the TOML 1.0 spec. */
function tomlValue(doc: string, key: string): string {
  const multi = new RegExp(`^${key} = """\\n([\\s\\S]*?)"""$`, "m").exec(doc);
  if (multi) {
    // A line-ending backslash would trim whitespace in TOML; the adapter never emits one (backslashes are doubled).
    return (multi[1] as string).replace(/\\(u[0-9a-fA-F]{4}|["\\nt])/g, (_, e: string) =>
      e === "n" ? "\n" : e === "t" ? "\t" : e.startsWith("u") ? String.fromCharCode(parseInt(e.slice(1), 16)) : e,
    );
  }
  const basic = new RegExp(`^${key} = (".*")$`, "m").exec(doc);
  assert.ok(basic, `no \`${key}\` in:\n${doc}`);
  return JSON.parse(basic[1] as string) as string;
}

test("codex golden: full source without agentsmd plans AGENTS.md, skills and TOML agents", async () => {
  const r = await run(SOURCE);
  const tree: Record<string, string> = {};
  for (const f of r.files) tree[f.path] = text(f.content);
  await expectGoldenTree("codex/full/expected", tree);
  await expectGoldenJson("codex/full/diagnostics.json", r.diagnostics.map((d) => ({ code: d.code, severity: d.severity, origin: d.origin })));

  assert.deepEqual(r.files.map((f) => f.path), [
    ".agents/skills/release-notes/SKILL.md",
    ".agents/skills/release-notes/scripts/collect.sh",
    ".codex/agents/acme-ai-rules--reviewer.toml",
    ".rulecast/docs/README.md",
    "AGENTS.md",
  ]);
  assert.equal(file(r, "AGENTS.md")?.ownership, "seed");
  assert.equal(file(r, "AGENTS.md")?.excludeFromGit, false);
  for (const f of r.files.filter((x) => x.path !== "AGENTS.md")) {
    assert.equal(f.ownership, "managed", f.path);
    assert.equal(f.excludeFromGit, true, f.path);
  }
  assert.equal(file(r, ".agents/skills/release-notes/SKILL.md")?.origin, "skills/release-notes/SKILL.md");
  assert.equal(file(r, ".agents/skills/release-notes/scripts/collect.sh")?.origin, "skills/release-notes/scripts/collect.sh");

  const agents = text(file(r, "AGENTS.md")?.content);
  assert.match(agents, /Be kind to todo-api users/);
  assert.match(agents, /Applies to: `src\/\*\*\/\*\.ts`/);
  assert.ok(!agents.includes("Only on request"));

  // Diagnostics are reported under `codex`, and skills/agents are not called unsupported.
  assert.ok(r.diagnostics.every((d) => d.adapter === "codex"));
  assert.ok(codes(r).includes("W-RULE-UNSUPPORTED"));
  assert.ok(!codes(r).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(!codes(r).includes("W-AGENT-UNSUPPORTED"));
  assert.ok(r.diagnostics.find((d) => d.code === "W-RULE-UNSUPPORTED")?.hint?.includes("exclude: [codex]"));
});

test("codex: the agent TOML has the required keys and drops Claude-only fields with an info", async () => {
  const r = await run(SOURCE);
  const toml = text(file(r, ".codex/agents/acme-ai-rules--reviewer.toml")?.content);
  assert.ok(toml.startsWith(`${CODEX_TOML_MARKER}\n`));
  assert.equal(tomlValue(toml, "name"), "reviewer");
  assert.equal(tomlValue(toml, "description"), "Reviews diffs");
  assert.equal(tomlValue(toml, "developer_instructions"), "Be strict.\n\nCheck tests.\n");
  assert.ok(!/^(tools|model) =/m.test(toml), "Claude model ids and tool lists are not valid Codex keys");
  const info = r.diagnostics.find((d) => d.code === "I-CODEX-AGENT-FIELDS-DROPPED");
  assert.equal(info?.severity, "info");
  assert.equal(info?.origin, "agents/reviewer.md");
  assert.match(info?.message ?? "", /`model`, `tools`/);
});

test("codex: no info when the agent has only name, description and targets", async () => {
  const r = await run({ ...SOURCE, "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\ntargets: [codex]\n---\nBe strict.\n" });
  assert.ok(!codes(r).includes("I-CODEX-AGENT-FIELDS-DROPPED"));
});

test("codex: TOML escaping round-trips quotes, backslashes, triple quotes and control characters", async () => {
  const body = 'Say "hi" and use C:\\temp\\new.\nA """triple""" and """" four.\nEnds with a quote"\nTab\there, bell \u0007, ESC \u001b.\nUnicode: žluťoučký 🚀';
  const desc = 'Reviews "risky" diffs \\ fast';
  const r = await run({ ...SOURCE, "agents/reviewer.md": `---\nname: reviewer\ndescription: '${desc.replace(/'/g, "''")}'\n---\n${body}\n` });
  const toml = text(file(r, ".codex/agents/acme-ai-rules--reviewer.toml")?.content);
  assert.equal(tomlValue(toml, "description"), desc);
  assert.equal(tomlValue(toml, "developer_instructions"), `${body}\n`);
  // No raw `"""` may appear inside the multi-line string, or TOML would end it early.
  const inner = /developer_instructions = """\n([\s\S]*)"""\n$/.exec(toml)?.[1] ?? "";
  assert.ok(!inner.includes('"""'), inner);
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(toml), "control characters are escaped");
});

test("codex: tomlMultiline unit cases", () => {
  assert.equal(tomlMultiline(""), '"""\n\n"""');
  assert.equal(tomlMultiline('a\\b'), '"""\na\\\\b\n"""');
  assert.equal(tomlMultiline('x"""y'), '"""\nx""\\"y\n"""');
  assert.equal(tomlMultiline("\r"), '"""\n\\u000d\n"""');
});

test("codex: tomlString escapes DEL and replaces lone surrogates (TOML forbids both raw)", () => {
  assert.equal(tomlString("a\u007fb"), '"a\\u007fb"');
  assert.equal(tomlString("a\ud800b"), '"a\ufffdb"');
  assert.equal(tomlString("x\udc00"), '"x\ufffd"');
  assert.equal(tomlString("🚀"), '"🚀"', "a valid surrogate pair is kept");
  assert.equal(tomlString('q"\\\n'), '"q\\"\\\\\\n"');
  assert.equal(tomlMultiline("a\ud800"), '"""\na\ufffd\n"""');
});

test("codex: a DEL character in an agent description is escaped in the TOML", async () => {
  const r = await run({ ...SOURCE, "agents/reviewer.md": "---\nname: reviewer\ndescription: a\u007fb\n---\nBody.\n" });
  const toml = text(file(r, ".codex/agents/acme-ai-rules--reviewer.toml")?.content);
  assert.ok(!toml.includes("\u007f"), "no raw DEL");
  assert.equal(tomlValue(toml, "description"), "a\u007fb");
});

test("codex: CRLF and BOM agent sources give the same TOML as LF", async () => {
  const lf = await run(SOURCE);
  const crlf = await run({ ...SOURCE, "agents/reviewer.md": `\uFEFF${text(SOURCE["agents/reviewer.md"]).replace(/\n/g, "\r\n")}` });
  assert.equal(text(file(crlf, ".codex/agents/acme-ai-rules--reviewer.toml")?.content), text(file(lf, ".codex/agents/acme-ai-rules--reviewer.toml")?.content));
});

test("codex: with agentsmd enabled, AGENTS.md is left to agentsmd and agentsmd stops calling skills unsupported", async () => {
  const m = await model(SOURCE);
  const both = opts({ enabledAdapters: ["agentsmd", "codex"] });
  const codex = codexAdapter.plan(m, both);
  assert.equal(file(codex, "AGENTS.md"), undefined);
  assert.ok(!codes(codex).includes("W-RULE-UNSUPPORTED"), "rule diagnostics come from agentsmd, once");
  assert.ok(file(codex, ".agents/skills/release-notes/SKILL.md"));

  const agentsmd = agentsmdAdapter.plan(m, both);
  assert.ok(file(agentsmd, "AGENTS.md"));
  assert.ok(!codes(agentsmd).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(!codes(agentsmd).includes("W-AGENT-UNSUPPORTED"));

  // Without codex the warnings are back.
  const alone = agentsmdAdapter.plan(m, opts({ enabledAdapters: ["agentsmd"] }));
  assert.ok(codes(alone).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(codes(alone).includes("W-AGENT-UNSUPPORTED"));
});

test("codex: with agentsmd enabled, a rule targeted only at codex still lands in AGENTS.md", async () => {
  const files = {
    ...SOURCE,
    "rules/codex-only.md": "---\nalwaysApply: true\ntargets: [codex]\n---\nCodex only.\n",
    "rules/no-agentsmd.md": "---\nalwaysApply: true\ntargets:\n  exclude: [agentsmd]\n---\nNot for agentsmd.\n",
  };
  const m = await model(files);
  const both = agentsmdAdapter.plan(m, opts({ enabledAdapters: ["agentsmd", "codex"] }));
  const doc = text(file(both, "AGENTS.md")?.content);
  assert.match(doc, /Codex only\./);
  assert.match(doc, /Not for agentsmd\./, "codex still reads the file, so the rule must reach it");

  const alone = agentsmdAdapter.plan(m, opts({ enabledAdapters: ["agentsmd"] }));
  const aloneDoc = text(file(alone, "AGENTS.md")?.content);
  assert.doesNotMatch(aloneDoc, /Codex only\./);
  assert.doesNotMatch(aloneDoc, /Not for agentsmd\./);

  const codexAlone = codexAdapter.plan(m, opts({ enabledAdapters: ["codex"] }));
  assert.match(text(file(codexAlone, "AGENTS.md")?.content), /Codex only\./);
});

test("codex: agentsmd still warns for a skill that codex is excluded from", async () => {
  const m = await model({ ...SOURCE, "skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Draft\ntargets:\n  exclude: [codex]\n---\nSteps.\n" });
  const both = opts({ enabledAdapters: ["agentsmd", "codex"] });
  assert.ok(codes(agentsmdAdapter.plan(m, both)).includes("W-SKILL-UNSUPPORTED"));
  assert.ok(!codexAdapter.plan(m, both).files.some((f) => f.path.startsWith(".agents/skills/")));
});

test("codex: targets exclude drops rules, skills and agents", async () => {
  const r = await run({
    ...SOURCE,
    "rules/general.md": "---\nalwaysApply: true\ntargets:\n  exclude: [codex]\n---\nBe kind to todo-api users.\n",
    "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\ntargets: [claude]\n---\nBe strict.\n",
  });
  assert.ok(!text(file(r, "AGENTS.md")?.content).includes("Be kind"));
  assert.ok(!r.files.some((f) => f.path.startsWith(".codex/")));
});

test("codex: skillPrefix from the adapter options wins over the run-level prefix", async () => {
  const run1 = await run(SOURCE, { skillPrefix: "acme-" });
  assert.ok(file(run1, ".agents/skills/acme-release-notes/SKILL.md"));
  const run2 = await run(SOURCE, { skillPrefix: "acme-", options: { skillPrefix: "" } });
  assert.ok(file(run2, ".agents/skills/release-notes/SKILL.md"));
});

test("codex: a SKILL.md without `name` warns (Codex requires it); onUnsupported controls the severity", async () => {
  const noName = { ...SOURCE, "skills/release-notes/SKILL.md": "---\ndescription: Draft release notes\n---\nSteps.\n" };
  const warn = await run(noName);
  assert.equal(warn.diagnostics.find((d) => d.code === "W-CODEX-SKILL-NO-NAME")?.severity, "warning");
  assert.ok(file(warn, ".agents/skills/release-notes/SKILL.md"), "still copied");
  const silent = await run(noName, { onUnsupported: "silent" });
  assert.ok(!codes(silent).includes("W-CODEX-SKILL-NO-NAME"));
  const error = await run(noName, { onUnsupported: "error" });
  assert.equal(error.diagnostics.find((d) => d.code === "W-CODEX-SKILL-NO-NAME")?.severity, "error");
  assert.deepEqual(error.files, [], "an error diagnostic plans no files");
});

test("codex: block mode applies in commit mode and degrades in stealth mode, read from adapters.codex", async () => {
  const commit = await run(SOURCE, { mode: "commit", options: { mode: "block" } });
  assert.equal(file(commit, "AGENTS.md")?.ownership, "block");
  const stealth = await run(SOURCE, { options: { mode: "block" } });
  assert.equal(file(stealth, "AGENTS.md")?.ownership, "seed");
  assert.match(stealth.diagnostics.find((d) => d.code === "I-AGENTSMD-BLOCK-DEGRADED")?.message ?? "", /adapters\.codex\.mode/);
});

test("codex: plan is pure (same input, same output; the model is not mutated)", async () => {
  const m = await model(SOURCE);
  const snapshot = JSON.stringify(m, (_, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v));
  const a = codexAdapter.plan(m, opts());
  const b = codexAdapter.plan(m, opts());
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(m, (_, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v)), snapshot);
});

test("claude: the generated CLAUDE.md stub imports AGENTS.md when codex plans it", async () => {
  const m = await model(SOURCE);
  const withCodex = claudeAdapter.plan(m, opts({ enabledAdapters: ["claude", "codex"] }));
  assert.match(text(file(withCodex, "CLAUDE.md")?.content), /^@AGENTS\.md$/m);
  const alone = claudeAdapter.plan(m, opts({ enabledAdapters: ["claude"] }));
  assert.doesNotMatch(text(file(alone, "CLAUDE.md")?.content), /@AGENTS\.md/);
});

async function cli(argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd: process.cwd(), env: {} });
  return { code, out, err };
}

test("claude: skill file origins name the skill folder", async () => {
  const r = claudeAdapter.plan(await model(SOURCE), opts());
  assert.equal(file(r, ".claude/skills/release-notes/scripts/collect.sh")?.origin, "skills/release-notes/scripts/collect.sh");
  assert.equal(file(r, ".claude/skills/release-notes/SKILL.md")?.origin, "skills/release-notes/SKILL.md");
});

test("e2e: --adapters codex alone, and claude,agentsmd,codex together, sync without errors", async () => {
  const src = await makeTree(SOURCE);
  const solo = await makeRepo();
  const trio = await makeRepo();
  try {
    const a = await cli(["sync", "--source", src.dir, "--adapters", "codex", solo.dir]);
    assert.equal(a.code, 0, a.out + a.err);
    const soloFiles = await listAll(solo.dir);
    for (const p of ["AGENTS.md", ".agents/skills/release-notes/SKILL.md", ".codex/agents/rulecast--reviewer.toml"]) assert.ok(soloFiles.includes(p), p);
    assert.ok(!soloFiles.some((p) => p.startsWith(".claude/")), "no claude files");
    assert.equal((await cli(["check", "--source", src.dir, "--adapters", "codex", solo.dir])).code, 0);

    const b = await cli(["sync", "--source", src.dir, "--adapters", "claude,agentsmd,codex", trio.dir]);
    assert.equal(b.code, 0, b.out + b.err);
    assert.doesNotMatch(b.out + b.err, /E-PLAN-DUPLICATE|W-SKILL-UNSUPPORTED|W-AGENT-UNSUPPORTED/);
    const trioFiles = await listAll(trio.dir);
    for (const p of ["AGENTS.md", "CLAUDE.md", ".agents/skills/release-notes/SKILL.md", ".codex/agents/rulecast--reviewer.toml"]) assert.ok(trioFiles.includes(p), p);
    assert.match(await read(trio.dir, "CLAUDE.md"), /@AGENTS\.md/);
    assert.equal((await cli(["check", "--source", src.dir, "--adapters", "claude,agentsmd,codex", trio.dir])).code, 0);
  } finally {
    await src.cleanup();
    await solo.cleanup();
    await trio.cleanup();
  }
});

test("e2e: sync --adapters claude,codex, git stays clean, second sync is a no-op, check is clean then sees drift", async () => {
  const src = await makeTree(SOURCE);
  const repo = await makeRepo();
  try {
    const r = await cli(["sync", "--source", src.dir, "--adapters", "claude,codex", repo.dir]);
    assert.equal(r.code, 0, r.out + r.err);
    const files = await listAll(repo.dir);
    for (const p of [".agents/skills/release-notes/SKILL.md", ".agents/skills/release-notes/scripts/collect.sh", ".codex/agents/rulecast--reviewer.toml", "AGENTS.md", "CLAUDE.md", ".claude/skills/release-notes/SKILL.md"]) {
      assert.ok(files.includes(p), `${p} missing from ${files.join(", ")}`);
    }
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "", "git status must stay clean");
    assert.match(await read(repo.dir, ".git/info/exclude"), /\.codex\/agents\/rulecast--reviewer\.toml|\.codex/);

    const manifest = await read(repo.dir, ".git/rulecast/manifest.json");
    const again = await cli(["sync", "--source", src.dir, "--adapters", "claude,codex", repo.dir]);
    assert.equal(again.code, 0, again.out + again.err);
    assert.equal(await read(repo.dir, ".git/rulecast/manifest.json"), manifest);

    const clean = await cli(["check", "--source", src.dir, "--adapters", "claude,codex", repo.dir]);
    assert.equal(clean.code, 0, clean.out + clean.err);

    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${repo.dir}/.codex/agents/rulecast--reviewer.toml`, "name = \"edited\"\n");
    const drift = await cli(["check", "--source", src.dir, "--adapters", "claude,codex", repo.dir]);
    assert.equal(drift.code, 1, drift.out + drift.err);
    assert.match(drift.out + drift.err, /rulecast--reviewer\.toml/);
  } finally {
    await src.cleanup();
    await repo.cleanup();
  }
});
