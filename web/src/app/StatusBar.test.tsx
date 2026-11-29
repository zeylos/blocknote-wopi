// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { RelayStatus } from "../relay";
import { translator } from "./i18n";
import type { Config, Session, ShellSnapshot } from "./session";
import { IMAGE_NOTICES } from "./assets";
import { StatusBar, connectionLabel } from "./StatusBar";
import { markdownProfile } from "../profiles/markdown";
import type { FileTarget } from "./file/transfer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;

function status(patch: Partial<RelayStatus> = {}): RelayStatus {
  return { state: "synced", canWrite: true, syncer: true, editable: true, epoch: "e", gen: 1, reason: null, unacked: 0, pushBlocked: false, localUpdates: 0, unsaved: false, ...patch };
}

function snapshot(patch: Partial<ShellSnapshot> = {}, statusPatch: Partial<RelayStatus> = {}): ShellSnapshot {
  return {
    status: status(statusPatch),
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

describe("connectionLabel", () => {
  it("names the state in plain words", () => {
    expect(connectionLabel(snapshot({ ready: false }, { state: "connecting" }))).toBe("connecting");
    expect(connectionLabel(snapshot({ ready: false }, { state: "waiting" }))).toBe("connecting");
    expect(connectionLabel(snapshot({ ready: true }, { state: "waiting", editable: false }))).toBe("connecting");
    expect(connectionLabel(snapshot({ ready: true }, { state: "seeding", editable: false }))).toBe("connecting");
    expect(connectionLabel(snapshot({}, { state: "synced" }))).toBe("saved");
    expect(connectionLabel(snapshot({}, { unacked: 2 }))).toBe("saving");
    expect(connectionLabel(snapshot({}, { unsaved: true }))).toBe("saving");
    expect(connectionLabel(snapshot({}, { canWrite: false, editable: false }))).toBe("read-only");
    expect(connectionLabel(snapshot({ refusal: "too-large" }))).toBe("read-only");
    expect(connectionLabel(snapshot({ ready: false, localRefusal: { code: "too-slow", text: "" } }, { state: "closed" }))).toBe("read-only");
    expect(connectionLabel(snapshot({}, { state: "reconnecting", editable: false }))).toBe("offline");
    expect(connectionLabel(snapshot({ ready: false }, { state: "reconnecting" }))).toBe("connecting");
    expect(connectionLabel(snapshot({}, { state: "closed" }))).toBe("closed");
  });

  it.each([true, false])("says saved only when no change waits, with syncer %s", (syncer) => {
    expect(connectionLabel(snapshot({}, { syncer, unsaved: false, unacked: 0 }))).toBe("saved");
    expect(connectionLabel(snapshot({}, { syncer, unsaved: false, unacked: 0, localUpdates: 3 }))).toBe("saved");
    expect(connectionLabel(snapshot({}, { syncer, unsaved: true, unacked: 0 }))).toBe("saving");
    expect(connectionLabel(snapshot({}, { syncer, unsaved: false, unacked: 1 }))).toBe("saving");
    expect(connectionLabel(snapshot({}, { syncer, unsaved: true, unacked: 2, pushBlocked: true }))).toBe("waiting");
  });

  it("does not say saving while the push waits for a reset, and says not saved when the push stopped", () => {
    expect(connectionLabel(snapshot({}, { pushBlocked: true, unsaved: true }))).toBe("waiting");
    expect(connectionLabel(snapshot({}, { pushStopped: "file-too-large", unsaved: true }))).toBe("not-saved");
    expect(connectionLabel(snapshot({ conflict: { inConflict: true, saveStalled: false } }))).toBe("not-saved");
  });
});

describe("StatusBar", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  function render(snap: ShellSnapshot, session: Partial<Session> = {}, locale: "en" | "fr" = "en", file?: FileTarget): HTMLElement {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<StatusBar config={config} session={session as Session} snap={snap} t={translator(locale)} file={file} />));
    return host;
  }

  const closed = (action: string) => snapshot({}, { state: "closed", reason: { code: 4409, action: action as never, message: "Editor mismatch" } });

  it("shows the file name, the state, and the other users", () => {
    const el = render(snapshot({ users: [{ id: "c", name: "Carol", colour: "#123456" }] }));
    expect(el.querySelector('[data-testid="bar-file-name"]')?.textContent).toBe("notes.md");
    expect(el.querySelector('[data-testid="connection"]')?.textContent).toBe("Saved");
    expect(el.querySelector('[data-testid="users"]')?.textContent).toBe("Carol");
  });

  it("says that the user is alone", () => {
    expect(render(snapshot()).querySelector('[data-testid="users"]')?.textContent).toBe("Only you");
  });

  it("shows one notice for each terminal reason, with its action", () => {
    expect(render(closed("reload-page")).querySelector('[data-testid="notice-reload-page"] button')?.textContent).toBe("Reload the page");
    act(() => root!.unmount());
    expect(render(closed("reopen-from-host")).querySelector('[data-testid="notice-reopen-from-host"]')?.textContent).toContain("file manager");
    act(() => root!.unmount());
    expect(render(closed("fatal")).querySelector('[data-testid="notice-fatal"]')?.textContent).toContain("open the file again");
    act(() => root!.unmount());
    expect(render(closed("document-damaged")).querySelector('[data-testid="notice-document-damaged"]')?.textContent).toContain("Reload the page");
  });

  it("puts the technical detail of a fatal close in a details element and not in the French text", () => {
    const el = render(closed("fatal"), {}, "fr");
    const notice = el.querySelector('[data-testid="notice-fatal"]')!;
    expect(notice.querySelector("details")?.textContent).toContain("Editor mismatch");
    expect(notice.querySelector(":scope > span")?.textContent).not.toContain("Editor mismatch");
    expect(notice.querySelector("summary")?.textContent).toBe("Détails techniques");
  });

  it("names the action for each failed seed that closes the client", () => {
    const fatal = (seedStatus: number) => snapshot({ seedStatus }, { state: "closed", reason: { code: 1000, action: "fatal", message: "m" } });
    expect(render(fatal(403)).querySelector('[data-testid="notice-fatal"]')?.textContent).toContain("file manager");
    act(() => root!.unmount());
    expect(render(fatal(404)).querySelector('[data-testid="notice-fatal"]')?.textContent).toContain("does not exist");
    act(() => root!.unmount());
    expect(render(fatal(415)).querySelector('[data-testid="notice-fatal"]')?.textContent).toContain("type of file");
  });

  it("gives a reload button to the notice of a damaged document", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    const el = render(closed("document-damaged"));
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="notice-document-damaged"] button')!.click());
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("shows a notice for an edit above the frame limit, with the copy of the text and a reload button", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const el = render(closed("update-too-large"), { currentText: () => "my text" });
    const notice = el.querySelector('[data-testid="notice-update-too-large"]')!;
    expect(notice.textContent).toContain("too large to share");
    await act(async () => notice.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
    expect(writeText).toHaveBeenCalledWith("my text");
    expect(notice.querySelector('[data-testid="reload-button"]')).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it("shows a notice for a push that the host ended, with the copy of the text", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const el = render(snapshot({}, { pushStopped: "reopen-from-host" }), { currentText: () => "my text" });
    expect(el.querySelector('[data-testid="notice-push-reopen"]')?.textContent).toContain("Your changes are not saved");
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
    expect(writeText).toHaveBeenCalledWith("my text");
    expect(el.querySelector('[data-testid="copied"]')).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it("shows one notice after a 401 on the push, also when the close action is the same", () => {
    const snap = snapshot({}, { state: "closed", reason: { code: 1000, action: "reopen-from-host", message: "m" }, pushStopped: "reopen-from-host" });
    const el = render(snap, { currentText: () => "t" });
    expect(el.querySelectorAll(".notice")).toHaveLength(1);
    expect(el.querySelector('[data-testid="notice-push-reopen"]')).not.toBeNull();
  });

  it("shows no conflict notice and no conflict button on a closed page", () => {
    const el = render(snapshot({ conflict: { inConflict: true, saveStalled: true } }, { state: "closed", reason: { code: 1000, action: "fatal", message: "m" } }));
    expect(el.querySelector('[data-testid="notice-conflict"]')).toBeNull();
    expect(el.querySelector('[data-testid="conflict-keep"]')).toBeNull();
    expect(el.querySelector('[data-testid="notice-save-stalled"]')).toBeNull();
  });

  it("shows a notice for a file that is too large to save", () => {
    const el = render(snapshot({}, { pushStopped: "file-too-large" }));
    expect(el.querySelector('[data-testid="notice-file-too-large"]')?.textContent).toBe("The file is too large to save. Remove content.");
  });

  it("tells a docs session that the document and its files are too large, in both languages", () => {
    const docs = { ...config, editor: "docs", fileName: "x.docs" };
    const show = (locale: "en" | "fr") => {
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      act(() => root!.render(<StatusBar config={docs} session={{} as Session} snap={snapshot({}, { pushStopped: "file-too-large" })} t={translator(locale)} />));
      const text = host.querySelector('[data-testid="notice-file-too-large"]')?.textContent;
      act(() => root!.unmount());
      return text;
    };
    expect(show("en")).toBe("The document and its files are too large to save. Remove a file.");
    expect(show("fr")).toBe("Le document et ses fichiers sont trop grands pour être enregistrés. Supprimez un fichier.");
  });

  it("shows the reload notice for a 409 with the code editor-mismatch, and says not saved", () => {
    const snap = snapshot({}, { pushStopped: "editor-mismatch", unsaved: true });
    expect(connectionLabel(snap)).toBe("not-saved");
    expect(render(snap).querySelector('[data-testid="notice-editor-mismatch"] > span')?.textContent).toBe("The file type changed. Open the file again.");
    expect(render(snap, {}, "fr").querySelector('[data-testid="notice-editor-mismatch"] > span')?.textContent).toBe("Le type du fichier a changé. Ouvrez de nouveau le fichier.");
    expect(render(snapshot({}, { pushBlocked: true })).querySelector('[data-testid="notice-editor-mismatch"]')).toBeNull();
  });

  it("shows the notice for a document that the server refused (422), with the copy of the text", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const snap = snapshot({}, { pushStopped: "invalid-document", unsaved: true });
    expect(connectionLabel(snap)).toBe("not-saved");
    const el = render(snap, { currentText: () => "my text" });
    expect(el.querySelector('[data-testid="notice-push-invalid"]')?.textContent).toContain("The server refused the document");
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
    expect(writeText).toHaveBeenCalledWith("my text");
    vi.unstubAllGlobals();
  });

  it("offers the copy of the text with the notice for a file type that changed", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const el = render(snapshot({}, { pushStopped: "editor-mismatch", unsaved: true }), { currentText: () => "my edits" });
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="notice-editor-mismatch"] [data-testid="copy-version"]')!.click());
    expect(writeText).toHaveBeenCalledWith("my edits");
    vi.unstubAllGlobals();
  });

  it("shows the notice for a paste that the editor could not read, in English and in French", () => {
    const en = render(snapshot({ pasteNotice: "unreadable" })).querySelector('[data-testid="notice-paste-unreadable"]')?.textContent ?? "";
    expect(en).toContain("could not read");
    expect(en).not.toContain("too large");
    act(() => root!.unmount());
    expect(render(snapshot({ pasteNotice: "unreadable" }), {}, "fr").querySelector('[data-testid="notice-paste-unreadable"]')?.textContent).toContain("pas pu lire");
  });

  it("shows the paste notice for a selection that starts outside a table, in English and in French", () => {
    const en = render(snapshot({ pasteNotice: "selection" })).querySelector('[data-testid="notice-paste-selection"]')?.textContent ?? "";
    expect(en).toContain("Select cells of one table only");
    expect(en).not.toContain("too large");
    act(() => root!.unmount());
    expect(render(snapshot({ pasteNotice: "selection" }), {}, "fr").querySelector('[data-testid="notice-paste-selection"]')?.textContent).toContain("seul tableau");
  });

  it("tells the user to export an SVG image as a PNG, in English and in French", () => {
    const text = render(snapshot({ imageNotice: "image-svg" })).querySelector('[data-testid="notice-image-image-svg"]')?.textContent ?? "";
    expect(text).toContain("does not accept SVG");
    expect(text).toContain("Export the image as PNG");
    act(() => root!.unmount());
    const french = render(snapshot({ imageNotice: "image-svg" }), {}, "fr").querySelector('[data-testid="notice-image-image-svg"]')?.textContent ?? "";
    expect(french).toContain("n'accepte pas");
    expect(french).toContain("Exportez l'image en PNG");
  });

  it.each(IMAGE_NOTICES)("shows the image notice %s in English and in French, and closes it", (kind) => {
    const dismiss = vi.fn();
    const en = render(snapshot({ imageNotice: kind }), { dismissImageNotice: dismiss });
    const english = en.querySelector(`[data-testid="notice-image-${kind}"]`)?.textContent ?? "";
    expect(english.length).toBeGreaterThan(10);
    act(() => en.querySelector<HTMLButtonElement>('[data-testid="image-close"]')!.click());
    expect(dismiss).toHaveBeenCalledOnce();
    act(() => root!.unmount());
    const french = render(snapshot({ imageNotice: kind }), {}, "fr").querySelector(`[data-testid="notice-image-${kind}"]`)?.textContent ?? "";
    expect(french).not.toBe(english);
    expect(render(snapshot({ imageNotice: null })).querySelector('[data-testid="image-close"]')).toBeNull();
  });

  it("says not saved and shows the notice while the serialised file is above the limit", () => {
    const snap = snapshot({ saveRefused: { code: "too-large", message: "m" } }, { unsaved: true });
    expect(connectionLabel(snap)).toBe("not-saved");
    expect(render(snap).querySelector('[data-testid="notice-save-refused"]')?.textContent).toBe(
      "The file is too large to save. Undo the last change or remove content.",
    );
    expect(render(snapshot({ saveRefused: null })).querySelector('[data-testid="notice-save-refused"]')).toBeNull();
  });

  it("names the cause of a refusal of the save", () => {
    const text = (code: string, message: string) =>
      render(snapshot({ saveRefused: { code, message } }, { unsaved: true })).querySelector('[data-testid="notice-save-refused"]')?.textContent;
    expect(text("too-complex", "A table has 20000 cells.")).toMatch(/^A table is too large/);
    expect(text("too-complex", "A paragraph, a heading, or a table cell has more than 4000 inline elements.")).toMatch(/^A paragraph holds too many/);
    expect(text("too-complex", "The document has more than 17000 blocks.")).toMatch(/^The document holds too many blocks/);
    expect(text("too-deep", "m")).toMatch(/^The nesting is too deep/);
    expect(text("other", "m")).toMatch(/^The editor cannot save the file in this state/);
  });

  it("shows the wait for a reset instead of Saving when the push got a 409", () => {
    const el = render(snapshot({}, { pushBlocked: true, unsaved: true }));
    expect(el.querySelector('[data-testid="connection"]')?.textContent).not.toBe("Saving…");
    expect(el.querySelector('[data-testid="notice-push-blocked"]')).not.toBeNull();
  });

  describe("an unsaved version of the document", () => {
    const withVersion = (dismissDiscarded = vi.fn()) => render(snapshot({ discarded: [{ id: 7, text: "# kept\n" }] }), { dismissDiscarded });

    it("stays until the user closes it", () => {
      const dismissDiscarded = vi.fn();
      const el = withVersion(dismissDiscarded);
      expect(el.querySelector('[data-testid="notice-discarded"]')?.textContent).toContain("Your last changes were not saved to the file");
      act(() => el.querySelector<HTMLButtonElement>('[data-testid="discarded-close"]')!.click());
      expect(dismissDiscarded).toHaveBeenCalledWith(7);
    });

    it("copies the text to the clipboard", async () => {
      const writeText = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const el = withVersion();
      await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
      expect(writeText).toHaveBeenCalledWith("# kept\n");
      expect(el.querySelector('[data-testid="copy-text"]')).toBeNull();
      vi.unstubAllGlobals();
    });

    it("shows a read-only text area when the clipboard refuses", async () => {
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: async () => Promise.reject(new Error("denied")) } });
      const el = withVersion();
      await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
      const area = el.querySelector<HTMLTextAreaElement>('[data-testid="copy-text"]')!;
      expect(area.readOnly).toBe(true);
      expect(area.value).toBe("# kept\n");
      vi.unstubAllGlobals();
    });

    it("shows a text area when the browser has no clipboard", async () => {
      vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
      const el = withVersion();
      await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="copy-version"]')!.click());
      expect(el.querySelector('[data-testid="copy-text"]')).not.toBeNull();
      vi.unstubAllGlobals();
    });

    it("has no File menu when the page has no editor, and one when it has", () => {
    expect(render(snapshot()).querySelector('[data-testid="file-menu"]')).toBeNull();
    act(() => root!.unmount());
    const target: FileTarget = { profile: markdownProfile, editor: {} as never, editable: true, assets: undefined, locale: "en", fileName: "notes.md" };
    expect(render(snapshot(), {}, "en", target).querySelector('[data-testid="file-menu"]')?.textContent).toBe("File");
  });

  it("shows the notice of a file action, with its list, until the user closes it", async () => {
    const print = await import("./file/print");
    vi.spyOn(print, "printPage").mockRejectedValue(new Error("blocked"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const target: FileTarget = { profile: markdownProfile, editor: {} as never, editable: true, assets: undefined, locale: "en", fileName: "notes.md" };
    const el = render(snapshot(), {}, "en", target);
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="file-menu"]')!.click());
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="file-print"]')!.click());
    await vi.waitFor(() => expect(el.querySelector('[data-testid="notice-file"]')?.textContent).toContain("could not make the file"));
    expect(el.querySelector('[data-testid="notice-file"]')!.classList.contains("notice-level-error")).toBe(true);
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="file-close"]')!.click());
    expect(el.querySelector('[data-testid="notice-file"]')).toBeNull();
  });

  it("speaks French", () => {
      const el = render(snapshot({ discarded: [{ id: 1, text: "x" }] }), {}, "fr");
      expect(el.querySelector('[data-testid="notice-discarded"]')?.textContent).toContain("Vos dernières modifications n'ont pas été enregistrées");
      expect(el.querySelector('[data-testid="copy-version"]')?.textContent).toBe("Copier ma version");
    });
  });

  it("changes the live region only when the routine state changes to another kind of state", () => {
    const first = render(snapshot({}, { unsaved: true }));
    const text = () => first.querySelector('[data-testid="live-status"]')!.textContent;
    const saving = text();
    act(() => root!.render(<StatusBar config={config} session={{} as Session} snap={snapshot()} t={translator("en")} />));
    expect(text()).toBe(saving);
    expect(first.querySelector('[data-testid="connection"]')?.textContent).toBe("Saved");
    act(() => root!.render(<StatusBar config={config} session={{} as Session} snap={snapshot({}, { state: "reconnecting", editable: false })} t={translator("en")} />));
    expect(text()).toBe("Offline. Trying again…");
  });

  it("shows no terminal notice while the client reconnects", () => {
    const el = render(snapshot({}, { state: "reconnecting", editable: false }));
    expect(el.querySelector(".notice")).toBeNull();
  });

  it("warns about the token and the reload", () => {
    const el = render(snapshot({ tokenExpiring: true, reloadRequired: true }));
    expect(el.querySelector('[data-testid="notice-token-expiring"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="notice-reload-required"]')).not.toBeNull();
  });

  it("offers the two choices of a conflict to a writer and calls the API with each", async () => {
    const resolveConflict = vi.fn(async () => true);
    const el = render(snapshot({ conflict: { inConflict: true, saveStalled: false } }), { resolveConflict });
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="conflict-keep"]')!.click());
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="conflict-reload"]')!.click());
    expect(resolveConflict.mock.calls).toEqual([[true], [false]]);
  });

  it("offers no choice of a conflict to a reader", () => {
    const el = render(snapshot({ conflict: { inConflict: true, saveStalled: false } }, { canWrite: false, editable: false }));
    expect(el.querySelector('[data-testid="conflict-keep"]')).toBeNull();
    expect(el.querySelector('[data-testid="notice-conflict"]')).not.toBeNull();
  });

  it("shows a notice while the load of the file fails and the client tries again", () => {
    expect(render(snapshot({ seedFailed: true, seedStatus: 500 })).querySelector('[data-testid="notice-seed-failed"]')).not.toBeNull();
  });

  it("speaks French", () => {
    const el = render(snapshot(), {}, "fr");
    expect(el.querySelector('[data-testid="connection"]')?.textContent).toBe("Enregistré");
    expect(el.querySelector('[data-testid="users"]')?.textContent).toBe("Vous seul");
  });
});
