// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { IMAGE_PLACEHOLDER, profileDictionary, profileEditorOptions, profileViewProps } from "../../src/app/editorOptions";
import { allowsBlock, toolbarKeyAllowed } from "../../src/app/features";
import { seedDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { installDomPolyfills } from "../markdown/support/dom";
import { tick } from "../markdown/support/editor";
import { bytesOf, documentText, profile } from "../docs/support/profile";

installDomPolyfills();

const mounted: HTMLElement[] = [];
afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
});

async function open(blocks: unknown[]) {
  const doc = new Y.Doc();
  seedDocument(profile, doc, profile.parse(bytesOf(documentText(blocks))));
  const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  mounted.push(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(10);
  return { doc, editor, el };
}

describe("the features of the docs profile in the menus", () => {
  it("allows toggle headings in the docs profile and not in Markdown", () => {
    expect(allowsBlock(profile.features, "heading", { level: 2, isToggleable: true })).toBe(true);
    expect(allowsBlock(markdownProfile.features, "heading", { level: 2, isToggleable: true })).toBe(false);
  });

  it("allows the four additions and the toggle list in the docs profile only", () => {
    for (const type of ["callout", "pageBreak", "mathBlock", "diagram", "toggleListItem"]) {
      expect(allowsBlock(profile.features, type), type).toBe(true);
      expect(allowsBlock(markdownProfile.features, type), type).toBe(false);
    }
  });

  it("offers the merge button for the cells of a docs table and for no other profile", () => {
    expect(toolbarKeyAllowed("tableCellMergeButton", profile.features)).toBe(true);
    expect(toolbarKeyAllowed("tableCellMergeButton", markdownProfile.features)).toBe(false);
    expect(toolbarKeyAllowed("tableCellMergeButton", txtProfile.features)).toBe(false);
  });

  it("offers the colours, the alignment, and underline in the toolbar of docs", () => {
    for (const key of ["colorStyleButton", "textAlignLeftButton", "textAlignCenterButton", "textAlignRightButton", "underlineStyleButton", "strikeStyleButton"]) expect(toolbarKeyAllowed(key, profile.features), key).toBe(true);
  });

  it("turns the default file panel off, because the page has its own panel with the upload tab only", () => {
    expect(profileViewProps(profile.features)["filePanel"]).toBe(false);
    expect(profileViewProps(markdownProfile.features)["filePanel"]).toBe(false);
  });

  it("offers the file buttons of the toolbar, and the download button that the page swaps for its own", () => {
    for (const key of ["fileCaptionButton", "replaceFileButton", "fileRenameButton", "fileDeleteButton", "filePreviewButton", "fileDownloadButton"]) expect(toolbarKeyAllowed(key, profile.features), key).toBe(true);
    expect(toolbarKeyAllowed("fileDownloadButton", markdownProfile.features)).toBe(false);
    for (const key of ["fileCaptionButton", "replaceFileButton", "fileDeleteButton"]) expect(toolbarKeyAllowed(key, markdownProfile.features), key).toBe(false);
  });

  it("changes the slash menu of no other profile: the extras exist for docs only", () => {
    expect(markdownProfile.extras).toBeUndefined();
    expect(txtProfile.extras).toBeUndefined();
    expect(profile.extras).toBeDefined();
  });
});

describe("the editor options", () => {
  it("gives the table options to docs only", () => {
    expect(profileEditorOptions(profile).tables).toEqual({ splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true });
    expect(profileEditorOptions(markdownProfile).tables).toBeUndefined();
    expect(profileEditorOptions(txtProfile).tables).toBeUndefined();
  });

  it("resolves each image address to the placeholder, and asks the browser for nothing", async () => {
    const resolve = profileEditorOptions(profile).resolveFileUrl!;
    for (const url of ["", "asset:abc", "https://example.org/a.png", "/api/x", "data:image/png;base64,AAAA", "javascript:alert(1)"]) expect(await resolve(url)).toBe(IMAGE_PLACEHOLDER);
    expect(IMAGE_PLACEHOLDER.startsWith("data:image/svg+xml,")).toBe(true);
    expect(profileEditorOptions(markdownProfile).resolveFileUrl).toBeUndefined();
  });

  it("merges the dictionary of the blocks that docs adds, in English and in French", () => {
    const fr = profileDictionary(profile, "fr") as unknown as Record<string, unknown>;
    expect(Object.keys(fr)).toEqual(expect.arrayContaining(["callout", "math", "diagram", "slash_menu"]));
    expect((profileDictionary(profile, "en") as unknown as Record<string, unknown>)["callout"]).toBeDefined();
    expect((profileDictionary(markdownProfile, "fr") as unknown as Record<string, unknown>)["callout"]).toBeUndefined();
  });
});

describe("the editor of a docs document", () => {
  it("shows an image block with the placeholder and no request for the address", async () => {
    const { el, editor } = await open([{ type: "image", props: { url: "https://tracker.example/pixel.png", caption: "c" } }]);
    await tick(30);
    const img = el.querySelector<HTMLImageElement>(".bn-visual-media");
    expect(img?.getAttribute("src")).toBe(IMAGE_PLACEHOLDER);
    expect((editor.document[0] as unknown as { props: { url: string } }).props.url).toBe("https://tracker.example/pixel.png");
  });

  it("keeps a toggle heading, a colour, and an alignment through a local change", async () => {
    const { editor } = await open([{ type: "heading", props: { level: 2, isToggleable: true, textColor: "red", textAlignment: "center" }, content: [{ type: "text", text: "a" }] }, { type: "paragraph" }]);
    editor.updateBlock(editor.document[1]!, { content: [{ type: "text", text: "b", styles: {} }], props: { backgroundColor: "blue", textAlignment: "right" } } as never);
    await tick(10);
    expect(editor.document[0]).toMatchObject({ type: "heading", props: { isToggleable: true, textColor: "red", textAlignment: "center", level: 2 } });
    expect(editor.document[1]).toMatchObject({ props: { backgroundColor: "blue", textAlignment: "right" } });
  });

  it("keeps a child under each type of block through a local change", async () => {
    const { editor } = await open([{ type: "callout", children: [{ type: "paragraph", content: [{ type: "text", text: "child" }] }] }, { type: "paragraph" }]);
    editor.updateBlock(editor.document[1]!, { content: [{ type: "text", text: "x", styles: {} }] } as never);
    await tick(10);
    expect((editor.document[0] as unknown as { children: unknown[] }).children).toHaveLength(1);
  });
});
