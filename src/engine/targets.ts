import { realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { LayerSettings, WorkspaceSpec } from "../config/consumer.js";
import { expandDirGlob, hasGlobChars, matchGlob } from "../source/glob.js";
import { pathKey } from "./repo.js";

export interface TargetItem {
  /** Absolute path handed to the engine (as written, not realpath'd). */
  path: string;
  /** Realpath-based identity key used for de-duplication. */
  identity: string;
  /** Settings from the matching `targets[]` object entry. */
  settings: LayerSettings;
  /** Set when the target cannot be used at all; the run continues with the other repos. */
  error?: { code: string; message: string };
}

export interface TargetNote {
  code: string;
  severity: "warning" | "info";
  message: string;
}

export interface TargetRequest {
  /** Explicit paths/globs (CLI positionals or config `targets` as `{path, settings}`), in order. */
  entries: Array<{ path: string; settings: LayerSettings }>;
  workspace?: WorkspaceSpec;
  /** Base for relative entries. */
  cwd: string;
  allowNonGit: boolean;
  /** Realpath of a local source folder; targets inside it are refused. */
  sourceRoot?: string;
  /** Settings of config `targets[]` objects, used to give CLI positionals their per-target layer. */
  configEntries?: Array<{ path: string; settings: LayerSettings }>;
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);
const exists = (p: string) => stat(p).then(() => true, () => false);

async function identityOf(p: string): Promise<string> {
  return pathKey(await realpath(p).catch(() => resolve(p)));
}

/** Expands one entry. Globs yield only git repositories (or any directory with `allowNonGit`). */
async function expandEntry(path: string, cwd: string, allowNonGit: boolean): Promise<{ dirs: string[]; glob: boolean }> {
  if (!hasGlobChars(path)) return { dirs: [resolve(cwd, path)], glob: false };
  const all = await expandDirGlob(cwd, path);
  const dirs: string[] = [];
  for (const d of all) if (allowNonGit || (await exists(join(d, ".git")))) dirs.push(d);
  return { dirs, glob: true };
}

/** Repositories below a workspace root: depth 1, or the `discover` glob; `ignore` globs match the root-relative path. */
export async function discoverWorkspace(ws: WorkspaceSpec): Promise<string[]> {
  const found = await expandDirGlob(ws.root, ws.discover ?? "*");
  const out: string[] = [];
  for (const d of found) {
    const rel = relative(ws.root, d).split(sep).join("/");
    if (rel === "" || rel.startsWith("..")) continue;
    if (ws.ignore.some((g) => matchGlob(g, rel) || matchGlob(g, rel.split("/").pop() as string))) continue;
    if (await exists(join(d, ".git"))) out.push(d);
  }
  return out;
}

function isSourceOrInside(identity: string, sourceRoot: string): boolean {
  const src = pathKey(sourceRoot);
  return identity === src || identity.startsWith(`${src}/`);
}

export async function collectTargets(req: TargetRequest): Promise<{ items: TargetItem[]; notes: TargetNote[] }> {
  const notes: TargetNote[] = [];
  const items: TargetItem[] = [];
  const seen = new Map<string, TargetItem>();
  const byConfig = new Map<string, LayerSettings>();

  for (const e of req.configEntries ?? []) {
    const { dirs } = await expandEntry(e.path, req.cwd, e.settings?.allowNonGit ?? req.allowNonGit);
    for (const d of dirs) {
      const id = await identityOf(d);
      if (!byConfig.has(id)) byConfig.set(id, e.settings);
    }
  }

  const add = async (path: string, settings: LayerSettings): Promise<void> => {
    const identity = await identityOf(path);
    const prior = seen.get(identity);
    if (prior) {
      notes.push({ code: "I-DUPLICATE-TARGET", severity: "info", message: `\`${path}\` is the same repository as \`${prior.path}\`; synced once` });
      return;
    }
    const item: TargetItem = { path, identity, settings: byConfig.get(identity) ?? settings };
    if (!(await isDir(path))) {
      item.error = { code: "E-TARGET-MISSING", message: `target is not a directory: ${path}` };
    } else if (req.sourceRoot && isSourceOrInside(identity, req.sourceRoot)) {
      item.error = { code: "E-TARGET-IS-SOURCE", message: `target ${path} is the source folder or inside it` };
    }
    seen.set(identity, item);
    items.push(item);
  };

  for (const e of req.entries) {
    const { dirs, glob } = await expandEntry(e.path, req.cwd, e.settings?.allowNonGit ?? req.allowNonGit);
    if (glob && dirs.length === 0) {
      notes.push({ code: "W-NO-MATCH", severity: "warning", message: `pattern \`${e.path}\` matched no repositories` });
    }
    for (const d of dirs) await add(d, e.settings);
  }
  if (req.workspace) {
    const dirs = await discoverWorkspace(req.workspace);
    if (dirs.length === 0) notes.push({ code: "W-NO-MATCH", severity: "warning", message: `workspace \`${req.workspace.root}\` contains no repositories` });
    for (const d of dirs) {
      // A workspace often holds the source repo itself; discovery skips it instead of failing the run.
      if (req.sourceRoot && isSourceOrInside(await identityOf(d), req.sourceRoot)) {
        notes.push({ code: "I-SKIP-SOURCE", severity: "info", message: `\`${d}\` is the source folder or inside it; not a target` });
        continue;
      }
      await add(d, {});
    }
  }
  return { items, notes };
}
