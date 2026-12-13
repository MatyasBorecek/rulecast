// Owner: S11. Contract stub: keep the signature, replace the body.
// No node:net / node:http / node:https (usage privacy, design §17.11).
import { notImplemented } from "./errors.js";
import type { Inventory, SkillsEnv, UsageReport } from "./model.js";

/** Walks `<claudeHome>/projects/**` transcripts (including `<session>/subagents/*.jsonl`) and aggregates usage. */
export async function readUsage(env: SkillsEnv, opts: { since?: Date; cache: boolean; inv?: Inventory }): Promise<UsageReport> {
  void env;
  void opts;
  return notImplemented("readUsage", "S11");
}
