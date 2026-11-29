// @vitest-environment jsdom
import type { BlockNoteEditor } from "@blocknote/core";
import { unzipSync } from "fflate";
import { TextSelection } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { installDomPolyfills } from "../../../tests/markdown/support/dom";
import { docsProfile } from "../../profiles/docs";
import { pngBytes } from "../../../e2e/docsHelpers";
import { CollabEditor } from "../CollabEditor";
import { ImageUploadError, type AssetClient } from "../assets";
import { translator } from "../i18n";
import { seedDocument } from "../model";
import { DOCX_TYPE, documentTitle, downloadName, exportFile, importFile, lossText, type FileTarget } from "./transfer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

const t = translator("en");

describe("the names", () => {
  it("takes the title from the file name", () => {
    expect(documentTitle("Plan 2026.docs")).toBe("Plan 2026");
    expect(documentTitle("notes")).toBe("notes");
    expect(documentTitle(".docs")).toBe("document");
    expect(documentTitle("a.b.docs")).toBe("a.b");
  });

  it("makes a name that each file system takes", () => {
    expect(downloadName("Plan 2026.docs", "docx")).toBe("Plan 2026.docx");
    expect(downloadName('a/b\\c:d*e?f"g<h>i|j.docs', "md")).toBe("a_b_c_d_e_f_g_h_i_j.md");
    expect(downloadName("..hidden .docs", "md")).toBe("hidden.md");
    expect(downloadName("x\u0000y\u0007.docs", "md")).toBe("x_y_.md");
    expect(downloadName("....docs", "md")).toBe("document.md");
    expect(downloadName(`${"é".repeat(300)}.docs`, "md").length).toBeLessThanOrEqual(124);
  });
});

describe("the loss texts", () => {
  it("names the loss, and the count above one", () => {
    expect(lossText(t, "exportDocxLoss", { key: "image-webp", count: 1 })).toBe(t("exportDocxLoss.image-webp"));
    expect(lossText(t, "importLoss", { key: "html", count: 3 })).toBe(`${t("importLoss.html")} Count: 3.`);
  });

  it("gives a generic text for an unknown key", () => {
    expect(lossText(t, "exportMdLoss", { key: "nothing-like-this", count: 1 })).toBe(t("lossUnknown"));
  });
});

beforeAll(async () => {
  await docsProfile.load?.();
});

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
};

async function mount(blocks: unknown[], extra: Partial<FileTarget> = {}): Promise<FileTarget> {
  const doc = new Y.Doc();
  const bytes = new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks }));
  seedDocument(docsProfile, doc, docsProfile.parse(bytes));
  let editor: BlockNoteEditor | null = null;
  act(() =>
    root.render(
      <CollabEditor profile={docsProfile} doc={doc} awareness={new Awareness(doc)} user={{ id: "u", name: "U" }} locale="en" editable onEditor={(next) => (editor ??= next)} />,
    ),
  );
  await settle();
  return { profile: docsProfile, editor: editor!, editable: true, assets: undefined, locale: "en", fileName: "Plan.docs", ...extra };
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const texts = (editor: BlockNoteEditor): string[] =>
  (editor.document as unknown as { content?: { text?: string }[] }[]).map((block) => (Array.isArray(block.content) ? block.content.map((part) => part.text ?? "").join("") : ""));
const imageMarkdown = (png: Uint8Array) => `![shot](data:image/png;base64,${Buffer.from(png).toString("base64")})\n`;
const fakeAssets = (upload: AssetClient["upload"]) => ({ upload, maxBytes: 10 * 1024 * 1024, maxPixels: 50_000_000 }) as unknown as AssetClient;
const file = (text: string | Uint8Array, name: string) => new File([text as BlobPart], name);

