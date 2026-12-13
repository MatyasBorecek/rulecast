// Owner: S10. `rulecast skills restore`: needs no inventory, only the journals under `<state>/skills/runs/`.
import { skillsEnv } from "../../skills/env.js";
import { jsonLine, okDoc } from "../../skills/envelope.js";
import { listRuns, readJournal } from "../../skills/journal.js";
import { SKILLS_SCHEMA } from "../../skills/model.js";
import type { Inventory, SkillsEnv } from "../../skills/model.js";
import { toPosix } from "../../skills/paths.js";
import { planRestore } from "../../skills/plan.js";
import { sanitizeText } from "../../skills/text.js";
import type { CliIo } from "../main.js";
import { OK } from "../run-context.js";
import type { Run } from "../run-context.js";
import type { SkillsContext } from "./context.js";
import { commandName, finishWrite, planContext, startWrite } from "./write-common.js";

function emptyContext(env: SkillsEnv, io: CliIo): SkillsContext {
  const cwd = toPosix(io.cwd, env.platform);
  const inv: Inventory = { schema: SKILLS_SCHEMA, generatedAt: env.now().toISOString(), claudeHome: env.claudeHome, repos: [], entries: [], overrides: [], diagnostics: [] };
  return { env, opts: { cwd, roots: [], plugins: [] }, inv, res: { cwd, skills: [], diagnostics: [] } };
}

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

/** `rulecast skills restore [<run-id>]`: RunsDoc without an id, else WriteDoc. */
export async function runSkillsRestore(parsed: Run, io: CliIo): Promise<number> {
  const env = skillsEnv(io.env);
  const id = parsed.positionals[0];
  if (id === undefined) {
    const doc = await listRuns(env);
    if (parsed.global.json) {
      io.stdout(jsonLine(okDoc(commandName(parsed), doc)));
      return OK;
    }
    if (doc.runs.length === 0) io.stdout("no runs recorded\n");
    for (const r of doc.runs) io.stdout(`${sanitizeText(r.runId)}  ${r.action.padEnd(7)}  ${r.state.padEnd(14)}  ${size(r.bytes)}\n`);
    return OK;
  }
  await startWrite(parsed, io, env);
  // Any recorded run: what cannot be put back without overwriting fails the plan's preconditions (E-SKILL-EXISTS).
  const journal = await readJournal(env, id);
  const ctx = emptyContext(env, io);
  return finishWrite(parsed, io, ctx, planRestore(journal, planContext(env)));
}
