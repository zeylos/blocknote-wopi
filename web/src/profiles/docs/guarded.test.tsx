// @vitest-environment jsdom
import katex from "katex";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CollabEditor } from "../../app/CollabEditor";
import { seedDocument } from "../../app/model";
import mermaid from "mermaid";
import { MAX_RENDER_MS, cleanSvg, drawDiagramSvg } from "./diagram";
import { withoutHandlers } from "./guards";
import { MARK_PREFIX, TRIP_PREFIX, drawBreaker, resetDrawBreaker, sourceHash } from "./drawMarks";
import { LIMITS } from "./limits";
import { Slot, configureFormulas, formulaRenderer } from "./formula-service";
import { SilentWorker, useInProcessFormulas } from "../../../tests/docs/support/formulaWorker";
import { resetNearObserver } from "./near";
import { installDomPolyfills } from "../../../tests/markdown/support/dom";
import { profile } from "../../../tests/docs/support/profile";


(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

let root: Root;
let host: HTMLElement;
beforeAll(async () => {
  await profile.load?.();
});
beforeEach(() => {
  localStorage.clear();
  resetDrawBreaker();
  useInProcessFormulas();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetNearObserver();
});

const settle = async () => {
  for (let i = 0; i < 12; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
};

function mount(blocks: unknown[], locale: "en" | "fr" = "en") {
  const doc = new Y.Doc();
  // The seed skips the parse: a user can type what the parse refuses.
  seedDocument(profile, doc, { ok: true, blocks: blocks as never, meta: {} });
  act(() => root.render(<CollabEditor profile={profile} doc={doc} awareness={new Awareness(doc)} user={{ id: "u", name: "U" }} locale={locale} editable />));
  return doc;
}

const para = (...content: unknown[]) => ({ type: "paragraph", content });
const math = (content: string) => ({ type: "math", content });
const NESTED = "{".repeat(9000) + "x" + "}".repeat(9000);

// jsdom has no IntersectionObserver, so a node draws at once. A fake one lets a test choose the moment.
class FakeObserver {
  static all: FakeObserver[] = [];
  targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeObserver.all.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  show() {
    const entries = [...this.targets].map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry);
    act(() => this.callback(entries, this as unknown as IntersectionObserver));
  }
}
function lazyBrowser() {
  FakeObserver.all = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
}

describe("the guard of a formula", () => {
  it("draws a formula inside the limits", async () => {
    mount([para(math("x^2")), { type: "mathBlock", content: [{ type: "text", text: "\\frac{a}{b}" }] }]);
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(2);
    expect(host.querySelector(".bn-guard-fallback")).toBeNull();
  });

  it("shows the source and a notice for an inline formula of 9000 nested groups, and does not call KaTeX with it", async () => {
    const render = vi.spyOn(katex, "renderToString");
    mount([para(math(NESTED))]);
    await settle();
    expect(host.querySelector(".katex")).toBeNull();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("This formula is too large to show");
    expect(host.querySelector(".bn-guard-source")?.textContent?.startsWith("{{{{")).toBe(true);
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
    expect(render.mock.calls.some(([source]) => source === NESTED)).toBe(false);
  });

  it("does the same for a math block above the length limit, in French when the editor is French", async () => {
    mount([{ type: "mathBlock", content: [{ type: "text", text: "x+".repeat(60_000) }] }, para({ type: "text", text: "after" })], "fr");
    await settle();
    expect(host.querySelector(".katex")).toBeNull();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("Cette formule est trop grande pour être affichée");
    expect(host.textContent).toContain("after");
  });

  it("keeps the fallback small: the page holds only the start of a long source", async () => {
    mount([{ type: "mathBlock", content: [{ type: "text", text: "x+".repeat(60_000) }] }]);
    await settle();
    expect(host.querySelector(".bn-guard-source")?.textContent?.length).toBeLessThan(700);
  });
});

describe("a formula that defines a macro", () => {
  const BOMB = `\\def\\x{${"x".repeat(250)}}${"\\x".repeat(125)}`;

  it("shows the source and a notice, in English and in French, and does not call KaTeX with it", async () => {
    const render = vi.spyOn(katex, "renderToString");
    mount([para(math(BOMB)), { type: "mathBlock", content: [{ type: "text", text: "\\gdef\\a{b}\\a" }] }]);
    await settle();
    expect(host.querySelector(".katex")).toBeNull();
    expect([...host.querySelectorAll(".bn-guard-notice")].map((el) => el.textContent)).toEqual(Array(2).fill("This formula defines a macro. The page does not draw it."));
    expect(host.querySelector(".bn-guard-source")?.textContent?.startsWith("\\def")).toBe(true);
    expect(render.mock.calls.some(([source]) => /\\g?def/.test(source))).toBe(false);
    act(() => root.unmount());
    root = createRoot(host);
    mount([para(math("\\newcommand{\\a}{b}\\a"))], "fr");
    await settle();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("Cette formule définit une macro. La page ne la dessine pas.");
  });

  it("opens fast: twenty bombs in one paragraph", async () => {
    const started = performance.now();
    mount([para(...Array.from({ length: 20 }, () => math(BOMB)))]);
    await settle();
    expect(host.querySelectorAll(".bn-guard-notice").length).toBe(20);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("the memo of the render", () => {
  it("calls KaTeX one time for a source that the editor renders again", async () => {
    const render = vi.spyOn(katex, "renderToString");
    mount([para(math("a+b"), math("a+b")), { type: "mathBlock", content: [{ type: "text", text: "a+b" }] }]);
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(3);
    // One call for the inline source and one for the block source: the display mode is part of the key.
    expect(render.mock.calls.filter(([source]) => source === "a+b").length).toBe(2);
  });
});

// A view that throws: the request of the node throws when the source holds BOOM.
function breakViewsOf(marker: string): void {
  const real = Slot.prototype.want;
  vi.spyOn(Slot.prototype, "want").mockImplementation(function (this: Slot, source: string, inline: boolean) {
    if (source.includes(marker)) throw new RangeError("Maximum call stack size exceeded");
    real.call(this, source, inline);
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
}

describe("the boundary around a node", () => {
  it("shows a notice and the editable source when the view of a formula throws, and never reaches the editor root", async () => {
    breakViewsOf("BOOM");
    mount([para({ type: "text", text: "before " }, math("BOOM"), { type: "text", text: " after" }), { type: "mathBlock", content: [{ type: "text", text: "BOOM" }] }, para(math("y"))]);
    await settle();
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
    const notices = [...host.querySelectorAll(".bn-guard-notice")].map((el) => el.textContent);
    expect(notices).toEqual(["This formula cannot be shown", "This formula cannot be shown"]);
    expect(host.querySelectorAll(".katex").length).toBe(1);
    expect(host.textContent).toContain("before");
    expect(host.textContent).toContain("BOOM");
  });

  it("shows the preview error, and no crash, for a source that makes KaTeX throw an error that is not a ParseError", async () => {
    mount([para(math("\\begin{subarray}\\\\\\end{subarray}")), { type: "mathBlock", content: [{ type: "text", text: "\\begin{subarray}\\\\\\end{subarray}" }] }, para(math("y"))]);
    await settle();
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
    expect(host.querySelectorAll(".bn-preview-placeholder-error").length).toBe(2);
    expect(host.querySelectorAll(".katex").length).toBe(1);
  });

  it("draws the node again after the source changes", async () => {
    breakViewsOf("BOOM");
    const doc = mount([{ type: "mathBlock", content: [{ type: "text", text: "BOOM" }] }]);
    await settle();
    expect(host.querySelector(".bn-guard-notice")).not.toBeNull();
    const fragment = doc.getXmlFragment("blocknote");
    const textNode = (function find(node: Y.XmlElement | Y.XmlText | Y.XmlFragment): Y.XmlText | null {
      if (node instanceof Y.XmlText) return node;
      for (const child of node.toArray()) {
        const found = find(child as Y.XmlElement);
        if (found) return found;
      }
      return null;
    })(fragment)!;
    act(() => {
      doc.transact(() => {
        textNode.delete(0, textNode.length);
        textNode.insert(0, "x^2");
      });
    });
    await settle();
    expect(host.querySelector(".bn-guard-notice")).toBeNull();
    expect(host.querySelector(".katex")).not.toBeNull();
  });
});

const PHANTOM = (n: number) => `\\vphantom{\\begin{matrix}${"&".repeat(160)}\\end{matrix}}_{${n}}`;
const BUDGET_NOTICE = "The page shows too many formulas. This one is shown as text.";
const markupInDom = () => [...host.querySelectorAll(".katex")].reduce((sum, el) => sum + el.parentElement!.innerHTML.length, 0);

describe("the budget of the drawn formulas, in the view", () => {
  it("draws at most the budget of the 250 vphantom formulas, and shows the others as text with the notice", async () => {
    const budget = 1_000_000;
    useInProcessFormulas({ budgetChars: budget, flushCount: 1_000, flushChars: 1e9 });
    mount([para(...Array.from({ length: 250 }, (_, i) => math(PHANTOM(i))))]);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 3_000))));
    const drawn = host.querySelectorAll(".katex").length;
    expect(drawn).toBeGreaterThan(3);
    expect(drawn).toBeLessThan(20);
    expect(markupInDom()).toBeLessThanOrEqual(budget);
    expect(formulaRenderer().budgetUsed).toBeLessThanOrEqual(budget);
    const notices = [...host.querySelectorAll(".bn-guard-notice")].map((el) => el.textContent);
    expect(notices.length).toBe(250 - drawn);
    expect(new Set(notices)).toEqual(new Set([BUDGET_NOTICE]));
    expect(host.querySelectorAll(".bn-guard-source").length).toBe(250 - drawn);
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
  }, 20_000);

  it("shows the notice of the budget in French", async () => {
    useInProcessFormulas({ budgetChars: 1_000 });
    mount([para(math("x^2"), math("y^2"))], "fr");
    await settle();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("La page affiche trop de formules. Celle-ci est affichée comme texte.");
  });

  it("gives the markup of a node back when it goes far, and the node shows the source in the cheap placeholder", async () => {
    lazyBrowser();
    mount([para(math("a+b")), para(math("c+d"))]);
    await settle();
    await vi.waitFor(() => expect(FakeObserver.all[1]?.targets.size).toBe(2));
    const [near, keep] = FakeObserver.all;
    const fire = (observer: FakeObserver | undefined, target: Element, visible: boolean) =>
      act(() => observer!.callback([{ target, isIntersecting: visible } as IntersectionObserverEntry], observer as unknown as IntersectionObserver));
    const byText = (text: string) => [...near!.targets].find((target) => target.textContent?.includes(text))!;
    const [first, second] = [byText("a+b"), byText("c+d")];
    for (const target of [first, second]) {
      fire(near, target, true);
      fire(keep, target, true);
    }
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(2);
    const used = formulaRenderer().budgetUsed;
    expect(used).toBeGreaterThan(0);
    // Out of the near zone but inside the keep zone: the drawing stays.
    fire(near, first!, false);
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(2);
    // Out of the keep zone: the markup goes back.
    fire(keep, first!, false);
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(1);
    expect(formulaRenderer().budgetUsed).toBeLessThan(used);
    expect([...host.querySelectorAll(".bn-guard-lazy")].map((el) => el.textContent)).toEqual(["a+b"]);
    // It comes back near: it draws again.
    fire(near, first!, true);
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(2);
  });

  it("withdraws the request of a node that leaves the near zone before its turn", async () => {
    lazyBrowser();
    const sent: string[] = [];
    configureFormulas({
      createWorker: () => {
        const made = new SilentWorker(() => true);
        made.postMessage = (request) => void sent.push(request.source);
        return made;
      },
      timeoutMs: 150,
    });
    mount([para(math("a+b")), para(math("c+d"))]);
    await settle();
    await vi.waitFor(() => expect(FakeObserver.all[0]?.targets.size).toBe(2));
    const [near] = FakeObserver.all;
    const targets = [...near!.targets];
    act(() => near!.callback(targets.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry), near as unknown as IntersectionObserver));
    await vi.waitFor(() => expect(sent.length).toBe(1));
    // The first request waits at the worker. The node of the second one leaves before its turn.
    const [other] = targets.filter((target) => !target.textContent?.includes(sent[0]!));
    act(() => near!.callback([{ target: other!, isIntersecting: false } as IntersectionObserverEntry], near as unknown as IntersectionObserver));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 500))));
    expect(sent).toHaveLength(1);
  });
});

