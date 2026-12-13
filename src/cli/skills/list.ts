// Owner: S9.
import { okDoc, jsonLine } from "../../skills/envelope.js";
import { listDoc } from "../../skills/views.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { clean, flagsOf, table } from "./format.js";

/** `rulecast skills list`: ListDoc (design §17.7); exit 0, or 2 on error. */
export async function runSkillsList(parsed: Run, io: CliIo): Promise<number> {
  const { inv, res } = await skillsContext(parsed, io);
  const doc = listDoc(inv, res);
  if (parsed.global.json) {
    io.stdout(jsonLine(okDoc("list", doc)));
    return 0;
  }
  const rows: string[][] = [["SCOPE", "NAME", "OVERRIDE", "STATE", "LOCATION"]];
  for (const s of doc.skills) {
    const extra = s.shadowedBy ? ["shadowed"] : [];
    const e = inv.entries.find((x) => x.id === s.id);
    rows.push([s.scope, clean(s.name), s.override === "on" ? "-" : s.override, e ? flagsOf(e, extra) : extra.join(", "), clean(s.dir)]);
  }
  if (!parsed.global.quiet) {
    io.stdout(`Claude home: ${clean(doc.claudeHome)}\ncwd: ${clean(doc.cwd)}\nRepos: ${doc.repos.length}\n\n`);
  }
  io.stdout(doc.skills.length === 0 ? "No skills found.\n" : `${table(rows)}\n`);
  const n = doc.diagnostics.length + inv.entries.reduce((a, e) => a + e.diagnostics.length, 0);
  if (!parsed.global.quiet && n > 0) io.stdout(`\n${n} finding${n === 1 ? "" : "s"}; run \`rulecast skills doctor\` for details.\n`);
  return 0;
}
