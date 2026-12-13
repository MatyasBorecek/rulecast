// Owner: contract (frozen). Types shared by every skills phase (S9-S12). Change only deliberately.
import type { Diagnostic } from "../diagnostics.js";

export const SKILLS_SCHEMA = 1 as const;

/** POSIX-style path: forward slashes; absolute ones keep the drive ("C:/x"). Converted to native only at I/O. */
export type PosixPath = string;

export type Scope = "managed" | "personal" | "project" | "plugin";
export type EntryKind = "skill" | "command";
export type Override = "on" | "name-only" | "user-invocable-only" | "off";
export type OverrideFile = "managed" | "personal" | "project" | "project-local";
export type RepoVia = "config" | "workspace" | "root-scan" | "cwd";

/** Every directory the skills commands touch, resolved once from the environment (see `env.ts`). */
export interface SkillsEnv {
  platform: NodeJS.Platform;
  /** Normally `~/.claude`; `RULECAST_CLAUDE_HOME` or `CLAUDE_CONFIG_DIR` override it. */
  claudeHome: PosixPath;
  /** Claude Code policy dir; managed skills live at `<managedDir>/.claude/skills`. */
  managedDir: PosixPath;
  /** `<state>` from `stateRoot()`; skills data lives under `<state>/skills/`. */
  stateDir: PosixPath;
  cacheDir: PosixPath;
  userConfigFile: PosixPath;
  now(): Date;
}

export interface SkillFile {
  /** Relative to the skill folder, POSIX. */
  path: PosixPath;
  size: number;
  /** `hashBytes` (text files CRLF-normalised). */
  hash: string;
  /** sha256 over the raw bytes, no normalisation. Used for copy verification, preconditions and backups. */
  rawHash: string;
}

export interface ManagedBy {
  tool: "rulecast";
  /** Relative to the repo, e.g. ".git/rulecast/manifest.json". */
  manifest: PosixPath;
  /** Source-side id, e.g. "skills/deploy". */
  origin: string;
  modified: boolean;
}

export interface SkillEntry {
  /** 12 hex of sha256(scope + "\0" + foldKey(dir)); see `entryId()`. */
  id: string;
  /** Invocation name without "/": "deploy", "apps/web:deploy", "plug:deploy". */
  name: string;
  folder: string;
  kind: EntryKind;
  scope: Scope;
  /** Absolute skills/commands dir. */
  root: PosixPath;
  /** Absolute skill folder or command file. */
  dir: PosixPath;
  repo?: PosixPath;
  namespace?: string;
  plugin?: string;
  description?: string;
  frontmatter: Record<string, unknown>;
  userInvocable: boolean;
  modelInvocable: boolean;
  /** min(raw listing length, max description chars). */
  listingChars: number;
  listingCapped: boolean;
  files: SkillFile[];
  bytes: number;
  /** `skillTreeHash`: CRLF-insensitive, for duplicate and drift detection. Null when not hashed (tree over 100 MB, `I-SKILL-HASH-SKIPPED`). */
  hash: string | null;
  /** `skillRawTreeHash`: raw bytes, for verification, preconditions and backups. Null as `hash`; such a skill cannot be moved or copied. */
  rawHash: string | null;
  /** Set when the skill folder itself is a symlink/junction (exactly one link is followed); the link target. */
  linkedTo?: PosixPath;
  /** Any link or special file inside the folder. Move, copy and archive refuse with `E-SKILL-LINK`. */
  hasLinks: boolean;
  /** Plugin entries only: whether the plugin is enabled (`enabledPlugins`). */
  enabled?: boolean;
  managedBy?: ManagedBy;
  /** False for managed/plugin scope, `synced/` entries, or `managedBy`. */
  writable: boolean;
  diagnostics: Diagnostic[];
}

export interface RepoRef {
  /** 12 hex of sha256 over the fold key of `root`; see `repoId()`. The UI addresses repos by this id only. */
  id: string;
  root: PosixPath;
  via: RepoVia;
  isGit: boolean;
}

