// S11: `skills usage` (design §17.11, T-SKL-21 to T-SKL-25). Fictional projects only; temp homes only.
import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, stat, utimes, writeFile, open } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runSkillsUsageWith } from "../../src/cli/skills/usage.js";
import { parseCommandLine } from "../../src/cli/options.js";
import type { Run } from "../../src/cli/run-context.js";
import type { Inventory, SkillsEnv, UsageEvent } from "../../src/skills/model.js";
import { MAX_LINE_BYTES, readBoundedLines, readUsage } from "../../src/skills/transcripts.js";
import { aggregateUsage, formatSuspect, parseSince, parseTranscriptLine } from "../../src/skills/usage.js";
import { itest, makeEntry, makeInventory, runSkillsCli, tmpSkillsEnv, type TmpSkillsEnv } from "../helpers/skills.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/transcripts/projects", import.meta.url));
const CANARY = "CANARY-7f3a";

function inventory(): Inventory {
  return makeInventory([
    makeEntry({ name: "deploy" }),
    makeEntry({ name: "review", scope: "project", root: "/tmp/acme-web/.claude/skills", repo: "/tmp/acme-web" }),
    makeEntry({ name: "idle" }),
    makeEntry({ name: "plug:lint", scope: "plugin", root: "/tmp/plugins/plug/skills", plugin: "plug" }),
  ]);
}

const when = (iso: string) => new Date(iso);

/** Copies the committed fixtures into the fake Claude home and pins mtimes. */
async function withFixtures(extra: Record<string, string> = {}): Promise<TmpSkillsEnv> {
  const t = await tmpSkillsEnv({ RULECAST_NOW: "2026-12-13T00:00:00.000Z", ...extra });
  const projects = join(t.claudeHome, "projects");
  await cp(FIXTURES, projects, { recursive: true });
  const pin: Array<[string, string]> = [
    [join("acme-web", "s-0001.jsonl"), "2026-12-09T09:00:00Z"],
    [join("acme-web", "s-0001", "subagents", "agent-a1.jsonl"), "2026-12-11T12:00:00Z"],
    [join("acme-web", "s-0001.orphaned-1.jsonl"), "2026-12-09T09:00:00Z"],
    [join("acme-web", "s-0001.jsonl.superseded-2"), "2026-12-09T09:00:00Z"],
    [join("todo-api", "s-0002.jsonl"), "2026-12-12T08:00:00Z"],
  ];
  for (const [rel, iso] of pin) await utimes(join(projects, rel), when(iso), when(iso));
  return t;
}

const ev = (skill: string, at: string, session = "aaaaaaaaaaaa"): UsageEvent => ({ at, session, skill, via: "tool" });

function run(argv: string[]): Run {
  const p = parseCommandLine(argv);
  assert.equal(p.kind, "run");
  return p as Run;
}

async function cli(t: TmpSkillsEnv, argv: string[], inv: Inventory | null = inventory()) {
  let stdout = "";
  let stderr = "";
  const io = { stdout: (s: string) => (stdout += s), stderr: (s: string) => (stderr += s), cwd: t.root, env: t.env };
  const code = await runSkillsUsageWith(run(argv), io, t.skills, inv ?? undefined);
  return { code, stdout, stderr };
}

async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await allFiles(p)));
    else out.push(p);
  }
  return out;
}

// T-SKL-21

test("T-SKL-21 parseTranscriptLine reads Skill tool_use and <command-name>, nothing else", () => {
  const ctx = { session: "0123456789ab" };
  const tool = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-08T09:05:00.000Z",
    cwd: "C:\\work\\acme-web",
    message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "review", args: "x" } }] },
  });
  assert.deepEqual(parseTranscriptLine(tool, ctx), [{ at: "2026-12-08T09:05:00.000Z", session: "0123456789ab", project: "acme-web", skill: "review", via: "tool" }]);

  const slash = JSON.stringify({ type: "user", timestamp: "2026-12-08T09:00:00Z", cwd: "/home/dev/todo-api/", message: { content: "<command-name>/deploy</command-name>" } });
  assert.deepEqual(parseTranscriptLine(slash, ctx), [{ at: "2026-12-08T09:00:00.000Z", session: "0123456789ab", project: "todo-api", skill: "deploy", via: "slash" }]);

  const blocks = JSON.stringify({ type: "user", timestamp: "2026-12-08T09:00:00Z", message: { content: [{ type: "text", text: "go <command-name>review</command-name>" }] } });
  assert.equal((parseTranscriptLine(blocks, { ...ctx, project: "fallback" }) as UsageEvent[])[0]?.project, "fallback");

  // Not skill uses: other tools, tool results quoting the tag, plain text.
  const other = JSON.stringify({ type: "assistant", timestamp: "2026-12-08T09:00:00Z", message: { content: [{ type: "tool_use", name: "Bash", input: { skill: "deploy" } }] } });
  const quoted = JSON.stringify({ type: "user", timestamp: "2026-12-08T09:00:00Z", message: { content: [{ type: "tool_result", content: "<command-name>/deploy</command-name>" }] } });
  assert.deepEqual(parseTranscriptLine(other, ctx), []);
  assert.deepEqual(parseTranscriptLine(quoted, ctx), []);
  assert.deepEqual(parseTranscriptLine(JSON.stringify({ type: "file-history-snapshot" }), ctx), []);
});

