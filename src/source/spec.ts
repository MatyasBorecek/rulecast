import { isAbsolute, resolve } from "node:path";

/** A parsed source spec (design §9.3). Paths are absolute; `spec` is the display form recorded in the manifest. */
export type SourceSpec =
  | { kind: "path"; path: string; spec: string }
  | { kind: "git"; url: string; ref?: string; subpath?: string; spec: string }
  | { kind: "npm"; name: string; version?: string; subpath?: string; spec: string };

export class SpecError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "SpecError";
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}

/** Redacts userinfo and query strings from a source spec before it is stored or printed (design §7.2). */
export function redactSpec(spec: string): string {
  return spec.replace(/\/\/[^/\s]*@/, "//").replace(/\?[^#]*/, "");
}

/**
 * Redacts credentials from free text such as git or npm error output: userinfo in every `scheme://user:pass@host`
 * and the query string of every URL are removed, so tokens never reach the terminal or a `--json` report.
 */
export function redactText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s'"`]*@/gi, "$1")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#'"`]*)\?[^\s#'"`]*/gi, "$1");
}

const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
// Range and dist-tag characters only: nothing that could be a URL, a path, a flag or a shell metacharacter.
const NPM_RANGE = /^[A-Za-z0-9._~^<>=|* +-]+$/;
const GITHUB_PART = /^[A-Za-z0-9._-]+$/;
const GIT_PROTOCOLS = new Set(["https:", "http:", "ssh:", "file:", "git:"]);

/** Validates a `path` that selects a folder inside a fetched tree or an overlay: relative, no `..`, no drive. */
export function checkSubpath(path: string, what: string): string {
  if (path.includes("\0")) throw new SpecError("E-SRC-PATH", `${what} contains a NUL byte`);
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith("/") || path.startsWith("\\")) {
    throw new SpecError("E-SRC-PATH", `${what} \`${path}\` must be relative to the source root`, "use a path such as `packages/rules`");
  }
  const parts = path.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new SpecError("E-SRC-PATH", `${what} \`${path}\` must not contain \`..\``, "paths may not leave the source or overlay folder");
  }
  return parts.join("/");
}

/** `extraSource`: a local folder; `..` segments are refused (an overlay must live below the config's folder). */
export function parseOverlayPath(value: string, baseDir: string): string {
  if (value.includes("\0")) throw new SpecError("E-SRC-PATH", "`extraSource` contains a NUL byte");
  if (value.split(/[\\/]+/).includes("..")) {
    throw new SpecError("E-SRC-PATH", `\`extraSource\` \`${value}\` must not contain \`..\``, "put the overlay folder below the config file's folder, or use an absolute path");
  }
  return resolve(baseDir, value);
}

function npmSpec(name: string, version: string | undefined, subpath: string | undefined): SourceSpec {
  if (!NPM_NAME.test(name)) throw new SpecError("E-SOURCE-BAD-SPEC", `\`${name}\` is not a valid npm package name`);
  if (version !== undefined && (!NPM_RANGE.test(version) || version.trim() === "")) {
    throw new SpecError("E-SOURCE-BAD-SPEC", `\`${version}\` is not a valid npm version, range or dist-tag`, "only versions, ranges and tags are allowed (no URLs or paths)");
  }
  return {
    kind: "npm",
    name,
    ...(version !== undefined ? { version } : {}),
    ...(subpath ? { subpath } : {}),
    spec: `npm:${name}${version !== undefined ? `@${version}` : ""}`,
  };
}

