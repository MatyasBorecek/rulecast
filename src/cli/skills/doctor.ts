// Owner: S9.
import { addBudgetFinding, addFindings, doctor } from "../../skills/doctor.js";
import { cost } from "../../skills/cost.js";
import { okDoc, jsonLine } from "../../skills/envelope.js";
import { instructionFileFindings } from "../../skills/instruction-files.js";
import { DEFAULT_CONTEXT_TOKENS } from "./cost.js";
import { readBudget } from "../../skills/settings.js";
import type { DoctorDoc } from "../../skills/model.js";
import { sanitizeLine } from "../../skills/text.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";

/** `rulecast skills doctor`: DoctorReport + strict; exit 0, 1 on an error finding (or a warning with --strict), 2 on error. */
export async function runSkillsDoctor(parsed: Run, io: CliIo): Promise<number> {
  const { env, opts, inv, res } = await skillsContext(parsed, io);
  const [budget, files] = await Promise.all([readBudget(env, io.env, res.repo), instructionFileFindings(inv, opts.scopes)]);
  const report = addBudgetFinding(addFindings(doctor(inv, res), files), cost(inv, res, DEFAULT_CONTEXT_TOKENS, budget));
  const strict = parsed.options["strict"] === true;
  const failed = report.counts.error > 0 || (strict && report.counts.warning > 0);
  if (parsed.global.json) {
    const doc: DoctorDoc = { ...report, strict };
    io.stdout(jsonLine(okDoc("doctor", doc)));
    return failed ? 1 : 0;
  }
  for (const f of report.findings) {
    const where = f.path !== undefined ? ` (${sanitizeLine(f.path)}${f.line !== undefined ? `:${f.line}` : ""})` : "";
    io.stdout(`${f.severity === "error" ? "error" : f.severity === "warning" ? "warning" : "info"} ${f.code}: ${sanitizeLine(f.message)}${where}\n`);
    if (f.hint) io.stdout(`  hint: ${sanitizeLine(f.hint)}\n`);
  }
  const c = report.counts;
  io.stdout(`${report.findings.length === 0 ? "No findings. " : ""}${c.error} error${c.error === 1 ? "" : "s"}, ${c.warning} warning${c.warning === 1 ? "" : "s"}, ${c.info} info\n`);
  return failed ? 1 : 0;
}
