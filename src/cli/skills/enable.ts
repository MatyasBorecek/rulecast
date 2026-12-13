// Owner: S10. `rulecast skills enable`.
import { archivedEntry, findArchived } from "../../skills/apply.js";
import { skillsEnv } from "../../skills/env.js";
import { isSkillsError, SkillsError } from "../../skills/errors.js";
import type { SkillEntry } from "../../skills/model.js";
import { defaultIn, planEnable } from "../../skills/plan.js";
import { findEntry } from "../../skills/resolve.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { finishWrite, planContext, startWrite } from "./write-common.js";

/** `rulecast skills enable <name|id>`: reverses disable (archive first); WriteDoc. */
export async function runSkillsEnable(parsed: Run, io: CliIo): Promise<number> {
  await startWrite(parsed, io, skillsEnv(io.env));
  const ctx = await skillsContext(parsed, io);
  const nameOrId = parsed.positionals[0] as string;
  const archived = await findArchived(ctx.env, nameOrId);
  if (archived.length > 1) {
    throw new SkillsError("E-SKILL-AMBIGUOUS", `${archived.length} archived folders match ${nameOrId}: ${archived.map((r) => r.id).join(", ")}`, "pass an entry id");
  }

  let live: SkillEntry | undefined;
  try {
    live = findEntry(ctx.inv, ctx.res, nameOrId);
  } catch (err) {
    if (!(isSkillsError(err) && err.code === "E-SKILL-NOT-FOUND" && archived.length === 1)) throw err;
  }

  const rec = archived[0];
  if (rec && live?.id !== nameOrId) {
    // Both an archive and an `off` override for the same skill: the user must say which one (by id).
    const offName = live?.name;
    const overridden = offName !== undefined && ctx.inv.overrides.some((l) => l.values[offName] === "off");
    if (overridden && rec.id !== nameOrId) {
      throw new SkillsError("E-SKILL-AMBIGUOUS", `${nameOrId} is both archived (${rec.id}) and disabled by override (${(live as SkillEntry).id})`, "pass the entry id of the one to enable");
    }
    const entry = await archivedEntry(ctx.env, rec);
    const inv = { ...ctx.inv, entries: [...ctx.inv.entries, entry] };
    const plan = planEnable(inv, entry.id, { in: defaultIn(entry) }, planContext(ctx.env));
    return finishWrite(parsed, io, { ...ctx, inv }, plan);
  }

  const entry = live as SkillEntry;
  const where = (parsed.options["in"] as "personal" | "project" | undefined) ?? defaultIn(entry);
  const plan = planEnable(ctx.inv, entry.id, { in: where }, planContext(ctx.env));
  return finishWrite(parsed, io, ctx, plan);
}
