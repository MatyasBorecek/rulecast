import type { Adapter, AdapterOptions, AdapterResult, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { DEFAULT_BLOCK_ID } from "../engine/block.js";
import { ruleKind, type Rule, type SourceModel } from "../source/model.js";
import { planDocs, sortFiles, targeted, unsupported } from "./common.js";

const ID = "agentsmd";

/** Layout as data (design §6.1, §6.4). AGENTS.md at the repo root; nested files are out of scope. */
export const AGENTSMD_LAYOUT = {
  file: "AGENTS.md",
  blockId: DEFAULT_BLOCK_ID,
} as const;

export function agentsSeedHeader(): string {
  return ["# AGENTS.md", "", "Shared rules from the rulecast source follow. Add notes that only apply to this repository at the end.", ""].join("\n");
}

function section(rule: Rule, diagnostics: Diagnostic[]): string {
  const kind = ruleKind(rule.meta);
  const body = rule.body.replace(/^\n+/, "").replace(/\s+$/, "");
  if (kind === "requestable") {
    const title = rule.meta.description !== undefined && rule.meta.description !== "" ? rule.meta.description : rule.id;
    return `## ${title}\n\n${body}\n`;
  }
  if (kind === "scoped") {
    diagnostics.push({ code: "I-RULE-DEGRADED", severity: "info", adapter: ID, origin: rule.origin, message: `rule \`${rule.id}\` is scoped; AGENTS.md has no scoping, so it is included with an "Applies to" line` });
    return `## ${rule.id}\n\nApplies to: ${rule.meta.globs.map((g) => `\`${g}\``).join(", ")}\n\n${body}\n`;
  }
  return `## ${rule.id}\n\n${body}\n`;
}

function plan(model: SourceModel, options: AdapterOptions): AdapterResult {
  const files: PlannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const sections: string[] = [];

  for (const rule of model.rules) {
    if (!targeted(rule.meta.targets, ID)) continue;
    const kind = ruleKind(rule.meta);
    if (kind === "manual") {
      unsupported(diagnostics, options, ID, "W-RULE-UNSUPPORTED", `rule \`${rule.id}\` is manual-only; AGENTS.md has no equivalent, skipped`, rule.origin, "give it globs, `alwaysApply: true`, or `targets: { exclude: [agentsmd] }`");
      continue;
    }
    if (kind === "requestable") {
      unsupported(diagnostics, options, ID, "W-RULE-DEGRADED", `rule \`${rule.id}\` is agent-requested; AGENTS.md has no equivalent, included as always-read text`, rule.origin);
    }
    sections.push(section(rule, diagnostics));
  }
  for (const skill of model.skills) {
    if (!targeted(skill.targets, ID)) continue;
    unsupported(diagnostics, options, ID, "W-SKILL-UNSUPPORTED", `skill \`${skill.name}\` is not supported by AGENTS.md and was skipped`, skill.origin, "limit it with `targets: { exclude: [agentsmd] }` to silence this");
  }
  for (const agent of model.agents) {
    if (!targeted(agent.targets, ID)) continue;
    unsupported(diagnostics, options, ID, "W-AGENT-UNSUPPORTED", `agent \`${agent.name}\` is not supported by AGENTS.md and was skipped`, agent.origin, "limit it with `targets: { exclude: [agentsmd] }` to silence this");
  }

  files.push(...planDocs(model));

  const seed = model.seeds[AGENTSMD_LAYOUT.file];
  const generated = sections.join("\n");
  const wantsBlock = options.options["mode"] === "block";
  if (wantsBlock && options.mode === "commit") {
    const content = seed ?? generated;
    if (content.trim() !== "") {
      files.push({
        path: AGENTSMD_LAYOUT.file,
        content,
        ownership: "block",
        block: { id: AGENTSMD_LAYOUT.blockId },
        origin: seed !== undefined ? `seed/${AGENTSMD_LAYOUT.file}` : "(generated)",
        excludeFromGit: false,
      });
    }
  } else {
    if (wantsBlock) {
      diagnostics.push({ code: "I-AGENTSMD-BLOCK-DEGRADED", severity: "info", adapter: ID, message: "`adapters.agentsmd.mode: \"block\"` edits a file git may track, so it only applies in commit mode; using the seed-once file instead" });
    }
    files.push({
      path: AGENTSMD_LAYOUT.file,
      content: seed ?? `${agentsSeedHeader()}${generated === "" ? "" : `\n${generated}`}`,
      ownership: "seed",
      origin: seed !== undefined ? `seed/${AGENTSMD_LAYOUT.file}` : "(generated)",
      excludeFromGit: false,
    });
  }

  if (diagnostics.some((d) => d.severity === "error")) return { files: [], diagnostics };
  return { files: sortFiles(files), diagnostics };
}

export const agentsmdAdapter: Adapter = {
  id: ID,
  capabilities: { rules: true, skills: false, agents: false, docs: true, scopedRules: "degraded", requestableRules: "degraded", manualRules: false },
  plan,
};
