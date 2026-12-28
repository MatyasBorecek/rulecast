// Owner: S10. Crash-safe apply of a skills write plan (design §17.9, §17.10).
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";
import type { Diagnostic } from "../diagnostics.js";
import { TMP_PREFIX } from "../engine/fsx.js";
import { acquireLock, LockError } from "../engine/lock.js";
import { readManifest } from "../engine/manifest.js";
import { foldKey } from "../engine/paths.js";
import { discoverRepo, manifestLocations, trackedPaths } from "../engine/repo.js";
import { parseFrontmatter } from "../frontmatter.js";
import { journalFile, skillsLockFile } from "./env.js";
import { isSkillsError, SkillsError } from "./errors.js";
import { skillRawTreeHash, rawFileHash } from "./hash.js";
import type { TreeItem } from "./hash.js";
import { readStoredJournal, runIds, stateIndex, writeJournal } from "./journal.js";
import type { StoredJournal } from "./journal.js";
import type { ApplyResult, Inventory, JournalState, Override, PlanStep, PosixPath, SkillEntry, SkillPlan, SkillsEnv } from "./model.js";
import { SKILLS_SCHEMA } from "./model.js";
import { toNative, toPosix } from "./paths.js";
import { realPosix } from "./repos.js";
import { archiveRoot, computeFingerprint, diag, finalizePlan, overrideDecision, repoOfPath, runDir, scopeBase } from "./plan.js";
import { bytesHash, overrideInText, putOverrideRecord, readBytes, readOverrideRecord, writeSettingsOverride, editSettingsText } from "./settings-write.js";

/* ------------------------------------------------------------------------------------------------------------- */
/* Test seams                                                                                                      */
/* ------------------------------------------------------------------------------------------------------------- */

/** Thrown by `applyTestHooks.crash` to simulate the process dying: nothing is rolled back or cleaned up. */
export class SimulatedCrash extends Error {
  constructor(readonly point: string) {
    super(`simulated crash at ${point}`);
    this.name = "SimulatedCrash";
  }
}

/**
 * Test-only seams; never set outside tests. `crashAt` names a point (`state:<journal state>`, `rename:verify`,
 * `rename:delete-dir`, `rename:unarchive`, `finalize`) where apply stops as if the process died. `afterStage` runs
 * on each staging dir right after the copy (to tamper with it).
 */
export const applyTestHooks: { crashAt?: string; afterStage?: (stagingNative: string) => Promise<void> } = {};

async function point(name: string): Promise<void> {
  if (applyTestHooks.crashAt === name) throw new SimulatedCrash(name);
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Tree helpers                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------- */

export interface ScannedTree {
  items: TreeItem[];
  files: Array<{ path: PosixPath; size: number; rawHash: string; exec: boolean }>;
  /** Relative paths of links, junctions and special files ("." for the folder itself). */
  links: PosixPath[];
  bytes: number;
}

/** Walks a skill folder without following links. Undefined when it does not exist. */
export async function scanTree(dirNative: string): Promise<ScannedTree | undefined> {
  const top = await lstat(dirNative).catch(() => undefined);
  if (!top) return undefined;
  const out: ScannedTree = { items: [], files: [], links: [], bytes: 0 };
  if (!top.isDirectory()) {
    out.links.push(".");
    return out;
  }
  const walk = async (native: string, rel: string): Promise<void> => {
    const names = await readdir(native);
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const p = join(native, name);
      const st = await lstat(p);
      if (st.isSymbolicLink()) {
        out.links.push(r);
        continue;
      }
      if (st.isDirectory()) await walk(p, r);
      else if (st.isFile()) {
        const bytes = await readFile(p);
        out.items.push({ path: r, bytes });
        out.files.push({ path: r, size: bytes.length, rawHash: rawFileHash(bytes), exec: (st.mode & 0o111) !== 0 });
        out.bytes += bytes.length;
      } else out.links.push(r);
    }
  };
  await walk(dirNative, "");
  return out;
}

/** Raw tree hash of a folder, or undefined when it is missing or holds a link. */
export async function treeHash(dirNative: string): Promise<string | undefined> {
  const t = await scanTree(dirNative);
  if (!t || t.links.length) return undefined;
  return skillRawTreeHash(t.items);
}

