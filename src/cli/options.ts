import { parseArgs } from "node:util";

export type CommandName = "sync" | "check" | "init" | "import" | "skills" | "audit" | "repeats" | "ui";
export const COMMANDS: readonly CommandName[] = ["sync", "check", "init", "import", "skills", "audit", "repeats", "ui"];

/** Subcommands of `rulecast skills`. Frozen with the skills contract; phases may not add any. */
export type SkillsSub = "list" | "show" | "doctor" | "cost" | "move" | "copy" | "disable" | "enable" | "restore" | "usage";
export const SKILLS_SUBS: readonly SkillsSub[] = ["list", "show", "doctor", "cost", "move", "copy", "disable", "enable", "restore", "usage"];

/** `multiple` options may be repeated and parse to `string[]`. */
export type OptionSpec = { type: "boolean" | "string"; short?: string; value?: string; multiple?: boolean; help: string };
export type OptionTable = Record<string, OptionSpec>;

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
  // `skills` options live per subcommand in SKILLS_OPTIONS.
  skills: {},
  audit: {
    since: { type: "string", value: "date|Nd", help: "start: YYYY-MM-DD (local midnight) or N days ago (default: 30d)" },
    until: { type: "string", value: "date|Nd", help: "end: YYYY-MM-DD (that day included) or N days ago (default: now)" },
  },
  repeats: {
    since: { type: "string", value: "date|Nd", help: "start: YYYY-MM-DD (local midnight) or N days ago (default: everything)" },
    until: { type: "string", value: "date|Nd", help: "end: YYYY-MM-DD (that day included) or N days ago (default: now)" },
    "min-sessions": { type: "string", value: "n", help: "list what was typed in at least <n> sessions (default: 3)" },
  },
  ui: {
    port: { type: "string", value: "n", help: "port on 127.0.0.1 (default: 0 = any free port)" },
    open: { type: "boolean", help: "open the page in the default browser" },
  },
};

const DISCOVERY_OPTIONS: OptionTable = {
  root: { type: "string", value: "dir", multiple: true, help: "also inventory the repos found under <dir> (repeatable)" },
  plugins: { type: "string", value: "dir", multiple: true, help: "also scan the plugin folder <dir> (repeatable)" },
};

const LIST_OPTIONS: OptionTable = {
  scope: { type: "string", value: "scope", multiple: true, help: "only managed|personal|project|plugin (repeatable)" },
  ...DISCOVERY_OPTIONS,
};

const DRY_RUN: OptionTable = { "dry-run": { type: "boolean", help: "show the plan, change nothing" } };
const ALLOW_TRACKED: OptionTable = {
  "allow-tracked": { type: "boolean", help: "allow changing skill files that git tracks" },
};

const MOVE_COPY_OPTIONS: OptionTable = {
  to: { type: "string", value: "personal|project|path", help: "destination: personal, project (repo of the cwd) or a repo path (required)" },
  replace: { type: "boolean", help: "replace a same-named skill at the destination (backed up first)" },
  ...DRY_RUN,
  root: DISCOVERY_OPTIONS["root"] as OptionSpec,
  ...ALLOW_TRACKED,
};

/** Final option tables of every `skills` subcommand (frozen with the skills contract). */
export const SKILLS_OPTIONS: Record<SkillsSub, OptionTable> = {
  list: LIST_OPTIONS,
  show: { ...DISCOVERY_OPTIONS },
  doctor: { ...LIST_OPTIONS, strict: { type: "boolean", help: "treat warnings as failures (exit 1)" } },
  cost: {
    ...DISCOVERY_OPTIONS,
    context: { type: "string", value: "tokens", help: "context window size in tokens (default: 200000)" },
  },
  move: MOVE_COPY_OPTIONS,
  copy: MOVE_COPY_OPTIONS,
  disable: {
    in: { type: "string", value: "personal|project", help: "settings file to write (default: project for a repo skill, else personal)" },
    via: { type: "string", value: "override|archive", help: "settings override (default) or archive the folder" },
    ...DRY_RUN,
    ...ALLOW_TRACKED,
  },
  enable: {
    in: { type: "string", value: "personal|project", help: "settings file to write (default: project for a repo skill, else personal)" },
    ...DRY_RUN,
  },
  restore: { ...DRY_RUN },
  usage: {
    since: { type: "string", value: "date|Nd", help: "only count uses since YYYY-MM-DD (local midnight) or N days ago (e.g. 30d)" },
    cache: { type: "boolean", help: "reuse and update the usage cache" },
    root: DISCOVERY_OPTIONS["root"] as OptionSpec,
  },
};

