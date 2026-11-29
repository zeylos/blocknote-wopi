// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownProfile } from "../profiles/markdown";
import { txtProfile } from "../profiles/txt";
import { docsProfile } from "../profiles/docs";
import { FileMenu, itemsFor } from "./FileMenu";
import { translator } from "./i18n";
import type { FileNotice, FileTarget } from "./file/transfer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = translator("en");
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

const target = (profile: FileTarget["profile"], editable = true): FileTarget => ({ profile, editor: { domElement: null } as never, editable, assets: undefined, locale: "en", fileName: "a.docs" });
const render = (value: FileTarget, onNotice: (notice: FileNotice | null) => void = () => undefined) => act(() => root.render(<FileMenu target={value} t={t} onNotice={onNotice} />));
const open = () => act(() => host.querySelector<HTMLButtonElement>('[data-testid="file-menu"]')!.click());
const labels = () => [...host.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);

describe("what each profile offers", () => {
  it("gives the docs profile five items to a writer and the three exports to a reader", () => {
    expect(itemsFor("docs", true).map((item) => item.action)).toEqual(["print", "docx", "markdown", "import-markdown", "import-docx"]);
    expect(itemsFor("docs", false).map((item) => item.action)).toEqual(["print", "docx", "markdown"]);
  });

  it("gives the Markdown profile and the text profile the print only", () => {
    for (const id of ["md", "txt"]) for (const editable of [true, false]) expect(itemsFor(id, editable).map((item) => item.action)).toEqual(["print"]);
  });
});

describe("the menu", () => {
  it("opens with the button, shows the texts of the language, and closes with Escape and gives the focus back", () => {
    render(target(docsProfile));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="file-menu"]')!;
    expect(button.textContent).toBe("File");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    open();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(labels()).toEqual([t("filePrint"), t("fileDocx"), t("fileMarkdown"), t("fileImportMarkdown"), t("fileImportDocx")]);
    act(() => host.querySelector('[role="menuitem"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("moves with the arrow keys and closes at a click outside", () => {
    render(target(docsProfile));
    open();
    const items = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    items[0]!.focus();
    act(() => void items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement).toBe(items[1]);
    act(() => void items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    act(() => void items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    expect(document.activeElement).toBe(items[4]);
    act(() => void document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("has no file input for a profile or a reader that cannot import", () => {
    render(target(docsProfile, false));
    expect(host.querySelector('input[type="file"]')).toBeNull();
    render(target(markdownProfile));
    expect(host.querySelector('input[type="file"]')).toBeNull();
    render(target(txtProfile));
    open();
    expect(labels()).toEqual([t("filePrint")]);
  });

  it("prints through the print module, shows that it works, and gives no notice", async () => {
    const print = await import("./file/print");
    let finish: () => void = () => undefined;
    const spy = vi.spyOn(print, "printPage").mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const notices: (FileNotice | null)[] = [];
    render(target(docsProfile), (notice) => notices.push(notice));
    open();
    await act(async () => void host.querySelector<HTMLButtonElement>('[data-testid="file-print"]')!.click());
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0]![0].draw).toBe(true);
    expect(host.querySelector('[data-testid="file-working"]')?.textContent).toBe(t("fileWorking"));
    await act(async () => finish());
    expect(host.querySelector('[data-testid="file-working"]')).toBeNull();
    expect(notices.at(-1)).toBeNull();
  });

  it("does not draw everything for the Markdown profile", async () => {
    const print = await import("./file/print");
    const spy = vi.spyOn(print, "printPage").mockResolvedValue();
    render(target(markdownProfile));
    open();
    await act(async () => void host.querySelector<HTMLButtonElement>('[data-testid="file-print"]')!.click());
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0]![0].draw).toBe(false);
  });

  it("gives a notice when the action fails", async () => {
    const print = await import("./file/print");
    vi.spyOn(print, "printPage").mockRejectedValue(new Error("blocked"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const notices: (FileNotice | null)[] = [];
    render(target(docsProfile), (notice) => notices.push(notice));
    open();
    await act(async () => void host.querySelector<HTMLButtonElement>('[data-testid="file-print"]')!.click());
    await vi.waitFor(() => expect(notices.at(-1)?.message).toBe(t("exportFailed")));
  });

  it("imports the file that the user picks", async () => {
    const transfer = await import("./file/transfer");
    const spy = vi.spyOn(transfer, "importFile").mockResolvedValue({ message: "done", details: [] });
    const notices: (FileNotice | null)[] = [];
    render(target(docsProfile), (notice) => notices.push(notice));
    const input = host.querySelector<HTMLInputElement>('[data-testid="file-input-markdown"]')!;
    const file = new File(["# x"], "x.md");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0]![0]).toBe("markdown");
    expect(spy.mock.calls[0]![1]).toBe(file);
    await vi.waitFor(() => expect(notices.at(-1)?.message).toBe("done"));
  });
});
