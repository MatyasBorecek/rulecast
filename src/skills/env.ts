// Owner: contract. The only file under src/skills that may import node:os (purity test).
import { homedir, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { userConfigFile } from "../config/consumer.js";
import { foldKey } from "../engine/paths.js";
import { cacheRoot } from "../source/resolve.js";
import { SkillsError } from "./errors.js";
import type { PosixPath, SkillsEnv } from "./model.js";
import { toPosix } from "./paths.js";

type Env = Record<string, string | undefined>;

const pathFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

function homeOf(env: Env, platform: NodeJS.Platform): string {
  const fromEnv = platform === "win32" ? env["USERPROFILE"] : env["HOME"];
  return fromEnv && fromEnv !== "" ? fromEnv : homedir();
}

const set = (v: string | undefined): v is string => v !== undefined && v !== "";

/**
 * Root of rulecast's own state (journals, backups, the skills lock). Native path.
 * `RULECAST_STATE`, else `%LOCALAPPDATA%\rulecast\state` on win32, else `$XDG_STATE_HOME/rulecast`, else
 * `~/.local/state/rulecast`.
 */
export function stateRoot(env: Env, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  if (set(env["RULECAST_STATE"])) return p.resolve(env["RULECAST_STATE"]);
  if (platform === "win32") {
    const base = set(env["LOCALAPPDATA"]) ? env["LOCALAPPDATA"] : p.join(homeOf(env, platform), "AppData", "Local");
    return p.join(base, "rulecast", "state");
  }
  const xdg = env["XDG_STATE_HOME"];
  if (set(xdg) && p.isAbsolute(xdg)) return p.join(xdg, "rulecast");
  return p.join(homeOf(env, platform), ".local", "state", "rulecast");
}

/** Claude Code's policy (managed settings) directory for `platform`; managed skills are under `<dir>/.claude/skills`. */
function defaultManagedDir(platform: NodeJS.Platform): string {
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return "/etc/claude-code";
}

function claudeHomeOf(env: Env, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  if (set(env["RULECAST_CLAUDE_HOME"])) return p.resolve(env["RULECAST_CLAUDE_HOME"]);
  if (set(env["CLAUDE_CONFIG_DIR"])) return p.resolve(env["CLAUDE_CONFIG_DIR"]);
  return p.join(homeOf(env, platform), ".claude");
}

function userConfigOf(env: Env, platform: NodeJS.Platform): string {
  const found = userConfigFile(env, platform);
  if (found) return found;
  const p = pathFor(platform);
  const home = homeOf(env, platform);
  return platform === "win32" ? p.join(home, "AppData", "Roaming", "rulecast", "config.json") : p.join(home, ".config", "rulecast", "config.json");
}

function isInside(root: PosixPath, candidate: PosixPath): boolean {
  const r = foldKey(root.replace(/\/+$/, ""));
  const c = foldKey(candidate);
  return c === r || c.startsWith(`${r}/`);
}

/**
 * Resolves every directory the skills commands use. Env seams (all optional):
 * `RULECAST_CLAUDE_HOME` (else `CLAUDE_CONFIG_DIR`, else `~/.claude`), `RULECAST_CLAUDE_MANAGED`, `RULECAST_STATE`,
 * `RULECAST_CACHE`, `APPDATA`/`XDG_CONFIG_HOME` (user config), `RULECAST_NOW` (fixed ISO time for tests).
 * With `RULECAST_TEST_GUARD=1` it throws `E-TEST-GUARD` when any resolved dir lies outside `os.tmpdir()`, so a test
 * can never touch the real home directory.
 */
export function skillsEnv(env: Env, platform: NodeJS.Platform = process.platform): SkillsEnv {
  const p = pathFor(platform);
  const managed = set(env["RULECAST_CLAUDE_MANAGED"]) ? p.resolve(env["RULECAST_CLAUDE_MANAGED"]) : defaultManagedDir(platform);
  const fixedNow = set(env["RULECAST_NOW"]) ? new Date(env["RULECAST_NOW"]) : undefined;
  if (fixedNow && Number.isNaN(fixedNow.getTime())) {
    throw new SkillsError("E-USAGE", `RULECAST_NOW is not a valid date: ${env["RULECAST_NOW"]}`);
  }
  const out: SkillsEnv = {
    platform,
    claudeHome: toPosix(claudeHomeOf(env, platform), platform),
    managedDir: toPosix(managed, platform),
    stateDir: toPosix(stateRoot(env, platform), platform),
    cacheDir: toPosix(cacheRoot(env, platform), platform),
    userConfigFile: toPosix(userConfigOf(env, platform), platform),
    now: () => (fixedNow ? new Date(fixedNow.getTime()) : new Date()),
  };
  if (env["RULECAST_TEST_GUARD"] === "1") {
    const tmp = toPosix(tmpdir(), process.platform);
    for (const key of ["claudeHome", "managedDir", "stateDir", "cacheDir", "userConfigFile"] as const) {
      if (!isInside(tmp, out[key])) {
        throw new SkillsError("E-TEST-GUARD", `RULECAST_TEST_GUARD: ${key} resolves outside the temp dir (${out[key]})`, "set every env seam to a temp dir (see test/helpers/skills.ts)");
      }
    }
  }
  return out;
}

/** `<state>/skills`: everything the skills commands persist. */
export function skillsStateDir(env: SkillsEnv): PosixPath {
  return posix.join(env.stateDir, "skills");
}

/** `<state>/skills/lock`: one lock for every skills write command (acquire with `refreshMs`). */
export function skillsLockFile(env: SkillsEnv): PosixPath {
  return posix.join(env.stateDir, "skills", "lock");
}

/** `<state>/skills/runs/<run-id>/journal.json`. */
export function journalFile(env: SkillsEnv, runId: string): PosixPath {
  return posix.join(env.stateDir, "skills", "runs", runId, "journal.json");
}

/** `<state>/skills/overrides.json`: previous override values kept for `enable`/`restore`. */
export function overridesStateFile(env: SkillsEnv): PosixPath {
  return posix.join(env.stateDir, "skills", "overrides.json");
}
