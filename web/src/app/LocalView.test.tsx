// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockNoteEditor } from "@blocknote/core";
import { markdownProfile } from "../profiles/markdown";
import { txtProfile } from "../profiles/txt";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { select, textPos, viewOf } from "../../tests/markdown/support/editor";
import { translator } from "./i18n";
import { LocalView, RefusedView, SoloView } from "./LocalView";
import type { Config, ParseFile } from "./session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

const config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;
const t = translator("en");

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("# Title\n")));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

describe("RefusedView", () => {
  it("shows the file text and the code message, and never parses", async () => {
    const parse = vi.spyOn(markdownProfile, "parse");
    act(() => root.render(<RefusedView config={config} profile={markdownProfile} locale="en" t={t} code="too-slow" />));
    await settle();
    expect(host.querySelector('[data-testid="refused-text"]')?.textContent).toBe("# Title\n");
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain(t("refused.too-slow"));
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("LocalView", () => {
  it("shows the given text with the reason and says that the page is not connected, with no request", async () => {
    act(() => root.render(<LocalView t={t} code="too-slow" text={"# Kept\n"} />));
    await settle();
    expect(host.querySelector('[data-testid="refused-text"]')?.textContent).toBe("# Kept\n");
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain(t("refused.too-slow"));
    expect(host.querySelector('[data-testid="local-notice"]')?.textContent).toBe(t("localNotConnected"));
    expect(t("localNotConnected")).toContain("shows the file as it was when you opened it");
    expect(translator("fr")("localNotConnected")).toContain("n'est pas connectée");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows no notice of a lost connection in the view of a refused file", async () => {
    act(() => root.render(<RefusedView config={config} profile={markdownProfile} locale="en" t={t} code="too-large" />));
    await settle();
    expect(host.querySelector('[data-testid="local-notice"]')).toBeNull();
  });
});

describe("SoloView", () => {
  it("parses with the worker function and shows the refused view on a refusal", async () => {
    const direct = vi.spyOn(markdownProfile, "parse");
    const parse = vi.fn<ParseFile>(async () => ({ ok: false, error: { code: "too-complex", message: "x" } }));
    act(() => root.render(<SoloView config={config} profile={markdownProfile} locale="en" t={t} parse={parse} />));
    await settle();
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0]![0]).toBe(markdownProfile);
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain(t("refused.too-complex"));
    expect(host.querySelector('[data-testid="refused-text"]')?.textContent).toBe("# Title\n");
    expect(direct).not.toHaveBeenCalled();
  });

  it("aborts the parse when it unmounts", async () => {
    let signal: AbortSignal | undefined;
    const parse = vi.fn<ParseFile>((_profile, _bytes, options) => {
      signal = options.signal;
      return new Promise(() => {});
    });
    act(() => root.render(<SoloView config={config} profile={markdownProfile} locale="en" t={t} parse={parse} />));
    await settle();
    expect(signal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);
    root = createRoot(host);
  });

  it("gives the time limit from the test tuning", async () => {
    const parse = vi.fn<ParseFile>(() => new Promise(() => {}));
    vi.stubGlobal("__BLOCKNOTE_WOPI_TUNING", undefined);
    (window as unknown as { __BLOCKNOTE_WOPI_TUNING?: unknown }).__BLOCKNOTE_WOPI_TUNING = { parseTimeoutMs: 123 };
    try {
      act(() => root.render(<SoloView config={{ ...config, testHooks: true }} profile={markdownProfile} locale="en" t={t} parse={parse} />));
      await settle();
      expect(parse.mock.calls[0]![2].timeoutMs).toBe(123);
    } finally {
      delete (window as unknown as { __BLOCKNOTE_WOPI_TUNING?: unknown }).__BLOCKNOTE_WOPI_TUNING;
    }
  });
});

describe("SoloView for a plain text profile", () => {
  const txtConfig = { ...config, fileName: "notes.txt", editor: "txt" } satisfies Config;
  const parse: ParseFile = async (profile, bytes) => profile.parse(bytes);

  it("copies the exact text with no other type, as the editor of a writer does", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("a*b <c>\n  two\t\n\\x\n")));
    const created: BlockNoteEditor[] = [];
    const create = BlockNoteEditor.create.bind(BlockNoteEditor);
    vi.spyOn(BlockNoteEditor, "create").mockImplementation(((...args: Parameters<typeof create>) => {
      const editor = create(...args);
      created.push(editor as BlockNoteEditor);
      return editor;
    }) as never);
    act(() => root.render(<SoloView config={txtConfig} profile={txtProfile} locale="en" t={t} parse={parse} />));
    await settle();
    await settle();
    expect(created).toHaveLength(1);
    const editor = created[0]!;
    expect(viewOf(editor).editable).toBe(false);
    select(editor, textPos(editor, "a*b <c>", 0), textPos(editor, "\\x", 2));
    const items: Record<string, string> = {};
    const clipboardData = {
      get types() {
        return Object.keys(items);
      },
      setData: (type: string, value: string) => void (items[type] = value),
      clearData: () => Object.keys(items).forEach((type) => delete items[type]),
    };
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    viewOf(editor).dom.dispatchEvent(event);
    expect(items).toEqual({ "text/plain": "a*b <c>\n  two\t\n\\x" });
  });

  it("sets no description that points to a missing element", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("one\n")));
    act(() => root.render(<SoloView config={txtConfig} profile={txtProfile} locale="en" t={t} parse={parse} />));
    await settle();
    await settle();
    expect(host.querySelector(".ProseMirror")).not.toBeNull();
    expect(host.querySelector("[aria-describedby]")).toBeNull();
  });
});

describe("a file that the server refuses", () => {
  const messages: Record<string, [string, string]> = {
    "docs-invalid": ["The file is not a valid .docs archive.", "n'est pas une archive .docs valide"],
    "docs-newer": ["The file was made by a newer version of the editor.", "version plus récente de l'éditeur"],
    "docs-too-large": ["The document and its images are too large for the editor.", "trop grands pour l'éditeur"],
    "editor-mismatch": ["The file type changed. Open the file again.", "Le type du fichier a changé"],
  };

  it.each(Object.entries(messages))("%s: the local view gives one text in each language and no text of the file", async (code, [english, french]) => {
    act(() => root.render(<LocalView t={t} code={code} text={null} />));
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain(english);
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain("The editor cannot open this file.");
    expect(host.querySelector('[data-testid="refused-text"]')).toBeNull();
    expect(host.querySelector('[data-testid="local-notice"]')).toBeNull();
    act(() => root.render(<LocalView t={translator("fr")} code={code} text={null} />));
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain(french);
  });

  it("shows the same message to a reader that no writer has joined, and no text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "docs-invalid", message: "m" }), { status: 422 })));
    act(() => root.render(<SoloView config={config} profile={markdownProfile} locale="en" t={t} />));
    await settle();
    expect(host.querySelector('[data-testid="refused-message"]')?.textContent).toContain("not a valid .docs archive");
    expect(host.querySelector('[data-testid="refused-text"]')).toBeNull();
  });

  it("keeps the old message for a failed load with no refusal code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 502 })));
    act(() => root.render(<SoloView config={config} profile={markdownProfile} locale="en" t={t} />));
    await settle();
    expect(host.textContent).toContain(t("refusedLoadFailed"));
  });
});

