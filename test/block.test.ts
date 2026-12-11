import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdapterRegistry } from "../src/adapter.js";
import { agentsmdAdapter, claudeAdapter } from "../src/adapters/index.js";
import { applyBlock, BlockMarkersError, readBlock, removeBlock } from "../src/engine/block.js";
import { sourceTreeHash, syncRepo } from "../src/engine/sync.js";
import { loadSource } from "../src/source/load.js";
import { FLAGS, makeRepo, makeSource, read, write } from "./helpers/engine.js";

const B = "<!-- rulecast:begin -->";
const E = "<!-- rulecast:end -->";
const USER = "# acme-shop\n\nHand-written notes.\n";

test("block: insert appends after a blank line, keeps user text byte-identical", () => {
  const out = applyBlock(USER, "rulecast", "Rule A\n");
  assert.equal(out, `${USER}\n${B}\nRule A\n${E}\n`);
  assert.equal(removeBlock(out, "rulecast"), USER);
});

test("block: insert into an empty file and a file without trailing newline", () => {
  assert.equal(applyBlock("", "rulecast", "x"), `${B}\nx\n${E}\n`);
  assert.equal(applyBlock("no newline", "rulecast", "x"), `no newline\n\n${B}\nx\n${E}\n`);
});

test("block: update replaces only the region; text before and after is untouched", () => {
  const text = `before  \n\n${B}\nold\n${E}\n\nafter\t\n`;
  const out = applyBlock(text, "rulecast", "new body");
  assert.equal(out, `before  \n\n${B}\nnew body\n${E}\n\nafter\t\n`);
  assert.equal(readBlock(out, "rulecast"), "new body\n");
});

test("block: remove restores the original file", () => {
  const text = `${USER}\n${B}\nx\n${E}\n`;
  assert.equal(removeBlock(text, "rulecast"), USER);
  assert.equal(removeBlock(USER, "rulecast"), USER);
});

test("block: CRLF file keeps CRLF everywhere", () => {
  const crlf = "# acme-shop\r\n\r\nNotes.\r\n";
  const out = applyBlock(crlf, "rulecast", "a\nb\n");
  assert.equal(out, `${crlf}\r\n${B}\r\na\r\nb\r\n${E}\r\n`);
  assert.ok(!/[^\r]\n/.test(out), "no bare LF introduced");
  const upd = applyBlock(out, "rulecast", "c\n");
  assert.equal(upd, `${crlf}\r\n${B}\r\nc\r\n${E}\r\n`);
  assert.equal(readBlock(out, "rulecast"), "a\nb\n");
  assert.equal(removeBlock(out, "rulecast"), crlf);
});

test("block: user edits inside the block are visible to readBlock; edits outside never are", () => {
  const text = `top\n\n${B}\nedited by hand\n${E}\ntail\n`;
  assert.equal(readBlock(text, "rulecast"), "edited by hand\n");
  assert.equal(readBlock("nothing here\n", "rulecast"), undefined);
});

test("block: missing end, missing begin, duplicated and out-of-order markers throw", () => {
  const bad: Array<[string, string]> = [
    [`${B}\nx\n`, "unbalanced"],
    [`x\n${E}\n`, "unbalanced"],
    [`${B}\n${E}\n${B}\n${E}\n`, "duplicated"],
    [`${E}\nx\n${B}\n`, "out of order"],
  ];
  for (const [text, detail] of bad) {
    for (const fn of [applyBlock, (t: string, id: string) => removeBlock(t, id), readBlock] as const) {
      assert.throws(() => (fn as (t: string, id: string, b: string) => unknown)(text, "rulecast", "x"), (e: unknown) => e instanceof BlockMarkersError && e.detail === detail);
    }
  }
});

test("block: a marker inside indented text or a code span is not a marker", () => {
  const text = `  ${B}\nsee \`${E}\`\n`;
  assert.equal(readBlock(text, "rulecast"), undefined);
});

// ---- engine flows ------------------------------------------------------------------------------------------------

const registry: AdapterRegistry = new Map([
  ["claude", claudeAdapter],
  ["agentsmd", agentsmdAdapter],
]);
const SRC = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["agentsmd"] }),
  "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
};

async function run(target: string, model: Awaited<ReturnType<typeof loadSource>>, extra: Record<string, unknown> = {}) {
  return syncRepo({
    target,
    model,
    registry,
    adapters: ["agentsmd"],
    source: { spec: "./src", kind: "path", resolved: null, treeHash: sourceTreeHash(model) },
    dryRun: false,
    flags: FLAGS,
    allowNonGit: false,
    mode: "commit",
    adapterOptions: { agentsmd: { mode: "block" } },
    lock: { waitMs: 300 },
    ...extra,
  });
}