export const SKILLS_SUMMARY: Record<SkillsSub, { args: string; summary: string }> = {
  list: { args: "", summary: "list every skill and command with scope, owner and override" },
  show: { args: "<name|id>", summary: "show one skill: winner, shadowed copies, files and frontmatter" },
  doctor: { args: "", summary: "report duplicates, shadowing, budget and frontmatter problems" },
  cost: { args: "", summary: "estimate the listing cost of the visible skills against the budget" },
  move: { args: "<name|id>", summary: "move a skill to the personal scope or a repo" },
  copy: { args: "<name|id>", summary: "copy a skill to the personal scope or a repo" },
  disable: { args: "<name|id>", summary: "turn a skill off (settings override or archive)" },
  enable: { args: "<name|id>", summary: "undo disable" },
  restore: { args: "[<run-id>]", summary: "list write runs, or undo one" },
  usage: { args: "", summary: "count skill uses in local transcripts (experimental)" },
};

export const COMMAND_SUMMARY: Record<CommandName, { args: string; summary: string }> = {
  sync: { args: "[targets...]", summary: "cast the source into the target repos" },
  check: { args: "[targets...]", summary: "report drift between source and targets" },
  init: { args: "[dir]", summary: "scaffold a source folder and config" },
  import: { args: "[repo]", summary: "turn an existing repo's native files into a source" },
  skills: { args: "<subcommand>", summary: "inventory and manage Claude Code skills" },
  audit: { args: "", summary: "report how your Claude Code sessions went, against the period before (experimental)" },
  repeats: { args: "", summary: "list instructions you keep retyping, as candidates for a rule, hook or skill (experimental)" },
  ui: { args: "", summary: "local web UI for skills (experimental)" },
};

export interface GlobalFlags {
  config?: string;
  cwd?: string;
  json: boolean;
  noColor: boolean;
  quiet: boolean;
  verbose: boolean;
}

export type OptionValues = Record<string, string | boolean | string[] | undefined>;

export type ParsedCommandLine =
  | { kind: "help"; command?: CommandName; sub?: SkillsSub }
  | { kind: "version" }
  | { kind: "usage-error"; message: string; command?: CommandName; sub?: SkillsSub }
  | {
      kind: "run";
      command: CommandName;
      /** Set for `skills` only. */
      sub?: SkillsSub;
      global: GlobalFlags;
      /** `multiple` options are `string[]` (absent when not given). */
      options: OptionValues;
      positionals: string[];
    };

