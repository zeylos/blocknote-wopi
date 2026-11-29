// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { RelayStatus } from "../relay";
import { dictionaryKeys, translator, type TextKey } from "./i18n";
import { reasonNotice, saveBlocked } from "./saveReason";
import type { Config, Session, ShellSnapshot } from "./session";
import { StatusBar, connectionLabel } from "./StatusBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;

function snapshot(conflict: ShellSnapshot["conflict"], statusPatch: Partial<RelayStatus> = {}): ShellSnapshot {
  const status: RelayStatus = { state: "synced", canWrite: true, syncer: true, editable: true, epoch: "e", gen: 1, reason: null, unacked: 0, pushBlocked: false, localUpdates: 0, unsaved: false, ...statusPatch };
  return {
    status,
    doc: new Y.Doc(),
    docId: 1,
    ready: true,
    refusal: null,
    localRefusal: null,
    check: { result: null, accepted: null, locked: false, noticeClosed: false },
    users: [],
    reloadRequired: false,
    tokenExpiring: false,
    conflict,
    seedFailed: false,
    seedStatus: null,
    saveRefused: null,
    mediaDropped: false,
    pasteNotice: null,
    imageNotice: null,
    imageNoticeDetail: null,
    discarded: [],
    close: null,
  };
}

const NEW_KEYS: TextKey[] = [
  "conflictForeignLock",
  "conflictForeignLockReadOnly",
  "saveNoWriteAccess",
  "saveAccessLost",
  "saveTooLarge",
  "saveHostError",
  "pushUnreachable",
  "pushNoWrite",
];

describe("reasonNotice", () => {
  const rows = [
    ["host-changed", true, "conflict", "conflict", false],
    ["foreign-lock", true, "conflict", "conflictForeignLock", false],
    ["no-write-access", false, "save-stalled", "saveNoWriteAccess", true],
    ["access-lost", false, "save-stalled", "saveAccessLost", true],
    ["too-large", false, "save-stalled", "saveTooLarge", true],
    ["host-error", false, "save-stalled", "saveHostError", false],
  ] as const;

  it.each(rows)("%s gives the text and the controls", (reason, inConflict, kind, key, copy) => {
    const notice = reasonNotice({ inConflict, saveStalled: !inConflict, reason });
    expect(notice).toMatchObject({ kind, key, copy });
  });

  it("gives the old texts when the server sends no reason", () => {
    expect(reasonNotice({ inConflict: true, saveStalled: false })).toMatchObject({ kind: "conflict", key: "conflict" });
    expect(reasonNotice({ inConflict: false, saveStalled: true })).toMatchObject({ kind: "save-stalled", key: "saveStalled" });
    expect(reasonNotice({ inConflict: false, saveStalled: false })).toBeNull();
    expect(saveBlocked({ inConflict: false, saveStalled: false })).toBe(false);
  });

  it("gives the generic text for a reason that the page does not know", () => {
    expect(reasonNotice({ inConflict: false, saveStalled: true, reason: "future" })).toMatchObject({ kind: "save-stalled", key: "saveStalled" });
    expect(reasonNotice({ inConflict: true, saveStalled: false, reason: "future" })).toMatchObject({ kind: "conflict", key: "conflict" });
  });

  it("gives no choice for a conflict reason with no conflict", () => {
    expect(reasonNotice({ inConflict: false, saveStalled: false, reason: "foreign-lock" })).toMatchObject({ kind: "save-stalled", key: "saveStalled" });
  });

  it("blocks the label for each reason", () => {
    for (const [reason] of rows) expect(saveBlocked({ inConflict: false, saveStalled: false, reason })).toBe(true);
  });
});

