import { LineCounter, isMap, isScalar, parseDocument } from "yaml";
import type { Document } from "yaml";

export interface FrontmatterError {
  code: "E-FM-UNCLOSED" | "E-FM-YAML" | "E-FM-NOT-MAPPING";
  message: string;
  /** 1-based line in the file. */
  line: number;
}

export interface Frontmatter {
  /** True when the file starts with a `---` block. */
  present: boolean;
  /** Parsed top-level mapping (empty when absent, empty or broken). */
  data: Record<string, unknown>;
  /** Everything after the closing delimiter line (the whole text when there is no frontmatter). */
  body: string;
  /** 1-based file line of the first body line. */
  bodyLine: number;
  errors: FrontmatterError[];
  /** File line of the key (or undefined when the key is not present). */
  keyLine(key: string): number | undefined;
  /** File line where the key's value starts (falls back to the key line). */
  valueLine(key: string): number | undefined;
}

/** Cap on alias expansions; stops "billion laughs" documents before they blow up. */
export const MAX_ALIAS_COUNT = 100;

const DELIMITER = /^---[ \t]*$/;

/**
 * Splits and parses YAML frontmatter. `text` must already be BOM-free; `\r\n` is tolerated (line numbers are the
 * same either way). Parsing never throws: problems come back in `errors`.
 */
export function parseFrontmatter(text: string): Frontmatter {
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  const noop = (): undefined => undefined;

  if (!DELIMITER.test(first.replace(/\r$/, ""))) {
    return { present: false, data: {}, body: text, bodyLine: 1, errors: [], keyLine: noop, valueLine: noop };
  }

  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (DELIMITER.test((lines[i] as string).replace(/\r$/, ""))) {
      close = i;
      break;
    }
  }
  if (close === -1) {
    return {
      present: true,
      data: {},
      body: "",
      bodyLine: lines.length + 1,
      errors: [{ code: "E-FM-UNCLOSED", message: "frontmatter is not closed: missing closing `---` line", line: 1 }],
      keyLine: noop,
      valueLine: noop,
    };
  }

  const yamlText = lines.slice(1, close).join("\n");
  const body = lines.slice(close + 1).join("\n");
  const bodyLine = close + 2;
  const errors: FrontmatterError[] = [];

  const lineCounter = new LineCounter();
  let doc: Document.Parsed | undefined;
  try {
    doc = parseDocument(yamlText, { lineCounter, prettyErrors: false });
  } catch (err) {
    errors.push({ code: "E-FM-YAML", message: `invalid YAML: ${(err as Error).message}`, line: 2 });
  }

  // Frontmatter content starts on file line 2.
  const toFileLine = (offset: number): number => lineCounter.linePos(offset).line + 1;
  let data: Record<string, unknown> = {};

  if (doc) {
    for (const e of doc.errors) {
      const line = e.pos ? lineCounter.linePos(e.pos[0]).line : 1;
      errors.push({ code: "E-FM-YAML", message: `invalid YAML: ${firstLine(e.message)}`, line: line + 1 });
    }
    if (errors.length === 0) {
      try {
        const value: unknown = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
        if (value === null || value === undefined) {
          data = {};
        } else if (typeof value === "object" && !Array.isArray(value)) {
          data = value as Record<string, unknown>;
        } else {
          errors.push({ code: "E-FM-NOT-MAPPING", message: "frontmatter must be a YAML mapping (key: value pairs)", line: 2 });
        }
      } catch (err) {
        errors.push({ code: "E-FM-YAML", message: `invalid YAML: ${firstLine((err as Error).message)}`, line: 2 });
      }
    }
  }

  const findPair = (key: string) => {
    if (!doc || !isMap(doc.contents)) return undefined;
    return doc.contents.items.find((p) => isScalar(p.key) && String(p.key.value) === key);
  };

  return {
    present: true,
    data,
    body,
    bodyLine,
    errors,
    keyLine(key) {
      const pair = findPair(key);
      const range = isScalar(pair?.key) ? pair.key.range : undefined;
      return range ? toFileLine(range[0]) : undefined;
    },
    valueLine(key) {
      const pair = findPair(key);
      const v = pair?.value;
      const range = v && typeof v === "object" && "range" in v ? (v as { range?: [number, number, number] | null }).range : undefined;
      if (range) return toFileLine(range[0]);
      return this.keyLine(key);
    },
  };
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? text;
}
