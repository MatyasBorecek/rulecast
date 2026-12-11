import type { AdapterOptions, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import type { SourceModel, TargetFilter } from "../source/model.js";

/** Stable marker placed after the frontmatter of every managed text file (design §8.1). */
export const MANAGED_MARKER = "<!-- managed by rulecast; edit the source, not this file -->";

/** True when the item's `targets` filter selects this adapter. `exclude` wins; empty `include` means all. */
export function targeted(targets: TargetFilter, adapterId: string): boolean {
  if (targets.exclude.includes(adapterId)) return false;
  return targets.include.length === 0 || targets.include.includes(adapterId);
}

export type FrontmatterValue = string | number | boolean | null | readonly unknown[] | Record<string, unknown>;

/**
 * Hand-written frontmatter emitter (design §6.3): the caller fixes the key order, every value is rendered
 * with `JSON.stringify`, which is always valid YAML. Returns "" when there are no keys and `empty` is false.
 */
export function emitFrontmatter(pairs: ReadonlyArray<readonly [string, FrontmatterValue]>, empty = false): string {
  if (pairs.length === 0 && !empty) return "";
  const lines = pairs.map(([k, v]) => `${/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(v)}`);
  return `---\n${lines.join("\n")}${lines.length > 0 ? "\n" : ""}---\n`;
}

/**
 * Merges a rule's passthrough keys after the derived ones. A passthrough key that collides with a derived key
 * is dropped and reported (`W-RULE-PASSTHROUGH-IGNORED`); the rest are appended in sorted key order.
 */
export function mergePassthrough(
  derived: ReadonlyArray<readonly [string, FrontmatterValue]>,
  extra: Record<string, unknown> | undefined,
  ctx: { adapter: string; origin: string },
  diagnostics: Diagnostic[],
): Array<readonly [string, FrontmatterValue]> {
  const out = [...derived];
  if (!extra) return out;
  const taken = new Set(derived.map(([k]) => k));
  for (const key of Object.keys(extra).sort()) {
    if (taken.has(key)) {
      diagnostics.push({
        code: "W-RULE-PASSTHROUGH-IGNORED",
        severity: "warning",
        message: `\`${ctx.adapter}.${key}\` cannot override a key derived from the common fields; ignored`,
        adapter: ctx.adapter,
        origin: ctx.origin,
      });
      continue;
    }
    out.push([key, extra[key] as FrontmatterValue]);
  }
  return out;
}

/** Rule file text: frontmatter, then the stable marker, a blank line and the body. */
export function ruleText(frontmatter: string, body: string): string {
  const trimmed = body.replace(/^\n+/, "").replace(/\s+$/, "");
  return `${frontmatter}${MANAGED_MARKER}\n\n${trimmed}\n`;
}

/**
 * Reports a feature the target lacks, honouring `onUnsupported`: `warn` → warning, `error` → error (the engine
 * then aborts the repo before writing), `silent` → nothing.
 */
export function unsupported(
  diagnostics: Diagnostic[],
  options: AdapterOptions,
  adapter: string,
  code: string,
  message: string,
  origin: string,
  hint?: string,
): void {
  if (options.onUnsupported === "silent") return;
  diagnostics.push({
    code,
    severity: options.onUnsupported === "error" ? "error" : "warning",
    message,
    adapter,
    origin,
    ...(hint !== undefined ? { hint } : {}),
  });
}

/** `docs/` is shared: every adapter plans the same bytes; the engine collapses identical duplicates. */
export function planDocs(model: SourceModel): PlannedFile[] {
  return model.docs.map((d) => ({
    path: `.rulecast/docs/${d.path}`,
    content: d.bytes,
    ownership: "managed" as const,
    origin: `docs/${d.path}`,
    excludeFromGit: true,
  }));
}

/** Deterministic output order (code-point order of the path). */
export function sortFiles(files: PlannedFile[]): PlannedFile[] {
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The source folder of a skill (`skills/<folder>/SKILL.md` → `<folder>`), which can differ from its `name`. */
export function skillFolder(origin: string): string {
  return origin.split("/")[1] ?? origin;
}