test("T-SKL-21 the event carries only the allowed keys", () => {
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-08T09:05:00.000Z",
    cwd: `C:\\work\\${CANARY}\\acme-web`,
    sessionId: CANARY,
    message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "review", args: CANARY } }] },
  });
  const events = parseTranscriptLine(line, { session: "0123456789ab" }) as UsageEvent[];
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0] as UsageEvent).sort(), ["at", "project", "session", "skill", "via"]);
  assert.ok(!JSON.stringify(events).includes(CANARY));
});

test("T-SKL-21 fixtures: tool, slash, subagent counted; set-aside copies skipped", async () => {
  const t = await withFixtures();
  try {
    const r = await readUsage(t.skills, { cache: false, inv: inventory() });
    assert.equal(r.experimental, true);
    assert.equal(r.filesRead, 3); // main + subagent + todo-api; orphaned/superseded skipped
    assert.equal(r.linesRead, 11);
    assert.equal(r.linesSkipped, 0);
    assert.equal(r.unknown, 1);
    assert.deepEqual(
      r.rows.map((x) => [x.name, x.count, x.sessions, x.lastUsed]),
      [
        ["deploy", 3, 2, "2026-12-12T07:30:00.000Z"],
        ["review", 3, 2, "2026-12-12T07:40:00.000Z"],
      ],
    );
    assert.equal(r.oldest, "2026-12-08T09:00:00.000Z");
    assert.deepEqual(r.unused, ["idle", "plug:lint"]);
    assert.ok(r.rows.every((x) => x.entry !== undefined));
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-21 a missing projects folder is an empty report", async () => {
  const t = await tmpSkillsEnv();
  try {
    const r = await readUsage(t.skills, { cache: false, inv: inventory() });
    assert.equal(r.filesRead, 0);
    assert.deepEqual(r.rows, []);
    assert.deepEqual(r.unused, ["idle", "deploy", "plug:lint", "review"].sort());
  } finally {
    await t.cleanup();
  }
});

// T-SKL-22

test("T-SKL-22 unknown shapes are skipped; unknown types are understood", () => {
  const ctx = { session: "0123456789ab" };
  assert.equal(parseTranscriptLine("not json", ctx), "skip");
  assert.equal(parseTranscriptLine("[1,2]", ctx), "skip");
  assert.equal(parseTranscriptLine('{"no":"type"}', ctx), "skip");
  assert.equal(parseTranscriptLine('{"type":"assistant","message":"flat"}', ctx), "skip");
  assert.equal(parseTranscriptLine('{"type":"assistant","message":{"content":42}}', ctx), "skip");
  // A skill use without a usable timestamp cannot be placed in a window.
  assert.equal(parseTranscriptLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"x"}}]}}', ctx), "skip");
  assert.deepEqual(parseTranscriptLine('{"type":"queue-operation","operation":"enqueue"}', ctx), []);
});

async function transcriptHome(lines: string[]): Promise<TmpSkillsEnv> {
  const t = await tmpSkillsEnv();
  const dir = join(t.claudeHome, "projects", "acme-web");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "s-0009.jsonl"), `${lines.join("\n")}\n`);
  return t;
}

const GOOD = JSON.stringify({ type: "assistant", timestamp: "2026-12-10T10:00:00Z", message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "deploy" } }] } });

