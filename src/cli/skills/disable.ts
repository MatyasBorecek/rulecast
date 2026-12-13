// Owner: S10. `rulecast skills disable`.
import { skillsEnv } from "../../skills/env.js";
import { defaultIn, planDisable } from "../../skills/plan.js";
import { findEntry } from "../../skills/resolve.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { finishWrite, planContext, startWrite } from "./write-common.js";

/** `rulecast skills disable <name|id>`: override (default) or archive; WriteDoc. */
export async function runSkillsDisable(parsed: Run, io: CliIo): Promise<number> {
  await startWrite(parsed, io, skillsEnv(io.env));
  const ctx = await skillsContext(parsed, io);
  const entry = findEntry(ctx.inv, ctx.res, parsed.positionals[0] as string);
  const where = (parsed.options["in"] as "personal" | "project" | undefined) ?? defaultIn(entry);
  const via = (parsed.options["via"] as "override" | "archive" | undefined) ?? "override";
  const plan = planDisable(ctx.inv, entry.id, { in: where, via }, planContext(ctx.env));
  return finishWrite(parsed, io, ctx, plan);
}