function gitSpec(url: string, ref: string | undefined, subpath: string | undefined, spec: string): SourceSpec {
  if (url === "" || url.startsWith("-") || /[\0\s]/.test(url)) throw new SpecError("E-SOURCE-BAD-SPEC", `\`${redactSpec(url)}\` is not a usable git URL`);
  const m = /^([a-z][a-z0-9+.-]*:)\/\//i.exec(url);
  const scpLike = !m && /^[\w.-]+@[\w.-]+:/.test(url);
  if (!scpLike && (!m || !GIT_PROTOCOLS.has((m[1] as string).toLowerCase()))) {
    throw new SpecError("E-SOURCE-BAD-SPEC", `unsupported git URL \`${redactSpec(url)}\``, "use https://, ssh://, git:// or file:// URLs");
  }
  if (ref !== undefined && (ref.startsWith("-") || /[\0\s]/.test(ref))) throw new SpecError("E-SOURCE-BAD-SPEC", `\`${ref}\` is not a usable git ref`);
  return { kind: "git", url, ...(ref ? { ref } : {}), ...(subpath ? { subpath } : {}), spec: redactSpec(spec) };
}

/** Parses the string shorthand. Relative paths resolve against `baseDir` (the config file's folder or the cwd). */
export function parseSourceString(text: string, baseDir: string): SourceSpec {
  const s = text.trim();
  if (s === "") throw new SpecError("E-CONFIG-BAD-VALUE", "`source` is empty");
  if (s.startsWith("npm:")) {
    const rest = s.slice(4);
    const at = rest.startsWith("@") ? rest.indexOf("@", 1) : rest.indexOf("@");
    return npmSpec(at < 0 ? rest : rest.slice(0, at), at < 0 ? undefined : rest.slice(at + 1), undefined);
  }
  if (s.startsWith("github:")) {
    const [slug, ref] = splitRef(s.slice(7));
    const [org, repo, extra] = slug.split("/");
    if (!org || !repo || extra !== undefined || !GITHUB_PART.test(org) || !GITHUB_PART.test(repo)) {
      throw new SpecError("E-SOURCE-BAD-SPEC", `\`${s}\` is not a valid github: spec`, "use github:org/repo#ref");
    }
    return gitSpec(`https://github.com/${org}/${repo.replace(/\.git$/, "")}.git`, ref, undefined, s);
  }
  if (s.startsWith("git+")) {
    const [url, ref] = splitRef(s.slice(4));
    return gitSpec(url, ref, undefined, s);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    throw new SpecError("E-SOURCE-BAD-SPEC", `\`${redactSpec(s)}\` looks like a URL`, "prefix git repositories with `git+`, e.g. git+https://host/org/repo.git#v1");
  }
  return { kind: "path", path: resolve(baseDir, s), spec: s };
}

function splitRef(text: string): [string, string | undefined] {
  const i = text.lastIndexOf("#");
  return i < 0 ? [text, undefined] : [text.slice(0, i), text.slice(i + 1) || undefined];
}

/** Builds a spec from the object form. Throws `SpecError`. */
export function parseSourceObject(o: Record<string, unknown>, baseDir: string): SourceSpec {
  const str = (k: string): string | undefined => {
    const v = o[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v === "") throw new SpecError("E-CONFIG-BAD-VALUE", `\`source.${k}\` must be a non-empty string`);
    return v;
  };
  const kinds = ["path", "git", "npm"].filter((k) => o[k] !== undefined && (k !== "path" || o["git"] === undefined && o["npm"] === undefined));
  if (o["git"] !== undefined && o["npm"] !== undefined) throw new SpecError("E-CONFIG-BAD-VALUE", "`source` must use only one of `git` and `npm`");
  if (kinds.length === 0) throw new SpecError("E-CONFIG-BAD-VALUE", "`source` needs one of `path`, `git` or `npm`");
  const sub = str("path");
  if (o["git"] !== undefined) {
    const url = str("git") as string;
    const ref = str("ref");
    return gitSpec(url, ref, sub ? checkSubpath(sub, "`source.path`") : undefined, `git+${url}${ref ? `#${ref}` : ""}`);
  }
  if (o["npm"] !== undefined) {
    return npmSpec(str("npm") as string, str("version"), sub ? checkSubpath(sub, "`source.path`") : undefined);
  }
  return { kind: "path", path: resolve(baseDir, sub as string), spec: sub as string };
}
