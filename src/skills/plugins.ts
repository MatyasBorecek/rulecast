// Owner: S9. Plugin-scope entries (design §17.3). Reads only documented files: installed_plugins.json, plugin.json.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { foldKey } from "../engine/paths.js";
import { isReservedName, scanSkillFolder, scanSkillsDirFull } from "./scan.js";
import type { PosixPath, SkillEntry, SkillsEnv } from "./model.js";
import { entryId, toNative, toPosix } from "./paths.js";

const MAX_JSON_BYTES = 1024 * 1024;

async function readJson(file: string): Promise<unknown> {
  try {
    const s = await stat(file);
    if (!s.isFile() || s.size > MAX_JSON_BYTES) return undefined;
    return JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, "")) as unknown;
  } catch {
    return undefined;
  }
}

const isDir = (p: string): Promise<boolean> => stat(p).then((s) => s.isDirectory(), () => false);
const isFile = (p: string): Promise<boolean> => stat(p).then((s) => s.isFile(), () => false);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

interface PluginDir {
  /** Native dir. */
  dir: string;
  /** `name@marketplace` when it came from installed_plugins.json. */
  key?: string;
}

async function listDirs(parent: string): Promise<string[]> {
  try {
    const names = (await readdir(parent)).sort();
    const out: string[] = [];
    for (const n of names) if (n !== ".git" && n !== "node_modules" && (await isDir(join(parent, n)))) out.push(join(parent, n));
    return out;
  } catch {
    return [];
  }
}

const hasManifest = (dir: string): Promise<boolean> => isFile(join(dir, ".claude-plugin", "plugin.json"));

/** True when `child` stays inside `base` (both native, resolved). */
function inside(base: string, child: string): boolean {
  const b = foldKey(toPosix(resolve(base))).replace(/\/+$/, "");
  const c = foldKey(toPosix(resolve(child)));
  return c === b || c.startsWith(`${b}/`);
}

function lookupEnabled(enabled: Record<string, boolean>, key: string | undefined, name: string): boolean | undefined {
  if (key !== undefined && key in enabled) return enabled[key];
  const k = key !== undefined ? foldKey(key) : undefined;
  for (const [ek, v] of Object.entries(enabled)) if (k !== undefined && foldKey(ek) === k) return v;
  for (const [ek, v] of Object.entries(enabled)) {
    const at = ek.indexOf("@");
    if ((at < 0 ? ek : ek.slice(0, at)) === name) return v;
  }
  return undefined;
}

async function scanPlugin(p: PluginDir, enabledPlugins: Record<string, boolean>): Promise<SkillEntry[]> {
  const manifest = obj(await readJson(join(p.dir, ".claude-plugin", "plugin.json")));
  const folderName = toPosix(p.dir).split("/").pop() ?? "plugin";
  const keyName = p.key !== undefined ? p.key.split("@")[0] : undefined;
  const mName = typeof manifest?.["name"] === "string" && (manifest["name"] as string).trim() !== "" ? (manifest["name"] as string) : undefined;
  const name = mName ?? (keyName !== undefined && keyName !== "" ? keyName : folderName);
  const defaultEnabled = typeof manifest?.["defaultEnabled"] === "boolean" ? (manifest["defaultEnabled"] as boolean) : undefined;
  const enabled = lookupEnabled(enabledPlugins, p.key, name) ?? defaultEnabled ?? true;
  const extra = { plugin: name, enabled } as Partial<SkillEntry>;

  const roots: string[] = [];
  const singles: string[] = [];
  const decl = manifest?.["skills"];
  const declared = typeof decl === "string" ? [decl] : Array.isArray(decl) ? decl.filter((x): x is string => typeof x === "string") : [];
  for (const d of declared) {
    const abs = isAbsolute(d) ? d : resolve(p.dir, d);
    if (!inside(p.dir, abs)) continue;
    if (await isFile(join(abs, "SKILL.md"))) singles.push(abs);
    else if (await isDir(abs)) roots.push(abs);
  }
  if (await isDir(join(p.dir, "skills"))) roots.unshift(join(p.dir, "skills"));
  const out: SkillEntry[] = [];
  const seen = new Set<string>();
  const add = (e: SkillEntry): void => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    if (isReservedName(name) && !e.diagnostics.some((d) => d.code === "W-SKILL-RESERVED-NAME")) {
      e.diagnostics.push({ code: "W-SKILL-RESERVED-NAME", severity: "warning", message: `plugin \`${name}\` has a reserved name`, path: e.dir, hint: "rename the plugin" });
    }
    out.push(e);
  };
  for (const r of roots) for (const e of (await scanSkillsDirFull(toPosix(r), "plugin", extra)).entries) add(e);
  for (const s of singles) {
    const e = await scanSkillFolder(toPosix(s), "plugin", extra);
    if (e) add(e);
  }
  if (roots.length === 0 && singles.length === 0 && (await isFile(join(p.dir, "SKILL.md")))) {
    const e = await scanSkillFolder(toPosix(p.dir), "plugin", extra);
    if (e) add(e);
  }
  return out;
}

/**
 * Plugin-scope entries (design §17.3): every distinct `installPath` in `<plugin root>/installed_plugins.json`, folders
 * under `<plugin root>/synced/`, every `--plugins <dir>` (`extraDirs`) and `@skills-dir` plugins inside `skillsDirs`.
 * Entries are named `<plugin>:<skill>`; `enabled` from `enabledPlugins`, else the manifest `defaultEnabled`, else true.
 * Never reads undocumented plugin files; never scans orphaned versions.
 */
export async function discoverPlugins(
  env: SkillsEnv,
  extraDirs: PosixPath[],
  skillsDirs: PosixPath[],
  enabledPlugins: Record<string, boolean>,
): Promise<SkillEntry[]> {
  const pluginRoot = join(toNative(env.claudeHome), "plugins");
  const dirs: PluginDir[] = [];

  const installed = obj(await readJson(join(pluginRoot, "installed_plugins.json")));
  const plugins = obj(installed?.["plugins"]);
  if (plugins) {
    for (const [key, list] of Object.entries(plugins)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const ip = obj(item)?.["installPath"];
        if (typeof ip !== "string" || ip === "") continue;
        const abs = isAbsolute(ip) ? ip : resolve(pluginRoot, ip);
        if (await isDir(abs)) dirs.push({ dir: abs, key });
      }
    }
  }
  for (const d of await listDirs(join(pluginRoot, "synced"))) dirs.push({ dir: d });
  for (const e of extraDirs) {
    const native = toNative(e);
    if (!(await isDir(native))) continue;
    if ((await hasManifest(native)) || (await isFile(join(native, "SKILL.md"))) || (await isDir(join(native, "skills")))) dirs.push({ dir: native });
    else for (const c of await listDirs(native)) if ((await hasManifest(c)) || (await isDir(join(c, "skills")))) dirs.push({ dir: c });
  }
  for (const sd of skillsDirs) {
    for (const c of await listDirs(toNative(sd))) if (await hasManifest(c)) dirs.push({ dir: c });
  }

  const out: SkillEntry[] = [];
  const done = new Set<string>();
  const ids = new Set<string>();
  for (const p of dirs) {
    const real = foldKey(toPosix(await realpath(p.dir).catch(() => p.dir)));
    if (done.has(real)) continue;
    done.add(real);
    for (const e of await scanPlugin(p, enabledPlugins)) {
      const id = entryId("plugin", e.dir);
      if (ids.has(id)) continue;
      ids.add(id);
      out.push(e);
    }
  }
  return out;
}
