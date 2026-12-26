// `rulecast audit` (experimental), design §18.3.
import { AuditCollector, type AuditPeriod, type AuditReport, type Dist } from "../insights/audit.js";
import { parseWindow } from "../insights/window.js";
import { skillsEnv } from "../skills/env.js";
import { jsonLine, okDoc } from "../skills/envelope.js";
import { sanitizeLine } from "../skills/text.js";
import { readTranscripts, type ReadStats } from "../skills/transcripts.js";
import type { CliIo } from "./main.js";
import type { Run } from "./run-context.js";
import { transcriptNotes } from "./transcript-notes.js";

export type AuditDoc = { experimental: true } & ReadStats & AuditReport;

const DEFAULT_SINCE = "30d";
const TOP_ROWS = 10;

const opt = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** `rulecast audit`: AuditDoc; exit 0, or 2 on error. */
export async function runAudit(parsed: Run, io: CliIo): Promise<number> {
  const env = skillsEnv(io.env);
  const window = parseWindow(opt(parsed.options["since"]) ?? DEFAULT_SINCE, opt(parsed.options["until"]), env.now());
  const audit = new AuditCollector(window.since as Date, window.until);
  const stats = await readTranscripts(env, { since: audit.earliest }, { line: (line, f) => audit.add(line, f) });
  const doc: AuditDoc = { experimental: true, ...stats, ...audit.report() };
  io.stdout(parsed.global.json ? jsonLine(okDoc("audit", doc)) : format(doc));
  io.stderr(transcriptNotes("audit", "data", stats));
  return 0;
}

/* ---- human output -------------------------------------------------------------------------------------------- */

const day = (iso: string): string => iso.slice(0, 10);
const tokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const usd = (n: number): string => `$${n.toFixed(n < 100 ? 2 : 0)}`;
const share = (part: number, whole: number): string => (whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`);

/** Aligned columns; the first `left` columns are left-aligned, the rest right-aligned. */
function columns(rows: string[][], left = 1): string {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) => `  ${r.map((c, i) => (i < left ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number))).join("  ").trimEnd()}\n`).join("");
}

function change(now: number, before: number): string {
  if (before === 0) return now === 0 ? "=" : "new";
  const pct = Math.round((100 * (now - before)) / before);
  return pct === 0 ? "=" : `${pct > 0 ? "+" : ""}${pct}%`;
}

type Metric = [label: string, value: (p: AuditPeriod) => number, show?: (n: number, p: AuditPeriod) => string];

const spread = (pick: (p: AuditPeriod) => Dist) => (n: number, p: AuditPeriod) => (pick(p).n === 0 ? "-" : tokens(n));

const METRICS: Metric[] = [
  ["Sessions", (p) => p.sessions.count],
  ["  with a typed prompt", (p) => p.sessions.interactive],
  ["Typed prompts", (p) => p.sessions.prompts],
  ["Context at start, median", (p) => p.context.start.median, spread((p) => p.context.start)],
  ["Context at start, p90", (p) => p.context.start.p90, spread((p) => p.context.start)],
  ["Context at peak, median", (p) => p.context.peak.median, spread((p) => p.context.peak)],
  ["Context at peak, p90", (p) => p.context.peak.p90, spread((p) => p.context.peak)],
  ["Compactions, automatic", (p) => p.compactions.auto],
  ["Compactions, manual", (p) => p.compactions.manual],
  ["Context when compacted, median", (p) => p.compactions.size.median, spread((p) => p.compactions.size)],
  ["Cost, API equivalent", (p) => p.cost.usd, (n) => usd(n)],
  ["  sessions with a recorded cost", (p) => p.cost.sessionsWithCost],
  ["Tool calls", (p) => p.errors.toolCalls],
  ["Tool errors", (p) => p.errors.total, (n, p) => `${n} (${share(n, p.errors.toolCalls)})`],
  ["Coding sessions", (p) => p.verification.codeSessions],
  ["  that committed", (p) => p.verification.committed],
  ["  and ran no check", (p) => p.verification.unchecked],
];

function format(doc: AuditDoc): string {
  const { current: cur, previous: prev } = doc;
  const cells = ([label, value, show]: Metric): string[] => {
    const text = (p: AuditPeriod) => (show ? show(value(p), p) : String(value(p)));
    return prev ? [label, text(cur), text(prev), change(value(cur), value(prev))] : [label, text(cur)];
  };
  const head = prev ? ["", `${day(cur.since)} +`, `${day(prev.since)} +`, "change"] : ["", `${day(cur.since)} +`];
  let out = `Claude Code sessions from ${day(cur.since)} to ${cur.until.slice(0, 16)}Z`;
  out += prev ? `, against the same length of time before.\n` : ".\n";
  out += `\n${columns([head, ...METRICS.map(cells)])}`;
  if (!prev) out += "  Nothing to compare with: no transcripts from the period before.\n";
  else if (doc.oldest !== undefined && doc.oldest > prev.since && day(doc.oldest) !== day(prev.since)) {
    out += `  The period before is incomplete: the oldest line is from ${day(doc.oldest)}.\n`;
  }

  if (cur.compactions.byMonth.length > 0) {
    const rows = cur.compactions.byMonth.map((r) => [r.month, r.size > 0 ? `~${tokens(r.size)}` : "unknown", String(r.auto), String(r.manual)]);
    out += `\nCompactions by month and context size\n${columns([["MONTH", "SIZE", "AUTO", "MANUAL"], ...rows])}`;
  }
  if (cur.errors.total > 0) {
    const before = new Map(prev?.errors.kinds.map((k) => [k.kind, k.count]));
    const rows = cur.errors.kinds.slice(0, TOP_ROWS).map((k) => [k.kind, String(k.count), ...(prev ? [String(before.get(k.kind) ?? 0)] : [])]);
    out += `\nTool errors by kind\n${columns([["KIND", "COUNT", ...(prev ? ["BEFORE"] : [])], ...rows])}`;
    out += `  By tool: ${cur.errors.tools.slice(0, 5).map((t) => `${sanitizeLine(t.tool)} ${t.count}`).join(", ")}\n`;
  }
  const who = (r: { session: string; project?: string; first: string }) => [sanitizeLine(r.session), sanitizeLine(r.project ?? "?"), day(r.first)];
  if (cur.cost.top.length > 0) {
    const rows = cur.cost.top.map((r) => [...who(r), usd(r.usd), String(r.prompts), String(r.compactions), tokens(r.peakContext)]);
    out += `\nMost expensive sessions (API equivalent, not a bill)\n${columns([["SESSION", "PROJECT", "FROM", "COST", "PROMPTS", "COMPACTIONS", "PEAK"], ...rows], 3)}`;
  }
  const unchecked = cur.verification.sessions;
  if (unchecked.length > 0) {
    const rows = unchecked.slice(-TOP_ROWS).reverse().map((r) => [...who(r), String(r.codeEdits), String(r.commits)]);
    out += `\nCode committed without a test, lint, type check or build in the session (${unchecked.length}${unchecked.length > TOP_ROWS ? `, latest ${TOP_ROWS}` : ""})\n`;
    out += columns([["SESSION", "PROJECT", "FROM", "EDITS", "COMMITS"], ...rows], 3);
    out += "  Checks run by a hook, an IDE or CI are not visible here.\n";
  }
  out += `\nRead ${doc.filesRead} transcript file(s), ${doc.linesRead} line(s), ${doc.linesSkipped} skipped. Open a session with \`claude --resume <session>\`.\n`;
  return out;
}