const toParseArgsOptions = (table: OptionTable) =>
  Object.fromEntries(
    Object.entries(table).map(([name, spec]) => [
      name,
      { type: spec.type, ...(spec.short ? { short: spec.short } : {}), ...(spec.multiple ? { multiple: true } : {}) },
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
  if (command === "skills") return parseSkills(rest);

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
  if (command === "audit" || command === "repeats") {
    if (parsed.positionals.length > 0) return { kind: "usage-error", message: `${command} takes no arguments`, command };
    for (const name of ["since", "until"]) {
      const value = v[name];
      if (typeof value === "string" && !isSinceValue(value)) {
        return { kind: "usage-error", message: `--${name} must be an ISO date (2026-01-31) or a number of days (30d) (got "${value}")`, command };
      }
    }
    const min = v["min-sessions"];
    if (typeof min === "string" && !/^[1-9]\d{0,5}$/.test(min)) {
      return { kind: "usage-error", message: `--min-sessions must be a positive integer (got "${min}")`, command };
    }
  }
  if (command === "ui") {
    if (parsed.positionals.length > 0) return { kind: "usage-error", message: "ui takes no arguments", command };
    const port = v["port"];
    if (typeof port === "string" && !(/^\d{1,5}$/.test(port) && Number(port) <= 65535)) {
      return { kind: "usage-error", message: `--port must be an integer from 0 to 65535 (got "${port}")`, command };
    }
  }

  return { kind: "run", command, global: globalFlags(v), options: v, positionals: parsed.positionals };
}

function globalFlags(v: OptionValues): GlobalFlags {
  return {
    json: v["json"] === true,
    noColor: v["no-color"] === true,
    quiet: v["quiet"] === true,
    verbose: v["verbose"] === true,
    ...(typeof v["config"] === "string" ? { config: v["config"] } : {}),
    ...(typeof v["cwd"] === "string" ? { cwd: v["cwd"] } : {}),
  };
}

const SCOPES = ["managed", "personal", "project", "plugin"];
const hasHelp = (args: readonly string[]) => args.some((a) => a === "--help" || a === "-h");

/** Value check shared by `--since`: an ISO-ish date or `<N>d`. */
export function isSinceValue(s: string): boolean {
  return /^\d{1,5}d$/.test(s) || (/^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(new Date(s).getTime()));
}

/** `skills <sub>`: the subcommand is the first non-dash token; parsed strictly against global + that sub's table. */
function parseSkills(rest: readonly string[]): ParsedCommandLine {
  const command: CommandName = "skills";
  let subIndex = -1;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === "--") break;
    if (GLOBAL_VALUE_OPTIONS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    subIndex = i;
    break;
  }
  const subList = SKILLS_SUBS.join(", ");
  if (subIndex === -1) {
    if (hasHelp(rest)) return { kind: "help", command };
    if (rest.some((a) => a === "--version" || a === "-v")) return { kind: "version" };
    return { kind: "usage-error", message: `missing subcommand (one of: ${subList})`, command };
  }
  const subName = rest[subIndex] as string;
  if (!(SKILLS_SUBS as readonly string[]).includes(subName)) {
    if (hasHelp(rest)) return { kind: "help", command };
    return { kind: "usage-error", message: `unknown skills subcommand: ${subName} (one of: ${subList})`, command };
  }
  const sub = subName as SkillsSub;
  const args = [...rest.slice(0, subIndex), ...rest.slice(subIndex + 1)];

  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: toParseArgsOptions({ ...GLOBAL_OPTIONS, ...SKILLS_OPTIONS[sub] }),
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    if (hasHelp(args)) return { kind: "help", command, sub };
    return { kind: "usage-error", message: (err as Error).message.split("\n")[0] ?? "invalid arguments", command, sub };
  }
  const v = parsed.values as OptionValues;
  if (v["help"]) return { kind: "help", command, sub };
  if (v["version"]) return { kind: "version" };
  const err = (message: string): ParsedCommandLine => ({ kind: "usage-error", message, command, sub });
  if (v["quiet"] && v["verbose"]) return err("--quiet and --verbose cannot be combined");

  const pos = parsed.positionals;
  const needsName = ["show", "move", "copy", "disable", "enable"].includes(sub);
  if (needsName && pos.length !== 1) return err(`skills ${sub} takes exactly one <name> (a skill name or entry id)`);
  if (sub === "restore" && pos.length > 1) return err("skills restore takes at most one run id");
  if (!needsName && sub !== "restore" && pos.length > 0) return err(`skills ${sub} takes no arguments`);

  const scopes = v["scope"];
  if (Array.isArray(scopes)) {
    const bad = scopes.find((s) => !SCOPES.includes(s));
    if (bad !== undefined) return err(`--scope must be one of ${SCOPES.join(", ")} (got "${bad}")`);
  }
  if ((sub === "move" || sub === "copy") && (typeof v["to"] !== "string" || v["to"] === "")) {
    return err(`skills ${sub} requires --to <personal|project|path>`);
  }
  if (typeof v["in"] === "string" && !["personal", "project"].includes(v["in"])) {
    return err(`--in must be "personal" or "project" (got "${v["in"]}")`);
  }
  if (typeof v["via"] === "string" && !["override", "archive"].includes(v["via"])) {
    return err(`--via must be "override" or "archive" (got "${v["via"]}")`);
  }
  const ctx = v["context"];
  if (typeof ctx === "string" && !(/^\d{1,9}$/.test(ctx) && Number(ctx) > 0)) {
    return err(`--context must be a positive integer number of tokens (got "${ctx}")`);
  }
  const since = v["since"];
  if (typeof since === "string" && !isSinceValue(since)) {
    return err(`--since must be an ISO date (2026-01-31) or a number of days (30d) (got "${since}")`);
  }

  return { kind: "run", command, sub, global: globalFlags(v), options: v, positionals: pos };
}
