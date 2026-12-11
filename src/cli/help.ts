import { COMMAND_OPTIONS, COMMAND_SUMMARY, COMMANDS } from "./options.js";
import type { CommandName } from "./options.js";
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

export function usageLine(command?: CommandName): string {
  if (!command) return "Usage: rulecast <command> [options]";
  return `Usage: rulecast ${command} ${COMMAND_SUMMARY[command].args} [options]`;
}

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

export function commandHelp(command: CommandName): string {
  const rows = Object.entries(COMMAND_OPTIONS[command]).map(([name, spec]): [string, string] => [
    spec.type === "string" ? `--${name} <${spec.value ?? "value"}>` : `--${name}`,
    spec.help,
  ]);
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
