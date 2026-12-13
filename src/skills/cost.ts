// Owner: S9. Pure: no node:fs, no node:http.
import { CHARS_PER_TOKEN } from "./model.js";
import type { BudgetSettings, CostLine, CostReport, Inventory, ResolveResult, SkillEntry } from "./model.js";
import { viewOf } from "./resolve.js";

/** Characters of `entry` in the start-up listing, before visibility: description plus when_to_use, capped. */
export function rawListingChars(entry: SkillEntry): number {
  const wtu = typeof entry.frontmatter["when_to_use"] === "string" ? (entry.frontmatter["when_to_use"] as string).length : 0;
  return (entry.description?.length ?? 0) + wtu;
}

/**
 * Listing cost per visible skill against the budget. Chars are primary; tokens are ceil(chars / 4) estimates.
 * Only skills loaded at start count (not nested below cwd, not disabled plugins). `hidden` and `user-only` cost 0;
 * `name-only` costs the name length; a listed skill costs min(description + when_to_use, maxDescChars).
 */
export function cost(inv: Inventory, res: ResolveResult, contextTokens: number, budget: BudgetSettings): CostReport {
  const byId = new Map(inv.entries.map((e) => [e.id, e]));
  const lines: CostLine[] = [];
  for (const r of res.skills) {
    const e = byId.get(r.winner);
    if (!e) continue;
    const v = viewOf(e, res.cwd, res.repo);
    if (!v || v.nested) continue;
    const raw = rawListingChars(e);
    const capped = raw > budget.maxDescChars;
    let chars = 0;
    if (r.visibility === "listed") chars = Math.min(raw, budget.maxDescChars);
    else if (r.visibility === "name-only") chars = r.name.length;
    lines.push({
      name: r.name,
      entry: e.id,
      scope: e.scope,
      visibility: r.visibility,
      listingChars: chars,
      capped: r.visibility === "listed" && capped,
      tokens: Math.ceil(chars / CHARS_PER_TOKEN),
    });
  }
  lines.sort((a, b) => b.listingChars - a.listingChars || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const budgetChars = budget.charBudget ?? Math.floor(budget.fraction * contextTokens * CHARS_PER_TOKEN);
  const usedChars = lines.reduce((a, l) => a + l.listingChars, 0);
  return {
    contextTokens,
    budgetChars,
    budgetSource: budget.budgetSource,
    budgetEstimated: budget.budgetSource !== "env",
    maxDescChars: budget.maxDescChars,
    usedChars,
    usedTokens: Math.ceil(usedChars / CHARS_PER_TOKEN),
    overBudget: usedChars > budgetChars,
    lines,
  };
}
