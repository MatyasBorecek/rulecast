/** Stable diagnostic shape shared by the loader, adapters and the engine (design §8.1). */
export interface Diagnostic {
  /** Stable code, e.g. `E-SRC-BAD-ID`, `W-RULE-UNKNOWN-FIELD`. */
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  adapter?: string;
  origin?: string;
  /** POSIX path of the offending file (source-relative in the loader). */
  path?: string;
  /** 1-based line within `path`. */
  line?: number;
  /** Actionable advice, printed on its own line. */
  hint?: string;
}

/** `E-CODE: message (path:line)` plus an optional indented hint line (design §11.5). */
export function formatDiagnostic(d: Diagnostic): string {
  let where = "";
  if (d.path !== undefined) where = ` (${d.path}${d.line !== undefined ? `:${d.line}` : ""})`;
  let text = `${d.code}: ${d.message}${where}`;
  if (d.hint) text += `\n  hint: ${d.hint}`;
  return text;
}

/** Collects diagnostics while a pipeline runs. */
export class DiagnosticSink {
  readonly errors: Diagnostic[] = [];
  readonly warnings: Diagnostic[] = [];
  readonly infos: Diagnostic[] = [];

  error(code: string, message: string, rest: Partial<Diagnostic> = {}): void {
    this.errors.push({ ...rest, code, severity: "error", message });
  }
  warn(code: string, message: string, rest: Partial<Diagnostic> = {}): void {
    this.warnings.push({ ...rest, code, severity: "warning", message });
  }
  info(code: string, message: string, rest: Partial<Diagnostic> = {}): void {
    this.infos.push({ ...rest, code, severity: "info", message });
  }
}