describe("the download", () => {
  function capture() {
    const saved: { name: string; blob: Blob }[] = [];
    const blobs = new Map<string, Blob>();
    let count = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const address = `blob:test/${count++}`;
      blobs.set(address, blob as Blob);
      return address;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, blob: blobs.get(this.href)! });
    });
    return saved;
  }

  it("gives a Word file with the title of the document, and a formula as Word math", async () => {
    const saved = capture();
    const target = await mount([paragraph("Hello"), { type: "mathBlock", content: [{ type: "text", text: "\\frac{a}{b}" }] }]);
    const notice = await exportFile("docx", target, t);
    expect(notice).toBeNull();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe("Plan.docx");
    expect(saved[0]!.blob.type).toBe(DOCX_TYPE);
    const files = unzipSync(new Uint8Array(await saved[0]!.blob.arrayBuffer()));
    const body = new TextDecoder().decode(files["word/document.xml"]);
    expect(body).toContain("Hello");
    expect(body).toContain("<m:f>");
    expect(new TextDecoder().decode(files["docProps/core.xml"])).toContain("Plan");
  });

  it("gives a Markdown file, and says what the file holds in another form", async () => {
    const saved = capture();
    const target = await mount([{ type: "heading", props: { level: 2, textColor: "red" }, content: [{ type: "text", text: "Title" }] }, paragraph("body")]);
    const notice = await exportFile("markdown", target, t);
    expect(saved[0]!.name).toBe("Plan.md");
    expect(await saved[0]!.blob.text()).toBe("## Title\n\nbody\n");
    expect(notice?.details).toEqual([t("exportMdLoss.colour")]);
  });

  it("writes a diagram that the page cannot draw as its source, and tells the user", async () => {
    const saved = capture();
    const target = await mount([{ type: "diagram", content: [{ type: "text", text: "graph TD; A-->B" }] }]);
    const notice = await exportFile("docx", target, t);
    const files = unzipSync(new Uint8Array(await saved[0]!.blob.arrayBuffer()));
    expect(new TextDecoder().decode(files["word/document.xml"])).toContain("A--&gt;B");
    expect(notice?.details).toEqual([t("exportDocxLoss.diagram-source")]);
  });
});

