import type { Selector } from "../config/consumer.js";
import type { Diagnostic } from "../diagnostics.js";
import { compareCodePoints } from "./ids.js";
import { matchGlob } from "./glob.js";
import type { SourceModel } from "./model.js";

function mergeBy<T>(base: T[], extra: T[], key: (t: T) => string): T[] {
  const map = new Map<string, T>();
  for (const t of base) map.set(key(t), t);
  for (const t of extra) map.set(key(t), t);
  return [...map.values()].sort((a, b) => compareCodePoints(key(a), key(b)));
}

/**
 * Derives the model for one repo (design §9.2): the `extraSource` overlay replaces same-id items and adds new
 * ones, then `exclude` selectors drop items by id/name. The base model is never mutated. The base source's own
 * config wins; an overlay's `rulecast.source.json` is not consulted for behaviour.
 */
export function deriveModel(base: SourceModel, overlay: SourceModel | undefined, selectors: readonly Selector[], origin: string): { model: SourceModel; warnings: Diagnostic[] } {
  const warnings: Diagnostic[] = [];
  if (!overlay && selectors.length === 0) return { model: base, warnings };
  let rules = overlay ? mergeBy(base.rules, overlay.rules, (r) => r.id) : base.rules;
  let skills = overlay ? mergeBy(base.skills, overlay.skills, (s) => s.name) : base.skills;
  let agents = overlay ? mergeBy(base.agents, overlay.agents, (a) => a.name) : base.agents;
  const docs = overlay ? mergeBy(base.docs, overlay.docs, (d) => d.path) : base.docs;
  const seeds = overlay ? { ...base.seeds, ...overlay.seeds } : base.seeds;

  for (const sel of selectors) {
    let hits = 0;
    const keep = <T>(items: T[], id: (t: T) => string): T[] =>
      items.filter((t) => {
        if (!matchGlob(sel.glob, id(t))) return true;
        hits++;
        return false;
      });
    if (sel.kind === "rules") rules = keep(rules, (r) => r.id);
    else if (sel.kind === "skills") skills = keep(skills, (s) => s.name);
    else agents = keep(agents, (a) => a.name);
    if (hits === 0) {
      warnings.push({ code: "W-NO-MATCH", severity: "warning", message: `exclude selector \`${sel.text}\` matches nothing`, origin });
    }
  }
  return { model: { ...base, rules, skills, agents, docs, seeds }, warnings };
}
