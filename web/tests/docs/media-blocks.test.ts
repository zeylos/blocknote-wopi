// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AssetClient } from "../../src/app/assets";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { allowsBlock, storesAssets, toolbarKeyAllowed } from "../../src/app/features";
import { seedDocument } from "../../src/app/model";
import { LIMITS } from "../../src/profiles/docs/limits";
import { installDomPolyfills } from "../markdown/support/dom";
import { bytesOf, documentText, profile, textOf } from "./support/profile";

installDomPolyfills();

const ID = "0123456789abcdef0123456789abcdef";
const text = (value: string): number[] => [...value].map((char) => char.charCodeAt(0));
const MP4 = new Uint8Array([0, 0, 0, 24, ...text("ftypisom"), 0, 0, 0, 0, 1, 2, 3, 4]);

type Spec = { implementation: { meta: { fileBlockAccept?: string[] } }; config: { propSchema: Record<string, unknown> } };
const specs = (profile.schema as unknown as { blockSpecs: Record<string, Spec> }).blockSpecs;

describe("the specs", () => {
  it("has the exact prop sets of BlockNote", () => {
    const names = (type: string) => Object.keys(specs[type]!.config.propSchema).sort();
    expect(names("video")).toEqual(["backgroundColor", "caption", "name", "previewWidth", "showPreview", "textAlignment", "url"]);
    expect(names("audio")).toEqual(["backgroundColor", "caption", "name", "showPreview", "url"]);
    expect(names("file")).toEqual(["backgroundColor", "caption", "name", "url"]);
  });

  it("carries the meta of the file panel", () => {
    expect(specs["video"]!.implementation.meta.fileBlockAccept).toEqual(["video/*"]);
    expect(specs["audio"]!.implementation.meta.fileBlockAccept).toEqual(["audio/*"]);
    expect(specs["file"]!.implementation.meta.fileBlockAccept).toEqual(["*/*"]);
  });
});

describe("the HTML of a copy", () => {
  const editor = createCollabEditor(profile, new Y.Doc(), new Awareness(new Y.Doc()), { id: "u", name: "U" }, "en");

  it("writes a file block as a div with its name as text and in the plain text and the address in a data attribute only", () => {
    const blocks = [{ type: "file", props: { url: `asset:${ID}`, name: "paper.pdf", caption: "The paper" } }] as never;
    const html = editor.blocksToHTMLLossy(blocks);
    expect(editor.blocksToMarkdownLossy(blocks)).toContain("paper.pdf");
    expect(html).toContain("paper.pdf");
    expect(html).toContain(`data-url="asset:${ID}"`);
    expect(html).not.toMatch(/(src|href)=/);
    const back = editor.tryParseHTMLToBlocks(html) as unknown as { type: string; props: { url: string; name: string } }[];
    expect(back.map((block) => [block.type, block.props.url, block.props.name])).toEqual([["file", `asset:${ID}`, "paper.pdf"]]);
    expect((back[0]!.props as { caption?: string }).caption).toBe("The paper");
  });
});

describe("the HTML of a copy of a video or an audio block", () => {
  const editor = createCollabEditor(profile, new Y.Doc(), new Awareness(new Y.Doc()), { id: "u", name: "U" }, "en");

  it("writes a src for an asset address only", () => {
    for (const type of ["video", "audio"]) {
      expect(editor.blocksToHTMLLossy([{ type, props: { url: `asset:${ID}`, name: "a" } }] as never)).toContain(`src="asset:${ID}"`);
      for (const url of ["https://other.example/a.mp4", "data:video/mp4;base64,AAAA", "blob:http://localhost/x"]) {
        expect(editor.blocksToHTMLLossy([{ type, props: { url, name: "a" } }] as never), `${type} ${url}`).not.toMatch(/src=/);
      }
    }
  });
});

