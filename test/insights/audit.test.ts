// `rulecast audit` (design §18.3). Synthetic transcripts in temp homes only.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditDoc } from "../../src/cli/audit.js";
import { dist, errorKind } from "../../src/insights/audit.js";
import { runSkillsCli } from "../helpers/skills.js";
import { jsonl, Session, transcriptHome } from "../helpers/transcripts.js";

const CANARY = "CANARY-7f3a";

async function run(sessions: Session[], argv: string[] = [], extra: Record<string, string> = {}): Promise<{ doc: AuditDoc; human: string; stderr: string; raw: string }> {
  const t = await transcriptHome(sessions, extra);
  try {
    const j = await runSkillsCli(["audit", "--json", ...argv], { cwd: t.root, env: t.env });
    assert.equal(j.code, 0, j.stderr);
    const env = j.json as { schema: number; ok: boolean; command: string; data: AuditDoc };
    assert.deepEqual([env.schema, env.ok, env.command, env.data.experimental], [1, true, "audit", true]);
    const h = await runSkillsCli(["audit", ...argv], { cwd: t.root, env: t.env });
    assert.equal(h.code, 0);
    return { doc: env.data, human: h.stdout, stderr: j.stderr + h.stderr, raw: j.stdout };
  } finally {
    await t.cleanup();
  }
}

// now = 2026-06-30T12:00Z, so the default window starts on 2026-05-31 and the previous one on 2026-05-01.
const CUR = "2026-06-10T10:00:00.000Z";
const PREV = "2026-05-10T10:00:00.000Z";

test("sessions, context at start and at peak, and the previous period", async () => {
  const a = new Session("s-a").typed(CUR, "Add a cart page").answer(CUR, 40_000).answer("2026-06-10T11:00:00.000Z", 180_000);
  const b = new Session("s-b", "/work/todo-api").typed(PREV, "Fix the list").answer(PREV, 20_000).answer("2026-05-11T10:00:00.000Z", 90_000);
  // Started in the previous period, continued in this one: its start belongs to the previous period only.
  const c = new Session("s-c").typed(PREV, "Long task").answer(PREV, 30_000).typed(CUR, "Go on").answer(CUR, 120_000);
  const old = new Session("s-old").typed("2026-04-20T10:00:00.000Z", "Too old").answer("2026-04-20T10:00:00.000Z", 10_000);
  const { doc, human } = await run([a, b, c, old]);
  assert.equal(doc.current.since, "2026-05-31T12:00:00.000Z");
  assert.equal(doc.previous!.since, "2026-05-01T12:00:00.000Z");
  assert.equal(doc.previous!.until, doc.current.since);
  assert.deepEqual(doc.current.sessions, { count: 2, interactive: 2, prompts: 2, withSubagents: 0, withCompaction: 0 });
  assert.deepEqual(doc.previous!.sessions, { count: 2, interactive: 2, prompts: 2, withSubagents: 0, withCompaction: 0 });
  assert.deepEqual([doc.current.context.start.n, doc.current.context.start.max], [1, 40_000]);
  assert.deepEqual([doc.previous!.context.start.n, doc.previous!.context.start.max], [2, 30_000]);
  assert.equal(doc.current.context.peak.max, 180_000);
  assert.match(human, /Context at start, median\s+40k\s+20k\s+\+100%/);
});

test("without older transcripts there is no previous period, and an incomplete one is said to be so", async () => {
  const only = new Session("s-a").typed(CUR, "Hello").answer(CUR, 40_000);
  const none = await run([only]);
  assert.equal(none.doc.previous, null);
  assert.match(none.human, /Nothing to compare with/);
  const partial = await run([only, new Session("s-b").typed("2026-05-25T10:00:00.000Z", "Hi").answer("2026-05-25T10:00:00.000Z", 1000)]);
  assert.match(partial.human, /period before is incomplete: the oldest line is from 2026-05-25/);
  const empty = await run([]);
  assert.equal(empty.doc.current.sessions.count, 0);
  assert.equal(empty.doc.filesRead, 0);
});

