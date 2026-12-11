import type { Diagnostic } from "../diagnostics.js";

/** Adapter ids rulecast ships. The `Adapter.id` type stays open (`string`) for later plug-ins. */
export const KNOWN_ADAPTER_IDS = ["claude", "cursor", "agentsmd", "copilot", "codex"] as const;
export type KnownAdapterId = (typeof KNOWN_ADAPTER_IDS)[number];

export const ON_UNSUPPORTED_VALUES = ["warn", "error", "silent"] as const;
export type OnUnsupported = (typeof ON_UNSUPPORTED_VALUES)[number];

/** Include/exclude filter over adapter ids. Empty `include` = all; `exclude` wins. */
export interface TargetFilter {
  include: string[];
  exclude: string[];
}

export interface RuleMeta {
  description?: string;
  /** Normalised globs (split, trimmed, leading `./` stripped). Never evaluated by rulecast. */
  globs: string[];
  alwaysApply: boolean;
  targets: TargetFilter;
  /** Per-adapter frontmatter passthrough (`claude: {…}` etc.). */
  passthrough: Partial<Record<KnownAdapterId, Record<string, unknown>>>;
  /** Unknown top-level keys; kept, emitted nowhere. */
  extra: Record<string, unknown>;
}

export interface Rule {
  /** POSIX path under `rules/` without `.md`, e.g. `style/naming`. */
  id: string;
  /** Source-relative POSIX path, e.g. `rules/style/naming.md`. */
  origin: string;
  meta: RuleMeta;
  /** Markdown after the frontmatter, LF-normalised. */
  body: string;
}

export interface SourceFile {
  /** POSIX path relative to its folder (`skills/<name>/` or `docs/`). */
  path: string;
  bytes: Uint8Array;
}

export interface Skill {
  name: string;
  description: string;
  origin: string;
  targets: TargetFilter;
  /** Every file of the skill directory, including `SKILL.md`, sorted by path. Bytes are untouched. */
  files: SourceFile[];
}

export interface Agent {
  name: string;
  description: string;
  origin: string;
  targets: TargetFilter;
  /** Full file bytes, unchanged. */
  raw: Uint8Array;
}

/** `rulecast.source.json` (design §9.4). */
export interface SourceConfig {
  schema?: number;
  name?: string;
  description?: string;
  adapters?: string[];
  namespace?: string;
  onUnsupported?: OnUnsupported;
  /** Minimum CLI version (`major.minor.patch`). */
  rulecast?: string;
}

export interface SourceModel {
  /** Absolute path, informational only. */
  root: string;
  rules: Rule[];
  skills: Skill[];
  agents: Agent[];
  docs: SourceFile[];
  /** Key = repo-relative POSIX path (`CLAUDE.md`, `.github/copilot-instructions.md`); LF-normalised text. */
  seeds: Record<string, string>;
  config: SourceConfig;
  /** Loader warnings. Errors are thrown as a `SourceLoadError`. */
  diagnostics: Diagnostic[];
}

export type RuleKind = "always" | "scoped" | "requestable" | "manual";

/** The derived rule kind every adapter maps from (design §4). */
export function ruleKind(meta: Pick<RuleMeta, "alwaysApply" | "globs" | "description">): RuleKind {
  if (meta.alwaysApply) return "always";
  if (meta.globs.length > 0) return "scoped";
  if (meta.description !== undefined && meta.description !== "") return "requestable";
  return "manual";
}

/** Thrown by the loader when the source has errors. Carries every error found, not just the first. */
export class SourceLoadError extends Error {
  readonly errors: Diagnostic[];
  readonly warnings: Diagnostic[];
  constructor(errors: Diagnostic[], warnings: Diagnostic[]) {
    super(`source has ${errors.length} error${errors.length === 1 ? "" : "s"}`);
    this.name = "SourceLoadError";
    this.errors = errors;
    this.warnings = warnings;
  }
}