test("T-SKL-22 over 20% skipped gives W-USAGE-FORMAT, at most 20% does not", async () => {
  const bad = await transcriptHome([...Array(7).fill(GOOD), "garbage", "{broken", '{"type":"user"}']);
  const ok = await transcriptHome([...Array(8).fill(GOOD), "garbage", '{"type":"queue-operation"}']);
  try {
    const rb = await readUsage(bad.skills, { cache: false, inv: inventory() });
    assert.equal(rb.linesRead, 10);
    assert.equal(rb.linesSkipped, 3);
    assert.equal(formatSuspect(rb), true);
    assert.equal(rb.rows[0]?.count, 7); // partial, never wrong
    const cb = await cli(bad, ["skills", "usage"]);
    assert.equal(cb.code, 0);
    assert.match(cb.stderr, /W-USAGE-FORMAT/);
    assert.match(cb.stderr, /I-USAGE-EXPERIMENTAL/);

    const ro = await readUsage(ok.skills, { cache: false, inv: inventory() });
    assert.equal(ro.linesSkipped, 1);
    assert.equal(formatSuspect(ro), false);
    const co = await cli(ok, ["skills", "usage"]);
    assert.doesNotMatch(co.stderr, /W-USAGE-FORMAT/);
    assert.match(co.stderr, /I-USAGE-EXPERIMENTAL/);
  } finally {
    await bad.cleanup();
    await ok.cleanup();
  }
});

// T-SKL-23

test("T-SKL-23 empty window", async () => {
  const t = await withFixtures();
  try {
    const r = await cli(t, ["skills", "usage", "--json", "--since", "2027-01-01"]);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.ok, true);
    assert.equal(doc.command, "skills usage");
    assert.equal(doc.data.experimental, true);
    assert.equal(doc.data.filesRead, 0);
    assert.deepEqual(doc.data.rows, []);
    assert.equal(doc.data.unused.length, 4);
    const human = await cli(t, ["skills", "usage", "--since", "2027-01-01"]);
    assert.match(human.stdout, /No skill uses found/);
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-23 --since: date is local midnight, Nd is N x 24 h; mtime skips old files", async () => {
  const t = await withFixtures();
  try {
    const d = await readUsage(t.skills, { since: parseSince("2026-12-10", t.skills.now()), cache: false, inv: inventory() });
    assert.equal(d.since, new Date(2026, 11, 10).toISOString());
    assert.equal(d.filesRead, 2); // s-0001.jsonl (mtime 12-09) skipped
    assert.deepEqual(d.rows.map((x) => [x.name, x.count]), [["deploy", 2], ["review", 1]]);

    assert.equal(parseSince("1d", t.skills.now()).toISOString(), "2026-12-12T00:00:00.000Z");
    assert.equal(parseSince("30d", t.skills.now()).toISOString(), "2026-11-13T00:00:00.000Z");
    const one = await cli(t, ["skills", "usage", "--json", "--since", "1d"]);
    const doc = JSON.parse(one.stdout);
    assert.equal(doc.data.since, "2026-12-12T00:00:00.000Z");
    assert.equal(doc.data.filesRead, 1);
    assert.deepEqual(doc.data.rows.map((x: { name: string; count: number }) => [x.name, x.count]), [["deploy", 1], ["review", 1]]);

    // Events inside a read file are filtered too: s-0001's subagent file has one event on 12-11.
    const mid = await readUsage(t.skills, { since: when("2026-12-11T13:00:00Z"), cache: false, inv: inventory() });
    assert.equal(mid.filesRead, 1);
    assert.throws(() => parseSince("yesterday", t.skills.now()), /--since/);
    assert.throws(() => parseSince("2026-02-31", t.skills.now()), /--since/);
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-23 the partial last line of a file is ignored", async () => {
  const t = await withFixtures();
  try {
    const file = join(t.claudeHome, "projects", "todo-api", "s-0002.jsonl");
    await writeFile(file, `${await readFile(file, "utf8")}${GOOD.slice(0, GOOD.length - 5)}`);
    const r = await readUsage(t.skills, { cache: false, inv: inventory() });
    assert.equal(r.linesRead, 11);
    assert.equal(r.linesSkipped, 0);
    assert.equal(r.rows.find((x) => x.name === "deploy")?.count, 3);

    // A final complete line without a newline is also unfinished, by the same rule.
    await writeFile(file, `${await readFile(file, "utf8")}\n${GOOD}`);
    const r2 = await readUsage(t.skills, { cache: false, inv: inventory() });
    assert.equal(r2.rows.find((x) => x.name === "deploy")?.count, 3);
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-23 --cache reuses unchanged files and invalidates changed ones", async () => {
  const t = await withFixtures();
  try {
    const first = await cli(t, ["skills", "usage", "--json", "--cache"]);
    const cacheFiles = await allFiles(join(t.root, "cache"));
    assert.equal(cacheFiles.length, 1);
    const second = await cli(t, ["skills", "usage", "--json", "--cache"]);
    assert.equal(second.stdout, first.stdout);

    const file = join(t.claudeHome, "projects", "todo-api", "s-0002.jsonl");
    const more = JSON.stringify({ type: "assistant", timestamp: "2026-12-12T09:00:00Z", message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "idle" } }] } });
    await writeFile(file, `${await readFile(file, "utf8")}${more}\n`);
    const third = JSON.parse((await cli(t, ["skills", "usage", "--json", "--cache"])).stdout);
    assert.equal(third.data.rows.find((x: { name: string }) => x.name === "idle")?.count, 1);

    // Without --cache nothing is written or read.
    const t2 = await withFixtures();
    try {
      await cli(t2, ["skills", "usage", "--json"]);
      assert.deepEqual(await allFiles(join(t2.root, "cache")), []);
    } finally {
      await t2.cleanup();
    }
  } finally {
    await t.cleanup();
  }
});