test("--since and --until bound the window; an --until date includes that day", async () => {
  const s = new Session("s-a");
  for (const d of ["09", "10", "11", "12"]) s.typed(new Date(2026, 5, Number(d), 23, 30).toISOString(), `Day ${d}`);
  const { doc } = await run([s], ["--since", "2026-06-10", "--until", "2026-06-11"]);
  assert.equal(doc.current.sessions.prompts, 2);
  assert.equal(doc.current.since, new Date(2026, 5, 10).toISOString());
  assert.equal(doc.current.until, new Date(2026, 5, 12).toISOString());
  assert.equal(doc.previous!.sessions.prompts, 1);
  const future = await run([s], ["--since", "2026-06-10", "--until", "2026-12-31"]);
  assert.equal(future.doc.current.until, "2026-06-30T12:00:00.000Z", "never later than now");
});

test("bad windows and arguments are usage errors with an audit envelope", async () => {
  const t = await transcriptHome([]);
  try {
    for (const argv of [["--since", "yesterday"], ["--until", "soon"], ["--since", "2026-06-11", "--until", "2026-06-10"], ["--since", "2027-01-01"], ["extra"], ["--bogus"]]) {
      const r = await runSkillsCli(["audit", "--json", ...argv], { cwd: t.root, env: t.env });
      assert.equal(r.code, 2, argv.join(" "));
      const doc = r.json as { ok: boolean; command: string; error: { code: string } };
      assert.deepEqual([doc.ok, doc.command, doc.error.code], [false, "audit", "E-USAGE"], argv.join(" "));
    }
  } finally {
    await t.cleanup();
  }
});

test("compactions by month and size, automatic and manual", async () => {
  const s = new Session("s-a").answer(CUR, 50_000).compact("2026-06-01T10:00:00.000Z", 148_000).compact("2026-06-02T10:00:00.000Z", 152_000).compact("2026-06-03T10:00:00.000Z", 349_000, "manual");
  const p = new Session("s-b").answer(PREV, 50_000).compact("2026-05-20T10:00:00.000Z", 340_000);
  const { doc, human } = await run([s, p]);
  const c = doc.current.compactions;
  assert.deepEqual([c.auto, c.manual, c.size.median], [2, 1, 152_000]);
  assert.deepEqual(c.byMonth, [
    { month: "2026-06", size: 150_000, auto: 2, manual: 0 },
    { month: "2026-06", size: 350_000, auto: 0, manual: 1 },
  ]);
  assert.equal(doc.previous!.compactions.auto, 1);
  assert.equal(doc.current.sessions.withCompaction, 1);
  assert.match(human, /2026-06\s+~150k\s+2\s+0/);
});

test("cost counts each increase once, at its time; a fork adds only its own part", async () => {
  // Before the window 2 USD, inside 2 -> 5 -> 9.
  const parent = new Session("s-parent").answer(PREV, 1000).cost(2).answer("2026-06-05T10:00:00.000Z", 1000).cost(5).cost(5).answer(CUR, 1000).cost(9);
  const mid = parent.lines.findIndex((l) => l["totalCostUSD"] === 5) + 1;
  const head = new Session("s-parent");
  head.lines.push(...parent.lines.slice(0, mid));
  // Forked at 5 USD. One name sorts before the parent and one after: the order of files must not matter.
  const forkA = new Session("s-a-fork").forkOf(head).answer(CUR, 80_000).cost(6);
  const forkZ = new Session("s-z-fork").forkOf(head).answer(CUR, 80_000).cost(7.5);
  const { doc } = await run([parent, forkA, forkZ]);
  assert.equal(doc.previous!.cost.usd, 2);
  assert.equal(doc.current.cost.usd, 3 + 4 + 1 + 2.5);
  assert.deepEqual(doc.current.cost.top.map((r) => [r.session, r.usd]), [["s-parent", 7], ["s-z-fork", 2.5], ["s-a-fork", 1]]);
  assert.equal(doc.current.cost.sessionsWithCost, 3);
  // Copied lines are not counted again, and a fork has no context "at start".
  assert.equal(doc.current.sessions.count, 3);
  assert.equal(doc.current.context.start.n, 0);
  assert.equal(doc.previous!.context.start.n, 1);
});

