// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { RelayStatus } from "../relay";
import type { CheckResult } from "../profiles";
import { translator } from "./i18n";
import type { CheckState, Config, Session, ShellSnapshot } from "./session";
import { StatusBar, connectionLabel } from "./StatusBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;

function snapshot(check: Partial<CheckState>, canWrite = true): ShellSnapshot {
  const status = { state: "synced", canWrite, syncer: true, editable: canWrite, epoch: "e", gen: 1, reason: null, unacked: 0, pushBlocked: false, localUpdates: 0, unsaved: false } as RelayStatus;
  return {
    status,
    doc: new Y.Doc(),
    docId: 1,
    ready: true,
    refusal: null,
    localRefusal: null,
    check: { result: null, accepted: null, locked: false, noticeClosed: false, ...check },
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
  };
}

const item = (n: number) => ({ kind: "columns", line: n }) as const;
const risky = (count: number, total = count): CheckResult => ({ class: "risky", items: Array.from({ length: count }, (_, i) => item(i + 1)), total });

describe("the notices of the check at open", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  function render(snap: ShellSnapshot, session: Partial<Session> = {}, locale: "en" | "fr" = "en"): HTMLElement {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<StatusBar config={config} session={session as Session} snap={snap} t={translator(locale)} />));
    return host;
  }
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

  it("shows nothing for a file with no change", () => {
    const el = render(snapshot({}));
    expect(el.querySelector('[class*="notice"]')).toBeNull();
  });

  it("names the changes, says what the button means, and gives a writer the button", () => {
    const accept = vi.fn();
    const el = render(snapshot({ result: risky(2), locked: true }), { acceptChanges: accept });
    const notice = q(el, "notice-check-readonly")!;
    expect(notice.textContent).toContain("opens read-only");
    expect(el.querySelectorAll('[data-testid="check-item"]')).toHaveLength(2);
    expect(q(el, "check-item")?.textContent).toBe("A table near line 1 has a row that is longer than its header. The editor adds a column.");
    expect(notice.textContent).toContain("If you edit this file, the editor writes it again and these parts change.");
    expect(q(el, "check-more")).toBeNull();
    const button = q(el, "check-accept") as HTMLButtonElement;
    expect(button.textContent).toBe("Edit anyway");
    act(() => button.click());
    expect(accept).toHaveBeenCalledOnce();
  });

  it("says `and N more` after five entries", () => {
    const el = render(snapshot({ result: risky(5, 12), locked: true }));
    expect(el.querySelectorAll('[data-testid="check-item"]')).toHaveLength(5);
    expect(q(el, "check-more")?.textContent).toBe("and 7 more");
  });

  it("gives a reader the message and no button", () => {
    const el = render(snapshot({ result: risky(1), locked: true }, false));
    expect(q(el, "notice-check-readonly")).not.toBeNull();
    expect(q(el, "check-accept")).toBeNull();
    expect(q(el, "notice-check-readonly")?.textContent).not.toContain("If you edit this file");
  });

  it("gives the reason `could not check` for an unchecked file, with the button for a writer", () => {
    const el = render(snapshot({ result: { class: "unchecked", reason: "too-slow" }, locked: true }));
    expect(q(el, "notice-check-readonly")?.textContent).toContain("could not check this file");
    expect(q(el, "check-item")).toBeNull();
    expect(q(el, "check-accept")).not.toBeNull();
  });

  it("shows a notice that the user can close for a mild change", () => {
    const close = vi.fn();
    const mild: CheckResult = { class: "mild", items: [{ kind: "align-left", line: 4 }], total: 1 };
    const el = render(snapshot({ result: mild }), { dismissCheckNotice: close });
    expect(q(el, "notice-check-mild")?.textContent).toContain("In a table near line 4, a left alignment becomes the default alignment.");
    expect(q(el, "check-accept")).toBeNull();
    act(() => (q(el, "check-close") as HTMLButtonElement).click());
    expect(close).toHaveBeenCalledOnce();
    act(() => root!.unmount());
    expect(q(render(snapshot({ result: mild, noticeClosed: true })), "notice-check-mild")).toBeNull();
  });

  it("tells another user that a writer accepted, and tells nobody else", () => {
    const accepted = { id: "other", name: "Bea" };
    const el = render(snapshot({ result: risky(1), accepted }));
    expect(q(el, "notice-check-accepted")?.textContent).toContain("Bea chose to edit this file.");
    expect(q(el, "check-close")).not.toBeNull();
    act(() => root!.unmount());
    expect(q(render(snapshot({ result: risky(1), accepted: { id: "u", name: "U" } })), "notice-check-accepted")).toBeNull();
    act(() => root!.unmount());
    expect(q(render(snapshot({ result: risky(1), accepted, noticeClosed: true })), "notice-check-accepted")).toBeNull();
  });

  it("is read-only in the label while the check locks the document", () => {
    expect(connectionLabel(snapshot({ result: risky(1), locked: true }))).toBe("read-only");
    expect(connectionLabel(snapshot({ result: risky(1), accepted: { id: "u", name: "U" } }))).toBe("saved");
  });

  it("writes French text", () => {
    const el = render(snapshot({ result: { class: "risky", items: [{ kind: "structure", line: 12, from: "list", to: "paragraph" }], total: 6 }, locked: true }), {}, "fr");
    expect(q(el, "check-item")?.textContent).toBe("Une liste près de la ligne 12 devient du texte simple.");
    expect(q(el, "check-more")?.textContent).toBe("et 5 de plus");
    expect(q(el, "check-accept")?.textContent).toBe("Modifier quand même");
    expect(q(el, "notice-check-readonly")?.textContent).toContain("Si vous modifiez ce fichier, l'éditeur l'écrit de nouveau et ces éléments changent.");
  });
});
