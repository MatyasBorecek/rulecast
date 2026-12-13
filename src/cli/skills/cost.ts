// Owner: S9.
import { cost } from "../../skills/cost.js";
import { okDoc, jsonLine } from "../../skills/envelope.js";
import { readBudget } from "../../skills/settings.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { clean, table } from "./format.js";

export const DEFAULT_CONTEXT_TOKENS = 200_000;

/** `rulecast skills cost`: CostReport (design §17.7); exit 0 even over budget, or 2 on error. */
export async function runSkillsCost(parsed: Run, io: CliIo): Promise<number> {
  const { env, inv, res } = await skillsContext(parsed, io);
  const ctx = typeof parsed.options["context"] === "string" ? Number(parsed.options["context"]) : DEFAULT_CONTEXT_TOKENS;
  const budget = await readBudget(env, io.env, res.repo);
  const report = cost(inv, res, ctx, budget);
  if (parsed.global.json) {
    io.stdout(jsonLine(okDoc("cost", report)));
    return 0;
  }
  const rows: string[][] = [["NAME", "SCOPE", "VISIBILITY", "CHARS", "TOKENS"]];
  for (const l of report.lines) rows.push([clean(l.name), l.scope, l.visibility, `${l.listingChars}${l.capped ? " (capped)" : ""}`, String(l.tokens)]);
  io.stdout(report.lines.length === 0 ? "No skills in the listing.\n" : `${table(rows)}\n\n`);
  io.stdout(
    `Used ${report.usedChars} of ${report.budgetChars} characters${report.budgetEstimated ? " (estimated)" : ""}, about ${report.usedTokens} tokens; budget from ${report.budgetSource}, context ${report.contextTokens} tokens.\n`,
  );
  if (report.overBudget) io.stdout("Over budget: Claude Code will cut descriptions from the listing.\n");
  return 0;
}