test("tool errors by kind and tool, subagents of a workflow included", async () => {
  const main = new Session("s-a")
    .tool(CUR, "Read", { file_path: "/x" }, "File does not exist.")
    .tool(CUR, "Bash", { command: "npm test" }, "Exit code 1\nassertion failed")
    .tool(CUR, "Bash", { command: "ls" });
  const sub = new Session("s-a").tool(CUR, "Bash", { command: "frob" }, "Exit code 127\nfrob: command not found");
  const deep = new Session("s-a").tool(CUR, "Edit", { file_path: "a.ts" }, "String to replace not found in file.");
  const { doc, human } = await run([main], [], {
    "C--work-acme-web/s-a/subagents/agent-1.jsonl": jsonl(sub),
    "C--work-acme-web/s-a/subagents/workflows/wf-1/agent-2.jsonl": jsonl(deep),
    "C--work-acme-web/s-a/subagents/a/b/c/too-deep.jsonl": jsonl(new Session("s-a").tool(CUR, "Bash", {}, "nope")),
  });
  const e = doc.current.errors;
  assert.deepEqual([e.toolCalls, e.total], [5, 4]);
  assert.deepEqual(new Map(e.kinds.map((k) => [k.kind, k.count])), new Map([["edit text not found or not unique", 1], ["file or path missing", 1], ["other non-zero exit", 1], ["program or module missing", 1]]));
  assert.deepEqual(e.tools[0], { tool: "Bash", count: 2 });
  assert.equal(doc.current.sessions.count, 1);
  assert.equal(doc.current.sessions.withSubagents, 1);
  assert.match(human, /Tool errors\s+4 \(80\.0%\)/);
});

test("error kinds: the specific pattern wins", () => {
  assert.equal(errorKind("The user doesn't want to proceed with this tool use."), "rejected by the user");
  assert.equal(errorKind("PreToolUse:Bash hook error: timed out"), "blocked by a hook");
  assert.equal(errorKind("fatal: not a git repository"), "git");
  assert.equal(errorKind("Exit code 3"), "other non-zero exit");
  assert.equal(errorKind(""), "other");
});

test("coding sessions that committed without a check", async () => {
  const edits = (s: Session, dir: string, n = 3) => {
    for (let i = 0; i < n; i++) s.tool(CUR, "Edit", { file_path: `${dir}/f${i}.ts` });
    return s;
  };
  const commit = { command: "git commit -m 'Fix eslint warnings'" };
  const { doc, human } = await run([
    edits(new Session("s-unchecked"), "C:\\work\\acme-web\\.claude\\worktrees\\cart\\src").tool(CUR, "Bash", commit),
    edits(new Session("s-checked"), "/work/acme-web/src").tool(CUR, "Bash", { command: "npm test" }).tool(CUR, "Bash", commit),
    edits(new Session("s-no-commit"), "/work/acme-web/src"),
    edits(new Session("s-touch"), "/work/acme-web/src", 2).tool(CUR, "Bash", commit),
    edits(new Session("s-config"), "/work/acme-web/.claude/hooks").tool(CUR, "Bash", commit),
    new Session("s-docs").tool(CUR, "Write", { file_path: "a.md" }).tool(CUR, "Write", { file_path: "b.md" }).tool(CUR, "Write", { file_path: "c.md" }).tool(CUR, "Bash", commit),
  ]);
  const v = doc.current.verification;
  assert.deepEqual([v.codeSessions, v.committed, v.unchecked], [3, 2, 1]);
  assert.deepEqual(v.sessions, [{ session: "s-unchecked", project: "acme-web", first: CUR, codeEdits: 3, commits: 1 }]);
  assert.match(human, /s-unchecked\s+acme-web\s+2026-06-10\s+3\s+1/);
});

test("a check run by a subagent counts for its session", async () => {
  const s = new Session("s-a");
  for (const f of ["a.ts", "b.ts", "c.ts"]) s.tool(CUR, "Write", { file_path: `/work/${f}` });
  s.tool(CUR, "Bash", { command: "git commit -m x" });
  const { doc } = await run([s], [], { "C--work-acme-web/s-a/subagents/agent-1.jsonl": jsonl(new Session("s-a").tool(CUR, "Bash", { command: "npx tsc --noEmit" })) });
  assert.equal(doc.current.verification.unchecked, 0);
});