describe("the notices of a reason and of a push failure", () => {
  let host: HTMLElement | undefined;
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  function render(snap: ShellSnapshot, locale: "en" | "fr" = "en", session: Partial<Session> = {}): HTMLElement {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<StatusBar config={config} session={session as Session} snap={snap} t={translator(locale)} />));
    return host;
  }

  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

  it("has an English and a French text for each new key", () => {
    for (const key of NEW_KEYS) {
      expect(dictionaryKeys).toContain(key);
      expect(translator("en")(key).length).toBeGreaterThan(20);
      expect(translator("fr")(key)).not.toBe(translator("en")(key));
    }
  });

  it("host-changed shows the choice of the present conflict notice", () => {
    const el = render(snapshot({ inConflict: true, saveStalled: false, reason: "host-changed" }));
    expect(q(el, "notice-conflict")?.textContent).toContain("The file changed outside the editor");
    expect(q(el, "conflict-keep")).not.toBeNull();
    expect(q(el, "conflict-reload")).not.toBeNull();
  });

  it("foreign-lock names the lock and keeps both choices", () => {
    const el = render(snapshot({ inConflict: true, saveStalled: false, reason: "foreign-lock" }));
    expect(q(el, "notice-conflict")?.textContent).toContain("Another program locks the file");
    expect(q(el, "conflict-keep")).not.toBeNull();
    expect(q(el, "conflict-reload")).not.toBeNull();
  });

  it("foreign-lock gives a reader no choice", () => {
    const el = render(snapshot({ inConflict: true, saveStalled: false, reason: "foreign-lock" }, { canWrite: false, editable: false }));
    expect(q(el, "notice-conflict")?.textContent).toContain("A writer must choose");
    expect(q(el, "conflict-keep")).toBeNull();
  });

  it("access-lost shows the text of the design and a copy button, and no choice", () => {
    const el = render(snapshot({ inConflict: false, saveStalled: true, reason: "access-lost" }));
    expect(q(el, "notice-save-stalled")?.textContent).toContain(
      "The server cannot save. Your session ended, or you lost access to the file (for example, the file is in the trash). Copy your changes.",
    );
    expect(q(el, "copy-version")).not.toBeNull();
    expect(q(el, "conflict-keep")).toBeNull();
  });

  it.each([
    ["no-write-access", "The host refuses to save the file", true],
    ["too-large", "The host refuses the size of the file", true],
    ["host-error", "The host does not answer", false],
  ])("%s shows its text in the place of the save-stalled notice", (reason, text, copy) => {
    const el = render(snapshot({ inConflict: false, saveStalled: true, reason }));
    expect(q(el, "notice-save-stalled")?.textContent).toContain(text);
    expect(q(el, "notice-save-stalled")?.getAttribute("data-reason")).toBe(reason);
    expect(q(el, "copy-version") !== null).toBe(copy);
  });

  it("shows the notice of a reason with no stalled flag, and never says saved", () => {
    const snap = snapshot({ inConflict: false, saveStalled: false, reason: "host-error" });
    expect(q(render(snap), "notice-save-stalled")).not.toBeNull();
    expect(connectionLabel(snap)).toBe("not-saved");
  });

  it("never says saved or saving while a reason is set", () => {
    for (const reason of ["host-changed", "foreign-lock", "no-write-access", "access-lost", "too-large", "host-error", "future"]) {
      expect(connectionLabel(snapshot({ inConflict: false, saveStalled: false, reason }))).toBe("not-saved");
      expect(connectionLabel(snapshot({ inConflict: false, saveStalled: false, reason }, { unsaved: true }))).toBe("not-saved");
    }
  });

  it("shows the French text of a reason", () => {
    const el = render(snapshot({ inConflict: false, saveStalled: true, reason: "access-lost" }), "fr");
    expect(q(el, "notice-save-stalled")?.textContent).toContain("Le serveur ne peut pas enregistrer");
  });

  it("shows the generic text with no reason", () => {
    const el = render(snapshot({ inConflict: false, saveStalled: true }));
    expect(q(el, "notice-save-stalled")?.textContent).toBe("The editor cannot save the file now. It tries again.");
    expect(q(el, "notice-save-stalled")?.hasAttribute("data-reason")).toBe(false);
  });

  it("copies the text of the page from a reason notice", () => {
    const currentText = vi.fn(() => "my text");
    const el = render(snapshot({ inConflict: false, saveStalled: true, reason: "access-lost" }), "en", { currentText });
    act(() => q(el, "copy-version")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(currentText).toHaveBeenCalled();
  });

  it("shows the notice and the failure label when the server is unreachable, and no notice after", () => {
    const failing = snapshot({ inConflict: false, saveStalled: false }, { pushUnreachable: true, unsaved: true });
    const el = render(failing);
    expect(q(el, "notice-push-unreachable")?.textContent).toContain("The page cannot reach the server. Your changes are safe on this page. The page tries again.");
    expect(connectionLabel(failing)).toBe("not-saved");
    act(() => root?.unmount());
    host?.remove();
    const ok = snapshot({ inConflict: false, saveStalled: false }, { pushUnreachable: false, unsaved: true });
    expect(q(render(ok), "notice-push-unreachable")).toBeNull();
    expect(connectionLabel(ok)).toBe("saving");
  });

  it("shows the stop notice of a 403 on the push, in French too", () => {
    const snap = snapshot({ inConflict: false, saveStalled: false }, { pushStopped: "no-write-session" });
    expect(q(render(snap), "notice-push-no-write")?.textContent).toContain("your session cannot write");
    expect(connectionLabel(snap)).toBe("not-saved");
    act(() => root?.unmount());
    host?.remove();
    expect(q(render(snap, "fr"), "notice-push-no-write")?.textContent).toContain("votre session ne peut pas écrire");
  });
});