// T-SKL-24

test("T-SKL-24 privacy canary: nothing from a transcript text field reaches any output or the cache", async () => {
  const t = await withFixtures();
  try {
    // Canary also in a project folder name and a session file name.
    const dir = join(t.claudeHome, "projects", `${CANARY}-proj`);
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      uuid: `${CANARY}-uuid`,
      sessionId: `${CANARY}-session`,
      timestamp: "2026-12-12T10:00:00Z",
      cwd: `/home/dev/${CANARY}-dir`,
      message: { content: [{ type: "text", text: CANARY }, { type: "tool_use", name: "Skill", input: { skill: `${CANARY}-skill`, args: CANARY } }, { type: "tool_use", name: "Skill", input: { skill: "deploy", args: CANARY } }] },
    });
    await writeFile(join(dir, `${CANARY}-session.jsonl`), `${line}\n${CANARY} not json at all\n`);
    const out: string[] = [];
    for (const argv of [["skills", "usage", "--json", "--cache"], ["skills", "usage", "--cache"], ["skills", "usage", "--json", "--since", "2026-12-01"]]) {
      const r = await cli(t, argv);
      assert.equal(r.code, 0);
      out.push(r.stdout, r.stderr);
      const doc = argv.includes("--json") ? JSON.parse(r.stdout) : undefined;
      if (doc) {
        assert.ok(doc.data.unknown >= 2, "names outside the inventory are only counted");
        assert.ok(!doc.data.rows.some((x: { name: string }) => x.name.includes("CANARY")));
      }
    }
    for (const text of out) assert.ok(!text.includes(CANARY), "canary leaked into stdout or stderr");
    assert.ok(!out.join("").includes("canary-7f3a"));
    for (const f of [...(await allFiles(join(t.root, "cache"))), ...(await allFiles(join(t.root, "state")))]) {
      const body = (await readFile(f, "utf8")).toLowerCase();
      assert.ok(!body.includes(CANARY.toLowerCase()), `canary leaked into ${f}`);
      assert.ok(!body.includes("s-0001"), "raw session id in cache");
      assert.ok(!body.includes("secret"), "unknown skill name in cache");
    }
    // No inventory at all: every use is unknown, still no name.
    const bare = await cli(t, ["skills", "usage", "--json"], null);
    const doc = JSON.parse(bare.stdout);
    assert.deepEqual(doc.data.rows, []);
    assert.ok(doc.data.unknown >= 8);
    assert.ok(!bare.stdout.includes(CANARY));
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-24 aggregateUsage never reports a name outside the inventory", () => {
  const r = aggregateUsage([ev("deploy", "2026-12-10T10:00:00Z"), ev("Deploy", "2026-12-11T10:00:00Z", "bbbbbbbbbbbb"), ev(`${CANARY}-x`, "2026-12-10T10:00:00Z")], inventory(), undefined);
  assert.equal(r.unknown, 1);
  assert.deepEqual(r.rows.map((x) => [x.name, x.count, x.sessions]), [["deploy", 2, 2]]);
  assert.ok(!JSON.stringify(r).includes(CANARY));
  const none = aggregateUsage([ev("deploy", "2026-12-10T10:00:00Z")], undefined);
  assert.equal(none.unknown, 1);
  assert.deepEqual(none.rows, []);
});

