import type { ProfileMeta } from "../types";

export interface Envelope {
  text: string;
  meta: Record<string, string>;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** Returns null when the bytes are not valid UTF-8. */
export function openEnvelope(bytes: Uint8Array): Envelope | null {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  const bom = text.startsWith("\uFEFF");
  if (bom) text = text.slice(1);
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  return {
    text: text.replace(/\r\n?/g, "\n"),
    meta: { eol: cr > lf && cr > crlf ? "cr" : crlf > lf ? "crlf" : "lf", finalNewline: text === "" || /[\r\n]$/.test(text) ? "1" : "0", bom: bom ? "1" : "0" },
  };
}

export function closeEnvelope(markdown: string, meta: ProfileMeta): Uint8Array {
  let text = markdown;
  if (meta["finalNewline"] === "0") text = text.replace(/\n$/, "");
  if (meta["eol"] === "crlf") text = text.replace(/\n/g, "\r\n");
  else if (meta["eol"] === "cr") text = text.replace(/\n/g, "\r");
  if (meta["bom"] === "1") text = `\uFEFF${text}`;
  return encoder.encode(text);
}
