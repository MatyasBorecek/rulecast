// Owner: S11. Contract stub: keep the signatures, replace the bodies.
// Pure: no node:fs, no node:http; and no node:net / node:http / node:https (usage privacy, design §17.11).
import { notImplemented } from "./errors.js";
import type { Inventory, UsageEvent, UsageReport } from "./model.js";

/**
 * Never throws. Reads `Skill` tool_use `input.skill` and `<command-name>` in user text. `ctx.session` is already a
 * hash; `ctx.project` is a basename. Returns "skip" for lines it does not understand.
 */
export function parseTranscriptLine(line: string, ctx: { session: string; project?: string }): UsageEvent[] | "skip" {
  void line;
  void ctx;
  return notImplemented("parseTranscriptLine", "S11");
}

export function aggregateUsage(events: Iterable<UsageEvent>, inv: Inventory | undefined, since?: Date): UsageReport {
  void events;
  void inv;
  void since;
  return notImplemented("aggregateUsage", "S11");
}
