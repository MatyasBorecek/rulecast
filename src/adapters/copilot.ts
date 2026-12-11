import type { Adapter, AdapterOptions, AdapterResult, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { ruleKind, type SourceModel } from "../source/model.js";
import { emitFrontmatter, mergePassthrough, planDocs, ruleText, sortFiles, targeted, unsupported } from "./common.js";

const ID = "copilot";

/**
 * Layout as data. Verified against docs.github.com (design §15): `.github/copilot-instructions.md`,
 * `.github/instructions/**\/*.instructions.md` with `applyTo`, and `.github/agents/NAME.agent.md`. Subfolders of
 * `.github/agents` are not documented, so agents use a flat `<ns>--<name>` file name.
 */
export const COPILOT_LAYOUT = {
  rules: (ns: string, id: string) => `.github/instructions/${ns}/${id}.instructions.md`,
  agents: (ns: string, name: string) => `.github/agents/${ns}--${name}.agent.md`,
  seed: ".github/copilot-instructions.md",
} as const;

export function copilotSeedStub(ns: string): string {
  return `${[
    "# Copilot instructions",
    "",
    `Shared rules are managed by rulecast and live in \`.github/instructions/${ns}/\`. Edit the source, not those files.`,
    "",
    "Add notes that only apply to this repository below.",
  ].join("\n")}\n`;
}

/** `applyTo` for a scoped rule: globs joined by `,`, a leading `./` dropped (brace globs stay intact). */
export function applyToOf(globs: readonly string[]): string {
  return globs.map((g) => g.replace(/^\.\//, "")).join(",");
}

function plan(model: SourceModel, options: AdapterOptions): AdapterResult {
  const files: PlannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const ns = options.namespace;
  const requestable = options.options["requestable"];

  for (const rule of model.rules) {
    if (!targeted(rule.meta.targets, ID)) continue;
    const kind = ruleKind(rule.meta);
    let applyTo = "**";
    if (kind === "manual") {
      unsupported(diagnostics, options, ID, "W-RULE-UNSUPPORTED", `rule \`${rule.id}\` is manual-only; Copilot has no equivalent, skipped`, rule.origin, "give it globs, `alwaysApply: true`, or `targets: { exclude: [copilot] }`");
      continue;
    }
    if (kind === "requestable") {
      if (requestable === "skip") continue;
      unsupported(diagnostics, options, ID, "W-RULE-DEGRADED", `rule \`${rule.id}\` is agent-requested; Copilot has no equivalent, emitted with applyTo "**"`, rule.origin, 'set `adapters.copilot.requestable: "skip"` to drop such rules');
    }
    if (kind === "scoped") applyTo = applyToOf(rule.meta.globs);
    const pairs = mergePassthrough([["applyTo", applyTo]], rule.meta.passthrough.copilot, { adapter: ID, origin: rule.origin }, diagnostics);
    files.push({
      path: COPILOT_LAYOUT.rules(ns, rule.id),
      content: ruleText(emitFrontmatter(pairs), rule.body),
      ownership: "managed",
      origin: rule.origin,
      excludeFromGit: true,
    });
  }

  for (const skill of model.skills) {
    if (!targeted(skill.targets, ID)) continue;
    unsupported(diagnostics, options, ID, "W-SKILL-UNSUPPORTED", `skill \`${skill.name}\` is not supported by Copilot (no verified skills layout) and was skipped`, skill.origin, "limit it with `targets: { exclude: [copilot] }` to silence this");
  }

  for (const agent of model.agents) {
    if (!targeted(agent.targets, ID)) continue;
    if (options.options["agents"] !== true) {
      unsupported(diagnostics, options, ID, "W-AGENT-UNSUPPORTED", `agent \`${agent.name}\` was skipped: Copilot agent files use their own frontmatter`, agent.origin, "set `adapters.copilot.agents: true` to copy it verbatim to .github/agents/");
      continue;
    }
    diagnostics.push({ code: "I-COPILOT-AGENTS-UNVERIFIED", severity: "info", adapter: ID, origin: agent.origin, message: `agent \`${agent.name}\` is copied verbatim to ${COPILOT_LAYOUT.agents(ns, agent.name)}; Copilot expects its own frontmatter, so check it` });
    files.push({ path: COPILOT_LAYOUT.agents(ns, agent.name), content: agent.raw, ownership: "managed", origin: agent.origin, excludeFromGit: true });
  }

  files.push(...planDocs(model));

  const seed = model.seeds[COPILOT_LAYOUT.seed];
  files.push({
    path: COPILOT_LAYOUT.seed,
    content: seed ?? copilotSeedStub(ns),
    ownership: "seed",
    origin: seed !== undefined ? `seed/${COPILOT_LAYOUT.seed}` : "(generated)",
    excludeFromGit: false,
  });

  if (options.mode === "stealth") {
    diagnostics.push({ code: "I-STEALTH-INERT", severity: "info", adapter: ID, message: "Copilot cloud agent and code review read the pushed repository, which never contains stealth files; use --mode commit for them" });
  }

  if (diagnostics.some((d) => d.severity === "error")) return { files: [], diagnostics };
  return { files: sortFiles(files), diagnostics };
}

export const copilotAdapter: Adapter = {
  id: ID,
  capabilities: { rules: true, skills: false, agents: "flag", docs: true, scopedRules: true, requestableRules: "degraded", manualRules: false },
  plan,
};
