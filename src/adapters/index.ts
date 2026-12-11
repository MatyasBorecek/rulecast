import type { Adapter, AdapterRegistry } from "../adapter.js";
import { claudeAdapter } from "./claude.js";
import { agentsmdAdapter } from "./agentsmd.js";
import { copilotAdapter } from "./copilot.js";
import { cursorAdapter } from "./cursor.js";
import { codexAdapter } from "./codex.js";

export { claudeAdapter, claudeSeedStub, CLAUDE_LAYOUT } from "./claude.js";
export { cursorAdapter, CURSOR_LAYOUT } from "./cursor.js";
export { agentsmdAdapter, AGENTSMD_LAYOUT } from "./agentsmd.js";
export { copilotAdapter, COPILOT_LAYOUT, applyToOf } from "./copilot.js";
export { codexAdapter, CODEX_LAYOUT, CODEX_TOML_MARKER, tomlMultiline, tomlString } from "./codex.js";
export { MANAGED_MARKER, emitFrontmatter, mergePassthrough, planDocs, ruleText, targeted, unsupported } from "./common.js";

/** Adapters used when the CLI is not given a registry. */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [claudeAdapter, cursorAdapter, agentsmdAdapter, copilotAdapter, codexAdapter];

export function createDefaultRegistry(): AdapterRegistry {
  return new Map(DEFAULT_ADAPTERS.map((a) => [a.id, a]));
}
