// Owner: contract. `rulecast skills <sub>` dispatch; each subcommand lives in its own file owned by one phase.
import type { SkillsSub } from "../options.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { runSkillsCopy } from "./copy.js";
import { runSkillsCost } from "./cost.js";
import { runSkillsDisable } from "./disable.js";
import { runSkillsDoctor } from "./doctor.js";
import { runSkillsEnable } from "./enable.js";
import { runSkillsList } from "./list.js";
import { runSkillsMove } from "./move.js";
import { runSkillsRestore } from "./restore.js";
import { runSkillsShow } from "./show.js";
import { runSkillsUsage } from "./usage.js";

export const SKILLS_HANDLERS: Record<SkillsSub, (parsed: Run, io: CliIo) => Promise<number>> = {
  list: runSkillsList,
  show: runSkillsShow,
  doctor: runSkillsDoctor,
  cost: runSkillsCost,
  move: runSkillsMove,
  copy: runSkillsCopy,
  disable: runSkillsDisable,
  enable: runSkillsEnable,
  restore: runSkillsRestore,
  usage: runSkillsUsage,
};

export async function runSkills(parsed: Run, io: CliIo): Promise<number> {
  if (!parsed.sub) throw new Error("skills: parser returned no subcommand");
  return SKILLS_HANDLERS[parsed.sub](parsed, io);
}