describe("a formula that takes too long, in the view", () => {
  it("shows the notice, ends the worker one time, and draws the formulas that follow with a new worker", async () => {
    const made: SilentWorker[] = [];
    configureFormulas({
      createWorker: () => {
        const worker = new SilentWorker((source) => source === "LOOP");
        made.push(worker);
        return worker;
      },
      timeoutMs: 80,
    });
    mount([para(math("LOOP"), math("x^2")), { type: "mathBlock", content: [{ type: "text", text: "\\frac{a}{b}" }] }, para({ type: "text", text: "after" })]);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 500))));
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("This formula takes too long to draw. The page shows it as text.");
    expect(host.querySelector(".bn-guard-source")?.textContent).toBe("LOOP");
    expect(host.querySelectorAll(".katex").length).toBe(2);
    // The nodes mount in any order: a new worker exists only when a formula waits after the slow one.
    expect(made.length).toBeGreaterThanOrEqual(1);
    expect(made[0]!.terminated).toBe(true);
    expect(formulaRenderer().terminated).toBe(1);
    expect(host.textContent).toContain("after");
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
  });

  it("shows the source and a notice, with no crash, when the browser has no worker", async () => {
    configureFormulas({
      createWorker: () => {
        throw new Error("no worker");
      },
    });
    mount([para(math("x^2")), { type: "mathBlock", content: [{ type: "text", text: "y^2" }] }]);
    await settle();
    expect([...host.querySelectorAll(".bn-guard-notice")].map((el) => el.textContent)).toEqual(Array(2).fill("This browser cannot draw formulas. This one is shown as text."));
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
  });
});