describe("the features", () => {
  it("allows the three blocks, as children, and the file buttons", () => {
    for (const type of ["video", "audio", "file"]) {
      expect(allowsBlock(profile.features, type)).toBe(true);
      expect(profile.features.childrenAllowedUnder).toContain(type);
    }
    expect(profile.features.media).toBe(true);
    expect(storesAssets(profile.features)).toBe(true);
    for (const key of ["fileCaptionButton", "replaceFileButton", "fileRenameButton", "fileDeleteButton", "filePreviewButton", "fileDownloadButton"]) expect(toolbarKeyAllowed(key, profile.features), key).toBe(true);
  });

  it("gives no media to a profile with no flag", () => {
    const none = { ...profile.features, images: false, media: undefined };
    expect(storesAssets(none)).toBe(false);
    expect(toolbarKeyAllowed("fileDownloadButton", none)).toBe(false);
    expect(toolbarKeyAllowed("fileCaptionButton", none)).toBe(false);
    const mediaOnly = { ...profile.features, images: false, media: true };
    expect(storesAssets(mediaOnly)).toBe(true);
    expect(toolbarKeyAllowed("fileCaptionButton", mediaOnly)).toBe(true);
    const imagesOnly = { ...profile.features, images: true, media: undefined };
    expect(storesAssets(imagesOnly)).toBe(true);
    expect(toolbarKeyAllowed("fileDownloadButton", imagesOnly)).toBe(false);
  });
});

describe("the schema number", () => {
  const block = { type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } };
  const schemaOf = (bytes: Uint8Array): number => (JSON.parse(textOf(bytes)) as { schema: number }).schema;
  const serialise = (blocks: unknown[]) => profile.serialise(blocks as never, {});

  it("joins with schema 1", () => {
    expect(profile.schemaVersion).toBe(1);
  });

  it("writes schema 1 with or without a media block, also a nested one", () => {
    expect(schemaOf(serialise([{ type: "paragraph", content: [{ type: "text", text: "x", styles: {} }] }]))).toBe(1);
    expect(schemaOf(serialise([block]))).toBe(1);
    expect(schemaOf(serialise([{ type: "paragraph", children: [{ type: "file", props: { url: `asset:${ID}` } }] }]))).toBe(1);
    expect(schemaOf(serialise([{ type: "audio", props: { url: `asset:${ID}` } }]))).toBe(1);
  });

  it("reads schema 1, and refuses 2 as newer", () => {
    expect(profile.parse(bytesOf(documentText([block], { schema: 1 }))).ok).toBe(true);
    const refused = profile.parse(bytesOf(documentText([block], { schema: 2 })));
    expect(refused.ok ? null : refused.error.code).toBe("newer");
  });

  it("keeps a media block through a serialise and a parse, with the default props dropped", () => {
    const bytes = serialise([{ type: "video", props: { url: `asset:${ID}`, name: "a.mp4", showPreview: true, caption: "" } }]);
    const result = profile.parse(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.blocks).toEqual([{ type: "video", props: { name: "a.mp4", url: `asset:${ID}` } }]);
    expect(profile.check?.(bytes).class).toBe("none");
  });

  it("refuses an unknown prop of a file block", () => {
    const refused = profile.parse(bytesOf(documentText([{ type: "file", props: { url: "", previewWidth: 10 } }])));
    expect(refused.ok).toBe(false);
  });
});

describe("the limit of media blocks", () => {
  const many = (count: number) => documentText(Array.from({ length: count }, (_, i) => ({ type: ["video", "audio", "file"][i % 3], props: { url: `asset:${ID}` } })));

  it("opens 200 and refuses 201 with too-complex", () => {
    expect(LIMITS.maxMediaBlocks).toBe(200);
    expect(profile.limits.maxMediaBlocks).toBe(200);
    expect(profile.parse(bytesOf(many(200))).ok).toBe(true);
    const refused = profile.parse(bytesOf(many(201)));
    expect(refused.ok ? null : refused.error.code).toBe("too-complex");
  });
});

