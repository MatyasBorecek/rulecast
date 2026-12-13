// Owner: S10. `rulecast skills move`.
import { findEntry } from "../../skills/resolve.js";
import { planCopy, planMove } from "../../skills/plan.js";
import { skillsEnv } from "../../skills/env.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { finishWrite, planContext, resolveTarget, startWrite } from "./write-common.js";

/** Shared body of move and copy. */
export async function runTransfer(action: "move" | "copy", parsed: Run, io: CliIo): Promise<number> {
  await startWrite(parsed, io, skillsEnv(io.env));
  const ctx = await skillsContext(parsed, io);
  const entry = findEntry(ctx.inv, ctx.res, parsed.positionals[0] as string);
  const to = await resolveTarget(parsed.options["to"] as string, ctx, io);
  const pc = planContext(ctx.env, parsed.options["replace"] === true);
  const plan = action === "move" ? planMove(ctx.inv, entry.id, to, pc) : planCopy(ctx.inv, entry.id, to, pc);
  return finishWrite(parsed, io, ctx, plan);
}

/** `rulecast skills move <name|id> --to ...`: WriteDoc; blocked plan exits 2 (also under --dry-run). */
export async function runSkillsMove(parsed: Run, io: CliIo): Promise<number> {
  return runTransfer("move", parsed, io);
}