describe("the lazy draw", () => {
  it("shows the source in a placeholder first, and draws when the node comes near the visible part", async () => {
    lazyBrowser();
    const render = vi.spyOn(katex, "renderToString");
    mount([para(math("a+b")), { type: "mathBlock", content: [{ type: "text", text: "c+d" }] }]);
    await settle();
    expect(host.querySelector(".katex")).toBeNull();
    expect([...host.querySelectorAll(".bn-guard-lazy")].map((el) => el.textContent)).toEqual(["a+b", "c+d"]);
    // KaTeX ran for nothing but the empty source of the idle hook.
    expect(render.mock.calls.filter(([source]) => source !== "").length).toBe(0);
    for (const observer of FakeObserver.all) observer.show();
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(2);
    expect(host.querySelector(".bn-guard-lazy")).toBeNull();
  });

  it("draws a formula that is far away only when it comes near, and the others stay as text", async () => {
    lazyBrowser();
    mount([para(math("a")), para(math("b"))]);
    await settle();
    const [observer] = FakeObserver.all;
    const [first] = [...observer!.targets];
    act(() => observer!.callback([{ target: first!, isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver));
    await settle();
    expect(host.querySelectorAll(".katex").length).toBe(1);
    expect(host.querySelectorAll(".bn-guard-lazy").length).toBe(1);
  });

  it("makes no update of the document", async () => {
    lazyBrowser();
    const doc = mount([para(math("a")), { type: "diagram", content: [{ type: "text", text: "graph TD\nA-->B" }] }]);
    let updates = 0;
    doc.on("update", () => updates++);
    await settle();
    for (const observer of FakeObserver.all) observer.show();
    await settle();
    expect(updates).toBe(0);
  });
});

describe("a formula that a user types", () => {
  it("is drawn while the source is short and shows the notice when it grows above the limit, with no crash", async () => {
    const doc = mount([{ type: "mathBlock", content: [{ type: "text", text: "x" }] }]);
    await settle();
    expect(host.querySelector(".katex")).not.toBeNull();
    const textNode = doc.getXmlFragment("blocknote").toArray()[0] as Y.XmlElement;
    const inner = (function find(node: Y.XmlElement | Y.XmlText): Y.XmlText | null {
      if (node instanceof Y.XmlText) return node;
      for (const child of node.toArray()) {
        const found = find(child as Y.XmlElement);
        if (found) return found;
      }
      return null;
    })(textNode)!;
    act(() => {
      doc.transact(() => inner.insert(1, NESTED));
    });
    await settle();
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("This formula is too large to show");
  });
});

describe("the guard and the lazy draw of a diagram", () => {
  const diagram = (source: string) => ({ type: "diagram", content: [{ type: "text", text: source }] });

  it("does not call Mermaid for a source that is above the limit, and shows the source and a notice", async () => {
    const render = vi.spyOn(mermaid, "render");
    mount([diagram("graph TD\n" + "A-->B\n".repeat(LIMITS.maxDiagramLines + 5))]);
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("This diagram is too large to show");
    expect(host.querySelector(".bn-guard-source")?.textContent).toContain("A-->B");
  });

  it("gives a diagram with a double dollar sign to Mermaid, with no notice", async () => {
    const render = vi.spyOn(mermaid, "render").mockRejectedValue(new Error("stop"));
    mount([diagram("sequenceDiagram\n  Alice->>Bob: costs US$$5")]);
    await settle();
    expect(render).toHaveBeenCalled();
    expect(host.querySelector(".bn-guard-notice")).toBeNull();
  });

  it("does not draw a diagram that names an image, and says so in French", async () => {
    const render = vi.spyOn(mermaid, "render");
    mount([diagram('flowchart LR\n  A@{ img: "https://remote.example/shape.png", label: "x" } --> B')], "fr");
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("Ce diagramme demande une image ou un fichier. La page ne le dessine pas");
  });

  it("starts no Mermaid render before the node is near the visible part", async () => {
    lazyBrowser();
    const render = vi.spyOn(mermaid, "render").mockRejectedValue(new Error("stop"));
    mount([diagram("graph TD\nA-->B"), diagram("graph TD\nC-->D")]);
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".bn-guard-lazy").length).toBe(2);
    const [observer] = FakeObserver.all;
    const [first] = [...observer!.targets];
    act(() => observer!.callback([{ target: first!, isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 150))));
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("shows the notice for a render that takes too long, and keeps the editor", async () => {
    vi.spyOn(mermaid, "render").mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      mount([diagram("graph TD\nA-->B"), para({ type: "text", text: "after" })]);
      await act(async () => void (await vi.advanceTimersByTimeAsync(MAX_RENDER_MS + 500)));
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe(SLOW_NOTICE);
    expect(host.textContent).toContain("after");
  });

  it("shows a notice and the editable source when the render throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(mermaid, "parse").mockImplementation(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    mount([diagram("graph TD\nA-->B")]);
    await settle();
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
    expect(host.querySelector(".bn-preview-placeholder-error")).not.toBeNull();
  });
});

const TRIP_NOTICE = "The diagrams of this document are slow, and a draw can freeze the page. The page does not draw them by itself. A draw that you ask for can freeze the page again.";
const NO_STORE_NOTICE = "This browser cannot store a safety mark, and a draw can freeze the page. The page does not draw diagrams by itself.";
const SLOW_NOTICE = "This diagram takes too long to draw. The page stopped to wait for it.";
const busy = (ms: number): void => {
  for (const end = performance.now() + ms; performance.now() < end; );
};

describe("the breaker for a diagram draw that never ends or takes too long", () => {
  const diagram = (source: string) => ({ type: "diagram", content: [{ type: "text", text: source }] });
  const SOURCE = "graph TD\nA-->B";
  const OTHER = "graph TD\nC-->D";
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>ok</text></svg>';
  const marks = (): string[] => Object.keys(localStorage).filter((key) => key.startsWith(MARK_PREFIX));
  const tripped = (): boolean => localStorage.getItem(TRIP_PREFIX) !== null;
  const press = (testId: string) => act(() => (host.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click());
  const pastLimit = async (renders = 1) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => void (await vi.advanceTimersByTimeAsync((MAX_RENDER_MS + 500) * renders)));
    } finally {
      vi.useRealTimers();
    }
    await settle();
  };
  const finished = () => act(async () => void (await drawBreaker().idle()));

  beforeEach(() => {
    localStorage.clear();
    resetDrawBreaker();
    vi.spyOn(mermaid, "parse").mockResolvedValue(true as never);
    // jsdom has no layout: the trim of the SVG asks for a box.
    (SVGElement.prototype as unknown as { getBBox: () => object }).getBBox = () => ({ x: 0, y: 0, width: 10, height: 10 });
  });
  afterEach(() => {
    delete (SVGElement.prototype as unknown as { getBBox?: unknown }).getBBox;
    resetDrawBreaker();
  });

  it("writes the mark before the draw starts and removes it when the draw ends", async () => {
    let during: string[] = [];
    vi.spyOn(mermaid, "render").mockImplementation(async () => {
      during = marks();
      return { svg: SVG } as never;
    });
    mount([diagram(SOURCE)]);
    await settle();
    await finished();
    expect(during).toHaveLength(1);
    expect(marks()).toEqual([]);
    expect(tripped()).toBe(false);
    expect(host.querySelector('[role="img"]')).not.toBeNull();
  });

  it("runs the use of an export inside the measured draw, with the mark in place", async () => {
    vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    let during: string[] = [];
    const used = await drawDiagramSvg(SOURCE, undefined, async (svg) => {
      during = marks();
      return svg.length;
    });
    await drawBreaker().idle();
    expect(used).toBeGreaterThan(0);
    expect(during).toHaveLength(1);
    expect(marks()).toEqual([]);
  });

  it("gives null for an export when the use of the SVG throws, and leaves no mark and no trip", async () => {
    vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    const used = await drawDiagramSvg(SOURCE, undefined, async () => {
      throw new Error("decode");
    });
    await drawBreaker().idle();
    expect(used).toBeNull();
    expect(marks()).toEqual([]);
    expect(tripped()).toBe(false);
  });

  it("stops the draws of an export when its time budget is spent, and trips nothing", async () => {
    vi.spyOn(mermaid, "render").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { svg: SVG } as never;
    });
    const budget = { spentMs: 0, limitMs: 150 };
    let drawn = 0;
    for (let i = 0; i < 20; i++) {
      if ((await drawDiagramSvg(`graph TD; A${i}-->B`, undefined, async (svg) => svg.length, budget)) !== null) drawn++;
    }
    await drawBreaker().idle();
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(10);
    expect(budget.spentMs).toBeGreaterThanOrEqual(150);
    expect(tripped()).toBe(false);
  });

  it("removes the mark when the draw ends with an error, with no trip", async () => {
    vi.spyOn(mermaid, "render").mockRejectedValue(new Error("syntax"));
    mount([diagram(SOURCE)]);
    await settle();
    await finished();
    expect(marks()).toEqual([]);
    expect(tripped()).toBe(false);
  });

  it("removes the mark when the parse throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(mermaid, "parse").mockRejectedValue(new Error("syntax"));
    mount([diagram(SOURCE)]);
    await settle();
    await finished();
    expect(marks()).toEqual([]);
  });

  const stalling = () =>
    vi.spyOn(mermaid, "render").mockImplementation(async () => {
      busy(2100);
      return { svg: SVG } as never;
    });

  it("makes no trip for a render that waits for the time limit with no stall", async () => {
    vi.spyOn(mermaid, "render").mockImplementation(() => new Promise(() => undefined));
    mount([diagram(SOURCE), diagram(OTHER)]);
    await pastLimit(2);
    await finished();
    expect(tripped()).toBe(false);
    expect(marks()).toEqual([]);
    expect([...host.querySelectorAll(".bn-guard-notice")].map((n) => n.textContent)).toEqual([SLOW_NOTICE, SLOW_NOTICE]);
    expect(host.querySelector('[data-testid="diagram-draw"]')).toBeNull();
  });

  it("makes a trip when a draw stalls the thread above the threshold, and shows the notice and the two buttons", async () => {
    stalling();
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    await finished();
    await settle();
    expect(tripped()).toBe(true);
    expect(marks()).toEqual([]);
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe(TRIP_NOTICE);
    expect(host.querySelector('[data-testid="diagram-draw"]')?.textContent).toBe("Draw this diagram");
    expect(host.querySelector('[data-testid="diagram-draw-all"]')?.textContent).toBe("Draw the diagrams of this document again");
  });

  it("does not start a diagram that waits in the queue after a trip, and does not keep a mark for it", async () => {
    const render = stalling();
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    await finished();
    await settle();
    expect(render).toHaveBeenCalledTimes(1);
    expect([...host.querySelectorAll(".bn-guard-notice")].map((n) => n.textContent)).toEqual([TRIP_NOTICE]);
    expect(marks()).toEqual([]);
  });

  it("draws nothing by itself for a file with a trip, and shows the source", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    const render = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect([...host.querySelectorAll(".bn-guard-notice")].map((n) => n.textContent)).toEqual([TRIP_NOTICE, TRIP_NOTICE]);
    expect(host.querySelector(".bn-guard-source")?.textContent).toContain("A-->B");
    expect(host.querySelectorAll('[data-testid="diagram-draw"]')).toHaveLength(2);
  });

  it("draws one diagram after the button, with a mark, and keeps the trip", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    let during: string[] = [];
    const render = vi.spyOn(mermaid, "render").mockImplementation(async () => {
      during = marks();
      return { svg: SVG } as never;
    });
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    press("diagram-draw");
    await settle();
    await finished();
    expect(render).toHaveBeenCalledTimes(1);
    expect(during).toHaveLength(1);
    expect(host.querySelectorAll('[role="img"]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-testid="diagram-draw"]')).toHaveLength(1);
    expect(tripped()).toBe(true);
    expect(marks()).toEqual([]);
  });

  it("draws every diagram after the second control, and removes the trip", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    const render = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    press("diagram-draw-all");
    await act(async () => void (await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 4000, interval: 50 })));
    await finished();
    expect(render).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('[role="img"]')).toHaveLength(2);
    expect(tripped()).toBe(false);
  });

  it("keeps a picture that was drawn before the trip", async () => {
    vi.spyOn(mermaid, "render")
      .mockResolvedValueOnce({ svg: SVG } as never)
      .mockImplementation(async () => {
        busy(2100);
        return { svg: SVG } as never;
      });
    mount([diagram(SOURCE), diagram(OTHER), diagram("graph TD\nE-->F")]);
    // The second render stalls the thread: the page makes a trip, and the first picture stays.
    await act(async () => void (await vi.waitFor(() => expect(tripped()).toBe(true), { timeout: 8000, interval: 100 })));
    await finished();
    expect(host.querySelectorAll('[role="img"]')).toHaveLength(2);
    expect(host.querySelectorAll(".bn-guard-notice")).toHaveLength(1);
  }, 15_000);

  it("holds the diagrams after a dead draw that another page left", async () => {
    localStorage.setItem(MARK_PREFIX + "dead-tab", JSON.stringify([{ hash: "h", file: "", tab: "dead-tab", at: Date.now() - 60_000 }]));
    const render = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    mount([diagram(SOURCE)]);
    await settle();
    await finished();
    expect(render).not.toHaveBeenCalled();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe(TRIP_NOTICE);
    expect(tripped()).toBe(true);
  });

  it("shows the notice and the buttons in French", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    mount([diagram(SOURCE)], "fr");
    await settle();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("Les diagrammes de ce document sont lents, et un dessin peut figer la page. La page ne les dessine pas d'elle-même. Un dessin que vous demandez peut de nouveau figer la page.");
    expect(host.querySelector('[data-testid="diagram-draw"]')?.textContent).toBe("Dessiner ce diagramme");
    expect(host.querySelector('[data-testid="diagram-draw-all"]')?.textContent).toBe("Dessiner de nouveau les diagrammes de ce document");
  });

  const storageOff = () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("off");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("off");
    });
  };

  it("draws nothing by itself when the storage is off, and draws one diagram after the button", async () => {
    storageOff();
    const render = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect([...host.querySelectorAll(".bn-guard-notice")].map((n) => n.textContent)).toEqual([NO_STORE_NOTICE, NO_STORE_NOTICE]);
    expect(host.querySelectorAll('[data-testid="diagram-draw"]')).toHaveLength(2);
    expect(host.querySelector('[data-testid="diagram-draw-all"]')).toBeNull();
    press("diagram-draw");
    await settle();
    await finished();
    expect(render).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('[role="img"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="crashed"]')).toBeNull();
  });

  it("draws nothing by itself while the page is hidden, and starts when it becomes visible", async () => {
    const render = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: SVG } as never);
    let hidden = true;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
    mount([diagram(SOURCE)]);
    await settle();
    expect(render).not.toHaveBeenCalled();
    expect(marks()).toEqual([]);
    hidden = false;
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    await finished();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("draws every diagram after the second control, and then a stall does not trip the document", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    const render = stalling();
    mount([diagram(SOURCE), diagram(OTHER)]);
    await settle();
    press("diagram-draw-all");
    await act(async () => void (await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 8000, interval: 100 })));
    await finished();
    await settle();
    expect(host.querySelectorAll('[role="img"]')).toHaveLength(2);
    expect(tripped()).toBe(false);
  }, 15_000);

  it("gives the notice of the guard, not the notice of the breaker, for a source that the guard refuses", async () => {
    localStorage.setItem(TRIP_PREFIX, "1");
    const big = "graph TD\n" + "A-->B\n".repeat(LIMITS.maxDiagramLines + 5);
    mount([diagram(big)]);
    await settle();
    expect(host.querySelector(".bn-guard-notice")?.textContent).toBe("This diagram is too large to show");
    expect(host.querySelector('[data-testid="diagram-draw"]')).toBeNull();
  });

  it("uses the hash of the trimmed source for the mark", async () => {
    let during = "";
    vi.spyOn(mermaid, "render").mockImplementation(async () => {
      during = localStorage.getItem(marks()[0]!) ?? "";
      return { svg: SVG } as never;
    });
    mount([diagram(`${SOURCE}\n`)]);
    await settle();
    await finished();
    expect(during).toContain(sourceHash(SOURCE));
  });
});