describe("the render", () => {
  const mounted: HTMLElement[] = [];
  let created = 0;
  beforeEach(() => {
    created = 0;
    URL.createObjectURL = () => `blob:test/${created++}`;
    URL.revokeObjectURL = () => undefined;
  });
  afterEach(() => {
    for (const el of mounted.splice(0)) el.remove();
  });

  const docOf = (blocks: unknown[]): Y.Doc => {
    const doc = new Y.Doc();
    const result = profile.parse(bytesOf(documentText(blocks, { schema: 1 })));
    if (!result.ok) throw new Error(result.error.message);
    seedDocument(profile, doc, result);
    return doc;
  };

  function show(blocks: unknown[], fetchImpl: typeof fetch, withAssets = true) {
    const assets = new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: fetchImpl });
    const doc = docOf(blocks);
    const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", undefined, undefined, withAssets ? { assets } : {});
    const el = document.createElement("div");
    document.body.appendChild(el);
    mounted.push(el);
    editor.mount(el);
    return { el, editor, assets };
  }

  const served = () => vi.fn(async () => new Response(MP4 as BodyInit, { status: 200, headers: { "Content-Type": "video/mp4" } }));

  it("makes no request at render, shows Play and the name, and loads on a click", async () => {
    const fetchMock = served();
    const { el, editor } = show([{ type: "video", props: { url: `asset:${ID}`, name: "clip.mp4", caption: "A caption" } }], fetchMock as never);
    await vi.waitFor(() => expect(el.querySelector(".bn-media-block")).not.toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.querySelector(".bn-media-name")?.textContent).toBe("clip.mp4");
    expect(el.querySelector(".bn-media-caption")?.textContent).toBe("A caption");
    expect(el.querySelector("video")).toBeNull();
    const play = el.querySelector<HTMLButtonElement>(".bn-media-button")!;
    expect(play.textContent).toBe("Play");
    play.click();
    await vi.waitFor(() => expect(el.querySelector("video")).not.toBeNull());
    const video = el.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:test/0");
    expect(video.controls).toBe(true);
    expect(video.autoplay).toBe(false);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    editor.unmount();
  });

  it("shows an audio block with an audio element", async () => {
    const { el, editor } = show([{ type: "audio", props: { url: `asset:${ID}`, name: "song.mp3" } }], served() as never);
    await vi.waitFor(() => expect(el.querySelector(".bn-media-button")).not.toBeNull());
    el.querySelector<HTMLButtonElement>(".bn-media-button")!.click();
    await vi.waitFor(() => expect(el.querySelector("audio")).not.toBeNull());
    editor.unmount();
  });

  it("shows Play and Download for a video and an audio file, with the preview on or off, and Download only for a file", async () => {
    const { el, editor } = show(
      [
        { type: "video", props: { url: `asset:${ID}`, name: "v.mp4" } },
        { type: "audio", props: { url: `asset:${ID}`, name: "a.mp3" } },
        { type: "video", props: { url: `asset:${ID}`, name: "a.mp4", showPreview: false } },
        { type: "file", props: { url: `asset:${ID}`, name: "doc.pdf" } },
      ],
      served() as never,
    );
    await vi.waitFor(() => expect(el.querySelectorAll(".bn-media-block")).toHaveLength(4));
    const labels = [...el.querySelectorAll(".bn-media-block")].map((block) => [...block.querySelectorAll("button")].map((b) => b.textContent));
    expect(labels).toEqual([["Play", "Download"], ["Play", "Download"], ["Play", "Download"], ["Download"]]);
    editor.unmount();
  });

  it("shows the error state with Download for a failed load, and keeps the block", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 404 }));
    const { el, editor } = show([{ type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } }], fetchMock as never);
    await vi.waitFor(() => expect(el.querySelector(".bn-media-button")).not.toBeNull());
    el.querySelector<HTMLButtonElement>(".bn-media-button")!.click();
    await vi.waitFor(() => expect(el.querySelector(".bn-media-error")).not.toBeNull());
    expect(el.querySelector(".bn-media-error")?.textContent).toBe("This video cannot be played here.");
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
    expect(editor.document[0]!.type).toBe("video");
    editor.unmount();
  });

  it("shows Play again, and no error, for a load that a third load ended", async () => {
    const other = (n: number) => `${String(n).repeat(32)}`;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    });
    const { el, editor } = show([1, 2, 3].map((n) => ({ type: "video", props: { url: `asset:${other(n)}`, name: `v${n}.mp4` } })), fetchMock as never);
    await vi.waitFor(() => expect(el.querySelectorAll(".bn-media-button")).toHaveLength(6));
    for (const block of [...el.querySelectorAll(".bn-media-block")]) block.querySelector<HTMLButtonElement>(".bn-media-button")!.click();
    await vi.waitFor(() => expect(el.querySelector('.bn-media-block[data-state="idle"]')).not.toBeNull());
    expect(el.querySelector(".bn-media-error")).toBeNull();
    const first = el.querySelectorAll(".bn-media-block")[0]!;
    expect([...first.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Play", "Download"]);
    editor.unmount();
  });

  it("makes no request and offers no button for an address that is not asset:<id>", async () => {
    const fetchMock = served();
    const { el, editor } = show(
      [
        { type: "video", props: { url: "https://example.com/a.mp4" } },
        { type: "audio", props: { url: "javascript:alert(1)" } },
        { type: "file", props: { url: `asset:${ID.toUpperCase()}` } },
      ],
      fetchMock as never,
    );
    await vi.waitFor(() => expect(el.querySelectorAll(".bn-media-error")).toHaveLength(3));
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelector("video, audio, a")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    editor.unmount();
  });

  it("shows the add-file button for an empty block, and no button without a session", async () => {
    const none = show([{ type: "file", props: { url: `asset:${ID}`, name: "doc.pdf" } }], served() as never, false);
    await vi.waitFor(() => expect(none.el.querySelector(".bn-media-name")).not.toBeNull());
    expect(none.el.querySelectorAll("button")).toHaveLength(0);
    none.editor.unmount();
    const empty = show([{ type: "video", props: {} }], served() as never);
    await vi.waitFor(() => expect(empty.el.querySelector(".bn-add-file-button")).not.toBeNull());
    empty.editor.unmount();
  });

  it("removes the bidi control characters of the name", async () => {
    const { el, editor } = show([{ type: "file", props: { url: `asset:${ID}`, name: "photo\u202egpj.exe" } }], served() as never);
    await vi.waitFor(() => expect(el.querySelector(".bn-media-name")).not.toBeNull());
    expect(el.querySelector(".bn-media-name")?.textContent).toBe("photogpj.exe");
    expect(el.querySelector(".bn-media-name")?.getAttribute("dir")).toBe("auto");
    editor.unmount();
  });

  it("writes asset:<id> from the props in the HTML of a copy", async () => {
    const { editor } = show([{ type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } }], served() as never);
    const html = await (editor as unknown as { blocksToHTMLLossy(blocks: unknown): Promise<string> }).blocksToHTMLLossy(editor.document);
    expect(html).toContain(`src="asset:${ID}"`);
    editor.unmount();
  });

  it("shows the player at once for a media address that the page holds, with no request", async () => {
    const fetchMock = served();
    const { el, editor, assets } = show([{ type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } }], fetchMock as never);
    await vi.waitFor(() => expect(el.querySelector(".bn-media-button")).not.toBeNull());
    editor.unmount();
    el.remove();
    await assets.media(`asset:${ID}`);
    fetchMock.mockClear();
    const doc = docOf([{ type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } }]);
    const again = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", undefined, undefined, { assets });
    const box = document.createElement("div");
    document.body.appendChild(box);
    mounted.push(box);
    again.mount(box);
    await vi.waitFor(() => expect(box.querySelector("video")).not.toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    again.unmount();
  });
});
