import type { Adapter, AdapterOptions, AdapterResult, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { ruleKind, type SourceModel } from "../source/model.js";
import { emitFrontmatter, mergePassthrough, planDocs, ruleText, sortFiles, targeted, unsupported, type FrontmatterValue } from "./common.js";

const ID = "cursor";

/**
 * Layout as data. UNVERIFIED (design §15): cursor.com redirected to a foreign host while verifying, so the flat
 * `<ns>--<flat id>.mdc` form (which needs no subfolder support) stays the default.
 */
export const CURSOR_LAYOUT = {
  rules: (ns: string, id: string) => `.cursor/rules/${ns}--${id.replace(/\//g, "--")}.mdc`,
  agents: (ns: string, name: string) => `.cursor/agents/${ns}/${name}.md`,
} as const;

function plan(model: SourceModel, options: AdapterOptions): AdapterResult {
  const files: PlannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const ns = options.namespace;

  for (const rule of model.rules) {
    if (!targeted(rule.meta.targets, ID)) continue;
    const kind = ruleKind(rule.meta);
    const derived: Array<readonly [string, FrontmatterValue]> = [];
    const description = rule.meta.description;
    if (kind !== "manual" && description !== undefined && description !== "") derived.push(["description", description]);
    if (kind === "scoped") derived.push(["globs", rule.meta.globs.join(",")]);
    if (kind === "always") derived.push(["alwaysApply", true]);
    else if (kind !== "manual") derived.push(["alwaysApply", false]);
    const pairs = mergePassthrough(derived, rule.meta.passthrough.cursor, { adapter: ID, origin: rule.origin }, diagnostics);
    files.push({
      path: CURSOR_LAYOUT.rules(ns, rule.id),
      content: ruleText(emitFrontmatter(pairs, true), rule.body),
      ownership: "managed",
      origin: rule.origin,
      excludeFromGit: true,
    });
  }

  for (const skill of model.skills) {
    if (!targeted(skill.targets, ID)) continue;
    unsupported(diagnostics, options, ID, "W-SKILL-UNSUPPORTED", `skill \`${skill.name}\` is not supported by Cursor and was skipped`, skill.origin, "limit it with `targets: { exclude: [cursor] }` to silence this");
  }

  for (const agent of model.agents) {
    if (!targeted(agent.targets, ID)) continue;
    diagnostics.push({ code: "I-CURSOR-AGENTS-UNVERIFIED", severity: "info", adapter: ID, origin: agent.origin, message: `agent \`${agent.name}\` is written to ${CURSOR_LAYOUT.agents(ns, agent.name)}, a layout not yet verified against Cursor's docs` });
    files.push({ path: CURSOR_LAYOUT.agents(ns, agent.name), content: agent.raw, ownership: "managed", origin: agent.origin, excludeFromGit: true });
  }

  files.push(...planDocs(model));

  if (diagnostics.some((d) => d.severity === "error")) return { files: [], diagnostics };
  return { files: sortFiles(files), diagnostics };
}

export const cursorAdapter: Adapter = {
  id: ID,
  capabilities: { rules: true, skills: false, agents: "unverified", docs: true, scopedRules: true, requestableRules: true, manualRules: true },
  plan,
};
