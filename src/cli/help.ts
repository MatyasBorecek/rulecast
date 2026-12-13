import { COMMAND_OPTIONS, COMMAND_SUMMARY, COMMANDS, SKILLS_OPTIONS, SKILLS_SUBS, SKILLS_SUMMARY } from "./options.js";
import type { CommandName, OptionTable, SkillsSub } from "./options.js";
import { VERSION } from "../version.js";

const GLOBAL_HELP: Array<[string, string]> = [
  ["--config <file>", "consumer config file (default: rulecast.config.json in the cwd)"],
  ["--cwd <dir>", "run as if started in <dir>"],
  ["--json", "print one JSON document to stdout"],
  ["--no-color", "disable colored output (also: NO_COLOR)"],
  ["--quiet", "only print errors"],
  ["--verbose", "print extra detail"],
  ["-h, --help", "show help"],
  ["-v, --version", "print the version"],
];

const EXIT_CODES = `Exit codes: 0 success / no drift, 1 drift or --strict violated, 2 error (usage errors included).`;

const pad = (rows: Array<[string, string]>): string => {
  const width = Math.max(...rows.map(([l]) => l.length));
  return rows.map(([l, r]) => `  ${l.padEnd(width)}  ${r}`).join("\n");
};

const words = (...parts: string[]) => parts.filter((p) => p !== "").join(" ");

export function usageLine(command?: CommandName, sub?: SkillsSub): string {
  if (!command) return "Usage: rulecast <command> [options]";
  if (command === "skills" && sub) return `Usage: ${words("rulecast skills", sub, SKILLS_SUMMARY[sub].args, "[options]")}`;
  return `Usage: ${words("rulecast", command, COMMAND_SUMMARY[command].args, "[options]")}`;
}

const optionRows = (table: OptionTable): Array<[string, string]> =>
  Object.entries(table).map(([name, spec]): [string, string] => [
    spec.type === "string" ? `--${name} <${spec.value ?? "value"}>` : `--${name}`,
    spec.help,
  ]);

export function topLevelHelp(): string {
  const cmds = COMMANDS.map((c): [string, string] => [c, COMMAND_SUMMARY[c].summary]);
  return [
    `rulecast ${VERSION} - one source of truth for AI-agent rules and skills, cast into every tool and repo.`,
    "",
    usageLine(),
    "",
    "Commands:",
    pad(cmds),
    "",
    "Global options:",
    pad(GLOBAL_HELP),
    "",
    "Run `rulecast <command> --help` for the options of a command.",
    EXIT_CODES,
    "",
  ].join("\n");
}

export function commandHelp(command: CommandName, sub?: SkillsSub): string {
  if (command === "skills") return sub ? skillsSubHelp(sub) : skillsHelp();
  const rows = optionRows(COMMAND_OPTIONS[command]);
  return [
    `rulecast ${command} - ${COMMAND_SUMMARY[command].summary}`,
    "",
    usageLine(command),
    "",
    "Options:",
    pad(rows),
    "",
    "Global options:",
    pad(GLOBAL_HELP),
    "",
    EXIT_CODES,
    "",
  ].join("\n");
}

/** `rulecast skills --help`: the subcommand list. */
export function skillsHelp(): string {
  const subs = SKILLS_SUBS.map((s): [string, string] => [words(s, SKILLS_SUMMARY[s].args), SKILLS_SUMMARY[s].summary]);
  return [
    `rulecast skills - ${COMMAND_SUMMARY.skills.summary}`,
    "",
    usageLine("skills"),
    "",
    "Subcommands:",
    pad(subs),
    "",
    "Global options:",
    pad(GLOBAL_HELP),
    "",
    "Run `rulecast skills <subcommand> --help` for the options of a subcommand.",
    EXIT_CODES,
    "",
  ].join("\n");
}

/** `rulecast skills <sub> --help`. */
export function skillsSubHelp(sub: SkillsSub): string {
  const rows = optionRows(SKILLS_OPTIONS[sub]);
  return [
    `rulecast skills ${sub} - ${SKILLS_SUMMARY[sub].summary}`,
    "",
    usageLine("skills", sub),
    "",
    ...(rows.length ? ["Options:", pad(rows), ""] : []),
    "Global options:",
    pad(GLOBAL_HELP),
    "",
    EXIT_CODES,
    "",
  ].join("\n");
}