/** Copies a folder keeping bytes and the executable bit only. Refuses links (`E-SKILL-LINK`). */
async function copyTree(fromNative: string, toNative_: string): Promise<void> {
  const t = await scanTree(fromNative);
  if (!t) throw new SkillsError("E-SKILL-PLAN-STALE", `${fromNative} no longer exists`);
  if (t.links.length) throw new SkillsError("E-SKILL-LINK", `${fromNative} contains links: ${t.links.join(", ")}`);
  await mkdir(toNative_, { recursive: true });
  for (const f of t.files) {
    const dst = join(toNative_, ...f.path.split("/"));
    await mkdir(resolve(dst, ".."), { recursive: true });
    const item = t.items.find((i) => i.path === f.path) as { bytes: Uint8Array };
    await writeFile(dst, item.bytes, { mode: f.exec ? 0o755 : 0o644 });
    if (f.exec && process.platform !== "win32") await chmod(dst, 0o755);
  }
}

/** Actual name of `p` in its parent when it exists under any case or normalisation (fold key), else undefined. */
export async function existsFold(p: PosixPath, platform: NodeJS.Platform): Promise<string | undefined> {
  const parent = posix.dirname(p);
  const want = foldKey(posix.basename(p));
  let names: string[];
  try {
    names = await readdir(toNative(parent, platform));
  } catch {
    return undefined;
  }
  return names.find((n) => foldKey(n) === want);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isBusy = (err: unknown) => ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "");

async function renameRetry(from: string, to: string, tries = 5): Promise<void> {
  for (let r = 0; ; r++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (isBusy(err) && r < tries - 1) {
        await sleep(30 * 2 ** r);
        continue;
      }
      throw err;
    }
  }
}

/** Clears read-only bits, then removes a tree (only used on trash, staging and our own copies). */
async function removeTree(native: string): Promise<void> {
  const st = await lstat(native).catch(() => undefined);
  if (!st) return;
  const writable = async (p: string): Promise<void> => {
    const s = await lstat(p).catch(() => undefined);
    if (!s || s.isSymbolicLink()) return;
    await chmod(p, s.isDirectory() ? 0o755 : 0o644).catch(() => undefined);
    if (s.isDirectory()) for (const n of await readdir(p).catch(() => [] as string[])) await writable(join(p, n));
  };
  await writable(native);
  for (let r = 0; ; r++) {
    try {
      await rm(native, { recursive: true, force: true });
      return;
    } catch (err) {
      if (isBusy(err) && r < 4) {
        await sleep(50 * 2 ** r);
        continue;
      }
      throw err;
    }
  }
}

const tmpName = () => `${TMP_PREFIX}${randomBytes(6).toString("hex")}`;

/* ------------------------------------------------------------------------------------------------------------- */
/* Archive index                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------- */

export interface ArchiveRecord {
  /** Entry id of the archived folder (also its folder name under the archive). */
  id: string;
  name: string;
  folder: string;
  /** Original folder. */
  dir: PosixPath;
  scope: "personal" | "project";
  repo?: PosixPath;
  rawHash: string;
  runId: string;
}

const indexFile = (env: SkillsEnv) => posix.join(archiveRoot(env), "index.json");

/** Archive index, limited to records whose archived folder still exists. */
export async function readArchiveIndex(env: SkillsEnv): Promise<ArchiveRecord[]> {
  const bytes = await readBytes(toNative(indexFile(env), env.platform));
  if (!bytes) return [];
  let parsed: { records?: ArchiveRecord[] };
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as { records?: ArchiveRecord[] };
  } catch {
    throw new SkillsError("E-SKILL-JOURNAL", `${indexFile(env)} is not readable JSON`, "move it aside");
  }
  const out: ArchiveRecord[] = [];
  for (const r of parsed.records ?? []) {
    const there = await stat(toNative(posix.join(archiveRoot(env), r.id), env.platform)).then((s) => s.isDirectory(), () => false);
    if (there) out.push(r);
  }
  return out;
}

/** Archive records matching a name (fold key, also the frontmatter name and folder) or an entry id. */
export async function findArchived(env: SkillsEnv, nameOrId: string): Promise<ArchiveRecord[]> {
  const k = foldKey(nameOrId);
  return (await readArchiveIndex(env)).filter((r) => r.id === nameOrId || foldKey(r.name) === k || foldKey(r.folder) === k);
}

/**
 * A synthetic entry for an archived folder, for `planEnable`: `dir` is the archive copy, `root`/`folder` the original
 * place. Its `rawHash` is the one recorded at archive time, so a changed archive fails as `E-SKILL-PLAN-STALE`.
 */
