// Owner: S9. Pure: no node:fs, no node:http. Precedence and shadowing as Claude Code resolves a name (design §17.5).
import { foldKey } from "../engine/paths.js";
import type { Diagnostic } from "../diagnostics.js";
import { SkillsError } from "./errors.js";
import type { Inventory, PosixPath, ResolveResult, ResolvedSkill, Scope, SkillEntry, SkillFinding, Visibility } from "./model.js";
import { effectiveOverride } from "./overrides.js";

const trim = (p: string): string => (p.length > 1 && !/^[A-Za-z]:\/$/.test(p) ? p.replace(/\/+$/, "") : p);
const dirOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
};

/** True when `outer` is `inner` or one of its ancestors. */
export function isAncestorOrEqual(outer: PosixPath, inner: PosixPath): boolean {
  const o = foldKey(trim(outer));
  const i = foldKey(trim(inner));
  return i === o || i.startsWith(o.endsWith("/") ? o : `${o}/`);
}

/** The known repo (longest root) that contains `cwd`. */
export function repoOfCwd(inv: Inventory, cwd: PosixPath): PosixPath | undefined {
  let best: PosixPath | undefined;
  for (const r of inv.repos) {
    if (isAncestorOrEqual(r.root, cwd) && (best === undefined || trim(r.root).length > trim(best).length)) best = r.root;
  }
  return best;
}

export interface ViewInfo {
  /** The name as typed from `cwd`: namespace dropped for dirs on the way up from cwd. */
  name: string;
  /** Project dir below cwd: namespaced, loaded lazily, not part of the start-up listing. */
  nested: boolean;
  /** Depth of the project dir (longer = nearer cwd), for ties inside one scope. */
  nearness: number;
}

/** How `entry` looks from `cwd` (in repo `repo`), or undefined when it is not visible there at all. */
export function viewOf(entry: SkillEntry, cwd: PosixPath, repo: PosixPath | undefined): ViewInfo | undefined {
  if (entry.scope === "plugin") return { name: entry.name, nested: false, nearness: 0 };
  if (entry.scope !== "project") return { name: entry.name, nested: false, nearness: 0 };
  if ((entry.repo === undefined) !== (repo === undefined)) return undefined;
  if (entry.repo !== undefined && repo !== undefined && foldKey(trim(entry.repo)) !== foldKey(trim(repo))) return undefined;
  const projectDir = dirOf(dirOf(entry.root));
  if (isAncestorOrEqual(projectDir, cwd)) {
    let name = entry.name;
    if (entry.namespace && name.startsWith(`${entry.namespace}:`)) name = name.slice(entry.namespace.length + 1);
    return { name, nested: false, nearness: trim(projectDir).length };
  }
  if (isAncestorOrEqual(cwd, projectDir)) return { name: entry.name, nested: true, nearness: 0 };
  return undefined;
}

const SCOPE_RANK: Record<Scope, number> = { managed: 0, personal: 1, project: 2, plugin: 3 };

export function visibilityOf(override: string, entry: SkillEntry): Visibility {
  if (override === "off") return "hidden";
  if (override === "name-only") return "name-only";
  if (override === "user-invocable-only") return "user-only";
  return entry.modelInvocable ? "listed" : "user-only";
}

const codeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Which entry wins per name as seen from `cwd`, what it shadows, and the effective override/visibility. */
export function resolve(inv: Inventory, cwd: PosixPath): ResolveResult {
  const repo = repoOfCwd(inv, cwd);
  const groups = new Map<string, Array<{ e: SkillEntry; v: ViewInfo }>>();
  for (const e of inv.entries) {
    if (e.scope === "plugin" && e.enabled === false) continue;
    const v = viewOf(e, cwd, repo);
    if (!v) continue;
    const k = foldKey(v.name);
    const list = groups.get(k) ?? [];
    list.push({ e, v });
    groups.set(k, list);
  }
  const skills: ResolvedSkill[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const [, list] of [...groups.entries()].sort((a, b) => codeUnit(a[0], b[0]))) {
    list.sort(
      (a, b) =>
        SCOPE_RANK[a.e.scope] - SCOPE_RANK[b.e.scope] ||
        (a.e.kind === b.e.kind ? 0 : a.e.kind === "skill" ? -1 : 1) ||
        b.v.nearness - a.v.nearness ||
        codeUnit(a.e.dir, b.e.dir),
    );
    const win = list[0];
    if (!win) continue;
    const name = win.v.name;
    const ov = effectiveOverride(inv.overrides, name, repo);
    skills.push({
      name,
      winner: win.e.id,
      shadowed: list.slice(1).map((x) => x.e.id),
      override: ov.value,
      ...(ov.from !== undefined ? { overrideFrom: ov.from } : {}),
      visibility: visibilityOf(ov.value, win.e),
    });
    for (const lose of list.slice(1)) {
      const sameScope = lose.e.scope === win.e.scope;
      const cmd = sameScope && win.e.kind === "skill" && lose.e.kind === "command";
      const f: SkillFinding = cmd
        ? { code: "I-SKILL-COMMAND-SHADOWED", severity: "info", message: `command \`${name}\` is shadowed by the skill of the same name in the ${win.e.scope} scope`, path: lose.e.dir, entry: lose.e.id }
        : { code: "W-SKILL-SHADOWED", severity: "warning", message: `\`${name}\` (${lose.e.scope}) is shadowed by the ${win.e.scope} entry ${win.e.dir}`, path: lose.e.dir, entry: lose.e.id, hint: "rename or remove one of them" };
      diagnostics.push(f);
    }
  }
  return { cwd, ...(repo !== undefined ? { repo } : {}), skills, diagnostics };
}

/** Group of the resolved skill that contains the entry id, if any. */
export function groupOf(res: ResolveResult, id: string): ResolvedSkill | undefined {
  return res.skills.find((s) => s.winner === id || s.shadowed.includes(id));
}

/** Entry by name (the resolved winner) or by id. Throws `SkillsError` `E-SKILL-NOT-FOUND` / `E-SKILL-AMBIGUOUS`. */
export function findEntry(inv: Inventory, res: ResolveResult, nameOrId: string): SkillEntry {
  const q = nameOrId.trim().replace(/^\//, "");
  const byId = inv.entries.find((e) => e.id === q);
  if (byId) return byId;
  const key = foldKey(q);
  const r = res.skills.find((s) => foldKey(s.name) === key);
  if (r) {
    const e = inv.entries.find((x) => x.id === r.winner);
    if (e) return e;
  }
  const all = inv.entries.filter((e) => foldKey(e.name) === key);
  if (all.length === 1) return all[0] as SkillEntry;
  if (all.length > 1) {
    throw new SkillsError("E-SKILL-AMBIGUOUS", `\`${q}\` matches ${all.length} skills outside the current view: ${all.map((e) => `${e.id} (${e.scope}: ${e.dir})`).join(", ")}`, "pass one of the ids");
  }
  throw new SkillsError("E-SKILL-NOT-FOUND", `no skill named \`${q}\``, "run `rulecast skills list` to see the names");
}
