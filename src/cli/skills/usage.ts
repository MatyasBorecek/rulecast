// Owner: S11. `rulecast skills usage` (experimental), design §17.11.
import { formatDiagnostic, type Diagnostic } from "../../diagnostics.js";
import { okDoc, jsonLine } from "../../skills/envelope.js";
import type { Inventory, SkillsEnv, UsageReport } from "../../skills/model.js";
import { sanitizeLine } from "../../skills/text.js";
import { readUsage } from "../../skills/transcripts.js";
import { formatSuspect, parseSince } from "../../skills/usage.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";

export const EXPERIMENTAL_NOTE: Diagnostic = {
  code: "I-USAGE-EXPERIMENTAL",
  severity: "info",
  message: "`skills usage` is experimental: it reads Claude Code's undocumented transcript format and may change or miss uses",
};

const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));

function formatTable(report: UsageReport): string {
  let out = "";
  if (report.rows.length === 0) {
    out += "No skill uses found in the window.\n";
  } else {
    const rows = report.rows.map((r) => [sanitizeLine(r.name), String(r.count), String(r.sessions), r.lastUsed.slice(0, 10)]);
    const head = ["SKILL", "USES", "SESSIONS", "LAST USED"];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)));
    out += `${head.map((h, i) => pad(h, widths[i] as number)).join("  ").trimEnd()}\n`;
    for (const r of rows) out += `${r.map((c, i) => pad(c, widths[i] as number)).join("  ").trimEnd()}\n`;
  }
  if (report.unknown > 0) out += `${report.unknown} use(s) of names not in the inventory (not listed).\n`;
  if (report.unused.length > 0) out += `\nUnused in the window (${report.unused.length}): ${report.unused.map(sanitizeLine).join(", ")}\n`;
  out += `\nRead ${report.filesRead} transcript file(s), ${report.linesRead} line(s), ${report.linesSkipped} skipped.`;
  if (report.since) out += ` Since ${report.since}.`;
  if (report.oldest) out += ` Oldest event seen: ${report.oldest}.`;
  out += "\nTranscripts are kept for `cleanupPeriodDays` (default 30), so older uses are not counted.\n";
  return out;
}

/** The command over an already built environment and inventory (the part that does not need discovery). */
export async function runSkillsUsageWith(parsed: Run, io: CliIo, env: SkillsEnv, inv: Inventory | undefined): Promise<number> {
  const since = typeof parsed.options["since"] === "string" ? parseSince(parsed.options["since"], env.now()) : undefined;
  const report = await readUsage(env, { ...(since ? { since } : {}), cache: parsed.options["cache"] === true, ...(inv ? { inv } : {}) });

  const diags: Diagnostic[] = [EXPERIMENTAL_NOTE];
  if (formatSuspect(report)) {
    diags.push({
      code: "W-USAGE-FORMAT",
      severity: "warning",
      message: `${report.linesSkipped} of ${report.linesRead} transcript lines were not understood: the format probably changed, so this report may be incomplete`,
      hint: "update rulecast, or report the change",
    });
  }
  if (parsed.global.json) io.stdout(jsonLine(okDoc("usage", report)));
  else io.stdout(formatTable(report));
  for (const d of diags) io.stderr(`${formatDiagnostic(d)}\n`);
  return 0;
}

/** `rulecast skills usage` (experimental): usage document, I-USAGE-EXPERIMENTAL on every run. */
export async function runSkillsUsage(parsed: Run, io: CliIo): Promise<number> {
  const ctx = await skillsContext(parsed, io);
  return runSkillsUsageWith(parsed, io, ctx.env, ctx.inv);
}
