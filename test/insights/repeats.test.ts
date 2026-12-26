// `repeats`: grouping of retyped instructions (design §18.4). All prompts are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "../../src/insights/redact.js";
import { clausesOf, RepeatsCollector, type Candidate } from "../../src/insights/repeats.js";
import { main } from "../../src/cli/main.js";
import { jsonl, Session, transcriptHome } from "../helpers/transcripts.js";

const day = (n: number): string => new Date(Date.UTC(2026, 5, 1 + n, 9)).toISOString();

/** One session per prompt, a day apart. */
function candidates(prompts: string[], minSessions = 3): Candidate[] {
  const c = new RepeatsCollector(undefined, new Date("2026-12-31T00:00:00Z"));
  prompts.forEach((p, i) => {
    const s = new Session(`s-${i}`).typed(day(i), p);
    for (const line of jsonl(s).split("\n")) if (line !== "") c.add(line, { sessionId: s.id });
  });
  return c.report(minSessions).candidates;
}

const NO_JIRA = [
  "Zkontroluj ten export faktur a nepiš nic do Jiry",
  "nic nepiš do jiry",
  "Projdi ty změny. Nepioš nic do jiry pls",
  "nekomentuj nic do Jiry!",
  "nic necomentuj do jiry, jen mi to řekni",
  "bez komentování do jiry",
  "nic nedávej do jiry",
  "Fix the cart total, but do not write anything to Jira",
  "dont comment anything in jira",
  "donbt comment anything to jira",
  "please don't post to Jira.",
  "Never add comments to jira",
];

test("differently worded and misspelled variants, Czech and English, are one candidate for a hook", () => {
  const found = candidates(NO_JIRA);
  assert.equal(found.length, 1, JSON.stringify(found, null, 1));
  const [c] = found as [Candidate];
  assert.equal(c.suggest, "hook");
  assert.equal(c.count, NO_JIRA.length);
  assert.equal(c.sessions, NO_JIRA.length);
  assert.equal(c.first, day(0));
  assert.equal(c.last, day(NO_JIRA.length - 1));
  assert.match(c.text, /jir[ay]/i);
  assert.equal(c.variants.length, 3);
  assert.equal(new Set([c.text, ...c.variants]).size, 4, "wordings are distinct");
});

test("the opposite request is a candidate of its own", () => {
  const found = candidates([...NO_JIRA.slice(0, 3), "napiš to do Jiry", "write it to jira", "Napiš komentář do jiry"]);
  assert.deepEqual(found.map((c) => [c.suggest, c.sessions]).sort(), [["hook", 3], ["skill", 3]]);
});

test("style and other prohibitions are rules, blockable actions hooks, repeated requests skills", () => {
  const suggest = (...p: string[]) => candidates(p).map((c) => c.suggest);
  assert.deepEqual(suggest("Stručně prosím", "napiš to stručně", "keep it brief"), ["rule"]);
  assert.deepEqual(suggest("odpověz česky", "napiš to v češtině", "Answer in Czech"), ["rule"]);
  assert.deepEqual(suggest("nic si nevymýšlej", "nevymýšlej si", "Nevymyslej si nic"), ["rule"]);
  assert.deepEqual(suggest("necommituj", "nic necommituj zatím", "do not commit yet"), ["hook"]);
  assert.deepEqual(suggest("zkontroluj changelog", "check the changelog", "zkontroluj ještě changelog"), ["skill"]);
  assert.deepEqual(suggest("always run the tests", "vždy spusť testy", "Always run tests"), ["rule"]);
});

test("a rare misspelling of a frequent word joins it", () => {
  const found = candidates([...Array.from({ length: 5 }, (_, i) => `zkontroluj changelog ${i}`), "zkontroluj chagelog"]);
  assert.deepEqual(found.map((c) => c.sessions), [6]);
});

test("unrelated prompts, statements, questions and code do not group", () => {
  assert.deepEqual(candidates(["Add a login page to todo-api", "Rename the cart module", "Why does the build fail?", "Přidej filtr objednávek"]), []);
  assert.deepEqual(candidates(["I don't write to jira", "we don't write to jira here", "it doesn't write to jira"]), []);
  assert.deepEqual(candidates(["proč nepíšeš nic do jiry?", "should it not write to jira?", "a nepíše to do jiry?"]), []);
  assert.deepEqual(clausesOf("if (!jira) { write(jira) }"), []);
  assert.deepEqual(clausesOf("```\ndo not write to jira\n```\n> do not write to jira"), []);
});

test("the same session, a fork of it and one long prompt count once", () => {
  const parent = new Session("s-parent").typed(day(0), "nepiš nic do jiry").typed(day(0), "fakt nic nepiš do jiry");
  const fork = new Session("s-fork").forkOf(parent).typed(day(1), "Nepiš nic do Jiry. A do Jiry nic nekomentuj.");
  const c = new RepeatsCollector(undefined, new Date("2026-12-31T00:00:00Z"));
  for (const s of [parent, fork]) for (const line of jsonl(s).trim().split("\n")) c.add(line, { sessionId: s.id });
  const r = c.report(2);
  assert.equal(r.prompts, 3);
  assert.deepEqual(r.candidates.map((x) => [x.sessions, x.count]), [[2, 3]]);
});

