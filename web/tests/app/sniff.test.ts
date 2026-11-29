import { describe, expect, it } from "vitest";
import { displayName, downloadName, headOf, sniffMediaType } from "../../src/app/sniff";

const text = (value: string): number[] => [...value].map((char) => char.charCodeAt(0));
const ftyp = (brand: string): Uint8Array => new Uint8Array([0, 0, 0, 24, ...text("ftyp"), ...text(brand), 0, 0, 0, 0]);

describe("the media type of the first bytes", () => {
  it.each(["isom", "iso2", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "f4v "])("takes the brand %s as video/mp4", (brand) => {
    expect(sniffMediaType(ftyp(brand))).toBe("video/mp4");
  });

  it.each(["M4A ", "M4B "])("takes the brand %s as audio/mp4", (brand) => {
    expect(sniffMediaType(ftyp(brand))).toBe("audio/mp4");
  });

  it.each(["heic", "heix", "mif1", "avif", "avis", "qt  ", "3gp4", "crx "])("takes the brand %s as no media", (brand) => {
    expect(sniffMediaType(ftyp(brand))).toBeNull();
  });

  it("knows WebM by its doctype, and not Matroska", () => {
    expect(sniffMediaType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x84, ...text("webm")]))).toBe("video/webm");
    expect(sniffMediaType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x88, 0x42, 0x82, 0x88, ...text("matroska")]))).toBeNull();
  });

  it("knows Ogg, WAV, FLAC, and MP3", () => {
    expect(sniffMediaType(new Uint8Array(text("OggS\0\x02")))).toBe("audio/ogg");
    expect(sniffMediaType(new Uint8Array([...text("RIFF"), 0, 0, 0, 0, ...text("WAVEfmt ")]))).toBe("audio/wav");
    expect(sniffMediaType(new Uint8Array(text("fLaC\0\0\0\x22")))).toBe("audio/flac");
    expect(sniffMediaType(new Uint8Array(text("ID3\x04\0\0")))).toBe("audio/mpeg");
    expect(sniffMediaType(new Uint8Array([0xff, 0xfb, 0x90, 0x00]))).toBe("audio/mpeg");
  });

  it("refuses an MPEG header with a reserved version, another layer, or a bad index", () => {
    expect(sniffMediaType(new Uint8Array([0xff, 0xeb, 0x90, 0x00]))).toBeNull();
    expect(sniffMediaType(new Uint8Array([0xff, 0xfd, 0x90, 0x00]))).toBeNull();
    expect(sniffMediaType(new Uint8Array([0xff, 0xfb, 0x00, 0x00]))).toBeNull();
    expect(sniffMediaType(new Uint8Array([0xff, 0xfb, 0xf0, 0x00]))).toBeNull();
    expect(sniffMediaType(new Uint8Array([0xff, 0xfb, 0x9c, 0x00]))).toBeNull();
  });

  it("takes an image, a PDF, a WAV-like RIFF, and no bytes as no media", () => {
    expect(sniffMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(sniffMediaType(new Uint8Array(text("%PDF-1.7")))).toBeNull();
    expect(sniffMediaType(new Uint8Array([...text("RIFF"), 0, 0, 0, 0, ...text("WEBPVP8 ")]))).toBeNull();
    expect(sniffMediaType(new Uint8Array())).toBeNull();
  });

  it("reads the first 64 KiB of a blob only", async () => {
    expect((await headOf(new Blob([new Uint8Array(100_000)]))).length).toBe(65_536);
  });
});

describe("the names", () => {
  it("removes the bidi control characters for the screen", () => {
    expect(displayName("a\u202egpj.exe")).toBe("agpj.exe");
    expect(displayName("a\u2066b\u2069")).toBe("ab");
  });

  it("makes a safe download name", () => {
    expect(downloadName("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(downloadName("a\\b/c.txt")).toBe("a_b_c.txt");
    expect(downloadName("a\u0000b\u007f.txt")).toBe("ab.txt");
    expect(downloadName("photo\u202egpj.exe")).toBe("photogpj.exe");
    expect(downloadName("")).toBe("file");
    expect(downloadName("..")).toBe("file");
    expect(downloadName("\u202e")).toBe("file");
  });

  it("cuts a long name at 255 bytes without breaking a character", () => {
    const name = downloadName("é".repeat(200));
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
    expect(name).toBe("é".repeat(127));
  });
});
