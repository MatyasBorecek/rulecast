import type { Diagnostic } from "./diagnostics.js";
import type { OnUnsupported, SourceModel } from "./source/model.js";

/** Git handling of managed files (design §7.4). */
export type Mode = "stealth" | "commit";

export type Ownership = "managed" | "seed" | "block";

/** One file an adapter wants in the target repo (design §8.1). */
export interface PlannedFile {
  /** Repo-relative POSIX path. Validated by the engine before anything is read or written. */
  path: string;
  /** Text is written as LF; bytes are written untouched. */
  content: string | Uint8Array;
  ownership: Ownership;
  /** Reserved for `ownership: "block"` (S6). */
  block?: { id: string };
  /** Source-relative file this output came from (shown in the manifest and diagnostics). */
  origin: string;
  /** Hint only: the engine decides from mode and the seed setting. */
  excludeFromGit: boolean;
}

export interface AdapterOptions {
  namespace: string;
  enabledAdapters: readonly string[];
  skillPrefix: string;
  mode: Mode;
  onUnsupported: OnUnsupported;
  options: Record<string, unknown>;
}

export interface AdapterResult {
  files: PlannedFile[];
  diagnostics: Diagnostic[];
}

export interface Capabilities {
  [feature: string]: boolean | string | undefined;
}

/** A pure function from the source model to planned files. No IO. */
export interface Adapter {
  id: string;
  capabilities: Capabilities;
  plan(model: SourceModel, options: AdapterOptions): AdapterResult;
}

export type AdapterRegistry = ReadonlyMap<string, Adapter>;