describe("the SVG that goes into the page", () => {
  it("loses the image elements, the event handlers, and the addresses outside the SVG", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">' +
      '<image href="https://remote.example/a.png"/><a href="https://remote.example"><rect onclick="alert(1)" width="1" height="1"/></a>' +
      '<use xlink:href="#shape"/><script>alert(1)</script><g id="shape" onmouseover="x()"><text>ok</text></g></svg>';
    const clean = cleanSvg(svg);
    expect(clean).not.toMatch(/image|onclick|onmouseover|script|remote\.example/);
    expect(clean).toContain("<text>ok</text>");
    expect(clean).toContain('href="#shape"');
  });

  it("gives an empty text for a text that is not an SVG", () => {
    expect(cleanSvg("<p>no</p>")).toBe("");
  });

  it("is applied to the lines that make a handler, and to no other line", () => {
    const source = ['sequenceDiagram', 'Alice->>Bob: link', '  links Alice: {"Dashboard": "https://x"}', "  link Bob: Wiki @ https://y", 'click A "https://z"', "click B call fn()", "link --> other"].join("\n");
    const kept = withoutHandlers(source).split("\n").filter(Boolean);
    expect(kept).toEqual(["sequenceDiagram", "Alice->>Bob: link", "link --> other"]);
  });
});
