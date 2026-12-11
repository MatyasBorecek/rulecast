import type { Adapter, AdapterOptions, AdapterResult, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { ruleKind, type SourceModel } from "../source/model.js";
import { emitFrontmatter, mergePassthrough, planDocs, ruleText, skillFolder, sortFiles, targeted, unsupported } from "./common.js";

const ID = "claude";

/** Layout as data (design §6.1): a wrong assumption is a one-line fix plus a golden update. */
export const CLAUDE_LAYOUT = {
  rules: (ns: string, id: string) => `.claude/rules/${ns}/${id}.md`,
  skills: (folder: string) => `.claude/skills/${folder}`,
  agents: (ns: string, name: string) => `.claude/agents/${ns}/${name}.md`,
  seed: "CLAUDE.md",
} as const;

export function claudeSeedStub(ns: string, withAgentsImport: boolean): string {
  const lines = [
    "# Project instructions",
    "",
    `Shared rules are managed by rulecast and live in \`.claude/rules/${ns}/\`. Edit the source, not those files.`,
    "",
    "Add notes that only apply to this repository below.",
  ];
  if (withAgentsImport) lines.push("", "@AGENTS.md");
  return `${lines.join("\n")}\n`;
}

function plan(model: SourceModel, options: AdapterOptions): AdapterResult {
  const files: PlannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const ns = options.namespace;
  const requestable = options.options["requestable"];
  const prefixOpt = options.options["skillPrefix"];
  const skillPrefix = typeof prefixOpt === "string" ? prefixOpt : options.skillPrefix;

  for (const rule of model.rules) {
    if (!targeted(rule.meta.targets, ID)) continue;
    const kind = ruleKind(rule.meta);
    let derived: Array<readonly [string, string[]]> = [];
    if (kind === "manual") {
      unsupported(diagnostics, options, ID, "W-RULE-UNSUPPORTED", `rule \`${rule.id}\` is manual-only; Claude Code has no equivalent, skipped`, rule.origin, "give it globs, `alwaysApply: true`, or `targets: { exclude: [claude] }`");
      continue;
    }
    if (kind === "requestable") {
      if (requestable === "skip") continue;
      unsupported(diagnostics, options, ID, "W-RULE-DEGRADED", `rule \`${rule.id}\` is agent-requested; Claude Code has no equivalent, emitted as an always-loaded rule`, rule.origin, 'set `adapters.claude.requestable: "skip"` to drop such rules');
    }
    if (kind === "scoped") derived = [["paths", rule.meta.globs]];
    const pairs = mergePassthrough(derived, rule.meta.passthrough.claude, { adapter: ID, origin: rule.origin }, diagnostics);
    files.push({
      path: CLAUDE_LAYOUT.rules(ns, rule.id),
      content: ruleText(emitFrontmatter(pairs), rule.body),
      ownership: "managed",
      origin: rule.origin,
      excludeFromGit: true,
    });
  }

  for (const skill of model.skills) {
    if (!targeted(skill.targets, ID)) continue;
    const folder = `${skillPrefix}${skillFolder(skill.origin)}`;
    for (const f of skill.files) {
      files.push({
        path: `${CLAUDE_LAYOUT.skills(folder)}/${f.path}`,
        content: f.bytes,
        ownership: "managed",
        origin: `${skill.origin}/${f.path}`,
        excludeFromGit: true,
      });
    }
  }

  for (const agent of model.agents) {
    if (!targeted(agent.targets, ID)) continue;
    files.push({ path: CLAUDE_LAYOUT.agents(ns, agent.name), content: agent.raw, ownership: "managed", origin: agent.origin, excludeFromGit: true });
  }

  files.push(...planDocs(model));

  const seed = model.seeds[CLAUDE_LAYOUT.seed];
  files.push({
    path: CLAUDE_LAYOUT.seed,
    content: seed ?? claudeSeedStub(ns, options.enabledAdapters.includes("agentsmd") || options.enabledAdapters.includes("codex")),
    ownership: "seed",
    origin: seed !== undefined ? `seed/${CLAUDE_LAYOUT.seed}` : "(generated)",
    excludeFromGit: false,
    // Claude Code reads AGENTS.md only when there is no CLAUDE.md: a generated stub must not hide a hand-written one.
    ...(seed === undefined ? { unlessExists: ["AGENTS.md"] } : {}),
  });

  if (diagnostics.some((d) => d.severity === "error")) return { files: [], diagnostics };
  return { files: sortFiles(files), diagnostics };
}

export const claudeAdapter: Adapter = {
  id: ID,
  capabilities: { rules: true, skills: true, agents: true, docs: true, scopedRules: true, requestableRules: "degraded", manualRules: false },
  plan,
};
