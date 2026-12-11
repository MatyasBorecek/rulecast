import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Adapter, AdapterRegistry, PlannedFile } from "../../src/adapter.js";
import { main } from "../../src/cli/main.js";
import { loadSource } from "../../src/source/load.js";
import type { SourceModel } from "../../src/source/model.js";
import { sourceTreeHash, syncRepo } from "../../src/engine/sync.js";
import type { RepoResult, SyncRepoOptions } from "../../src/engine/sync.js";
import { makeTree } from "./tmp.js";

/** Minimal adapter: one managed file per rule and skill file, plus seeds. Fictional layout `.fake/`. */
export const fakeAdapter: Adapter = {
  id: "claude",
  capabilities: {},
  plan(model, options) {
    const files: PlannedFile[] = [];
    for (const r of model.rules) {
      files.push({ path: `.fake/rules/${options.namespace}/${r.id}.md`, content: r.body, ownership: "managed", origin: r.origin, excludeFromGit: true });
    }
    for (const s of model.skills) {
      for (const f of s.files) {
        files.push({ path: `.fake/skills/${options.skillPrefix}${s.name}/${f.path}`, content: f.bytes, ownership: "managed", origin: `${s.origin}/${f.path}`, excludeFromGit: true });
      }
    }
    for (const [p, text] of Object.entries(model.seeds)) {
      files.push({ path: p, content: text, ownership: "seed", origin: `seed/${p}`, excludeFromGit: true });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { files, diagnostics: [] };
  },
};

export const registry: AdapterRegistry = new Map([["claude", fakeAdapter]]);

export const DEFAULT_SOURCE: Record<string, string> = {
  "rulecast.source.json": JSON.stringify({ schema: 1, name: "acme-shop-rules", adapters: ["claude"] }),
  "rules/general.md": "---\nalwaysApply: true\n---\nBe kind to todo-api users.\n",
  "rules/style/naming.md": "---\ndescription: naming\n---\nUse camelCase.\n",
  "seed/CLAUDE.md": "# acme-shop\n\nStarter notes.\n",
};

export async function makeSource(files: Record<string, string | Uint8Array> = DEFAULT_SOURCE) {
  const t = await makeTree(files);
  return { ...t, load: (): Promise<SourceModel> => loadSource(t.dir) };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export async function makeRepo(files: Record<string, string | Uint8Array> = { "README.md": "# acme-shop\n" }, init = true) {
  const t = await makeTree(files);
  if (init) {
    git(t.dir, "init", "-q");
    git(t.dir, "config", "user.email", "t@example.com");
    git(t.dir, "config", "user.name", "T");
    git(t.dir, "config", "core.autocrlf", "false");
    git(t.dir, "add", "-A");
    git(t.dir, "commit", "-qm", "init", "--allow-empty");
  }
  return t;
}

export const FLAGS = { noPrune: false, overwriteModified: false, force: false, rebuildManifest: false };

export async function sync(target: string, model: SourceModel, extra: Partial<SyncRepoOptions> = {}): Promise<RepoResult> {
  return syncRepo({
    target,
    model,
    registry,
    adapters: ["claude"],
    source: { spec: "./src", kind: "path", resolved: null, treeHash: sourceTreeHash(model) },
    dryRun: false,
    flags: FLAGS,
    allowNonGit: false,
    lock: { waitMs: 300 },
    ...extra,
  });
}

export async function read(root: string, rel: string): Promise<string> {
  return readFile(join(root, ...rel.split("/")), "utf8");
}

export async function write(root: string, rel: string, text: string | Uint8Array): Promise<void> {
  const abs = join(root, ...rel.split("/"));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, text);
}

export async function listAll(root: string, skip: string[] = [".git"]): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip.includes(r)) continue;
      if (e.isDirectory()) await walk(r);
      else out.push(r);
    }
  };
  await walk("");
  return out.sort();
}

export async function cli(argv: string[], cwd: string) {
  let out = "";
  let err = "";
  const code = await main(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd, env: {}, registry });
  return { code, out, err };
}
