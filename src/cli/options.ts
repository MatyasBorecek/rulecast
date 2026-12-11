import { parseArgs } from "node:util";

export type CommandName = "sync" | "check" | "init" | "import";
export const COMMANDS: readonly CommandName[] = ["sync", "check", "init", "import"];

type OptionSpec = { type: "boolean" | "string"; short?: string; value?: string; help: string };
type OptionTable = Record<string, OptionSpec>;

const GLOBAL_OPTIONS: OptionTable = {
  config: { type: "string", value: "file", help: "consumer config file (default: rulecast.config.json in the cwd)" },
  cwd: { type: "string", value: "dir", help: "run as if started in <dir>" },
  json: { type: "boolean", help: "print one JSON document to stdout" },
  "no-color": { type: "boolean", help: "disable colored output (also: NO_COLOR)" },
  quiet: { type: "boolean", help: "only print errors" },
  verbose: { type: "boolean", help: "print extra detail" },
  help: { type: "boolean", short: "h", help: "show help" },
  version: { type: "boolean", short: "v", help: "print the version" },
};

const SOURCE_OPTIONS: OptionTable = {
  source: { type: "string", value: "spec", help: "source folder, git URL or npm package" },
  adapters: { type: "string", value: "a,b", help: "comma-separated adapter ids" },
  mode: { type: "string", value: "stealth|commit", help: "git handling of managed files" },
  offline: { type: "boolean", help: "use the source cache only" },
  strict: { type: "boolean", help: "treat warnings as failures (exit 1)" },
};

export const COMMAND_OPTIONS: Record<CommandName, OptionTable> = {
  sync: {
    ...SOURCE_OPTIONS,
    "dry-run": { type: "boolean", help: "show the plan, write nothing" },
    "no-prune": { type: "boolean", help: "never delete files; report orphans" },
    "overwrite-modified": { type: "boolean", help: "back up and replace locally modified managed files" },
    force: { type: "boolean", help: "also prune modified managed files (backed up first)" },
    "rebuild-manifest": { type: "boolean", help: "adopt byte-identical files into the manifest" },
    "allow-non-git": { type: "boolean", help: "allow target folders that are not git repos" },
    concurrency: { type: "string", value: "n", help: "repos processed in parallel (1-8)" },
  },
  check: {
    ...SOURCE_OPTIONS,
    "require-pinned": { type: "boolean", help: "a floating source spec is an error" },
  },
  init: {
    "config-only": { type: "boolean", help: "only write a consumer rulecast.config.json" },
    workspace: { type: "boolean", help: "list repos found beside the cwd as targets" },
    source: { type: "string", value: "spec", help: "source the consumer config points at" },
  },
  import: {
    to: { type: "string", value: "dir", help: "source folder to write (required)" },
    "dry-run": { type: "boolean", help: "list what would be written" },
  },
};

export const COMMAND_SUMMARY: Record<CommandName, { args: string; summary: string }> = {
  sync: { args: "[targets...]", summary: "cast the source into the target repos" },
  check: { args: "[targets...]", summary: "report drift between source and targets" },
  init: { args: "[dir]", summary: "scaffold a source folder and config" },
  import: { args: "[repo]", summary: "turn an existing repo's native files into a source" },
};

export interface GlobalFlags {
  config?: string;
  cwd?: string;
  json: boolean;
  noColor: boolean;
  quiet: boolean;
  verbose: boolean;
}

export type ParsedCommandLine =
  | { kind: "help"; command?: CommandName }
  | { kind: "version" }
  | { kind: "usage-error"; message: string; command?: CommandName }
  | {
      kind: "run";
      command: CommandName;
      global: GlobalFlags;
      options: Record<string, string | boolean | undefined>;
      positionals: string[];
    };

const toParseArgsOptions = (table: OptionTable) =>
  Object.fromEntries(
    Object.entries(table).map(([name, spec]) => [
      name,
      { type: spec.type, ...(spec.short ? { short: spec.short } : {}) },
    ]),
  );

/** Options that consume a value, so the command scan can skip over them. */
const GLOBAL_VALUE_OPTIONS = new Set(["--config", "--cwd"]);

/**
 * Pure command-line parser. Finds the command (first non-dash token, skipping values of global options), then
 * parses strictly against that command's table plus the global table.
 */
export function parseCommandLine(argv: readonly string[]): ParsedCommandLine {
  let commandIndex = -1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--") break;
    if (GLOBAL_VALUE_OPTIONS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    commandIndex = i;
    break;
  }

  if (commandIndex === -1) {
    // No command: only --help / --version / nothing are meaningful.
    if (argv.some((a) => a === "--version" || a === "-v")) return { kind: "version" };
    if (argv.length === 0 || argv.some((a) => a === "--help" || a === "-h")) return { kind: "help" };
    const bad = argv.find((a) => a.startsWith("-")) ?? argv[0];
    return { kind: "usage-error", message: `unknown option or missing command: ${bad}` };
  }

  const name = argv[commandIndex] as string;
  if (!(COMMANDS as readonly string[]).includes(name)) {
    if (argv.some((a) => a === "--version" || a === "-v")) return { kind: "version" };
    if (argv.some((a) => a === "--help" || a === "-h")) return { kind: "help" };
    return { kind: "usage-error", message: `unknown command: ${name}` };
  }
  const command = name as CommandName;
  const rest = [...argv.slice(0, commandIndex), ...argv.slice(commandIndex + 1)];

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: toParseArgsOptions({ ...GLOBAL_OPTIONS, ...COMMAND_OPTIONS[command] }),
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    if (rest.some((a) => a === "--help" || a === "-h")) return { kind: "help", command };
    return { kind: "usage-error", message: (err as Error).message.split("\n")[0] ?? "invalid arguments", command };
  }
  const v = parsed.values as Record<string, string | boolean | undefined>;
  if (v["help"]) return { kind: "help", command };
  if (v["version"]) return { kind: "version" };

  if (v["quiet"] && v["verbose"]) return { kind: "usage-error", message: "--quiet and --verbose cannot be combined", command };
  if (command === "init" && parsed.positionals.length > 1) {
    return { kind: "usage-error", message: "init takes at most one directory", command };
  }
  if (command === "import") {
    if (parsed.positionals.length > 1) return { kind: "usage-error", message: "import takes at most one repo", command };
    if (typeof v["to"] !== "string" || v["to"] === "") {
      return { kind: "usage-error", message: "import requires --to <dir>", command };
    }
  }
  if (command === "sync") {
    const c = v["concurrency"];
    if (typeof c === "string" && !(/^[1-8]$/.test(c))) {
      return { kind: "usage-error", message: `--concurrency must be an integer from 1 to 8 (got "${c}")`, command };
    }
    if (typeof v["mode"] === "string" && !["stealth", "commit"].includes(v["mode"])) {
      return { kind: "usage-error", message: `--mode must be "stealth" or "commit" (got "${v["mode"]}")`, command };
    }
  }
  if (command === "check" && typeof v["mode"] === "string" && !["stealth", "commit"].includes(v["mode"])) {
    return { kind: "usage-error", message: `--mode must be "stealth" or "commit" (got "${v["mode"]}")`, command };
  }

  const global: GlobalFlags = {
    json: v["json"] === true,
    noColor: v["no-color"] === true,
    quiet: v["quiet"] === true,
    verbose: v["verbose"] === true,
    ...(typeof v["config"] === "string" ? { config: v["config"] } : {}),
    ...(typeof v["cwd"] === "string" ? { cwd: v["cwd"] } : {}),
  };
  return { kind: "run", command, global, options: v, positionals: parsed.positionals };
}
