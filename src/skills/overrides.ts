// Owner: S9. Pure override resolution (design §17.5). No I/O: imported by resolve.ts and views.ts.
import { foldKey } from "../engine/paths.js";
import type { Override, OverrideLayer, PosixPath } from "./model.js";

export const sameRepo = (a: PosixPath | undefined, b: PosixPath | undefined): boolean => a !== undefined && b !== undefined && foldKey(a.replace(/\/+$/, "")) === foldKey(b.replace(/\/+$/, ""));

/**
 * Pure. The override that applies to `name` in `repo` (or outside any repo), and the file it came from.
 * Managed layers can only restrict: a managed `on` does not lift a lower layer. Then project-local > project > personal.
 */
export function effectiveOverride(layers: OverrideLayer[], name: string, repo?: PosixPath): { value: Override; from?: PosixPath } {
  const key = foldKey(name);
  const lookup = (l: OverrideLayer): Override | undefined => {
    for (const [k, v] of Object.entries(l.values)) if (foldKey(k) === key) return v;
    return undefined;
  };
  let managed: { value: Override; from: PosixPath } | undefined;
  for (const l of layers) {
    if (l.level !== "managed") continue;
    const v = lookup(l);
    if (v !== undefined && v !== "on") managed = { value: v, from: l.file };
  }
  if (managed) return managed;
  for (const level of ["project-local", "project", "personal"] as const) {
    let hit: { value: Override; from: PosixPath } | undefined;
    for (const l of layers) {
      if (l.level !== level) continue;
      if (level !== "personal" && !sameRepo(l.repo, repo)) continue;
      const v = lookup(l);
      if (v !== undefined) hit = { value: v, from: l.file };
    }
    if (hit) return hit;
  }
  return { value: "on" };
}