export async function archivedEntry(env: SkillsEnv, rec: ArchiveRecord): Promise<SkillEntry> {
  const dir = posix.join(archiveRoot(env), rec.id);
  const t = await scanTree(toNative(dir, env.platform));
  return {
    id: rec.id,
    name: rec.name,
    folder: rec.folder,
    kind: "skill",
    scope: rec.scope,
    root: posix.dirname(rec.dir),
    dir,
    ...(rec.repo ? { repo: rec.repo } : {}),
    frontmatter: {},
    userInvocable: true,
    modelInvocable: true,
    listingChars: 0,
    listingCapped: false,
    files: (t?.files ?? []).map((f) => ({ path: f.path, size: f.size, hash: f.rawHash, rawHash: f.rawHash })),
    bytes: t?.bytes ?? 0,
    hash: rec.rawHash,
    rawHash: rec.rawHash,
    hasLinks: (t?.links.length ?? 0) > 0,
    writable: true,
    diagnostics: [],
  };
}

async function writeArchiveIndex(env: SkillsEnv, records: ArchiveRecord[]): Promise<void> {
  await mkdir(toNative(archiveRoot(env), env.platform), { recursive: true, mode: 0o700 });
  const file = toNative(indexFile(env), env.platform);
  const tmp = `${file}.${tmpName()}`;
  await writeFile(tmp, `${JSON.stringify({ schema: 1, records }, null, 2)}\n`);
  await renameRetry(tmp, file);
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Step interpreter                                                                                                */
/* ------------------------------------------------------------------------------------------------------------- */

interface Runner {
  env: SkillsEnv;
  j: StoredJournal;
  diagnostics: Diagnostic[];
}

const nat = (r: Runner, p: PosixPath) => toNative(p, r.env.platform);
const exists = (native: string) => lstat(native).then(() => true, () => false);

async function save(r: Runner): Promise<void> {
  await writeJournal(r.env, r.j);
}

async function advance(r: Runner, s: JournalState): Promise<void> {
  if (stateIndex(s) > stateIndex(r.j.state)) r.j.state = s;
  await save(r);
  await point(`state:${s}`);
}

async function stagingFor(r: Runner, target: PosixPath, base: PosixPath): Promise<PosixPath> {
  let staging = r.j.work.staging[target];
  if (!staging) {
    staging = posix.join(base, tmpName());
    r.j.work.staging[target] = staging;
    await save(r);
  }
  return staging;
}

async function stage(r: Runner, from: PosixPath, to: PosixPath): Promise<void> {
  const base = scopeBase(to);
  await mkdir(nat(r, base), { recursive: true });
  const staging = await stagingFor(r, to, base);
  await removeTree(nat(r, staging));
  await copyTree(nat(r, from), nat(r, staging));
  await applyTestHooks.afterStage?.(nat(r, staging));
}

/** Verifies the staging of `target` and renames it into place. Idempotent after a crash. */
async function commit(r: Runner, target: PosixPath, hash: string, crashPoint: string): Promise<void> {
  const staging = r.j.work.staging[target];
  const stagingThere = staging !== undefined && (await exists(nat(r, staging)));
  if (!stagingThere) {
    if ((await treeHash(nat(r, target))) === hash) {
      if (!r.j.work.placed.includes(target)) r.j.work.placed.push(target);
      r.j.work.committed = true;
      delete r.j.work.staging[target];
      return;
    }
    throw new SkillsError("E-SKILL-JOURNAL", `staging for ${target} is missing and the target is not in place`);
  }
  const got = await scanTree(nat(r, staging as string));
  const gotHash = got && !got.links.length ? skillRawTreeHash(got.items) : undefined;
  if (gotHash !== hash) {
    await removeTree(nat(r, staging as string));
    delete r.j.work.staging[target];
    await save(r);
    throw new SkillsError("E-SKILL-VERIFY", `the copy of ${target} does not match its source (raw tree hash or file list differs)`, "nothing was changed; run the command again");
  }
  if (await existsFold(target, r.env.platform)) {
    throw new SkillsError("E-SKILL-EXISTS", `${target} appeared while rulecast was working`);
  }
  await mkdir(nat(r, posix.dirname(target)), { recursive: true });
  // Write-ahead: the journal says "committed" before the rename, so a crash right after it rolls forward.
  const wasCommitted = r.j.work.committed;
  if (!r.j.work.placed.includes(target)) r.j.work.placed.push(target);
  r.j.work.committed = true;
  await save(r);
  try {
    await renameRetry(nat(r, staging as string), nat(r, target));
  } catch (err) {
    r.j.work.placed = r.j.work.placed.filter((p) => p !== target);
    r.j.work.committed = wasCommitted;
    await save(r);
    throw err;
  }
  await point(crashPoint);
  delete r.j.work.staging[target];
}

/** True when `target` was renamed into place and its staging entry is gone (nothing left to do for it). */
const settled = (r: Runner, target: PosixPath) => r.j.work.placed.includes(target) && r.j.work.staging[target] === undefined;

class BusyError extends SkillsError {}

async function trashDir(r: Runner, path: PosixPath): Promise<void> {
  const known = r.j.work.trash.find((t) => t.from === path);
  if (known && (await exists(nat(r, known.dir))) && !(await exists(nat(r, path)))) return;
  const entry = known ?? { dir: posix.join(scopeBase(path), tmpName()), from: path };
  if (!known) {
    r.j.work.trash.push(entry);
    await save(r);
  }
  try {
    await renameRetry(nat(r, path), nat(r, entry.dir));
  } catch (err) {
    r.j.work.trash = r.j.work.trash.filter((t) => t !== entry);
    throw new BusyError("E-SKILL-SOURCE-BUSY", `${path} could not be moved into trash (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}); a file in it is probably open`, "close the program using it and run the command again");
  }
  await point("rename:delete-dir");
}

async function frontName(dirNative: string, fallback: string): Promise<string> {
  const text = await readFile(join(dirNative, "SKILL.md"), "utf8").catch(() => undefined);
  if (text === undefined) return fallback;
  const fm = parseFrontmatter(text);
  return typeof fm.data["name"] === "string" && fm.data["name"] !== "" ? (fm.data["name"] as string) : fallback;
}

async function runStep(r: Runner, step: PlanStep): Promise<void> {
  const { env, j } = r;
  switch (step.op) {
    case "copy-dir": {
      if (j.work.placed.includes(step.to)) return;
      await stage(r, step.from, step.to);
      await advance(r, "staged");
      return;
    }
    case "verify": {
      if (settled(r, step.path)) return;
      await commit(r, step.path, step.hash, "rename:verify");
      await advance(r, "committed");
      return;
    }
    case "backup-dir": {
      const to = nat(r, step.to);
      if ((await treeHash(to)) !== step.hash) {
        await removeTree(to);
        await copyTree(nat(r, step.from), to);
        if ((await treeHash(to)) !== step.hash) throw new SkillsError("E-SKILL-VERIFY", `the backup of ${step.from} does not match it`);
      }
      if (j.work.committed) await advance(r, "backed-up");
      else await save(r);
      return;
    }
    case "delete-dir": {
      await trashDir(r, step.path);
      if (j.work.committed) await advance(r, "source-trashed");
      else await save(r);
      return;
    }
    case "archive": {
      if (!settled(r, step.to)) {
        const base = posix.dirname(step.to);
        await mkdir(nat(r, base), { recursive: true, mode: 0o700 });
        const staging = await stagingFor(r, step.to, base);
        if (!(await exists(nat(r, step.to)))) {
          await removeTree(nat(r, staging));
          await copyTree(nat(r, step.from), nat(r, staging));
          await applyTestHooks.afterStage?.(nat(r, staging));
        }
        await commit(r, step.to, step.hash, "rename:archive");
        const folder = posix.basename(step.from);
        const repo = repoOfPath(step.from, env.claudeHome);
        const rec: ArchiveRecord = {
          id: posix.basename(step.to),
          name: await frontName(nat(r, step.to), folder),
          folder,
          dir: step.from,
          scope: repo ? "project" : "personal",
          ...(repo ? { repo } : {}),
          rawHash: step.hash,
          runId: j.runId,
        };
        const index = (await readArchiveIndex(env)).filter((x) => x.id !== rec.id);
        await writeArchiveIndex(env, [...index, rec]);
      }
      await advance(r, "backed-up");
      return;
    }
    case "unarchive": {
      if (!settled(r, step.to)) {
        if (!j.work.staging[step.to] || !(await exists(nat(r, j.work.staging[step.to] as string)))) {
          if ((await treeHash(nat(r, step.to))) !== step.hash) {
            await stage(r, step.from, step.to);
            await advance(r, "staged");
          }
        }
        await commit(r, step.to, step.hash, "rename:unarchive");
        await advance(r, "committed");
      }
      // The archive copy is rulecast's own state: drop it once the folder is back.
      await removeTree(nat(r, step.from));
      if (posix.dirname(step.from) === archiveRoot(env)) {
        const index = await readArchiveIndex(env);
        await writeArchiveIndex(env, index.filter((x) => x.id !== posix.basename(step.from)));
      }
      return;
    }
    case "set-override": {
      const n = j.work.settings.length;
      const backup = posix.join(runDir(env, j.runId), "backup", "settings", `${n}.json`);
      const temp = `${step.file}.${tmpName()}`;
      j.work.settings.push({ file: step.file, temp, backup });
      await save(r);
      await mkdir(nat(r, posix.dirname(backup)), { recursive: true, mode: 0o700 });
      const res = await writeSettingsOverride(step.file, step.name, step.to, { platform: env.platform, backupNative: nat(r, backup), tempNative: nat(r, temp) });
      if (j.action === "disable") {
        const previous = res.changed ? res.previous : step.from;
        await putOverrideRecord(env, step.file, step.name, { file: step.file, name: step.name, previous, wrote: step.to, runId: j.runId, at: env.now().toISOString() });
      } else {
        await putOverrideRecord(env, step.file, step.name, undefined);
      }
      if (res.changed && !r.diagnostics.some((d) => d.code === "I-SETTINGS-RELOAD" && d.path === step.file)) {
        r.diagnostics.push(diag("I-SETTINGS-RELOAD", `${step.file} was written; an open /skills menu in Claude Code may overwrite it`, { path: step.file, hint: "reopen /skills before changing skills there" }));
      }
      j.work.committed = true;
      await advance(r, "committed");
      return;
    }
  }
}

async function runFrom(r: Runner): Promise<void> {
  const steps = r.j.plan.steps;
  while (r.j.work.step < steps.length) {
    await runStep(r, steps[r.j.work.step] as PlanStep);
    r.j.work.step++;
    r.j.done = r.j.work.step;
    await save(r);
  }
}

async function finish(r: Runner): Promise<void> {
  for (const t of r.j.work.trash) await removeTree(nat(r, t.dir));
  for (const s of Object.values(r.j.work.staging)) await removeTree(nat(r, s));
  r.j.work.staging = {};
  await point("finalize");
  r.j.state = "done";
  r.j.finishedAt = r.env.now().toISOString();
  await save(r);
}

/** Undoes everything a run did to skill folders: staging removed, placed copies removed, trash renamed back. */
async function rollback(r: Runner, removePlaced: boolean): Promise<void> {
  for (const s of Object.values(r.j.work.staging)) await removeTree(nat(r, s));
  r.j.work.staging = {};
  if (removePlaced) {
    for (const p of [...r.j.work.placed].reverse()) await removeTree(nat(r, p));
    r.j.work.placed = [];
  }
  for (const t of [...r.j.work.trash].reverse()) {
    if ((await exists(nat(r, t.dir))) && !(await exists(nat(r, t.from)))) await renameRetry(nat(r, t.dir), nat(r, t.from));
  }
  r.j.work.trash = [];
  r.j.state = "rolled-back";
  r.j.finishedAt = r.env.now().toISOString();
  await save(r);
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Recovery                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

/** Journal recovery, run at the start of every write command: rolls unfinished runs forward or back. */
export async function recoverRuns(env: SkillsEnv): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  for (const id of await runIds(env)) {
    const j = await readStoredJournal(env, id);
    if (j.state === "done" || j.state === "rolled-back") continue;
    const r: Runner = { env, j, diagnostics: [] };
    try {
      if (!j.work.committed) {
        await rollback(r, false);
        out.push(diag("I-SKILL-RECOVERED", `unfinished run ${id} (${j.action}) was rolled back`));
      } else {
        await runFrom(r);
        await finish(r);
        out.push(diag("I-SKILL-RECOVERED", `unfinished run ${id} (${j.action}) was completed`));
      }
    } catch (err) {
      if (err instanceof SimulatedCrash) throw err;
      throw new SkillsError("E-SKILL-JOURNAL", `unfinished run ${id} could not be resolved: ${(err as Error).message}`, `inspect ${journalFile(env, id)}; nothing else is written until it is resolved`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Locks                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------- */

const REFRESH_MS = 60_000;

function stepPaths(step: PlanStep): PosixPath[] {
  switch (step.op) {
    case "copy-dir":
    case "backup-dir":
    case "archive":
    case "unarchive":
      return [step.from, step.to];
    case "verify":
    case "delete-dir":
      return [step.path];
    case "set-override":
      return [step.file];
  }
}

/** Repo roots (native) a plan writes into. */
function planRepos(plan: SkillPlan, env: SkillsEnv): PosixPath[] {
  const seen = new Map<string, PosixPath>();
  for (const s of plan.steps) {
    for (const p of stepPaths(s)) {
      const repo = repoOfPath(p, env.claudeHome);
      if (repo && !foldKey(repo).startsWith(foldKey(`${env.stateDir}/`))) seen.set(foldKey(repo), repo);
    }
  }
  return [...seen.values()];
}

/** Takes the skills lock, then each touched repo's rulecast lock when it has a manifest. Returns the release. */
export async function lockFor(env: SkillsEnv, repos: PosixPath[]): Promise<() => Promise<void>> {
  const releases: Array<() => Promise<void>> = [];
  const releaseAll = async () => {
    for (const rel of releases.reverse()) await rel().catch(() => undefined);
  };
  try {
    releases.push(await acquireLock(toNative(skillsLockFile(env), env.platform), { refreshMs: REFRESH_MS }));
    for (const repo of repos) {
      let info;
      try {
        info = await discoverRepo(toNative(repo, env.platform));
      } catch {
        continue;
      }
      const loc = manifestLocations(info);
      const has = (await (loc.stealth ? exists(loc.stealth) : Promise.resolve(false))) || (await exists(loc.commit));
      if (!has) continue;
      const lockFile = info.isGit && info.gitDir ? join(info.gitDir, "rulecast", "lock") : join(info.root, ".rulecast", "lock");
      releases.push(await acquireLock(lockFile, { refreshMs: REFRESH_MS }));
    }
  } catch (err) {
    await releaseAll();
    if (err instanceof LockError) throw new SkillsError("E-LOCK", err.message, "wait for the other rulecast run to finish");
    throw err;
  }
  return releaseAll;
}

/** Recovery as the write commands run it before planning: under the skills lock (design §17.9). */
export async function recoverUnderLock(env: SkillsEnv): Promise<Diagnostic[]> {
  // No run was ever journalled: nothing to recover, and a refused plan must not create the state folder.
  if ((await runIds(env)).length === 0) return [];
  const release = await lockFor(env, []);
  try {
    return await recoverRuns(env);
  } finally {
    await release();
  }
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Preconditions                                                                                                */
/* ------------------------------------------------------------------------------------------------------------- */

/** First precondition that no longer holds, as a message; undefined when all hold. */
async function stalePrecondition(plan: SkillPlan, env: SkillsEnv): Promise<string | undefined> {
  for (const p of plan.preconditions) {
    const native = toNative(p.path, env.platform);
    if (p.kind === "absent") {
      if (await existsFold(p.path, env.platform)) return `${p.path} exists now`;
    } else if (p.kind === "tree") {
      if ((await treeHash(native)) !== p.rawHash) return `${p.path} changed since the plan was made`;
    } else {
      const bytes = await readBytes(native);
      if (!bytes || bytesHash(bytes) !== p.rawHash) return `${p.path} changed since the plan was made`;
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Apply                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------- */

function emptyWork(): StoredJournal["work"] {
  return { step: 0, committed: false, staging: {}, trash: [], placed: [], settings: [] };
}

/**
 * Applies a plan under `skillsLockFile(env)` (acquired with `refreshMs`): re-checks preconditions and fingerprint
 * (`E-SKILL-PLAN-STALE`), writes the journal ahead of every state change, staging on the target volume.
 */
export async function applyPlan(plan: SkillPlan, env: SkillsEnv): Promise<ApplyResult> {
  const result = (ok: boolean, done: number, diagnostics: Diagnostic[], failed?: ApplyResult["failed"]): ApplyResult => ({
    schema: SKILLS_SCHEMA,
    planId: plan.id,
    runId: plan.runId,
    ok,
    done,
    ...(failed ? { failed } : {}),
    journal: journalFile(env, plan.runId),
    diagnostics,
  });
  if (plan.blocked) {
    const first = plan.diagnostics.find((d) => d.severity === "error");
    return result(false, 0, [], { step: -1, code: first?.code ?? "E-SKILL-PLAN-STALE", message: first?.message ?? "the plan is blocked" });
  }
  const release = await lockFor(env, planRepos(plan, env));
  try {
    const diagnostics = await recoverRuns(env);
    if (computeFingerprint(plan.steps, plan.preconditions) !== plan.fingerprint) {
      return result(false, 0, diagnostics, { step: -1, code: "E-SKILL-PLAN-STALE", message: "the plan was changed after it was made (fingerprint differs)" });
    }
    const stale = await stalePrecondition(plan, env);
    if (stale) return result(false, 0, diagnostics, { step: -1, code: "E-SKILL-PLAN-STALE", message: stale });
    if (await exists(toNative(journalFile(env, plan.runId), env.platform))) {
      return result(false, 0, diagnostics, { step: -1, code: "E-SKILL-JOURNAL", message: `run ${plan.runId} already has a journal` });
    }
    const j: StoredJournal = {
      schema: SKILLS_SCHEMA,
      runId: plan.runId,
      action: plan.action,
      state: "planned",
      startedAt: env.now().toISOString(),
      plan,
      done: 0,
      work: emptyWork(),
    };
    const r: Runner = { env, j, diagnostics };
    await advance(r, "planned");
    try {
      await runFrom(r);
      await finish(r);
      return result(true, j.done, diagnostics);
    } catch (err) {
      if (err instanceof SimulatedCrash) throw err;
      const code = isSkillsError(err) ? err.code : "E-SKILL-JOURNAL";
      const message = (err as Error).message;
      const failed = { step: j.work.step, code, message };
      j.work.failed = failed;
      if (!j.work.committed) await rollback(r, false);
      else if (err instanceof BusyError) await rollback(r, true);
      else await save(r);
      return result(false, j.done, diagnostics, failed);
    }
  } finally {
    await release();
  }
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Plan checks that need the disk (CLI and UI run them before showing or applying a plan)                         */
/* ------------------------------------------------------------------------------------------------------------- */

export interface CheckOptions {
  /** Native dirs that must not be inside a source or target (`E-SKILL-CWD`): the process cwd and `--cwd`. */
  cwds: string[];
  allowTracked: boolean;
}

const insidePath = (root: PosixPath, p: PosixPath) => {
  const r = foldKey(root.replace(/\/+$/, ""));
  const c = foldKey(p);
  return c === r || c.startsWith(`${r}/`);
};

/**
 * Adds what the pure planner cannot know: current precondition state (`E-SKILL-EXISTS`, `E-SKILL-PLAN-STALE`),
 * git tracking (`E-SKILL-TRACKED`), the cwd (`E-SKILL-CWD`), the target repo's manifest (`E-SKILL-EXISTS`,
 * `I-SKILL-UNTRACKED`), and the real settings files (strict-JSON refusals, current values, `overrides.json`
 * records, `file`/`absent` preconditions). Returns the plan, finalized again.
 */
export async function checkPlan(plan: SkillPlan, inv: Inventory, env: SkillsEnv, opts: CheckOptions): Promise<SkillPlan> {
  void inv;
  const d = plan.diagnostics;
  const P = env.platform;

  for (const p of plan.preconditions) {
    if (p.kind === "absent") {
      const found = await existsFold(p.path, P);
      if (found && !d.some((x) => x.code === "E-SKILL-EXISTS" && x.path === p.path)) {
        d.push(diag("E-SKILL-EXISTS", `${posix.join(posix.dirname(p.path), found)} already exists; rulecast never overwrites it`, { path: p.path }));
      }
    } else if (p.kind === "tree") {
      const h = await treeHash(toNative(p.path, P));
      if (h !== p.rawHash && !d.some((x) => x.severity === "error" && x.path === p.path)) {
        d.push(diag("E-SKILL-PLAN-STALE", h === undefined ? `${p.path} is missing or holds a link` : `${p.path} changed since it was scanned`, { path: p.path, hint: "run the command again" }));
      }
    }
  }

  // E-SKILL-CWD
  const touched: PosixPath[] = [];
  for (const s of plan.steps) {
    if (s.op === "copy-dir" || s.op === "unarchive") touched.push(s.from, s.to);
    if (s.op === "delete-dir") touched.push(s.path);
    if (s.op === "archive") touched.push(s.from);
  }
  // Either side may be written through a link or a Windows short name.
  const places = await Promise.all(touched.map(async (t) => ({ t, real: await realPosix(t) })));
  for (const c of opts.cwds) {
    const cp = toPosix(resolve(c), P);
    const realCwd = await realPosix(cp);
    const hit = places.find((x) => insidePath(x.t, cp) || insidePath(x.real, realCwd))?.t;
    if (hit) d.push(diag("E-SKILL-CWD", `the working directory ${cp} is inside ${hit}`, { path: hit, hint: "run the command from another directory" }));
  }

  // E-SKILL-TRACKED (removed folders and settings.local.json)
  const tracked = new Map<string, Set<string>>();
  const trackedIn = async (repo: PosixPath) => {
    const k = foldKey(repo);
    if (!tracked.has(k)) tracked.set(k, await trackedPaths(toNative(repo, P)));
    return tracked.get(k) as Set<string>;
  };
  const checkTracked = async (p: PosixPath, what: string) => {
    const repo = repoOfPath(p, env.claudeHome);
    if (!repo) return;
    const rel = toPosix(relative(toNative(repo, P), toNative(p, P)), P);
    const set = await trackedIn(repo);
    const hit = [...set].filter((t) => foldKey(t) === foldKey(rel) || foldKey(t).startsWith(`${foldKey(rel)}/`));
    if (hit.length === 0) return;
    if (opts.allowTracked) d.push(diag("W-SKILL-TRACKED", `${what} ${rel} is tracked by git in ${repo}; git status will show the change`, { path: p }));
    else d.push(diag("E-SKILL-TRACKED", `${what} ${rel} is tracked by git in ${repo}`, { path: p, hint: "pass --allow-tracked to change it anyway" }));
  };
  for (const s of plan.steps) {
    if (s.op === "delete-dir") await checkTracked(s.path, "folder");
    if (s.op === "set-override" && posix.basename(s.file) === "settings.local.json") await checkTracked(s.file, "settings file");
  }

  // Target repo manifests
  const untracked = new Set<string>();
  for (const s of plan.steps) {
    if (s.op !== "copy-dir" && s.op !== "unarchive") continue;
    const repo = repoOfPath(s.to, env.claudeHome);
    if (!repo || insidePath(env.stateDir, s.to)) continue;
    let info;
    try {
      info = await discoverRepo(toNative(repo, P));
    } catch {
      continue;
    }
    const loc = manifestLocations(info);
    const rel = toPosix(relative(toNative(repo, P), toNative(s.to, P)), P);
    for (const file of [loc.stealth, loc.commit]) {
      if (!file) continue;
      let m;
      try {
        m = await readManifest(file);
      } catch {
        continue;
      }
      if (!m) continue;
      const known = Object.keys(m.files).find((k) => foldKey(k) === foldKey(rel) || foldKey(k).startsWith(`${foldKey(rel)}/`));
      if (known) d.push(diag("E-SKILL-EXISTS", `the rulecast manifest of ${repo} knows ${known}; the next sync would collide`, { path: s.to, hint: "add the skill to the rulecast source instead" }));
      if (file === loc.stealth && (plan.action === "move" || plan.action === "copy") && !untracked.has(repo)) {
        untracked.add(repo);
        d.push(diag("I-SKILL-UNTRACKED", `${repo} uses stealth mode; the new folder ${rel} is untracked`, { path: s.to, hint: "`rulecast import` + `sync` to share it" }));
      }
    }
  }

  // Settings files
  const kept: PlanStep[] = [];
  const settingsPre = new Set<PosixPath>();
  for (const s of plan.steps) {
    if (s.op !== "set-override") {
      kept.push(s);
      continue;
    }
    settingsPre.add(s.file);
    const bytes = await readBytes(toNative(s.file, P));
    plan.preconditions = plan.preconditions.filter((p) => p.path !== s.file);
    plan.preconditions.push(bytes ? { path: s.file, kind: "file", rawHash: bytesHash(bytes) } : { path: s.file, kind: "absent" });
    const text = bytes?.toString("utf8");
    let current: Override | null = null;
    try {
      if (text !== undefined) current = overrideInText(text, s.name);
    } catch (err) {
      if (!isSkillsError(err)) throw err;
      d.push(diag(err.code, `${s.file}: ${err.message}`, { path: s.file, ...(err.hint ? { hint: err.hint } : {}) }));
      kept.push(s);
      continue;
    }
    let to: Override | null = s.to;
    if (plan.action === "disable") {
      if (current === s.to) continue;
    } else if (plan.action === "enable") {
      const record = await readOverrideRecord(env, s.file, s.name);
      const decision = overrideDecision(current, record ? { previous: record.previous, wrote: record.wrote } : undefined);
      if (!decision.write) {
        if (decision.changed && !d.some((x) => x.code === "W-OVERRIDE-CHANGED")) {
          d.push(diag("W-OVERRIDE-CHANGED", `${s.name} is "${current}" in ${s.file}, not the value rulecast wrote; nothing changed`, { path: s.file }));
        }
        continue;
      }
      to = decision.to;
    } else if (plan.action === "restore") {
      if (current !== s.from) {
        d.push(diag("W-OVERRIDE-CHANGED", `${s.name} is "${current}" in ${s.file}, not the value run ${plan.runId} found; left alone`, { path: s.file }));
        continue;
      }
    }
    if (text !== undefined) {
      try {
        editSettingsText(text, s.name, to);
      } catch (err) {
        if (!isSkillsError(err)) throw err;
        d.push(diag(err.code, `${s.file}: ${err.message}`, { path: s.file, ...(err.hint ? { hint: err.hint } : {}) }));
      }
    }
    kept.push({ ...s, from: current, to });
  }
  // A decision may have dropped the only step for a file: its precondition goes with it.
  plan.steps = kept;
  const files = new Set(kept.flatMap((s) => (s.op === "set-override" ? [s.file] : [])));
  plan.preconditions = plan.preconditions.filter((p) => !settingsPre.has(p.path) || files.has(p.path));
  return finalizePlan(plan);
}
