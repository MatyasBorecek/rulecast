import { createHash } from "node:crypto";

const TEXT_EXT = /\.(md|mdc|json|txt|ya?ml)$/i;

/** Text files get `\r\n` normalised before hashing so autocrlf in commit mode does not read as drift (design §5). */
export function isTextPath(path: string): boolean {
  return TEXT_EXT.test(path);
}

export function hashBytes(path: string, bytes: Uint8Array): string {
  let data: Uint8Array = bytes;
  if (isTextPath(path) && !bytes.includes(0)) {
    const buf = Buffer.from(bytes);
    if (buf.includes(0x0d)) data = Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
  }
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/** Generated text is written with LF. */
export function textToBytes(text: string): Uint8Array {
  return Buffer.from(text.replace(/\r\n/g, "\n"), "utf8");
}
