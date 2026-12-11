import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWrite } from "./fsx.js";
import { plannedPathProblem } from "./paths.js";
import type { Mode } from "../adapter.js";
import { compareCodePoints } from "../source/ids.js";

export const MANIFEST_SCHEMA = 1;

export type EntryKind = "managed" | "seed" | "block";

export interface ManifestEntry {
  kind: EntryKind;
  /** Last applied hash. Absent for a create that has not landed yet (write-ahead). */
  hash?: string;
  adapter: string;
  origin: string;
  pendingHash?: string;
  /** Seed tombstone: the user deleted the seed; it is not recreated (design §5). */
  deleted?: boolean;
  /** `kind: "block"` only: the block id whose markers delimit the managed region; `hash` covers just that region. */
  block?: string;
}

export interface Manifest {
  schema: number;
  generation: number;
  tool: { name: string; version: string };
  mode: Mode;
  source: { spec: string; kind: string; resolved: string | null; treeHash: string; overlay?: { spec: string; treeHash: string } };
  adapters: string[];
  files: Record<string, ManifestEntry>;
  dirs: string[];
}

export class ManifestError extends Error {
  readonly code: "E-MANIFEST-NEWER" | "E-MANIFEST-CORRUPT" | "E-MANIFEST-AMBIGUOUS";
  constructor(code: ManifestError["code"], message: string) {
    super(message);
    this.name = "ManifestError";
    this.code = code;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses and validates manifest text. Every path is checked: a hostile manifest must not steer deletes outside the repo. */
export function parseManifest(text: string, where: string): Manifest {
  const corrupt = (why: string) =>
    new ManifestError("E-MANIFEST-CORRUPT", `manifest ${where} is corrupt: ${why}. Delete it to start over (managed files are then treated as owned; use --rebuild-manifest to re-adopt identical ones)`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw corrupt((err as Error).message);
  }
  if (!isObj(raw)) throw corrupt("not an object");
  if (typeof raw["schema"] !== "number") throw corrupt("missing schema");
  if (raw["schema"] > MANIFEST_SCHEMA) {
    throw new ManifestError("E-MANIFEST-NEWER", `manifest ${where} was written by a newer rulecast (schema ${raw["schema"]}); upgrade rulecast`);
  }
  if (typeof raw["generation"] !== "number" || !Number.isInteger(raw["generation"])) throw corrupt("bad generation");
  if (raw["mode"] !== "stealth" && raw["mode"] !== "commit") throw corrupt("bad mode");
  if (!isObj(raw["files"])) throw corrupt("files is not an object");
  if (!isObj(raw["source"]) || typeof raw["source"]["spec"] !== "string") throw corrupt("bad source");
  const files: Record<string, ManifestEntry> = {};
  for (const [path, e] of Object.entries(raw["files"])) {
    const problem = plannedPathProblem(path);
    if (problem) throw corrupt(`entry \`${path}\` ${problem}`);
    if (!isObj(e) || (e["kind"] !== "managed" && e["kind"] !== "seed" && e["kind"] !== "block")) throw corrupt(`entry \`${path}\` has a bad kind`);
    if (e["hash"] !== undefined && typeof e["hash"] !== "string") throw corrupt(`entry \`${path}\` has a bad hash`);
    if (e["pendingHash"] !== undefined && typeof e["pendingHash"] !== "string") throw corrupt(`entry \`${path}\` has a bad pendingHash`);
    if (e["kind"] === "block" && (typeof e["block"] !== "string" || !/^[a-z][a-z0-9-]*$/.test(e["block"]))) throw corrupt(`entry \`${path}\` has a bad block id`);
    files[path] = {
      kind: e["kind"],
      ...(e["hash"] !== undefined ? { hash: e["hash"] as string } : {}),
      adapter: typeof e["adapter"] === "string" ? e["adapter"] : "",
      origin: typeof e["origin"] === "string" ? e["origin"] : "",
      ...(e["pendingHash"] !== undefined ? { pendingHash: e["pendingHash"] as string } : {}),
      ...(e["deleted"] === true ? { deleted: true } : {}),
      ...(e["kind"] === "block" ? { block: e["block"] as string } : {}),
    };
  }
  const dirs: string[] = [];
  if (raw["dirs"] !== undefined) {
    if (!Array.isArray(raw["dirs"])) throw corrupt("dirs is not an array");
    for (const d of raw["dirs"]) {
      if (typeof d !== "string" || plannedPathProblem(d)) throw corrupt(`bad dir entry ${JSON.stringify(d)}`);
      dirs.push(d);
    }
  }
  const src = raw["source"];
  const tool = isObj(raw["tool"]) ? raw["tool"] : {};
  return {
    schema: raw["schema"],
    generation: raw["generation"],
    tool: { name: String(tool["name"] ?? "rulecast"), version: String(tool["version"] ?? "") },
    mode: raw["mode"],
    source: {
      spec: src["spec"] as string,
      kind: String(src["kind"] ?? ""),
      resolved: typeof src["resolved"] === "string" ? src["resolved"] : null,
      treeHash: String(src["treeHash"] ?? ""),
      ...(isObj(src["overlay"]) ? { overlay: { spec: String(src["overlay"]["spec"] ?? ""), treeHash: String(src["overlay"]["treeHash"] ?? "") } } : {}),
    },
    adapters: Array.isArray(raw["adapters"]) ? raw["adapters"].map(String) : [],
    files,
    dirs,
  };
}

/** Canonical text: fixed field order, sorted `files` keys and `dirs`, 2-space indent, trailing newline. */
export function serializeManifest(m: Manifest): string {
  const files: Record<string, unknown> = {};
  for (const path of Object.keys(m.files).sort(compareCodePoints)) {
    const e = m.files[path] as ManifestEntry;
    files[path] = {
      kind: e.kind,
      ...(e.hash !== undefined ? { hash: e.hash } : {}),
      adapter: e.adapter,
      origin: e.origin,
      ...(e.pendingHash !== undefined ? { pendingHash: e.pendingHash } : {}),
      ...(e.deleted === true ? { deleted: true } : {}),
      ...(e.block !== undefined ? { block: e.block } : {}),
    };
  }
  const out = {
    schema: m.schema,
    generation: m.generation,
    tool: m.tool,
    mode: m.mode,
    source: m.source,
    adapters: m.adapters,
    files,
    dirs: [...m.dirs].sort(compareCodePoints),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** The part of a manifest that decides whether a rewrite is needed (everything except generation and tool.version). */
export function manifestFingerprint(m: Manifest): string {
  return serializeManifest({ ...m, generation: 0, tool: { name: m.tool.name, version: "" } });
}

export async function readManifest(file: string): Promise<Manifest | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return parseManifest(text, file);
}

export async function writeManifest(file: string, m: Manifest): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await atomicWrite(file, serializeManifest(m));
}

export async function removeManifest(file: string): Promise<void> {
  await rm(file, { force: true });
}
