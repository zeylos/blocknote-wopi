import { Inflate, unzipSync, zipSync } from "fflate";
import { ImportRefused } from "./errors";
import { IMPORT_LIMITS, MIB } from "./limits";

const MIB_TEXT = (bytes: number) => `${bytes / MIB} MiB`;

const unsafeName = (name: string): boolean => name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name) || name.split(/[\\/]/).includes("..");

/**
 * Checks the file before `mammoth` sees it. It reads the directory of the ZIP only: the filter of `unzipSync` says no to each entry, so
 * nothing is unpacked. A file that fails gives `ImportRefused` with the reason and the limit.
 */
export function checkDocx(bytes: Uint8Array): void {
  if (bytes.length > IMPORT_LIMITS.docxBytes) throw new ImportRefused("too-large", `${MIB_TEXT(IMPORT_LIMITS.docxBytes)} for the file`);
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new ImportRefused("not-a-docx");
  const entries: { name: string; size: number }[] = [];
  try {
    unzipSync(bytes, {
      filter(file) {
        entries.push({ name: file.name, size: file.originalSize });
        return false;
      },
    });
  } catch {
    throw new ImportRefused("not-a-docx");
  }
  if (entries.length > IMPORT_LIMITS.docxEntries) throw new ImportRefused("too-complex", `${IMPORT_LIMITS.docxEntries} entries in the ZIP`);
  if (entries.some((entry) => unsafeName(entry.name))) throw new ImportRefused("unsafe", "no entry name with `..` or an absolute path");
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total > IMPORT_LIMITS.docxUnpackedBytes) throw new ImportRefused("too-large", `${MIB_TEXT(IMPORT_LIMITS.docxUnpackedBytes)} unpacked in all`);
  const document = entries.find((entry) => entry.name === "word/document.xml");
  if (!document) throw new ImportRefused("not-a-docx");
  if (document.size > IMPORT_LIMITS.docxDocumentXmlBytes) throw new ImportRefused("too-large", `${MIB_TEXT(IMPORT_LIMITS.docxDocumentXmlBytes)} unpacked for word/document.xml`);
}

const SLICE = 4096;

const NAME_DECODER = new TextDecoder("utf-8");

/**
 * `mammoth` unpacks with the sizes that the directory declares and checks them only after the unpack, so a directory that lies could
 * make it fill the memory. This check inflates each counted entry in small steps and refuses at the first byte above the declared size.
 * It gives the verified entries and nothing else: the caller must give `mammoth` an archive that it builds from them, because JSZip
 * reads the directory in another way (it ignores the count, takes the last of two equal names, and can switch to ZIP64). It runs in
 * the worker, inside the time limit.
 */
export function verifyEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndRecord(bytes, view);
  if (end < 0) throw new ImportRefused("not-a-docx");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) fail();
  if (count > IMPORT_LIMITS.docxEntries) throw new ImportRefused("too-complex", `${IMPORT_LIMITS.docxEntries} entries in the ZIP`);
  const entries = new Map<string, Uint8Array>();
  let total = 0;
  for (let index = 0; index < count; index++) {
    const entry = readDirectoryEntry(bytes, view, at);
    at = entry.next;
    if (unsafeName(entry.name)) throw new ImportRefused("unsafe", "no entry name with `..` or an absolute path");
    if (entries.has(entry.name)) throw new ImportRefused("unsafe", "no two entries with the same name");
    total += entry.declared;
    if (total > IMPORT_LIMITS.docxUnpackedBytes) throw new ImportRefused("too-large", `${MIB_TEXT(IMPORT_LIMITS.docxUnpackedBytes)} unpacked in all`);
    if (entry.name === "word/document.xml" && entry.declared > IMPORT_LIMITS.docxDocumentXmlBytes) {
      throw new ImportRefused("too-large", `${MIB_TEXT(IMPORT_LIMITS.docxDocumentXmlBytes)} unpacked for word/document.xml`);
    }
    const start = dataStart(bytes, view, entry);
    entries.set(entry.name, unpackEntry(bytes, entry, start));
  }
  return entries;
}

interface DirectoryEntry {
  name: string;
  method: number;
  packed: number;
  declared: number;
  local: number;
  next: number;
}

function fail(): never {
  throw new ImportRefused("unsafe", "the sizes in the ZIP directory must match the data");
}

function findEndRecord(bytes: Uint8Array, view: DataView): number {
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at--) {
    if (view.getUint32(at, true) === 0x06054b50) return at;
  }
  return -1;
}

function readDirectoryEntry(bytes: Uint8Array, view: DataView, at: number): DirectoryEntry {
  if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) fail();
  const nameLength = view.getUint16(at + 28, true);
  if (at + 46 + nameLength > bytes.length) fail();
  return {
    name: NAME_DECODER.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
    method: view.getUint16(at + 10, true),
    packed: view.getUint32(at + 20, true),
    declared: view.getUint32(at + 24, true),
    local: view.getUint32(at + 42, true),
    next: at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true),
  };
}

function dataStart(bytes: Uint8Array, view: DataView, entry: DirectoryEntry): number {
  const { packed, declared, local } = entry;
  if (packed === 0xffffffff || declared === 0xffffffff || local === 0xffffffff || local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) fail();
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  if (start + packed > bytes.length) fail();
  return start;
}

function inflateEntry(bytes: Uint8Array, start: number, packed: number, declared: number): Uint8Array {
  const data = new Uint8Array(declared);
  let produced = 0;
  const inflate = new Inflate((chunk) => {
    if (produced + chunk.length > declared) fail();
    data.set(chunk, produced);
    produced += chunk.length;
  });
  try {
    for (let from = 0; from < packed; from += SLICE) inflate.push(bytes.subarray(start + from, start + Math.min(from + SLICE, packed)), from + SLICE >= packed);
    if (packed === 0) inflate.push(new Uint8Array(0), true);
  } catch (error) {
    if (error instanceof ImportRefused) throw error;
    fail();
  }
  if (produced !== declared) fail();
  return data;
}

function unpackEntry(bytes: Uint8Array, entry: DirectoryEntry, start: number): Uint8Array {
  const { method, packed, declared } = entry;
  if (method === 8) return inflateEntry(bytes, start, packed, declared);
  if (method !== 0 || packed !== declared) return fail();
  const data = new Uint8Array(declared);
  data.set(bytes.subarray(start, start + packed));
  return data;
}

/** A new ZIP of the verified entries, stored with no compression. It has no record that the checks did not see. */
export function cleanArchive(entries: ReadonlyMap<string, Uint8Array>): Uint8Array {
  return zipSync(Object.fromEntries(entries), { level: 0 });
}