describe("the import", () => {
  it("puts a Markdown file in at the end when the user never put the caret in the editor", async () => {
    const target = await mount([paragraph("first"), paragraph("second")]);
    const notice = await importFile("markdown", file("# Imported\n\ntext **bold**\n", "in.md"), target, t);
    expect(notice).toEqual({ message: t("importDone", { name: "in.md" }), details: [] });
    expect(texts(target.editor)).toEqual(["first", "second", "Imported", "text bold"]);
  });

  it("names what the import changed", async () => {
    const target = await mount([paragraph("first")]);
    const notice = await importFile("markdown", file("a <span>b</span>\n", "in.md"), target, t);
    expect(notice.message).toBe(t("importLosses", { name: "in.md" }));
    expect(notice.details).toEqual([`${t("importLoss.html")} Count: 2.`]);
  });

  it("puts a Word file in, also one that our export made", async () => {
    const saved: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => (saved.push(blob as Blob), "blob:test/1"));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const source = await mount([{ type: "heading", props: { level: 1 }, content: [{ type: "text", text: "Round trip" }] }, paragraph("words")]);
    await exportFile("docx", source, t);
    const bytes = new Uint8Array(await saved[0]!.arrayBuffer());
    act(() => root.unmount());
    root = createRoot(host);
    const target = await mount([paragraph("old")]);
    const notice = await importFile("docx", file(bytes, "in.docx"), target, t);
    expect(notice.message).toBe(t("importDone", { name: "in.docx" }));
    expect(texts(target.editor).filter(Boolean)).toEqual(["old", "Round trip", "words"]);
  });

  it("refuses a file that is not a Word file, names the reason, and changes nothing", async () => {
    const target = await mount([paragraph("old")]);
    const before = JSON.stringify(target.editor.document);
    const notice = await importFile("docx", file("not a zip", "bad.docx"), target, t);
    expect(notice.message).toBe(t("importRefused", { name: "bad.docx" }));
    expect(notice.details[0]).toBe(t("importReason.not-a-docx"));
    expect(notice.reason).toBe("not-a-docx");
    expect(JSON.stringify(target.editor.document)).toBe(before);
  });

  it("refuses a file above a limit and names the limit", async () => {
    const target = await mount([paragraph("old")]);
    const big = new File([], "big.docx");
    Object.defineProperty(big, "size", { value: 21 * 1024 * 1024 });
    const notice = await importFile("docx", big, target, t);
    expect(notice.reason).toBe("too-large");
    expect(notice.details).toEqual([t("importReason.too-large"), `${t("importLimit")} 20 MiB for a Word file`]);
  });

  it("shows the limit of the images as a localized text, and no English limit text in French", async () => {
    const { ImportRefused } = await import("../../import/errors");
    const md = await import("../../import/markdown");
    const fr = translator("fr");
    const target = await mount([paragraph("old")], { locale: "fr" });
    vi.spyOn(md, "importMarkdown").mockRejectedValueOnce(new ImportRefused("too-complex", "200 images"));
    expect((await importFile("markdown", file("a", "a.md"), target, fr)).details).toEqual([fr("importReason.too-complex"), fr("importLimit.images")]);
    vi.spyOn(md, "importMarkdown").mockRejectedValueOnce(new ImportRefused("too-large", "100 MiB of images in all"));
    expect((await importFile("markdown", file("a", "a.md"), target, t)).details).toEqual([t("importReason.too-large"), t("importLimit.images-size")]);
    vi.spyOn(md, "importMarkdown").mockRejectedValueOnce(new ImportRefused("too-large", "20 MiB of text"));
    expect((await importFile("markdown", file("a", "a.md"), target, fr)).details).toEqual([fr("importReason.too-large")]);
  });

  it("refuses a Markdown file that is not UTF-8 text", async () => {
    const target = await mount([paragraph("old")]);
    const notice = await importFile("markdown", file(new Uint8Array([0xff, 0xfe, 0x41]), "bad.md"), target, t);
    expect(notice.message).toBe(t("importNotText", { name: "bad.md" }));
    expect(texts(target.editor)).toEqual(["old"]);
  });

  it("refuses content that breaks a limit of the profile, names the limit, and changes nothing", async () => {
    const small = { ...docsProfile, limits: { ...docsProfile.limits, maxBlocks: 6 } };
    const target = await mount([paragraph("old")], { profile: small as never });
    const before = JSON.stringify(target.editor.document);
    const notice = await importFile("markdown", file("a\n\nb\n\nc\n\nd\n\ne\n\nf\n\ng\n", "many.md"), target, t);
    expect(notice.message).toBe(t("importRefused", { name: "many.md" }));
    expect(notice.details).toEqual([t("importLimit.blocks", { value: "6" })]);
    expect(JSON.stringify(target.editor.document)).toBe(before);
  });

  it("shows a generic text for a limit key that it does not know", async () => {
    const { PasteLimitError } = await import("../pasteLimits");
    const placer = await import("../pasteHandler");
    const target = await mount([paragraph("old")]);
    vi.spyOn(placer, "createPlacer").mockReturnValue({
      canonicalBlocks: () => {
        throw new PasteLimitError("x", "something new");
      },
    } as never);
    const notice = await importFile("markdown", file("a\n", "a.md"), target, t);
    expect(notice.details).toEqual([t("importReason.document")]);
  });

  it("changes nothing for a reader", async () => {
    const target = await mount([paragraph("old")], { editable: false });
    const notice = await importFile("markdown", file("new\n", "in.md"), target, t);
    expect(notice.message).toBe(t("importNotEditable", { name: "in.md" }));
    expect(texts(target.editor)).toEqual(["old"]);
  });


  it("uploads each image and writes the asset address", async () => {
    const id = "ab".repeat(16);
    const upload = vi.fn(async () => ({ id }) as never);
    const target = await mount([paragraph("old")], { assets: fakeAssets(upload) });
    const notice = await importFile("markdown", file(imageMarkdown(pngBytes()), "pic.md"), target, t);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(notice.message).toBe(t("importDone", { name: "pic.md" }));
    const image = target.editor.document.find((block) => block.type === "image") as { props: { url: string; caption: string } };
    expect(image.props.url).toBe(`asset:${id}`);
    expect(image.props.caption).toBe("shot");
  });

  it("keeps the caption of an image that the server refuses, and says so", async () => {
    const upload = vi.fn(async () => {
      throw new ImageUploadError("image-too-large");
    });
    const target = await mount([paragraph("old")], { assets: fakeAssets(upload as never) });
    const notice = await importFile("markdown", file(imageMarkdown(pngBytes()), "pic.md"), target, t);
    expect(notice.details).toEqual([t("importLoss.upload-refused")]);
    expect(target.editor.document.some((block) => block.type === "image")).toBe(false);
    expect(texts(target.editor)).toContain("shot");
  });

  it("changes nothing when the server says that the writer lost the right", async () => {
    const upload = vi.fn(async () => {
      throw new ImageUploadError("read-only");
    });
    const target = await mount([paragraph("old")], { assets: fakeAssets(upload as never) });
    const notice = await importFile("markdown", file(`first\n\n${imageMarkdown(pngBytes())}`, "pic.md"), target, t);
    expect(notice.message).toBe(t("importNotEditable", { name: "pic.md" }));
    expect(texts(target.editor)).toEqual(["old"]);
  });

  it("refuses the limits before it uploads any image, and uploads nothing for a refused import", async () => {
    const upload = vi.fn(async () => ({ id: "ab".repeat(16) }) as never);
    const small = { ...docsProfile, limits: { ...docsProfile.limits, maxBlocks: 4 } };
    const target = await mount([paragraph("old")], { profile: small as never, assets: fakeAssets(upload) });
    const notice = await importFile("markdown", file(`${imageMarkdown(pngBytes())}\na\n\nb\n\nc\n\nd\n\ne\n`, "many.md"), target, t);
    expect(notice.reason).toBe("blocks");
    expect(upload).not.toHaveBeenCalled();
    expect(texts(target.editor)).toEqual(["old"]);
  });

  it("imports the images that went up when the asset store gets full, and reports the others, in both languages", async () => {
    let calls = 0;
    const upload = vi.fn(async () => {
      if (++calls >= 2) throw new ImageUploadError("file-too-large", "x", undefined, 413);
      return { id: "cd".repeat(16) } as never;
    });
    const second = pngBytes().slice();
    second[second.length - 13] = (second[second.length - 13] ?? 0) ^ 1;
    const third = pngBytes().slice();
    third[third.length - 13] = (third[third.length - 13] ?? 0) ^ 2;
    const text = `${imageMarkdown(pngBytes())}\n${imageMarkdown(second)}\n${imageMarkdown(third)}`;
    for (const locale of ["en", "fr"] as const) {
      calls = 0;
      upload.mockClear();
      const target = await mount([paragraph("old")], { assets: fakeAssets(upload as never), locale });
      const notice = await importFile("markdown", file(text, "three.md"), target, translator(locale));
      const tr = translator(locale);
      expect(upload).toHaveBeenCalledTimes(2);
      expect(notice.reason).toBeUndefined();
      expect(notice.message).toBe(tr("importLosses", { name: "three.md" }));
      expect(notice.details).toEqual([lossText(tr, "importLoss", { key: "store-full", count: 2 })]);
      expect((target.editor.document as unknown as { type: string }[]).filter((block) => block.type === "image")).toHaveLength(1);
      act(() => root.unmount());
      root = createRoot(host);
    }
  });
});

