import type { Adapter, AdapterOptions, AdapterResult, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { parseFrontmatter } from "../frontmatter.js";
import type { Agent, SourceModel } from "../source/model.js";
import { planAgentsMd } from "./agentsmd.js";
import { planDocs, skillFolder, sortFiles, targeted, unsupported } from "./common.js";

const ID = "codex";

/**
 * Layout as data (design §6.1). Verified against the Codex docs (developers.openai.com/codex, 2026-12):
 * rules come from AGENTS.md at the repo root, skills from `.agents/skills/<folder>/SKILL.md` (scanned from the cwd up to
 * the repo root), custom agents from one standalone TOML file each in `.codex/agents/`, identified by their `name` key.
 */
export const CODEX_LAYOUT = {
  skills: (folder: string) => `.agents/skills/${folder}`,
  agents: (ns: string, name: string) => `.codex/agents/${ns}--${name}.toml`,
  agentKeys: ["name", "description", "developer_instructions"],
} as const;

/** TOML comment that marks a managed agent file (TOML has no frontmatter, so the marker is a comment on line 1). */
export const CODEX_TOML_MARKER = "# managed by rulecast; edit the source, not this file";

/** Lone surrogates become U+FFFD: TOML `\uXXXX` escapes must name Unicode scalar values. */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * A TOML basic string. JSON escapes are a subset of TOML's (JSON.stringify never emits `\/`); DEL, which JSON leaves
 * raw but TOML forbids, is escaped too.
 */
export function tomlString(s: string): string {
  return JSON.stringify(wellFormed(s)).replace(/\x7f/g, "\\u007f");
}

/**
 * A TOML multi-line basic string. Backslashes are escaped, runs of three quotes are broken up and control characters
 * other than tab and newline become `\uXXXX`, so any text round-trips.
 */
export function tomlMultiline(s: string): string {
  const escaped = wellFormed(s)
    .replace(/\\/g, "\\\\")
    .replace(/"""/g, '""\\"')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  // A newline right after the opening delimiter is trimmed by TOML; the closing delimiter sits on its own line.
  return `"""\n${escaped}\n"""`;
}

function toLfText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

const AGENT_KNOWN_KEYS = new Set(["name", "description", "targets"]);

function agentToml(agent: Agent, diagnostics: Diagnostic[]): string {
  const text = new TextDecoder().decode(agent.raw).replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const fm = parseFrontmatter(text);
  const dropped = Object.keys(fm.data).filter((k) => !AGENT_KNOWN_KEYS.has(k)).sort();
  if (dropped.length > 0) {
    diagnostics.push({
      code: "I-CODEX-AGENT-FIELDS-DROPPED",
      severity: "info",
      adapter: ID,
      origin: agent.origin,
      message: `agent \`${agent.name}\`: ${dropped.map((k) => `\`${k}\``).join(", ")} ha${dropped.length === 1 ? "s" : "ve"} no Codex equivalent and ${dropped.length === 1 ? "was" : "were"} left out`,
    });
  }
  const body = fm.body.replace(/^\n+/, "").replace(/\s+$/, "");
  return [
    CODEX_TOML_MARKER,
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description)}`,
    `developer_instructions = ${tomlMultiline(body)}`,
    "",
  ].join("\n");
}

function plan(model: SourceModel, options: AdapterOptions): AdapterResult {
  const files: PlannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const ns = options.namespace;
  const prefixOpt = options.options["skillPrefix"];
  const skillPrefix = typeof prefixOpt === "string" ? prefixOpt : options.skillPrefix;

  // Rules reach Codex through AGENTS.md. When the agentsmd adapter is on, it owns that file; otherwise plan it here.
  if (!options.enabledAdapters.includes("agentsmd")) {
    const agentsMd = planAgentsMd(model, options, ID, { reportSkillsAndAgents: false });
    files.push(...agentsMd.files);
    diagnostics.push(...agentsMd.diagnostics);
  }

  for (const skill of model.skills) {
    if (!targeted(skill.targets, ID)) continue;
    const skillMd = skill.files.find((f) => f.path === "SKILL.md");
    const fm = skillMd ? parseFrontmatter(toLfText(skillMd.bytes)) : undefined;
    const declared = fm?.data["name"];
    if (typeof declared !== "string" || declared.trim() === "") {
      unsupported(diagnostics, options, ID, "W-CODEX-SKILL-NO-NAME", `skill \`${skill.name}\`: Codex requires \`name\` in SKILL.md frontmatter and may not load it`, `${skill.origin}/SKILL.md`, `add \`name: ${skill.name}\` to the source SKILL.md`);
    }
    const folder = `${skillPrefix}${skillFolder(skill.origin)}`;
    for (const f of skill.files) {
      files.push({
        path: `${CODEX_LAYOUT.skills(folder)}/${f.path}`,
        content: f.bytes,
        ownership: "managed",
        origin: `${skill.origin}/${f.path}`,
        excludeFromGit: true,
      });
    }
  }

  for (const agent of model.agents) {
    if (!targeted(agent.targets, ID)) continue;
    files.push({ path: CODEX_LAYOUT.agents(ns, agent.name), content: agentToml(agent, diagnostics), ownership: "managed", origin: agent.origin, excludeFromGit: true });
  }

  files.push(...planDocs(model));

  if (diagnostics.some((d) => d.severity === "error")) return { files: [], diagnostics };
  return { files: sortFiles(files), diagnostics };
}

export const codexAdapter: Adapter = {
  id: ID,
  capabilities: { rules: true, skills: true, agents: true, docs: true, scopedRules: "degraded", requestableRules: "degraded", manualRules: false },
  plan,
};
