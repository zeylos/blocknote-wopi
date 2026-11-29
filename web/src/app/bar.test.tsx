// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { RelayStatus } from "../relay";
import { useTitleOutOfView } from "./barState";
import { readPanel, writePanel } from "./sidePanelState";
import { translator } from "./i18n";
import { fileNoticeLevel, noticeLevel } from "./noticeLevel";
import type { Config, Session, ShellSnapshot, ShellUser } from "./session";
import { StatusBar } from "./StatusBar";
import { initials, textOn, UserCircles } from "./userCircles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = translator("en");
const config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;

function snapshot(patch: Partial<ShellSnapshot> = {}): ShellSnapshot {
  const status: RelayStatus = { state: "synced", canWrite: true, syncer: true, editable: true, epoch: "e", gen: 1, reason: null, unacked: 0, pushBlocked: false, localUpdates: 0, unsaved: false };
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
  vi.unstubAllGlobals();
});

const user = (name: string, colour = "#188038"): ShellUser => ({ id: name, name, colour });

describe("the initials", () => {
  it("takes one or two letters", () => {
    expect(initials("Alice")).toBe("A");
    expect(initials("alice martin")).toBe("AM");
    expect(initials("  Jean  Claude  Van Damme ")).toBe("JD");
    expect(initials("élodie")).toBe("É");
    expect(initials("𝒜lice")).toBe("𝒜");
    expect(initials("   ")).toBe("?");
  });

  it("keeps a decomposed letter and an emoji sequence whole", () => {
    expect(initials("E\u0301mile".normalize("NFD"))).toBe("\u00c9");
    expect(initials("E\u0301mile Zola".normalize("NFD"))).toBe("\u00c9Z");
    expect(initials("\u{1F469}\u200D\u{1F469}\u200D\u{1F467} Family")).toBe("\u{1F469}\u200D\u{1F469}\u200D\u{1F467}F");
    expect(initials("\u{1F1EB}\u{1F1F7}")).toBe("\u{1F1EB}\u{1F1F7}");
    expect(initials("Zoe")).toBe("Z");
    expect(initials("")).toBe("?");
    expect(initials(" \t\n ")).toBe("?");
  });

  it("chooses a text colour with a ratio of 4.5 or more", () => {
    expect(textOn("#188038")).toBe("#ffffff");
    expect(textOn("#d93025")).toBe("#ffffff");
    expect(textOn("#ffeb3b")).toBe("#1f2328");
    expect(textOn("#fff")).toBe("#1f2328");
    expect(textOn("red")).toBe("#ffffff");
  });
});

describe("the user circles", () => {
  const render = (users: ShellUser[]) => {
    act(() => root.render(<UserCircles users={users} t={t} />));
    return host.querySelector<HTMLElement>('[data-testid="users"]')!;
  };

  it("shows nothing visible and the text Only you when the user is alone", () => {
    const list = render([]);
    expect(list.textContent).toBe("Only you");
    expect(list.querySelectorAll(".user-circle")).toHaveLength(0);
    expect(list.querySelector('[data-testid="users-none"]')?.className).toContain("visually-hidden");
  });

  it("gives each user a circle with the name as title and as text", () => {
    const list = render([user("Carol Danvers", "#c2185b"), user("Alice")]);
    const items = list.querySelectorAll<HTMLElement>('[data-testid="user"]');
    expect(items).toHaveLength(2);
    expect(items[0]!.title).toBe("Carol Danvers");
    expect(items[0]!.querySelector<HTMLElement>(".user-circle")!.dataset.initials).toBe("CD");
    expect(items[0]!.querySelector<HTMLElement>(".user-circle")!.style.backgroundColor).not.toBe("");
    expect(list.textContent).toBe("Carol DanversAlice");
  });

  it("shows four circles and one plus circle for the others", () => {
    const names = ["Ann", "Ben", "Cid", "Dee", "Eve", "Fay"];
    const list = render(names.map((name) => user(name)));
    expect(list.querySelectorAll('[data-testid="user"]')).toHaveLength(4);
    const more = list.querySelector<HTMLElement>('[data-testid="users-more"]')!;
    expect(more.querySelector<HTMLElement>(".user-circle")!.dataset.initials).toBe("+2");
    expect(more.title).toBe("Eve, Fay");
    expect(render(names.slice(0, 4).map((name) => user(name))).querySelector('[data-testid="users-more"]')).toBeNull();
  });

  it("uses a singular text for exactly one more user, in each language", () => {
    const names = ["Ann", "Ben", "Cid", "Dee", "Eve"];
    expect(render(names.map((name) => user(name))).querySelector('[data-testid="users-more"]')!.textContent).toBe("1 more user: Eve");
    act(() => root.render(<UserCircles users={names.map((name) => user(name))} t={translator("fr")} />));
    expect(host.querySelector('[data-testid="users-more"]')!.textContent).toBe("1 autre utilisateur : Eve");
    act(() => root.render(<UserCircles users={[...names, "Fay"].map((name) => user(name))} t={translator("fr")} />));
    expect(host.querySelector('[data-testid="users-more"]')!.textContent).toBe("2 autres utilisateurs : Eve, Fay");
  });
});

