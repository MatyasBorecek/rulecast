// Owner: contract. Terminal-safe text (design §17.10 rule 18): every human-mode string read from disk goes through this.

/**
 * C0 controls except tab and newline, DEL, C1 controls, bidi embeddings/overrides/isolates and marks, zero-width
 * characters, the BOM, and line/paragraph separators. Built from code points so the source stays plain ASCII.
 */
const RANGES: Array<[number, number]> = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2028, 0x2029],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;
const UNSAFE = new RegExp(`[${RANGES.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join("")}]`, "g");

/** Strips characters that could move the cursor, recolour or reorder terminal output. Keeps `\t` and `\n`. */
export function sanitizeText(text: string): string {
  return text.replace(UNSAFE, "");
}

/** Single-line variant for table cells: newlines and tabs become spaces as well. */
export function sanitizeLine(text: string): string {
  return sanitizeText(text).replace(/[\t\n]/g, " ");
}
