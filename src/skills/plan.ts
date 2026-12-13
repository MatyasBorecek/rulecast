// Owner: S10. Contract stub: keep the signatures, replace the bodies. Pure: no node:fs, no node:http.
// `entry` is an entry id. Hashes in steps and preconditions are rawHash values.
import { notImplemented } from "./errors.js";
import type { Inventory, PlanContext, RunJournal, SkillPlan, SkillTarget } from "./model.js";

export function planMove(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan {
  void inv;
  void entry;
  void to;
  void ctx;
  return notImplemented("planMove", "S10");
}

export function planCopy(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan {
  void inv;
  void entry;
  void to;
  void ctx;
  return notImplemented("planCopy", "S10");
}

export function planDisable(
  inv: Inventory,
  entry: string,
  how: { in: "personal" | "project"; via: "override" | "archive" },
  ctx: PlanContext,
): SkillPlan {
  void inv;
  void entry;
  void how;
  void ctx;
  return notImplemented("planDisable", "S10");
}

export function planEnable(inv: Inventory, entry: string, how: { in: "personal" | "project" }, ctx: PlanContext): SkillPlan {
  void inv;
  void entry;
  void how;
  void ctx;
  return notImplemented("planEnable", "S10");
}

export function planRestore(journal: RunJournal, ctx: PlanContext): SkillPlan {
  void journal;
  void ctx;
  return notImplemented("planRestore", "S10");
}