describe("the bar", () => {
  const render = (props: Partial<Parameters<typeof StatusBar>[0]> = {}, snap = snapshot()) => {
    act(() => root.render(<StatusBar config={config} session={{} as Session} snap={snap} t={t} {...props} />));
    return host;
  };
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("has no mode toggle and no table of contents button by default", () => {
    render();
    expect(q("mode-toggle")).toBeNull();
    expect(q("toc-toggle")).toBeNull();
  });

  it("shows the modify toggle and reports the change", () => {
    const onChange = vi.fn();
    render({ reading: { value: false, onChange } });
    act(() => q("mode-toggle")!.click());
    expect(onChange).toHaveBeenCalledWith(true);
    render({ reading: { value: true, onChange } });
    act(() => q("mode-toggle")!.click());
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ["en", false, "Editing", "Editing, switch to read-only", "Switch to read-only"],
    ["en", true, "Read-only", "Read-only, switch to editing", "Switch to editing"],
    ["fr", false, "Édition", "Édition, passer en lecture seule", "Passer en lecture seule"],
    ["fr", true, "Lecture seule", "Lecture seule, passer en édition", "Passer en édition"],
  ] as const)("names the modify toggle in %s with reading view %s", (locale, value, text, name, title) => {
    render({ reading: { value, onChange: () => undefined }, t: translator(locale) });
    const toggle = q("mode-toggle")!;
    const label = q("mode-label")!;
    expect(label.textContent).toBe(text);
    expect(label.hasAttribute("aria-hidden")).toBe(false);
    expect(toggle.getAttribute("aria-label")).toBe(name);
    expect(name.startsWith(text)).toBe(true);
    expect(toggle.title).toBe(title);
    expect(toggle.hasAttribute("aria-pressed")).toBe(false);
    expect(toggle.dataset.reading).toBe(String(value));
  });

  it("keeps the icon of each mode next to the text", () => {
    render({ reading: { value: false, onChange: () => undefined } });
    const edit = q("mode-toggle")!.querySelector("svg")!.innerHTML;
    render({ reading: { value: true, onChange: () => undefined } });
    expect(q("mode-toggle")!.querySelector("svg")!.innerHTML).not.toBe(edit);
    expect(q("mode-toggle")!.querySelectorAll("svg")).toHaveLength(1);
  });

  it("does not change the status label when the reading view is on", () => {
    render({ reading: { value: false, onChange: () => undefined } });
    const before = q("connection")!.textContent;
    render({ reading: { value: true, onChange: () => undefined } });
    expect(q("connection")!.textContent).toBe(before);
    expect(q("connection")!.dataset.state).toBe("saved");
  });

  it("shows the table of contents button with its state and a name in each language", () => {
    const onChange = vi.fn();
    render({ toc: { open: true, onChange } });
    expect(q("toc-toggle")!.getAttribute("aria-pressed")).toBe("true");
    expect(q("toc-toggle")!.getAttribute("aria-label")).toBe("Table of contents");
    act(() => q("toc-toggle")!.click());
    expect(onChange).toHaveBeenCalledWith(false);
    render({ toc: { open: false, onChange }, t: translator("fr") });
    expect(q("toc-toggle")!.getAttribute("aria-label")).toBe("Table des matières");
  });

  it("disables the modify toggle while a file action runs, and enables it after", async () => {
    const print = await import("./file/print");
    let finish: () => void = () => undefined;
    vi.spyOn(print, "printPage").mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const onChange = vi.fn();
    render({
      reading: { value: false, onChange },
      file: { profile: { id: "md" } as never, editor: {} as never, editable: true, assets: undefined, locale: "en", fileName: "notes.md" },
    });
    expect(q("mode-toggle")!.hasAttribute("disabled")).toBe(false);
    act(() => q("file-menu")!.click());
    await act(async () => q("file-print")!.click());
    const toggle = q("mode-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("Switch to read-only");
    act(() => toggle.click());
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => finish());
    expect((q("mode-toggle") as HTMLButtonElement).disabled).toBe(false);
    vi.restoreAllMocks();
  });

  it("keeps the modify toggle disabled until the last file action ends, also after the menu was mounted again", async () => {
    const print = await import("./file/print");
    const finish: (() => void)[] = [];
    vi.spyOn(print, "printPage").mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));
    const file = { profile: { id: "md" } as never, editor: {} as never, editable: true, assets: undefined, locale: "en" as const, fileName: "notes.md" };
    const props = { reading: { value: false, onChange: vi.fn() } };
    const toggle = () => q("mode-toggle") as HTMLButtonElement;
    render({ ...props, file });
    act(() => q("file-menu")!.click());
    await act(async () => q("file-print")!.click());
    render({ ...props, file: null });
    render({ ...props, file });
    act(() => q("file-menu")!.click());
    await act(async () => q("file-print")!.click());
    expect(finish).toHaveLength(2);
    expect(toggle().disabled).toBe(true);
    await act(async () => finish[0]!());
    expect(toggle().disabled).toBe(true);
    await act(async () => finish[1]!());
    expect(toggle().disabled).toBe(false);
    vi.restoreAllMocks();
  });

  it("gives the notice of a file action the level of its outcome", () => {
    expect(fileNoticeLevel({ details: [] })).toBe("info");
    expect(fileNoticeLevel({ details: ["A loss."] })).toBe("caution");
    expect(fileNoticeLevel({ details: [], reason: "failed" })).toBe("error");
    expect(fileNoticeLevel({ details: ["The reason."], reason: "too-large" })).toBe("error");
  });

  it("hides the name in the bar until the large title is out of view", () => {
    render({ titleShown: false });
    expect(q("bar-file-name")!.getAttribute("aria-hidden")).toBe("true");
    expect(q("bar-file-name")!.dataset.shown).toBe("false");
    render({ titleShown: true });
    expect(q("bar-file-name")!.getAttribute("aria-hidden")).toBe("false");
    expect(q("bar-file-name")!.textContent).toBe("notes.md");
  });

  it("names the three-dots menu button", () => {
    render({ file: { profile: { id: "md" } as never, editor: {} as never, editable: true, assets: undefined, locale: "en", fileName: "notes.md" } });
    expect(q("file-menu")!.title).toBe("File");
    expect(q("file-menu")!.textContent).toBe("File");
  });

  it("marks each notice with its level and a Close icon button with a name", () => {
    render({}, snapshot({ mediaDropped: true, tokenExpiring: true, pasteNotice: "plain" }));
    expect(q("notice-media-dropped")!.classList.contains("notice-level-caution")).toBe(true);
    expect(q("notice-paste-plain")!.classList.contains("notice-level-info")).toBe(true);
    const close = q("media-close")!;
    expect(close.textContent).toBe("Close");
    expect(close.title).toBe("Close");
  });
});

