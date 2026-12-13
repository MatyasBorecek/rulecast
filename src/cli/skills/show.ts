// Owner: S9.
import { okDoc, jsonLine } from "../../skills/envelope.js";
import type { SkillEntry } from "../../skills/model.js";
import { showDoc } from "../../skills/views.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { skillsContext } from "./context.js";
import { clean, flagsOf } from "./format.js";

const short = (h: string | null): string => (h === null ? "(not hashed)" : h.slice(0, 12));

function describe(e: SkillEntry, label: string): string[] {
  const out = [`${label}: ${clean(e.name)} [${e.scope}${e.kind === "command" ? ", command" : ""}]`, `  path: ${clean(e.dir)}`];
  const flags = flagsOf(e);
  if (flags) out.push(`  flags: ${flags}`);
  if (e.linkedTo) out.push(`  linked to: ${clean(e.linkedTo)}`);
  if (e.managedBy) out.push(`  managed by: rulecast (${clean(e.managedBy.manifest)}, ${clean(e.managedBy.origin)})`);
  if (e.description) out.push(`  description: ${clean(e.description)}`);
  out.push(`  files: ${e.files.length}, ${e.bytes} bytes`);
  out.push(`  hash: ${short(e.hash)}  raw hash: ${short(e.rawHash)}`);
  return out;
}

/** Per-file comparison of `other` against `base`: same / differs / missing. */
function compare(base: SkillEntry, other: SkillEntry): string[] {
  const a = new Map(base.files.map((f) => [f.path, f.hash]));
  const b = new Map(other.files.map((f) => [f.path, f.hash]));
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  return paths.map((p) => {
    const x = a.get(p);
    const y = b.get(p);
    const state = x === undefined ? "missing in winner" : y === undefined ? "missing in copy" : x === y ? "same" : "differs";
    return `    ${clean(p)}: ${state}`;
  });
}

/** `rulecast skills show <name|id>`: ShowDoc (design §17.7); exit 0, or 2 on error. */
export async function runSkillsShow(parsed: Run, io: CliIo): Promise<number> {
  const { inv, res } = await skillsContext(parsed, io);
  const doc = showDoc(inv, res, parsed.positionals[0] as string);
  if (parsed.global.json) {
    io.stdout(jsonLine(okDoc("show", doc)));
    return 0;
  }
  const lines: string[] = [`${clean(doc.name)}  (view from ${clean(doc.cwd)})`, `override: ${doc.override}${doc.overrideFrom ? ` (${clean(doc.overrideFrom)})` : ""}, visibility: ${doc.visibility}`, ""];
  lines.push(...describe(doc.winner, "winner"));
  for (const s of doc.shadowed) {
    lines.push("", ...describe(s, "copy"), `  compared with the winner:`, ...compare(doc.winner, s));
  }
  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}