test("block e2e: inserts into a hand-written AGENTS.md, updates, then prunes it, user text intact", async () => {
  const repo = await makeRepo({ "AGENTS.md": USER });
  const src = await makeSource(SRC);
  try {
    let r = await run(repo.dir, await src.load());
    assert.equal(r.status, "ok", JSON.stringify(r.diagnostics));
    const first = await read(repo.dir, "AGENTS.md");
    assert.ok(first.startsWith(USER));
    assert.ok(first.includes(B) && first.includes("Be kind to todo-api users."));

    // user edits outside the block, then the source changes
    await write(repo.dir, "AGENTS.md", `# Mine\n\n${first.slice(USER.length)}\nExtra footer\n`);
    await write(src.dir, "rules/general.md", "---\nalwaysApply: true\n---\nBe kind, always.\n");
    r = await run(repo.dir, await src.load());
    assert.equal(r.status, "ok", JSON.stringify(r.diagnostics));
    const second = await read(repo.dir, "AGENTS.md");
    assert.ok(second.startsWith("# Mine\n"));
    assert.ok(second.endsWith("Extra footer\n"));
    assert.ok(second.includes("Be kind, always.") && !second.includes("Be kind to todo-api"));

    // second run is a no-op
    r = await run(repo.dir, await src.load());
    assert.equal(r.counts.updated + r.counts.created, 0);
    assert.equal(await read(repo.dir, "AGENTS.md"), second);
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: edits inside the block are not overwritten without --overwrite-modified", async () => {
  const repo = await makeRepo({ "AGENTS.md": USER });
  const src = await makeSource(SRC);
  try {
    await run(repo.dir, await src.load());
    const text = (await read(repo.dir, "AGENTS.md")).replace("Be kind to todo-api users.", "Hand tweak.");
    await write(repo.dir, "AGENTS.md", text);
    await write(src.dir, "rules/general.md", "---\nalwaysApply: true\n---\nChanged.\n");
    let r = await run(repo.dir, await src.load());
    assert.ok(r.diagnostics.some((d) => d.code === "W-MODIFIED-SKIPPED"));
    assert.equal(await read(repo.dir, "AGENTS.md"), text);
    r = await run(repo.dir, await src.load(), { flags: { ...FLAGS, overwriteModified: true } });
    assert.ok(r.diagnostics.some((d) => d.code === "W-OVERWROTE-MODIFIED"));
    assert.ok((await read(repo.dir, "AGENTS.md")).includes("Changed."));
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: damaged markers skip the file with W-BLOCK-MARKERS and leave it byte-identical", async () => {
  const damaged = `${USER}\n${B}\nstale\n`;
  const repo = await makeRepo({ "AGENTS.md": damaged });
  const src = await makeSource(SRC);
  try {
    const r = await run(repo.dir, await src.load());
    assert.ok(r.diagnostics.some((d) => d.code === "W-BLOCK-MARKERS"), JSON.stringify(r.diagnostics));
    assert.equal(await read(repo.dir, "AGENTS.md"), damaged);
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: a block the user deleted is not re-inserted", async () => {
  const repo = await makeRepo({ "AGENTS.md": USER });
  const src = await makeSource(SRC);
  try {
    await run(repo.dir, await src.load());
    await write(repo.dir, "AGENTS.md", USER);
    const r = await run(repo.dir, await src.load());
    assert.ok(r.diagnostics.some((d) => d.code === "W-BLOCK-REMOVED"), JSON.stringify(r.diagnostics));
    assert.equal(await read(repo.dir, "AGENTS.md"), USER);
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: CRLF AGENTS.md stays CRLF", async () => {
  const crlf = "# acme-shop\r\n\r\nNotes.\r\n";
  const repo = await makeRepo({ "AGENTS.md": crlf }, false);
  const src = await makeSource(SRC);
  try {
    const r = await run(repo.dir, await src.load(), { allowNonGit: true });
    assert.equal(r.status, "ok", JSON.stringify(r.diagnostics));
    const out = await read(repo.dir, "AGENTS.md");
    assert.ok(out.startsWith(crlf));
    assert.ok(!/[^\r]\n/.test(out));
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: an AGENTS.md that does not exist is created with just the block", async () => {
  const repo = await makeRepo();
  const src = await makeSource(SRC);
  try {
    await run(repo.dir, await src.load());
    const out = await read(repo.dir, "AGENTS.md");
    assert.ok(out.startsWith(B));
    assert.ok(out.trimEnd().endsWith(E));
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("seed shadow: a generated CLAUDE.md stub is not created next to a hand-written AGENTS.md", async () => {
  const repo = await makeRepo({ "AGENTS.md": USER });
  const src = await makeSource({
    "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["claude"] }),
    "rules/general.md": "---\nalwaysApply: true\n---\nHi.\n",
  });
  try {
    const r = await run(repo.dir, await src.load(), { adapters: ["claude"], adapterOptions: {} });
    assert.ok(r.diagnostics.some((d) => d.code === "I-SEED-SHADOW"), JSON.stringify(r.diagnostics));
    await assert.rejects(read(repo.dir, "CLAUDE.md"));
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block: a BOM before the first-line marker does not break the pair", () => {
  const text = `\uFEFF${B}\nx\n${E}\n`;
  assert.equal(readBlock(text, "rulecast"), "x\n");
});

test("block e2e: a rule body that contains marker lines is refused with E-BLOCK-INVALID", async () => {
  const repo = await makeRepo({ "AGENTS.md": USER });
  const src = await makeSource({
    ...SRC,
    "rules/general.md": `---\nalwaysApply: true\n---\nExample:\n\n${B}\nfoo\n${E}\n`,
  });
  try {
    const r = await run(repo.dir, await src.load());
    assert.ok(JSON.stringify(r).includes("E-BLOCK-INVALID"), JSON.stringify(r.diagnostics));
    assert.equal(await read(repo.dir, "AGENTS.md"), USER);
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});

test("block e2e: switching AGENTS.md from seed to block does not duplicate the content", async () => {
  const repo = await makeRepo();
  const src = await makeSource(SRC);
  try {
    let r = await run(repo.dir, await src.load(), { adapterOptions: {} });
    assert.equal(r.status, "ok", JSON.stringify(r.diagnostics));
    const seeded = await read(repo.dir, "AGENTS.md");
    assert.ok(!seeded.includes(B));
    r = await run(repo.dir, await src.load());
    assert.ok(r.diagnostics.some((d) => d.code === "W-BLOCK-AFTER-SEED"), JSON.stringify(r.diagnostics));
    assert.equal(await read(repo.dir, "AGENTS.md"), seeded);
  } finally {
    await repo.cleanup();
    await src.cleanup();
  }
});