export interface OverrideLayer {
  file: PosixPath;
  level: OverrideFile;
  repo?: PosixPath;
  values: Record<string, Override>;
  error?: string;
}

export interface Inventory {
  schema: typeof SKILLS_SCHEMA;
  generatedAt: string;
  claudeHome: PosixPath;
  repos: RepoRef[];
  entries: SkillEntry[];
  overrides: OverrideLayer[];
  diagnostics: Diagnostic[];
}

export interface DiscoverOptions {
  cwd: PosixPath;
  configFile?: PosixPath;
  roots: PosixPath[];
  plugins: PosixPath[];
  scopes?: Scope[];
}

export type Visibility = "listed" | "name-only" | "user-only" | "hidden";

export interface ResolvedSkill {
  name: string;
  /** Entry id. */
  winner: string;
  /** Entry ids, highest precedence first. */
  shadowed: string[];
  override: Override;
  overrideFrom?: PosixPath;
  visibility: Visibility;
}

export interface ResolveResult {
  cwd: PosixPath;
  repo?: PosixPath;
  skills: ResolvedSkill[];
  diagnostics: Diagnostic[];
}

/** `doctor` finding: `{code, severity, message, entry?, path?, line?, hint?}` (design §17.7). */
export interface SkillFinding extends Diagnostic {
  /** Entry id. */
  entry?: string;
}

export interface DoctorReport {
  findings: SkillFinding[];
  counts: { error: number; warning: number; info: number };
}

export type BudgetSource = "env" | "settings" | "default";

/** Listing budget inputs (design §17.7). Defaults: fraction 0.01, max description chars 1536. */
export interface BudgetSettings {
  /** `skillListingBudgetFraction` (highest settings layer), else 0.01. */
  fraction: number;
  /** `SLASH_COMMAND_TOOL_CHAR_BUDGET` from the process env: an exact char budget that replaces `fraction * context * 4`. */
  charBudget?: number;
  /** `skillListingMaxDescChars` (highest settings layer), else 1536. */
  maxDescChars: number;
  /** "env" when `charBudget` is set, "settings" when `fraction` came from a settings file, else "default". */
  budgetSource: BudgetSource;
}

export const DEFAULT_BUDGET_FRACTION = 0.01;
export const DEFAULT_MAX_DESC_CHARS = 1536;
/** Token estimate: ceil(chars / CHARS_PER_TOKEN). */
export const CHARS_PER_TOKEN = 4;

export interface CostLine {
  name: string;
  /** Entry id. */
  entry: string;
  scope: Scope;
  visibility: Visibility;
  listingChars: number;
  capped: boolean;
  /** Estimate: ceil(listingChars / 4). */
  tokens: number;
}

/** `cost` document (design §17.7). Chars are the primary unit; token fields are estimates. */
export interface CostReport {
  contextTokens: number;
  budgetChars: number;
  budgetSource: BudgetSource;
  /** True unless `budgetSource` is "env" (fraction x context x CHARS_PER_TOKEN is an estimate). */
  budgetEstimated: boolean;
  maxDescChars: number;
  usedChars: number;
  usedTokens: number;
  overBudget: boolean;
  lines: CostLine[];
}

export type SkillTarget = { scope: "personal" } | { scope: "project"; repo: PosixPath };
export type PlanAction = "move" | "copy" | "disable" | "enable" | "restore";

/** Hashes in steps are `rawHash` values. Staging/trash detail is internal to `apply.ts`. */
export type PlanStep =
  | { op: "copy-dir"; from: PosixPath; to: PosixPath; hash: string }
  | { op: "verify"; path: PosixPath; hash: string }
  | { op: "backup-dir"; from: PosixPath; to: PosixPath; hash: string }
  | { op: "delete-dir"; path: PosixPath; hash: string }
  | { op: "set-override"; file: PosixPath; name: string; from: Override | null; to: Override | null }
  | { op: "archive"; from: PosixPath; to: PosixPath; hash: string }
  | { op: "unarchive"; from: PosixPath; to: PosixPath; hash: string };