describe("the import at a caret in a source block or a table", () => {
  function caretIn(editor: BlockNoteEditor, text: string, offset: number): void {
    editor.domElement!.dispatchEvent(new FocusEvent("focusin"));
    editor.transact((tr) => {
      let at = -1;
      tr.doc.descendants((node, pos) => {
        if (at < 0 && node.isTextblock && node.textContent === text) at = pos + 1 + offset;
        return at < 0;
      });
      tr.setSelection(TextSelection.create(tr.doc, at));
    });
  }
  const shape = (editor: BlockNoteEditor) =>
    (editor.document as unknown as { type: string; content?: unknown }[]).map((block) => `${block.type}:${Array.isArray(block.content) ? block.content.map((part) => (part as { text?: string }).text ?? "").join("") : ""}`);

  it.each([
    ["a code block", { type: "codeBlock", props: { language: "js" }, content: [{ type: "text", text: "abcdef" }] }, "abcdef", "codeBlock:abcdef"],
    ["a diagram", { type: "diagram", content: [{ type: "text", text: "graph TD; A-->B" }] }, "graph TD; A-->B", "diagram:graph TD; A-->B"],
    ["a math block", { type: "mathBlock", content: [{ type: "text", text: "a+b+c" }] }, "a+b+c", "mathBlock:a+b+c"],
  ])("puts the blocks after %s, and keeps it whole", async (_name, block, text, whole) => {
    const target = await mount([paragraph("p"), block]);
    caretIn(target.editor, text, 3);
    const notice = await importFile("markdown", file("# Head\n", "in.md"), target, t);
    expect(notice.reason).toBeUndefined();
    expect(shape(target.editor)).toEqual(["paragraph:p", whole, "heading:Head"]);
  });

  it("counts the import against the limit of diagrams when the caret is in a diagram", async () => {
    const small = { ...docsProfile, limits: { ...docsProfile.limits, maxDiagrams: 2 } };
    const diagram = (source: string) => ({ type: "diagram", content: [{ type: "text", text: source }] });
    const target = await mount([paragraph("p"), diagram("graph TD; A-->B"), diagram("graph TD; C-->D")], { profile: small as never });
    caretIn(target.editor, "graph TD; A-->B", 9);
    const notice = await importFile("markdown", file("# Head\n", "in.md"), target, t);
    expect(notice.reason).toBeUndefined();
    expect(shape(target.editor).filter((line) => line.startsWith("diagram:"))).toEqual(["diagram:graph TD; A-->B", "diagram:graph TD; C-->D"]);
  });

  it("puts the blocks after a table when the caret is in a cell", async () => {
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: [[{ type: "text", text: "c1" }], [{ type: "text", text: "c2" }]] }] } };
    const target = await mount([paragraph("p"), table]);
    caretIn(target.editor, "c1", 1);
    await importFile("markdown", file("# Head\n", "in.md"), target, t);
    expect(shape(target.editor).map((line) => line.split(":")[0])).toEqual(["paragraph", "table", "heading"]);
  });

  it("never refuses after the upload an import that the probe accepted (no caret)", async () => {
    for (let max = 1; max <= 6; max++) {
      const upload = vi.fn(async () => ({ id: "ab".repeat(16) }) as never);
      const small = { ...docsProfile, limits: { ...docsProfile.limits, maxBlocks: max } };
      const target = await mount([paragraph("old")], { profile: small as never, assets: fakeAssets(upload) });
      const notice = await importFile("markdown", file(`${imageMarkdown(pngBytes())}\nafter\n`, "pic.md"), target, t);
      if (upload.mock.calls.length > 0) expect(notice.reason, `maxBlocks ${max}`).toBeUndefined();
      act(() => root.unmount());
      root = createRoot(host);
    }
  });

  it("never refuses after the upload an import that the probe accepted (caret in a code block)", async () => {
    const code = { type: "codeBlock", props: { language: "js" }, content: [{ type: "text", text: "abcdef" }] };
    for (let max = 2; max <= 7; max++) {
      const upload = vi.fn(async () => ({ id: "ab".repeat(16) }) as never);
      const small = { ...docsProfile, limits: { ...docsProfile.limits, maxBlocks: max } };
      const target = await mount([paragraph("p"), code], { profile: small as never, assets: fakeAssets(upload) });
      caretIn(target.editor, "abcdef", 3);
      const notice = await importFile("markdown", file(`${imageMarkdown(pngBytes())}\nafter\n`, "pic.md"), target, t);
      if (upload.mock.calls.length > 0) expect(notice.reason, `maxBlocks ${max}`).toBeUndefined();
      act(() => root.unmount());
      root = createRoot(host);
    }
  });

  it("keeps the selected cells of a table and puts the blocks after the table", async () => {
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: [[{ type: "text", text: "c1" }], [{ type: "text", text: "c2" }]] }] } };
    const target = await mount([paragraph("p"), table, paragraph("q")]);
    target.editor.domElement!.dispatchEvent(new FocusEvent("focusin"));
    target.editor.transact((tr) => {
      const cells: number[] = [];
      tr.doc.descendants((node, pos) => {
        if (node.type.spec.tableRole === "cell" || node.type.spec.tableRole === "header_cell") cells.push(pos);
        return true;
      });
      tr.setSelection(CellSelection.create(tr.doc, cells[0]!, cells[1]!));
    });
    await importFile("markdown", file("# Head\n", "in.md"), target, t);
    const cellText: string[] = [];
    target.editor.transact((tr) => tr.doc.descendants((node) => {
      if (node.type.spec.tableRole === "cell") cellText.push(node.textContent);
      return true;
    }));
    expect(cellText).toEqual(["c1", "c2"]);
    expect(shape(target.editor).map((line) => line.split(":")[0])).toEqual(["paragraph", "table", "heading", "paragraph"]);
  });
});