test("only prompts typed by a person count", async () => {
  const s = new Session("s-a").answer(CUR, 1000);
  s.typed(CUR, "<system-reminder>note</system-reminder>\nFix the cart");
  s.typed(CUR, "<command-message>deploy</command-message>\n<command-name>/deploy</command-name>");
  s.typed(CUR, "A notification", { origin: { kind: "task-notification" } });
  s.typed(CUR, "Meta", { isMeta: true });
  s.typed(CUR, "Summary", { isCompactSummary: true });
  s.typed(CUR, "Background (from the session that started this one): do it", { origin: undefined });
  s.typed(CUR, "[Request interrupted by user]", { origin: undefined });
  s.typed(CUR, "Typed in an older version", { origin: undefined });
  s.typed(CUR, "Written by someone else", { textAuthors: [{ author: "other", block: 0, from: 0, to: 23 }] });
  const { doc } = await run([s]);
  assert.equal(doc.current.sessions.prompts, 3);
});

test("broken and unknown lines never crash; too many of them warn", async () => {
  const junk = ["{", "[]", "null", "42", '"text"', "{}", '{"type":7}'];
  const odd = [
    { type: "assistant" }, { type: "assistant", timestamp: CUR, message: "x" }, { type: "assistant", timestamp: CUR, message: { content: [null, 3, { type: "tool_use" }], usage: { input_tokens: "9" } } },
    { type: "user", timestamp: "never", message: { content: "x" } }, { type: "user", timestamp: CUR, message: { content: [{ type: "tool_result", is_error: true }] } },
    { type: "system", subtype: "compact_boundary", timestamp: CUR }, { type: "cost-state", totalCostUSD: "1" }, { type: "cost-state", totalCostUSD: -4 }, { type: "future-type", timestamp: CUR, x: { y: 1 } },
    { type: "user", timestamp: CUR, message: { content: "hi" }, textAuthors: [{ author: "other", block: "a", from: null }], origin: 5 },
  ].map((l) => JSON.stringify(l));
  const { doc, stderr } = await run([], [], { "p/s-x.jsonl": `${[...junk, ...odd].join("\n")}\n{"type":"user","half` });
  assert.equal(doc.linesRead, junk.length + odd.length);
  assert.equal(doc.linesSkipped, junk.length);
  assert.equal(doc.current.compactions.auto, 1);
  assert.deepEqual(doc.current.compactions.byMonth, [{ month: "2026-06", size: 0, auto: 1, manual: 0 }]);
  assert.deepEqual(doc.current.errors.tools, [{ tool: "?", count: 1 }]);
  assert.match(stderr, /I-USAGE-EXPERIMENTAL: `audit` is experimental/);
  assert.match(stderr, /W-USAGE-FORMAT/);
});

test("no private text reaches the report", async () => {
  const s = new Session("s-a", `C:\\${CANARY}\\work\\acme-web`)
    .typed(CUR, `Fix ${CANARY}`)
    .push({ type: "custom-title", customTitle: CANARY, sessionId: "s-a" })
    .tool(CUR, "Bash", { command: `echo ${CANARY}` }, `Exit code 1 ${CANARY}`)
    .tool(CUR, "Edit", { file_path: `C:\\${CANARY}\\a.ts` })
    .tool(CUR, "Edit", { file_path: `C:\\${CANARY}\\b.ts` })
    .tool(CUR, "Edit", { file_path: `C:\\${CANARY}\\c.ts` })
    .tool(CUR, "Bash", { command: `git commit -m ${CANARY}` })
    .cost(3);
  const r = await run([s]);
  assert.equal(r.doc.current.verification.unchecked, 1);
  assert.equal(r.doc.current.cost.usd, 3);
  assert.ok(!(r.raw + r.human + r.stderr).includes(CANARY));
});

test("terminal control characters in a project name are stripped from the human report", async () => {
  const s = new Session("s-a", "/work/evil\u001b[31m").answer(CUR, 1000).cost(1);
  const { human } = await run([s]);
  assert.ok(!human.includes("\u001b"));
});

test("dist is nearest rank", () => {
  assert.deepEqual(dist([]), { n: 0, median: 0, p75: 0, p90: 0, max: 0 });
  assert.deepEqual(dist([4, 1, 3, 2]), { n: 4, median: 2, p75: 3, p90: 4, max: 4 });
});
