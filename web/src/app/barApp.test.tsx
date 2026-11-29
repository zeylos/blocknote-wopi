// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { RelayStatus } from "../relay";
import { docsProfile } from "../profiles/docs";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import type { ShellSnapshot } from "./session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

installDomPolyfills();
beforeAll(async () => {
  await docsProfile.load?.();
});

const state = vi.hoisted(() => ({ snap: null as unknown }));

vi.mock("./session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session")>()),
  createSession: () => ({
    subscribe: () => () => undefined,
    getSnapshot: () => state.snap,
    destroy: () => undefined,
    client: { awareness: {} },
    assets: undefined,
  }),
}));
vi.mock("./CollabEditor", () => ({
  CollabEditor: ({ editable, onEditor }: { editable: boolean; onEditor: (editor: unknown) => void }) => {
    useEffect(() => onEditor({ domElement: null, document: [{ id: "h1", type: "heading", props: { level: 2 }, content: [{ type: "text", text: "Intro", styles: {} }], children: [] }], onChange: () => () => undefined }), [onEditor]);
    return <div data-testid="fake-editor" data-editable={editable} />;
  },
}));

import { App } from "./App";

function snapshot(patch: Partial<ShellSnapshot> = {}, status: Partial<RelayStatus> = {}): ShellSnapshot {
  return {
    status: { state: "synced", canWrite: true, syncer: true, editable: true, epoch: "e", gen: 1, reason: null, unacked: 0, pushBlocked: false, localUpdates: 0, unsaved: false, ...status },
    doc: new Y.Doc(),
    docId: 1,
    ready: true,
    refusal: null,
    localRefusal: null,
    check: { result: null, accepted: null, locked: false, noticeClosed: false },
    users: [],
    reloadRequired: false,
    tokenExpiring: false,
    conflict: { inConflict: false, saveStalled: false },
    seedFailed: false,
    seedStatus: null,
    saveRefused: null,
    mediaDropped: false,
    pasteNotice: null,
    imageNotice: null,
    imageNoticeDetail: null,
    discarded: [],
    close: null,
    ...patch,
  };
}

describe("the bar in the page", () => {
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
    localStorage.clear();
  });

  const base = { fileId: "f1", fileName: "notes.docs", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" };
  const mount = async (editor: string, snap: ShellSnapshot) => {
    state.snap = snap;
    await act(async () => root.render(<App config={{ ...base, editor }} />));
    await vi.waitFor(() => expect(q("connection")).not.toBeNull());
  };
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("shows the file name as the large title", async () => {
    await mount("md", snapshot());
    expect(q("file-name")?.textContent).toBe("notes.docs");
    expect(q("file-name")?.getAttribute("role")).toBe("heading");
  });

  it("switches the editor between editing and reading, and keeps the status label", async () => {
    await mount("md", snapshot());
    expect(q("fake-editor")!.dataset.editable).toBe("true");
    const label = q("connection")!.textContent;
    act(() => q("mode-toggle")!.click());
    expect(q("fake-editor")!.dataset.editable).toBe("false");
    expect(q("connection")!.textContent).toBe(label);
    expect(q("mode-toggle")!.dataset.reading).toBe("true");
    act(() => q("mode-toggle")!.click());
    expect(q("fake-editor")!.dataset.editable).toBe("true");
  });

  it("hides the import entries of the file menu in the reading view", async () => {
    await mount("docs", snapshot());
    await vi.waitFor(() => expect(q("file-menu")).not.toBeNull());
    act(() => q("file-menu")!.click());
    expect(q("file-import-markdown")).not.toBeNull();
    act(() => q("mode-toggle")!.click());
    if (!q("file-print")) act(() => q("file-menu")!.click());
    expect(q("file-print")).not.toBeNull();
    expect(q("file-import-markdown")).toBeNull();
  });

  it("gives a reader no toggle, and a locked file no toggle", async () => {
    await mount("md", snapshot({}, { canWrite: false, editable: false }));
    expect(q("mode-toggle")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await mount("md", snapshot({ check: { result: null, accepted: null, locked: true, noticeClosed: false } }));
    expect(q("mode-toggle")).toBeNull();
  });

  it("goes back to editing when the page loses the ability to edit and gets it back", async () => {
    const config = { ...base, editor: "md" };
    const render = (snap: ShellSnapshot) => {
      state.snap = snap;
      return act(async () => root.render(<App config={config} />));
    };
    await render(snapshot());
    await vi.waitFor(() => expect(q("mode-toggle")).not.toBeNull());
    act(() => q("mode-toggle")!.click());
    expect(q("fake-editor")!.dataset.editable).toBe("false");
    await render(snapshot({ check: { result: null, accepted: null, locked: true, noticeClosed: false } }));
    expect(q("mode-toggle")).toBeNull();
    await render(snapshot());
    expect(q("mode-toggle")!.dataset.reading).toBe("false");
    expect(q("fake-editor")!.dataset.editable).toBe("true");
  });

  it("shows the table of contents button except for a text file, and keeps its state", async () => {
    await mount("md", snapshot());
    const open = () => q("toc-toggle")!.getAttribute("aria-pressed");
    expect(open()).toBe("false");
    expect(q("side-panel")).toBeNull();
    act(() => q("toc-toggle")!.click());
    expect(open()).toBe("true");
    expect(q("side-panel")).not.toBeNull();
    expect(localStorage.getItem("blocknote-wopi.panel")).toBe("toc");
    act(() => root.unmount());
    root = createRoot(host);
    await mount("md", snapshot());
    expect(open()).toBe("true");
    expect(q("side-panel")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await mount("txt", snapshot());
    expect(q("toc-toggle")).toBeNull();
    expect(q("mode-toggle")).not.toBeNull();
  });

  it("shows the panel for md and docs, and never for a text file or without an editor", async () => {
    localStorage.setItem("blocknote-wopi.panel", "toc");
    await mount("docs", snapshot());
    expect(q("side-panel")).not.toBeNull();
    expect(q("toc-entry")?.textContent).toBe("Intro");
    act(() => q("side-panel-close")!.click());
    expect(q("side-panel")).toBeNull();
    expect(localStorage.getItem("blocknote-wopi.panel")).toBe("");
    localStorage.setItem("blocknote-wopi.panel", "toc");
    act(() => root.unmount());
    root = createRoot(host);
    await mount("txt", snapshot());
    expect(q("side-panel")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await mount("md", snapshot({ ready: false }));
    expect(q("side-panel")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await mount("md", snapshot({ refusal: "too-complex" as never }));
    expect(q("side-panel")).toBeNull();
  });
});