describe("the level of a notice", () => {
  it("maps each kind to a level", () => {
    expect(["fatal", "document-damaged", "push-invalid", "save-refused", "discarded", "file-too-large"].map(noticeLevel)).toEqual(Array(6).fill("error"));
    expect(["conflict", "save-stalled", "push-blocked", "token-expiring", "check-readonly", "media-dropped", "image-image-svg", "paste-refused", "unknown-kind"].map(noticeLevel)).toEqual(Array(9).fill("caution"));
    expect(["check-mild", "check-accepted", "paste-plain"].map(noticeLevel)).toEqual(Array(3).fill("info"));
  });
});

describe("the state of the side panel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("is closed by default and keeps the last choice", () => {
    expect(readPanel()).toBeNull();
    writePanel("toc");
    expect(readPanel()).toBe("toc");
    expect(localStorage.getItem("blocknote-wopi.panel")).toBe("toc");
    writePanel(null);
    expect(readPanel()).toBeNull();
    localStorage.setItem("blocknote-wopi.panel", "unknown");
    expect(readPanel()).toBeNull();
  });

  it("survives a storage that throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(readPanel()).toBeNull();
    expect(() => writePanel("toc")).not.toThrow();
  });
});

describe("the visibility of the title in the bar", () => {
  function Probe() {
    const ref = useRef<HTMLDivElement>(null);
    const out = useTitleOutOfView(ref);
    return <div ref={ref} data-out={out} data-testid="probe" />;
  }

  it("shows the name always when the browser has no IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    act(() => root.render(<Probe />));
    expect(host.querySelector<HTMLElement>('[data-testid="probe"]')!.dataset.out).toBe("true");
  });

  it("follows the observer", () => {
    let callback: IntersectionObserverCallback = () => undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    act(() => root.render(<Probe />));
    const probe = () => host.querySelector<HTMLElement>('[data-testid="probe"]')!.dataset.out;
    expect(probe()).toBe("false");
    act(() => callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver));
    expect(probe()).toBe("true");
    act(() => callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
    expect(probe()).toBe("false");
    act(() => root.render(<div />));
    expect(disconnect).toHaveBeenCalled();
  });
});
