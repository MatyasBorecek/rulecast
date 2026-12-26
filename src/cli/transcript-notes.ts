// The stderr notes shared by the experimental commands that read Claude Code transcripts (design §17.11, §18).
import { formatDiagnostic, type Diagnostic } from "../diagnostics.js";
import { formatSuspect } from "../skills/usage.js";

/** `I-USAGE-EXPERIMENTAL` on every run, plus `W-USAGE-FORMAT` when too many lines were not understood. */
export function transcriptNotes(command: string, counted: string, stats: { linesRead: number; linesSkipped: number }): string {
  const notes: Diagnostic[] = [
    {
      code: "I-USAGE-EXPERIMENTAL",
      severity: "info",
      message: `\`${command}\` is experimental: it reads Claude Code's undocumented transcript format and may change or miss ${counted}`,
    },
  ];
  if (formatSuspect(stats)) {
    notes.push({
      code: "W-USAGE-FORMAT",
      severity: "warning",
      message: `${stats.linesSkipped} of ${stats.linesRead} transcript lines were not understood: the format probably changed, so this report may be incomplete`,
      hint: "update rulecast, or report the change",
    });
  }
  return notes.map((d) => `${formatDiagnostic(d)}\n`).join("");
}