test("T-SKL-24 human output strips terminal control characters from names", async () => {
  const t = await withFixtures();
  try {
    const inv = makeInventory([makeEntry({ name: "dep\u001b[31mloy" }), makeEntry({ name: "review" })]);
    const r = await cli(t, ["skills", "usage"], inv);
    assert.ok(!r.stdout.includes("\u001b"));
    assert.ok(!r.stderr.includes("\u001b"));
  } finally {
    await t.cleanup();
  }
});

// T-SKL-25

test("T-SKL-25 a 50 MB line is discarded within a fixed memory bound", async () => {
  const t = await tmpSkillsEnv();
  try {
    const dir = join(t.claudeHome, "projects", "acme-web");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "s-0025.jsonl");
    const fh = await open(file, "w");
    try {
      await fh.write(`${GOOD}\n`);
      const chunk = Buffer.alloc(1024 * 1024, "x");
      await fh.write('{"type":"user","message":{"content":"');
      for (let i = 0; i < 50; i++) await fh.write(chunk);
      await fh.write('"}}\n');
      await fh.write(`${GOOD}\n`);
    } finally {
      await fh.close();
    }
    assert.ok((await stat(file)).size > 50 * 1024 * 1024);

    const started = Date.now();
    const lines: Array<string | undefined> = [];
    const stats = await readBoundedLines(file, (l) => lines.push(l === undefined ? undefined : l.slice(0, 5)));
    assert.equal(stats.lines, 3);
    assert.equal(stats.oversize, 1);
    assert.ok(stats.maxBuffered <= MAX_LINE_BYTES, `buffered ${stats.maxBuffered}`);
    assert.equal(lines[1], undefined);

    const before = process.memoryUsage().arrayBuffers;
    const r = await readUsage(t.skills, { cache: false, inv: inventory() });
    assert.equal(r.linesRead, 3);
    assert.equal(r.linesSkipped, 1);
    assert.equal(r.rows[0]?.count, 2);
    assert.ok(process.memoryUsage().arrayBuffers - before < 32 * 1024 * 1024, "buffers grew with the line size");
    assert.ok(Date.now() - started < 20000, "too slow for CI");
  } finally {
    await t.cleanup();
  }
});

test("readBoundedLines: CRLF, blank lines, UTF-8, an oversized line without a newline at EOF", async () => {
  const t = await tmpSkillsEnv();
  try {
    const file = join(t.root, "x.jsonl");
    await writeFile(file, Buffer.concat([Buffer.from("a\r\n\nb\u00e9\n"), Buffer.alloc(300, "z"), Buffer.from("\nrest")]));
    const got: Array<string | undefined> = [];
    const stats = await readBoundedLines(file, (l) => got.push(l), 100);
    assert.deepEqual(got, ["a", "", "b\u00e9", undefined]);
    assert.equal(stats.oversize, 1);
  } finally {
    await t.cleanup();
  }
});

// CLI end to end (needs S9's discovery)

itest("skills usage runs end to end over real discovery", async () => {
  const t = await withFixtures();
  try {
    const r = await runSkillsCli(["skills", "usage", "--json"], { cwd: t.root, env: t.env });
    assert.equal(r.code, 0);
    assert.match(r.stderr, /I-USAGE-EXPERIMENTAL/);
    assert.equal((r.json as { data: { experimental: boolean } }).data.experimental, true);
  } finally {
    await t.cleanup();
  }
});

test("human output lists rows, unused names and the experimental note", async () => {
  const t = await withFixtures();
  try {
    const r = await cli(t, ["skills", "usage"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /SKILL\s+USES\s+SESSIONS\s+LAST USED/);
    assert.match(r.stdout, /deploy\s+3\s+2\s+2026-12-12/);
    assert.match(r.stdout, /Unused in the window \(2\): idle, plug:lint/);
    assert.match(r.stdout, /1 use\(s\) of names not in the inventory/);
    assert.match(r.stderr, /I-USAGE-EXPERIMENTAL/);
    const j = await cli(t, ["skills", "usage", "--json"]);
    assert.match(j.stderr, /I-USAGE-EXPERIMENTAL/);
    assert.equal(JSON.parse(j.stdout).data.experimental, true);
  } finally {
    await t.cleanup();
  }
});

export type { SkillsEnv };
