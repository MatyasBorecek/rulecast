import type { DiagnosticSink } from "../diagnostics.js";
import { compareVersions, parseVersion } from "../version.js";
import { KNOWN_ADAPTER_IDS, ON_UNSUPPORTED_VALUES } from "./model.js";
import type { OnUnsupported, SourceConfig } from "./model.js";

export const SOURCE_CONFIG_FILE = "rulecast.source.json";

const ALLOWED_KEYS = ["$schema", "schema", "name", "description", "adapters", "namespace", "onUnsupported", "rulecast"];
/** Keys of the consumer config. Ignored (with a warning) in a source so a package cannot change git hygiene. */
const CONSUMER_ONLY_KEYS = ["source", "targets", "workspace", "mode", "seed", "prune"];

function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] as number;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j] as number;
      prev[j] = Math.min(tmp + 1, (prev[j - 1] as number) + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length] as number;
}

export function didYouMean(key: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  for (const c of candidates) {
    const d = levenshtein(key.toLowerCase(), c.toLowerCase());
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return best;
}

/** 1-based line of the first `"key"` occurrence, used because JSON.parse gives no positions. */
function keyLine(text: string, key: string): number | undefined {
  const m = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`).exec(text);
  if (!m) return undefined;
  return text.slice(0, m.index).split("\n").length;
}

function parseErrorLine(text: string, message: string): number | undefined {
  const lc = /line (\d+)/.exec(message);
  if (lc) return Number(lc[1]);
  const pos = /position (\d+)/.exec(message);
  if (pos) return text.slice(0, Number(pos[1])).split("\n").length;
  return undefined;
}

/**
 * Parses and validates `rulecast.source.json`. `text` is the decoded file (BOM already stripped). Errors go to
 * the sink; the returned config contains only valid keys.
 */
export function parseSourceConfig(text: string, sink: DiagnosticSink, cliVersion: string): SourceConfig {
  const path = SOURCE_CONFIG_FILE;
  const config: SourceConfig = {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const message = (err as Error).message;
    const line = parseErrorLine(text, message);
    sink.error("E-CONFIG-BAD-JSON", `invalid JSON: ${message}`, { origin: path, ...(line !== undefined ? { line } : {}) });
    return config;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    sink.error("E-CONFIG-BAD-VALUE", "the config must be a JSON object", { origin: path, line: 1 });
    return config;
  }
  const obj = raw as Record<string, unknown>;
  const bad = (key: string, message: string, hint?: string): void =>
    sink.error("E-CONFIG-BAD-VALUE", `\`${key}\`: ${message}`, {
      origin: path,
      ...(keyLine(text, key) !== undefined ? { line: keyLine(text, key) as number } : {}),
      ...(hint !== undefined ? { hint } : {}),
    });

  for (const key of Object.keys(obj)) {
    if (ALLOWED_KEYS.includes(key)) continue;
    const line = keyLine(text, key);
    const at = line !== undefined ? { line } : {};
    if (CONSUMER_ONLY_KEYS.includes(key)) {
      sink.warn(
        "W-CONFIG-IGNORED-KEY",
        `\`${key}\` is a consumer-config key and is ignored in a source's ${SOURCE_CONFIG_FILE}`,
        { origin: path, ...at, hint: "put it in rulecast.config.json of the consuming side" },
      );
    } else {
      const guess = didYouMean(key, ALLOWED_KEYS);
      sink.error("E-CONFIG-UNKNOWN-KEY", `unknown key \`${key}\``, {
        origin: path,
        ...at,
        hint: guess ? `did you mean \`${guess}\`?` : `allowed keys: ${ALLOWED_KEYS.join(", ")}`,
      });
    }
  }

  if (obj["schema"] !== undefined) {
    if (obj["schema"] === 1) config.schema = 1;
    else bad("schema", `unsupported value ${JSON.stringify(obj["schema"])} (this rulecast understands schema 1)`);
  }
  for (const key of ["name", "description"] as const) {
    const v = obj[key];
    if (v === undefined) continue;
    if (typeof v === "string") config[key] = v;
    else bad(key, "must be a string");
  }
  if (obj["adapters"] !== undefined) {
    const v = obj["adapters"];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
      bad("adapters", "must be a list of adapter ids");
    } else {
      const unknown = (v as string[]).filter((id) => !(KNOWN_ADAPTER_IDS as readonly string[]).includes(id));
      if (unknown.length > 0) {
        bad("adapters", `unknown adapter ${unknown.map((u) => `\`${u}\``).join(", ")}`, `known adapters: ${KNOWN_ADAPTER_IDS.join(", ")}`);
      } else {
        config.adapters = [...new Set(v as string[])];
      }
    }
  }
  if (obj["namespace"] !== undefined) {
    const v = obj["namespace"];
    if (typeof v === "string" && /^[a-z0-9-]+$/.test(v)) config.namespace = v;
    else bad("namespace", "must match [a-z0-9-]+");
  }
  if (obj["onUnsupported"] !== undefined) {
    const v = obj["onUnsupported"];
    if (typeof v === "string" && (ON_UNSUPPORTED_VALUES as readonly string[]).includes(v)) {
      config.onUnsupported = v as OnUnsupported;
    } else {
      bad("onUnsupported", `must be one of ${ON_UNSUPPORTED_VALUES.join(", ")}`);
    }
  }
  if (obj["rulecast"] !== undefined) {
    const v = obj["rulecast"];
    if (typeof v !== "string" || parseVersion(v) === undefined) {
      bad("rulecast", "must be a version like 0.1.0");
    } else {
      config.rulecast = v;
      if (compareVersions(cliVersion, v) < 0) {
        sink.error("E-SOURCE-TOO-NEW", `this source needs rulecast >= ${v}, but this is ${cliVersion}`, {
          origin: path,
          ...(keyLine(text, "rulecast") !== undefined ? { line: keyLine(text, "rulecast") as number } : {}),
          hint: "upgrade rulecast",
        });
      }
    }
  }
  return config;
}