test("the result does not depend on the order the files are read in", () => {
  const all = [...NO_JIRA, "Stručně prosím", "napiš to stručně", "keep it brief", "commit and push", "Commit + push", "commitni to a pushni"];
  const read = (order: number[]) => {
    const c = new RepeatsCollector(undefined, new Date("2026-12-31T00:00:00Z"));
    for (const i of order) c.add(jsonl(new Session(`s-${i}`).typed(day(i), all[i] as string)).trim(), { sessionId: `s-${i}` });
    return c.report(3).candidates;
  };
  const order = all.map((_, i) => i);
  const once = read(order);
  assert.equal(once.length, 3);
  assert.deepEqual(read([...order].reverse()), once);
});

test("credentials are redacted, plain words are not", () => {
  for (const [text, secret] of [
    ["use token ghp_abcdefghijklmnop1234 for it", "ghp_abcdefghijklmnop1234"],
    ["heslo je Tajne123", "Tajne123"],
    ["password: hunter2", "hunter2"],
    ["https://bob:s3cret@example.com", "s3cret"],
    ["key 9f8a7b6c5d4e3f2a1b0c9d8e7f", "9f8a7b6c5d4e3f2a1b0c9d8e7f"],
  ] as const) {
    assert.ok(!redact(text).includes(secret), redact(text));
    assert.match(redact(text), /\[redacted\]/);
  }
  assert.equal(redact("nepiš nic do Jiry, internationalization stays"), "nepiš nic do Jiry, internationalization stays");
});

/* ---- the command ---------------------------------------------------------------------------------------------- */

async function cli(t: { env: NodeJS.ProcessEnv }, ...args: string[]) {
  const r = { code: 0, out: "", err: "" };
  const io = { cwd: process.cwd(), env: t.env, stdout: (s: string) => void (r.out += s), stderr: (s: string) => void (r.err += s) };
  r.code = await main(args, io as never);
  return r;
}

test("repeats reads typed text only and survives broken lines", async () => {
  const CANARY = "nepiš nic do kanárku";
  const sessions = [0, 1, 2].map((i) =>
    new Session(`s-${i}`)
      .typed(day(i), `nepiš nic do jiry <system-reminder>${CANARY}</system-reminder>`)
      .typed(day(i), `<pasted_content id="1">${CANARY}</pasted_content>`)
      .typed(day(i), CANARY, { isMeta: true })
      .typed(day(i), CANARY, { origin: { kind: "peer" } })
      .typed(day(i), CANARY, { isCompactSummary: true })
      .typed(day(i), `Background (from the session that started you):\n${CANARY}`)
      .answer(day(i), 50_000, [{ type: "text", text: CANARY }]),
  );
  const brief = jsonl(new Session("s-0").typed(day(0), CANARY));
  const t = await transcriptHome(sessions, {
    "C--work-acme-web/s-0/subagents/agent-a.jsonl": brief,
    "C--work-acme-web/s-1/subagents/agent-b.jsonl": brief,
    "C--work-acme-web/s-2/subagents/agent-c.jsonl": brief,
    "C--work-acme-web/broken.jsonl": '{"type":"user","message":\nnot json\n{"type":"user","message":{"content":[null,7,{"type":"text"}]},"timestamp":5}\n',
  });
  const r = await cli(t, "repeats", "--json");
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(r.out) as { ok: boolean; command: string; data: { experimental: boolean; minSessions: number; linesSkipped: number; candidates: Candidate[] } };
  assert.equal(doc.ok, true);
  assert.equal(doc.command, "repeats");
  assert.equal(doc.data.experimental, true);
  assert.equal(doc.data.minSessions, 3);
  assert.ok(doc.data.linesSkipped >= 2);
  assert.deepEqual(doc.data.candidates.map((c) => [c.text, c.suggest, c.sessions]), [["nepiš nic do jiry", "hook", 3]]);
  assert.ok(!r.out.includes("kanárku"));
  assert.match(r.err, /I-USAGE-EXPERIMENTAL/);

  const human = await cli(t, "repeats");
  assert.match(human.out, /"nepiš nic do jiry"\n\s+hook: 3 prompt\(s\) in 3 session\(s\), 2026-06-01 to 2026-06-03/);
});

test("repeats: window, threshold and usage errors", async () => {
  const t = await transcriptHome([0, 1, 2, 3].map((i) => new Session(`s-${i}`).typed(day(i), "nepiš nic do jiry")));
  const sessions = async (...args: string[]) => {
    const r = await cli(t, "repeats", "--json", ...args);
    assert.equal(r.code, 0, r.err);
    return (JSON.parse(r.out) as { data: { candidates: Candidate[] } }).data.candidates.map((c) => c.sessions);
  };
  assert.deepEqual(await sessions(), [4]);
  assert.deepEqual(await sessions("--min-sessions", "5"), []);
  assert.deepEqual(await sessions("--since", "2026-06-03", "--min-sessions", "2"), [2]);
  assert.deepEqual(await sessions("--until", "2026-06-03"), [3]);
  assert.match((await cli(t, "repeats", "--min-sessions", "9")).out, /Nothing was asked for in 9 or more sessions/);
  for (const bad of [["--min-sessions", "0"], ["--min-sessions", "x"], ["--since", "soon"], ["extra"], ["--since", "1d", "--until", "9d"]]) {
    const r = await cli(t, "repeats", "--json", ...bad);
    assert.equal(r.code, 2, bad.join(" "));
    const doc = JSON.parse(r.out) as { ok: boolean; command: string; error: { code: string } };
    assert.deepEqual([doc.ok, doc.command, doc.error.code], [false, "repeats", "E-USAGE"]);
  }
});
