// Owner: S9. Human-output helpers for the read commands. Every string read from disk goes through sanitize*.
import { sanitizeLine } from "../../skills/text.js";
import type { SkillEntry } from "../../skills/model.js";

/** Left-aligned table; cells are already sanitized. */
export function table(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ")).join("\n");
}

export const clean = (s: string): string => sanitizeLine(s);

export function flagsOf(e: SkillEntry, extra: string[] = []): string {
  const f = [...extra];
  if (e.kind === "command") f.push("command");
  if (e.managedBy) f.push(e.managedBy.modified ? "rulecast (modified)" : "rulecast");
  if (e.scope === "plugin" && e.enabled === false) f.push("plugin disabled");
  if (!e.writable && e.scope !== "managed" && e.scope !== "plugin" && !e.managedBy) f.push("read-only");
  if (e.linkedTo) f.push("linked");
  if (e.hasLinks) f.push("has links");
  return f.join(", ");
}
