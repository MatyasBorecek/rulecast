// Owner: S9. Pure: no node:fs, no node:http.
import type { Inventory, ListDoc, ListedSkill, ResolveResult, ShowDoc, SkillEntry } from "./model.js";
import { foldKey } from "../engine/paths.js";
import { findEntry, groupOf, repoOfCwd, visibilityOf } from "./resolve.js";
import { effectiveOverride } from "./overrides.js";

const SCOPE_RANK = { managed: 0, personal: 1, project: 2, plugin: 3 } as const;

/** Payload of `skills list --json` and `GET /api/inventory`. */
export function listDoc(inv: Inventory, res: ResolveResult): ListDoc {
  const shadowedBy = new Map<string, string>();
  for (const r of res.skills) for (const id of r.shadowed) shadowedBy.set(id, r.winner);
  const skills: ListedSkill[] = inv.entries.map((e) => {
    const { files: _files, frontmatter: _fm, diagnostics: _diag, ...rest } = e;
    void _files;
    void _fm;
    void _diag;
    const by = shadowedBy.get(e.id);
    return { ...rest, override: effectiveOverride(inv.overrides, e.name, e.repo).value, ...(by !== undefined ? { shadowedBy: by } : {}) };
  });
  return { claudeHome: inv.claudeHome, cwd: res.cwd, repos: inv.repos, skills, diagnostics: [...inv.diagnostics, ...res.diagnostics] };
}

/** Payload of `skills show --json` and `GET /api/skills/:id`. Throws like `findEntry`. */
export function showDoc(inv: Inventory, res: ResolveResult, nameOrId: string): ShowDoc {
  const entry = findEntry(inv, res, nameOrId);
  const byId = new Map(inv.entries.map((e) => [e.id, e]));
  const g = groupOf(res, entry.id);
  if (g) {
    const winner = byId.get(g.winner) as SkillEntry;
    const shadowed = g.shadowed.map((id) => byId.get(id)).filter((e): e is SkillEntry => e !== undefined);
    return { cwd: res.cwd, name: g.name, winner, shadowed, override: g.override, ...(g.overrideFrom !== undefined ? { overrideFrom: g.overrideFrom } : {}), visibility: g.visibility };
  }
  // Outside the cwd view (another repo, a nested dir, a disabled plugin): the entry itself, plus its same-named siblings.
  const repo = entry.repo ?? repoOfCwd(inv, res.cwd);
  const key = foldKey(entry.name);
  const others = inv.entries
    .filter((e) => e.id !== entry.id && foldKey(e.name) === key && e.kind === entry.kind)
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] || (a.dir < b.dir ? -1 : 1));
  const ov = effectiveOverride(inv.overrides, entry.name, entry.repo ?? repo);
  return { cwd: res.cwd, name: entry.name, winner: entry, shadowed: others, override: ov.value, ...(ov.from !== undefined ? { overrideFrom: ov.from } : {}), visibility: visibilityOf(ov.value, entry) };
}
