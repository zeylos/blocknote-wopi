import { strFromU8 } from "fflate";
import mammoth from "mammoth";
import type { ConvertOutput, ConvertedImage } from "./docx-protocol";
import { cleanArchive, verifyEntries } from "./docx-bounds";
import { ImportRefused } from "./errors";
import { checkImageTotals, sniffImage } from "./images";
import { IMPORT_LIMITS } from "./limits";

// The names that Word and LibreOffice give to the styles, in the languages of the first users. `mammoth` matches a name exactly.
const HEADING = ["Heading", "heading", "Titre", "Überschrift", "Título", "Titolo", "Kop", "Rubrik", "Nagłówek"];
const TITLE = ["Title", "Titre", "Titel", "Título", "Titolo"];
const SUBTITLE = ["Subtitle", "Sous-titre", "Untertitel", "Subtítulo", "Sottotitolo", "Ondertitel"];
const QUOTE = ["Quote", "Intense Quote", "Block Text", "Citation", "Citation intense", "Zitat", "Intensives Zitat", "Cita", "Cita destacada", "Citazione", "Citazione intensa"];
const CODE = ["Code", "Source Code", "Preformatted Text", "HTML Preformatted", "Plain Text", "Macro Text", "Texte préformaté", "Vorformatierter Text", "Texto preformateado", "Testo preformattato"];
const CODE_RUN = ["Source Text", "Source Code Char", "Code Char", "HTML Code", "Verbatim Char", "VerbatimChar", "Teletype"];

export const STYLE_MAP: string[] = [
  ...HEADING.flatMap((name) => [1, 2, 3, 4, 5, 6].map((level) => `p[style-name='${name} ${level}'] => h${level}:fresh`)),
  ...TITLE.map((name) => `p[style-name='${name}'] => h1:fresh`),
  ...SUBTITLE.map((name) => `p[style-name='${name}'] => h2:fresh`),
  ...QUOTE.map((name) => `p[style-name='${name}'] => blockquote:fresh`),
  ...CODE.map((name) => `p[style-name='${name}'] => pre:separator('\\n')`),
  ...CODE_RUN.map((name) => `r[style-name='${name}'] => code`),
  "u => u",
  "br[type='page'] => hr",
];

const ENTRY_LIMIT = IMPORT_LIMITS.docxDocumentXmlBytes;
const PARTS = new Set(["word/document.xml", "word/comments.xml", "word/footnotes.xml", "word/endnotes.xml", "word/numbering.xml"]);

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/** The count of numbered lists in use that start at another number than 1. `mammoth` gives no start, so the list starts at 1. */
function listStarts(document: string, numbering: string): number {
  const used = new Set([...document.matchAll(/<w:numId\b[^>]*\bw:val="(\d+)"/g)].map((match) => match[1]));
  if (used.size === 0) return 0;
  const abstractStart = new Map<string, number>();
  for (const match of numbering.matchAll(/<w:abstractNum\b[^>]*\bw:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)) {
    const level = /<w:lvl\b[^>]*\bw:ilvl="0"[^>]*>\s*<w:start\b[^>]*\bw:val="(\d+)"/.exec(match[2]!);
    abstractStart.set(match[1]!, level ? Number(level[1]) : 1);
  }
  let changed = 0;
  for (const match of numbering.matchAll(/<w:num\b[^>]*\bw:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)) {
    if (!used.has(match[1])) continue;
    const override = /<w:startOverride\b[^>]*\bw:val="(\d+)"/.exec(match[2]!);
    const abstract = /<w:abstractNumId\b[^>]*\bw:val="(\d+)"/.exec(match[2]!);
    if ((override ? Number(override[1]) : (abstractStart.get(abstract?.[1] ?? "") ?? 1)) !== 1) changed++;
  }
  return changed;
}

/** A cheap scan of the XML parts for what `mammoth` drops without a message. A part above the bound is not scanned. */
function scan(entries: ReadonlyMap<string, Uint8Array>): Record<string, number> {
  const read = (name: string): string => {
    const part = entries.get(name);
    return part && PARTS.has(name) && part.length <= ENTRY_LIMIT ? strFromU8(part) : "";
  };
  const document = read("word/document.xml");
  const numbering = read("word/numbering.xml");
  const notes = [read("word/footnotes.xml"), read("word/endnotes.xml")].reduce(
    (total, xml) => total + (xml.match(/<w:(?:footnote|endnote)\b[^>]*>/g) ?? []).filter((tag) => !/\bw:type="/.test(tag)).length,
    0,
  );
  return {
    "docx-equations": count(document, /<m:oMath[\s>/]/g),
    "docx-comments": count(read("word/comments.xml"), /<w:comment[\s>]/g),
    "docx-text-boxes": Math.max(count(document, /<wps:txbx[\s>]/g), count(document, /<v:textbox[\s>]/g)),
    "docx-notes": notes,
    "docx-list-start": listStarts(document, numbering),
  };
}

/** The key of the loss for a message of `mammoth`, or null when the message has no loss for the user. */
export function lossOfMessage(message: string): string | null {
  if (/^Unrecognised (paragraph|run) style/.test(message) || /^Image of type .* is unlikely to display/.test(message)) return null;
  if (/^An unrecognised element was ignored/.test(message)) return "docx-element";
  if (/image/i.test(message)) return "image-missing";
  return "docx-other";
}

/**
 * Runs `mammoth`. It runs in a worker for a page, and in the same thread for a test. The images go out of the HTML into a list: the HTML
 * keeps a short address for each of them. The caller has checked the bounds of the file.
 */
export async function convertDocx(bytes: Uint8Array): Promise<ConvertOutput> {
  const images: ConvertedImage[] = [];
  let total = 0;
  let refusal: ImportRefused | undefined;
  const convertImage = mammoth.images.imgElement(async (image) => {
    const data = new Uint8Array(await image.readAsArrayBuffer());
    if (!sniffImage(data)) return { src: "docx-lost:type" };
    if (data.length > IMPORT_LIMITS.imageBytes) return { src: "docx-lost:size" };
    try {
      checkImageTotals(images.length + 1, total + data.length);
    } catch (error) {
      refusal = error as ImportRefused;
      throw error;
    }
    total += data.length;
    images.push({ bytes: data, type: sniffImage(data)! });
    return { src: `docx-image:${images.length - 1}` };
  });
  const counts: Record<string, number> = {};
  const add = (key: string, by = 1) => {
    if (by > 0) counts[key] = (counts[key] ?? 0) + by;
  };
  const entries = verifyEntries(bytes);
  let result;
  try {
    for (const [key, by] of Object.entries(scan(entries))) add(key, by);
    const clean = cleanArchive(entries);
    const copy = clean.buffer.slice(clean.byteOffset, clean.byteOffset + clean.byteLength) as ArrayBuffer;
    // The browser entry of `mammoth` reads `arrayBuffer`, its Node entry reads `buffer`. A worker has no `Buffer`.
    const input = typeof Buffer === "undefined" ? { arrayBuffer: copy } : { buffer: Buffer.from(copy) };
    result = await mammoth.convertToHtml(input, { styleMap: STYLE_MAP, convertImage, includeEmbeddedStyleMap: false });
  } catch {
    throw refusal ?? new ImportRefused("failed");
  }
  if (result.value.length > IMPORT_LIMITS.htmlChars) throw new ImportRefused("too-large", `${IMPORT_LIMITS.htmlChars / (1024 * 1024)} MiB of converted text`);
  for (const message of result.messages) {
    const key = lossOfMessage(message.message);
    if (key) add(key);
  }
  return { html: result.value, images, counts };
}
