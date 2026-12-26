// `rulecast repeats` (experimental), design §18.4.
import { RepeatsCollector, type Candidate, type RepeatsReport } from "../insights/repeats.js";
import { parseWindow } from "../insights/window.js";
import { skillsEnv } from "../skills/env.js";
import { jsonLine, okDoc } from "../skills/envelope.js";
import { sanitizeLine } from "../skills/text.js";
import { readTranscripts, type ReadStats } from "../skills/transcripts.js";
import type { CliIo } from "./main.js";
import type { Run } from "./run-context.js";
import { transcriptNotes } from "./transcript-notes.js";

export type RepeatsDoc = { experimental: true; since?: string; until: string; minSessions: number } & ReadStats & RepeatsReport;

const DEFAULT_MIN_SESSIONS = 3;
const TOP_ROWS = 20;
const MAX_TEXT = 100;

const opt = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** `rulecast repeats`: RepeatsDoc; exit 0, or 2 on error. */
export async function runRepeats(parsed: Run, io: CliIo): Promise<number> {
  const env = skillsEnv(io.env);
  const window = parseWindow(opt(parsed.options["since"]), opt(parsed.options["until"]), env.now());
  const minSessions = Number(opt(parsed.options["min-sessions"]) ?? DEFAULT_MIN_SESSIONS);
  const repeats = new RepeatsCollector(window.since, window.until);
  // Subagents are briefed by an agent, not by a person.
  const stats = await readTranscripts(env, { ...(window.since ? { since: window.since } : {}) }, {
    line: (line, f) => (f.subagent ? undefined : repeats.add(line, f)),
  });
  const doc: RepeatsDoc = {
    experimental: true,
    ...(window.since ? { since: window.since.toISOString() } : {}),
    until: window.until.toISOString(),
    minSessions,
    ...stats,
    ...repeats.report(minSessions),
  };
  io.stdout(parsed.global.json ? jsonLine(okDoc("repeats", doc)) : format(doc));
  io.stderr(transcriptNotes("repeats", "prompts", stats));
  return 0;
}

/* ---- human output -------------------------------------------------------------------------------------------- */

function shown(text: string): string {
  const line = sanitizeLine(text);
  return `"${line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 3)}...` : line}"`;
}

function row(c: Candidate, i: number): string {
  const head = `${String(i + 1).padStart(3)}. ${shown(c.text)}\n`;
  const facts = `     ${c.suggest}: ${c.count} prompt(s) in ${c.sessions} session(s), ${c.first.slice(0, 10)} to ${c.last.slice(0, 10)}\n`;
  return head + facts + (c.variants.length > 0 ? `     also ${c.variants.map(shown).join(", ")}\n` : "");
}

function format(doc: RepeatsDoc): string {
  const { candidates } = doc;
  let out = `${doc.prompts} typed prompt(s) in ${doc.sessions} session(s)${doc.since ? ` since ${doc.since.slice(0, 10)}` : ""}.\n`;
  if (candidates.length === 0) out += `Nothing was asked for in ${doc.minSessions} or more sessions.\n`;
  else {
    out += `\nTyped again in ${doc.minSessions} or more sessions, with a suggested home:\n\n${candidates.slice(0, TOP_ROWS).map(row).join("")}`;
    if (candidates.length > TOP_ROWS) out += `\n  ${candidates.length - TOP_ROWS} more: use --json, or raise --min-sessions.\n`;
    out += "\nrule = always-on text, hook = blocks the action, skill = a request worth a recipe. Grouping is by words, so check before you act.\n";
  }
  out += `Read ${doc.filesRead} transcript file(s), ${doc.linesRead} line(s), ${doc.linesSkipped} skipped.\n`;
  return out;
}
