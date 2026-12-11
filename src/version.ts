import { readFileSync } from "node:fs";

interface PackageJson {
  version: string;
}

/** The running CLI version, read from package.json (works from `src/` under tsx and from `dist/`). */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as PackageJson
).version;

/** Parses `major.minor.patch` (a pre-release/build suffix is ignored). Returns undefined if malformed. */
export function parseVersion(text: string): [number, number, number] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(text.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Numeric major.minor.patch comparison; negative if a < b. Throws on malformed input. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`malformed version: ${pa ? b : a}`);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] as number) - (pb[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}
