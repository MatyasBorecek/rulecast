import { hashBytes, textToBytes } from "./hash.js";

/** `block` ownership (design §5): a managed region between two marker lines inside a file the user owns. */

export const DEFAULT_BLOCK_ID = "rulecast";

export const blockBegin = (id: string): string => `<!-- ${id}:begin -->`;
export const blockEnd = (id: string): string => `<!-- ${id}:end -->`;

export class BlockMarkersError extends Error {
  readonly detail: "duplicated" | "unbalanced" | "out of order";
  constructor(id: string, detail: BlockMarkersError["detail"]) {
    super(`the \`${id}\` block markers are ${detail}`);
    this.name = "BlockMarkersError";
    this.detail = detail;
  }
}

const stripEol = (line: string): string => line.replace(/\r?\n$/, "");
/** A marker is a whole line; trailing blanks are tolerated, leading ones are not (an indented one is user text). */
const isMarker = (line: string, marker: string): boolean => stripEol(line).replace(/^\uFEFF/, "").trimEnd() === marker;

/** True when a block body contains a marker line of its own (it would corrupt the file's marker pair). */
export function bodyHasMarker(body: string, id: string): boolean {
  return body.split(/\r?\n/).some((l) => isMarker(l, blockBegin(id)) || isMarker(l, blockEnd(id)));
}

export interface BlockLocation {
  tokens: string[];
  /** Line index of the begin / end marker. */
  begin: number;
  end: number;
}

/** Splits into lines (EOL kept) and finds the one marker pair. `undefined` = no markers at all. Throws on a damaged pair. */
export function findBlock(text: string, id: string): BlockLocation | undefined {
  const tokens = text === "" ? [] : text.split(/(?<=\n)/);
  const b = blockBegin(id);
  const e = blockEnd(id);
  const begins: number[] = [];
  const ends: number[] = [];
  tokens.forEach((t, i) => {
    if (isMarker(t, b)) begins.push(i);
    else if (isMarker(t, e)) ends.push(i);
  });
  if (begins.length > 1 || ends.length > 1) throw new BlockMarkersError(id, "duplicated");
  if (begins.length !== ends.length) throw new BlockMarkersError(id, "unbalanced");
  if (begins.length === 0) return undefined;
  if ((ends[0] as number) < (begins[0] as number)) throw new BlockMarkersError(id, "out of order");
  return { tokens, begin: begins[0] as number, end: ends[0] as number };
}

/** The text between the markers, LF-normalised (what the hash covers). `undefined` when there are no markers. */
export function readBlock(text: string, id: string): string | undefined {
  const loc = findBlock(text, id);
  if (!loc) return undefined;
  return loc.tokens
    .slice(loc.begin + 1, loc.end)
    .join("")
    .replace(/\r\n/g, "\n");
}

/** Hash of a block body; CRLF never matters. Always computed as markdown text. */
export function blockHash(body: string): string {
  return hashBytes("block.md", textToBytes(body));
}

const firstEol = (text: string): string => /\r?\n/.exec(text)?.[0] ?? "\n";

function normaliseBody(body: string): string {
  const t = body.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "");
  return t === "" ? "" : `${t}\n`;
}

/** The exact body the engine hashes and writes for a planned block. */
export const canonicalBody = normaliseBody;

function render(id: string, body: string, eol: string, endEol: string): string {
  const inner = body === "" ? "" : body.replace(/\n/g, eol);
  return `${blockBegin(id)}${eol}${inner}${blockEnd(id)}${endEol}`;
}

/**
 * Inserts the block (appended after a blank line) or replaces the existing one. Every byte outside the markers is
 * kept as is; the block takes the file's own line ending. Throws `BlockMarkersError` for a damaged pair.
 */
export function applyBlock(text: string, id: string, rawBody: string): string {
  const body = normaliseBody(rawBody);
  const loc = findBlock(text, id);
  const eol = firstEol(text);
  if (loc) {
    const endTok = loc.tokens[loc.end] as string;
    const endEol = /\r?\n$/.exec(endTok)?.[0] ?? "";
    return loc.tokens.slice(0, loc.begin).join("") + render(id, body, eol, endEol) + loc.tokens.slice(loc.end + 1).join("");
  }
  let head = text;
  if (head !== "" && !/\n$/.test(head)) head += eol;
  if (head !== "") head += eol;
  return head + render(id, body, eol, eol);
}

/**
 * Removes the block and one blank line before it (the one `applyBlock` added). Returns the text unchanged when there
 * are no markers. Throws `BlockMarkersError` for a damaged pair.
 */
export function removeBlock(text: string, id: string): string {
  const loc = findBlock(text, id);
  if (!loc) return text;
  let from = loc.begin;
  if (from > 0 && stripEol(loc.tokens[from - 1] as string) === "") from--;
  return [...loc.tokens.slice(0, from), ...loc.tokens.slice(loc.end + 1)].join("");
}