/** What must still hold when the plan is applied; re-checked under the lock (`E-SKILL-PLAN-STALE`). */
export interface PlanPrecondition {
  path: PosixPath;
  kind: "tree" | "absent" | "file";
  /** For "tree" (skillRawTreeHash) and "file" (raw sha256). */
  rawHash?: string;
}

export interface PlanContext {
  env: SkillsEnv;
  runId: string;
  replace: boolean;
}

export interface SkillPlan {
  schema: typeof SKILLS_SCHEMA;
  /** Random; used by the UI. */
  id: string;
  action: PlanAction;
  runId: string;
  /** Entry ids. */
  entries: string[];
  steps: PlanStep[];
  preconditions: PlanPrecondition[];
  /** Any error diagnostic. */
  blocked: boolean;
  /** sha256 over steps plus preconditions; rechecked at apply. */
  fingerprint: string;
  diagnostics: Diagnostic[];
}

export interface ApplyResult {
  schema: typeof SKILLS_SCHEMA;
  planId: string;
  runId: string;
  ok: boolean;
  done: number;
  failed?: { step: number; code: string; message: string };
  journal: PosixPath;
  diagnostics: Diagnostic[];
}

/** Write-ahead journal states (design §17.9), in order; `rolled-back` is the terminal failure state. */
export const JOURNAL_STATES = ["planned", "staged", "committed", "backed-up", "source-trashed", "done", "rolled-back"] as const;
export type JournalState = (typeof JOURNAL_STATES)[number];

/** Stored at `<state>/skills/runs/<run-id>/journal.json`. */
export interface RunJournal {
  schema: typeof SKILLS_SCHEMA;
  runId: string;
  action: PlanAction;
  state: JournalState;
  startedAt: string;
  finishedAt?: string;
  plan: SkillPlan;
  done: number;
}

export interface UsageEvent {
  at: string;
  /** A hash of the session id, never the raw id. */
  session: string;
  /** Project folder basename only, never a full path. */
  project?: string;
  skill: string;
  via: "slash" | "tool" | "unknown";
}

export interface UsageRow {
  name: string;
  entry?: string;
  count: number;
  sessions: number;
  lastUsed: string;
}

export interface UsageReport {
  experimental: true;
  /** ISO UTC. */
  since?: string;
  /** Oldest event seen, ISO UTC. */
  oldest?: string;
  filesRead: number;
  linesRead: number;
  linesSkipped: number;
  /** Events whose skill name is not in the inventory (names never reported). */
  unknown: number;
  rows: UsageRow[];
  unused: string[];
}

/* JSON payloads (the envelope adds schema/ok/command) */

export type ListedSkill = Omit<SkillEntry, "files" | "frontmatter" | "diagnostics"> & { override: Override; shadowedBy?: string };

export interface ListDoc {
  claudeHome: PosixPath;
  cwd: PosixPath;
  repos: RepoRef[];
  skills: ListedSkill[];
  diagnostics: Diagnostic[];
}

export interface ShowDoc {
  cwd: PosixPath;
  name: string;
  winner: SkillEntry;
  shadowed: SkillEntry[];
  override: Override;
  overrideFrom?: PosixPath;
  visibility: Visibility;
}

export type DoctorDoc = DoctorReport & { strict: boolean };
export type CostDoc = CostReport;
export type UsageDoc = UsageReport;

export interface WriteDoc {
  dryRun: boolean;
  plan: SkillPlan;
  result?: ApplyResult;
}

export interface RunsDoc {
  /** `bytes`: size of the run's backups. */
  runs: Array<Pick<RunJournal, "runId" | "action" | "state" | "startedAt" | "finishedAt"> & { bytes: number }>;
}

export interface UiDoc {
  url: string;
  port: number;
}

export interface OkDoc<T> {
  schema: 1;
  ok: true;
  command: string;
  data: T;
}

/** `data` is set only for a blocked write plan (the `WriteDoc`, design §17.7). */
export interface ErrDoc<T = unknown> {
  schema: 1;
  ok: false;
  command: string;
  error: { code: string; message: string; hint?: string };
  data?: T;
}
