import katex from "katex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MARKUP_CHARS, type FormulaMessage } from "../../src/profiles/docs/formula-protocol";
import { copyMathML, innerMathML } from "../../src/profiles/docs/formula-copy";
import { FormulaRenderer, configureFormulas, type FormulaState } from "../../src/profiles/docs/formula-service";
import { renderRequest } from "../../src/profiles/docs/katex-core";
import { InProcessWorker, SilentWorker } from "./support/formulaWorker";

const PHANTOM = (n: number) => `\\vphantom{\\begin{matrix}${"&".repeat(160)}\\end{matrix}}_{${n}}`;

describe("the render function of the worker", () => {
  const render = (source: string, displayMode = false) => renderRequest({ id: 7, source, displayMode });

  it("gives the markup with the id of the request", () => {
    const reply = render("x^2");
    expect(reply).toMatchObject({ id: 7, ok: true });
    expect(reply.ok && reply.markup).toContain("katex");
  });

  it("gives an error result for a source that does not parse", () => {
    expect(render("\\frac{a")).toMatchObject({ id: 7, ok: false, reason: "invalid" });
  });

  it("gives an error result, and does not throw, for the subarray formula (an error that is not a ParseError)", () => {
    const reply = render("\\begin{subarray}\\\\\\end{subarray}");
    expect(reply).toMatchObject({ ok: false, reason: "invalid" });
    expect(reply.ok ? "" : reply.message).toMatch(/Expected node/);
  });

  it("catches each kind of thrown value", () => {
    for (const thrown of [new RangeError("Maximum call stack size exceeded"), "a text", 42, null, undefined, { odd: true }]) {
      const spy = vi.spyOn(katex, "renderToString").mockImplementation(() => {
        throw thrown;
      });
      expect(() => render("x")).not.toThrow();
      expect(render("x")).toMatchObject({ ok: false, reason: "invalid" });
      spy.mockRestore();
    }
  });

  it("answers a request that is not well formed with an error result", () => {
    expect(renderRequest({ id: 1, source: 5 as unknown as string, displayMode: false })).toMatchObject({ ok: false, reason: "invalid" });
    expect(renderRequest(undefined as never)).toBeDefined();
  });

  it("gives the result large when the markup is above the cap of one formula", () => {
    expect(render("\\begin{array}{c}" + "a&".repeat(1_000) + "\\end{array}")).toEqual({ id: 7, ok: false, reason: "large" });
  });

  it("uses the display mode of the request", () => {
    expect(render("x", true).ok && (render("x", true) as { markup: string }).markup).toContain("katex-display");
    expect((render("x", false) as { markup: string }).markup).not.toContain("katex-display");
  });

  it("does not trust the source: no link, no image, no style from the source", () => {
    const markup = (render("\\href{javascript:alert(1)}{a}\\includegraphics{x.png}\\htmlStyle{position:fixed}{c}") as { markup: string }).markup.replace(/<annotation[\s\S]*?<\/annotation>/g, "");
    expect(markup).not.toMatch(/<a[ >]|<img|position:fixed|href=/);
  });

  it("uses the default maxExpand of KaTeX, so ordinary formulas with many built-in macros draw", () => {
    for (const source of ["\\int f\\,dx".repeat(17), "a\\ne b ".repeat(11), "\\implies ".repeat(20), "\\limsup ".repeat(20)]) expect(render(source)).toMatchObject({ ok: true });
  });
});

type Log = { states: FormulaState[] };
const watch = (renderer: FormulaRenderer) => {
  const log: Log = { states: [] };
  const slot = renderer.open((state) => log.states.push(state));
  return { slot, log, last: () => log.states.at(-1)?.kind };
};

function setup(options: Partial<ConstructorParameters<typeof FormulaRenderer>[0]> = {}, make: () => InProcessWorker = () => new InProcessWorker()) {
  const workers: InProcessWorker[] = [];
  const renderer = configureFormulas({
    createWorker: () => {
      const worker = make();
      workers.push(worker);
      return worker;
    },
    ...options,
  });
  return { renderer, workers };
}

const turn = () => vi.advanceTimersByTimeAsync(1);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the queue", () => {
  it("makes no worker before the first request, and one worker for all requests", async () => {
    const { renderer, workers } = setup();
    expect(workers.length).toBe(0);
    const a = watch(renderer);
    const b = watch(renderer);
    a.slot.want("a", true);
    b.slot.want("b", true);
    await turn();
    expect(workers.length).toBe(1);
    expect(a.last()).toBe("drawn");
    expect(b.last()).toBe("drawn");
  });

  it("answers in the order of the requests, one at a time", async () => {
    const { renderer, workers } = setup();
    const slots = ["a", "b", "c", "d"].map((source) => ({ source, ...watch(renderer) }));
    for (const { slot, source } of slots) slot.want(source, true);
    await turn();
    expect(workers[0]!.requests.map((request) => request.source)).toEqual(["a", "b", "c", "d"]);
    expect(workers[0]!.requests.map((request) => request.id)).toEqual([1, 2, 3, 4]);
  });

  it("sends the same source one time for many nodes, and keeps the answer in the memo", async () => {
    const { renderer, workers } = setup();
    const nodes = Array.from({ length: 50 }, () => watch(renderer));
    for (const node of nodes) node.slot.want("a+b", true);
    await turn();
    expect(workers[0]!.requests.length).toBe(1);
    expect(nodes.every((node) => node.last() === "drawn")).toBe(true);
    const later = watch(renderer);
    later.slot.want("a+b", true);
    expect(later.last()).toBe("drawn");
    expect(workers[0]!.requests.length).toBe(1);
    // The display mode is part of the key.
    later.slot.want("a+b", false);
    await turn();
    expect(workers[0]!.requests.length).toBe(2);
  });

  it("withdraws the request of a node that leaves before its turn", async () => {
    const { renderer, workers } = setup();
    const a = watch(renderer);
    const b = watch(renderer);
    const c = watch(renderer);
    a.slot.want("a", true);
    b.slot.want("b", true);
    c.slot.want("c", true);
    b.slot.idle();
    await turn();
    expect(workers[0]!.requests.map((request) => request.source)).toEqual(["a", "c"]);
    expect(b.last()).toBe("idle");
  });

  it("does not send a request for a node that is closed", async () => {
    const { renderer, workers } = setup();
    const a = watch(renderer);
    a.slot.want("a", true);
    a.slot.close();
    await turn();
    expect(workers[0]?.requests ?? []).toEqual([]);
  });

  it("gives the states large and error, and keeps the last good markup of a node while its source has an error", async () => {
    const { renderer } = setup();
    const node = watch(renderer);
    node.slot.want("x^2", true);
    await turn();
    const good = node.log.states.at(-1) as { html: string };
    expect(good.html).toContain("katex");
    node.slot.want("\\frac{", true);
    await turn();
    expect(node.log.states.at(-1)).toMatchObject({ kind: "error", html: good.html });
    node.slot.want("\\begin{array}{c}" + "a&".repeat(1_000) + "\\end{array}", true);
    await turn();
    expect(node.last()).toBe("large");
    expect(renderer.budgetUsed).toBe(0);
  });

  it("gives the results in batches: a flush gives at most flushCount results", async () => {
    const { renderer, workers } = setup({ flushCount: 3 });
    const nodes = Array.from({ length: 10 }, () => watch(renderer));
    nodes.forEach((node, i) => node.slot.want(`x_${i}`, true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(workers[0]!.requests.length).toBe(10);
    expect(nodes.filter((node) => node.last() === "drawn").length).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(nodes.filter((node) => node.last() === "drawn").length).toBe(3);
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.every((node) => node.last() === "drawn")).toBe(true);
  });

  it("holds back the worker while the answers that wait for a flush hold too much markup", async () => {
    const { renderer, workers } = setup({ bufferChars: 1 });
    const nodes = Array.from({ length: 10 }, () => watch(renderer));
    nodes.forEach((node, i) => node.slot.want(`x_${i}`, true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(workers[0]!.requests.length).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(nodes.every((node) => node.last() === "drawn")).toBe(true);
    expect(workers[0]!.requests.length).toBe(10);
  });
});

describe("the time limit", () => {
  const silentOn = (marker: string) => () => new SilentWorker((source) => source.includes(marker));

  it("ends a worker that does not answer, one time, shows slow, starts a new worker, and draws the next formula", async () => {
    const { renderer, workers } = setup({ timeoutMs: 500 }, silentOn("LOOP"));
    const slow = watch(renderer);
    const next = watch(renderer);
    slow.slot.want("LOOP", true);
    next.slot.want("x^2", true);
    await vi.advanceTimersByTimeAsync(499);
    expect(slow.last()).toBe("pending");
    expect(workers[0]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(slow.last()).toBe("slow");
    expect(renderer.terminated).toBe(1);
    expect(workers.length).toBe(2);
    expect(workers[1]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(5);
    expect(next.last()).toBe("drawn");
    expect(workers[0]!.terminated).toBe(true);
    expect(workers.filter((worker) => !worker.terminated).length).toBe(1);
  });

  it("remembers the source: a node that asks again gets slow at once, with no worker and no wait", async () => {
    const { renderer, workers } = setup({ timeoutMs: 500 }, silentOn("LOOP"));
    const first = watch(renderer);
    first.slot.want("LOOP", true);
    await vi.advanceTimersByTimeAsync(600);
    expect(renderer.isSlow("LOOP", true)).toBe(true);
    const again = watch(renderer);
    again.slot.want("LOOP", true);
    expect(again.last()).toBe("slow");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(renderer.terminated).toBe(1);
    expect(workers.length).toBe(1);
  });

  it("gives slow to all the nodes that wait for the same source", async () => {
    const { renderer } = setup({ timeoutMs: 100 }, silentOn("LOOP"));
    const nodes = Array.from({ length: 5 }, () => watch(renderer));
    nodes.forEach((node) => node.slot.want("LOOP", true));
    await vi.advanceTimersByTimeAsync(150);
    expect(nodes.every((node) => node.last() === "slow")).toBe(true);
    expect(renderer.terminated).toBe(1);
  });

  it("does not end a worker that answers in time", async () => {
    const { renderer, workers } = setup({ timeoutMs: 100 });
    const node = watch(renderer);
    node.slot.want("x", true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(node.last()).toBe("drawn");
    expect(renderer.terminated).toBe(0);
    expect(workers[0]!.terminated).toBe(false);
  });

  it("ignores an answer that comes from an ended worker", async () => {
    const { renderer, workers } = setup({ timeoutMs: 100 }, silentOn("LOOP"));
    const node = watch(renderer);
    node.slot.want("LOOP", true);
    await vi.advanceTimersByTimeAsync(150);
    const old = workers[0]!;
    expect(old.onmessage).toBeNull();
    expect(node.last()).toBe("slow");
  });
});

describe("a worker that cannot run", () => {
  it("shows unavailable for each waiting node, and for a later node, when the browser makes no worker", async () => {
    const renderer = configureFormulas({
      createWorker: () => {
        throw new Error("no worker");
      },
    });
    const a = watch(renderer);
    const b = watch(renderer);
    a.slot.want("a", true);
    b.slot.want("b", true);
    expect(a.last()).toBe("unavailable");
    expect(b.last()).toBe("unavailable");
    const c = watch(renderer);
    c.slot.want("c", true);
    expect(c.last()).toBe("unavailable");
  });

  it("shows unavailable when the worker fails to load (an error before it is ready)", async () => {
    const worker = new InProcessWorker();
    worker.terminate();
    const renderer = configureFormulas({ createWorker: () => worker });
    const node = watch(renderer);
    node.slot.want("a", true);
    worker.terminated = false;
    worker.onerror?.({});
    expect(node.last()).toBe("unavailable");
  });

  it("shows unavailable when the worker is not ready in time", async () => {
    const worker = new InProcessWorker();
    worker.terminate();
    const renderer = configureFormulas({ createWorker: () => worker, startMs: 1_000 });
    const node = watch(renderer);
    node.slot.want("a", true);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(node.last()).toBe("unavailable");
  });

  it("makes a new worker for a formula that killed the old one when the failure comes after the ready message", async () => {
    const made: InProcessWorker[] = [];
    const renderer = configureFormulas({
      createWorker: () => {
        const worker = new InProcessWorker();
        if (made.length === 0) worker.postMessage = () => queueMicrotask(() => worker.onerror?.({}));
        made.push(worker);
        return worker;
      },
    });
    const bad = watch(renderer);
    const good = watch(renderer);
    bad.slot.want("a", true);
    good.slot.want("b", true);
    await vi.advanceTimersByTimeAsync(10);
    expect(bad.last()).toBe("slow");
    expect(good.last()).toBe("drawn");
    expect(made.length).toBe(2);
  });
});

describe("the budget of the markup", () => {
  const sizeOf = (source: string) => (renderRequest({ id: 1, source, displayMode: false }) as { markup: string }).markup.length;

  it("takes the size of the markup of a drawn node, gives it back when the node goes far, and draws a node that waited", async () => {
    const one = sizeOf(PHANTOM(0));
    const { renderer } = setup({ budgetChars: Math.floor(one * 2.5) });
    const [a, b, c] = [watch(renderer), watch(renderer), watch(renderer)];
    a.slot.want(PHANTOM(1), true);
    b.slot.want(PHANTOM(2), true);
    c.slot.want(PHANTOM(3), true);
    await vi.advanceTimersByTimeAsync(50);
    expect([a.last(), b.last(), c.last()]).toEqual(["drawn", "drawn", "budget"]);
    expect(renderer.budgetUsed).toBeLessThanOrEqual(Math.floor(one * 2.5));
    a.slot.idle();
    expect(a.last()).toBe("idle");
    expect(c.last()).toBe("drawn");
    expect(renderer.budgetUsed).toBeLessThanOrEqual(Math.floor(one * 2.5));
    b.slot.close();
    c.slot.close();
    expect(renderer.budgetUsed).toBe(0);
  });

  it("holds for 250 different vphantom formulas: at most the budget is drawn, and the others show the notice state", async () => {
    const budget = 1_000_000;
    const { renderer } = setup({ budgetChars: budget, flushCount: 1_000, flushChars: 1e9 });
    const nodes = Array.from({ length: 250 }, () => watch(renderer));
    nodes.forEach((node, i) => node.slot.want(PHANTOM(i + 1), true));
    for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(5);
    const drawn = nodes.filter((node) => node.last() === "drawn");
    const starved = nodes.filter((node) => node.last() === "budget");
    expect(drawn.length).toBeGreaterThan(5);
    expect(drawn.length + starved.length).toBe(250);
    expect(drawn.reduce((sum, node) => sum + (node.log.states.at(-1) as { html: string }).html.length, 0)).toBeLessThanOrEqual(budget);
    expect(renderer.budgetUsed).toBeLessThanOrEqual(budget);
  });

  it("swaps the budget of a node when its source changes, with no leak", async () => {
    const { renderer } = setup({ budgetChars: 1_000_000 });
    const node = watch(renderer);
    for (let i = 0; i < 20; i++) {
      node.slot.want(`x_{${i}}`, true);
      await vi.advanceTimersByTimeAsync(5);
    }
    const html = (node.log.states.at(-1) as { html: string }).html;
    expect(renderer.budgetUsed).toBe(html.length);
    node.slot.idle();
    expect(renderer.budgetUsed).toBe(0);
  });

  it("counts each node, also when many nodes show the same markup", async () => {
    const { renderer } = setup({ budgetChars: 10_000_000 });
    const nodes = Array.from({ length: 10 }, () => watch(renderer));
    nodes.forEach((node) => node.slot.want("a+b", true));
    await vi.advanceTimersByTimeAsync(5);
    expect(renderer.budgetUsed).toBe(10 * sizeOf("a+b"));
  });
});

describe("the memo", () => {
  it("is bounded in entries and in characters", async () => {
    const { renderer } = setup({ memoEntries: 5 });
    const node = watch(renderer);
    for (let i = 0; i < 12; i++) {
      node.slot.want(`m_${i}`, true);
      await vi.advanceTimersByTimeAsync(5);
    }
    expect(renderer.peek("m_11", true)).toBeDefined();
    expect(renderer.peek("m_0", true)).toBeUndefined();
    const small = setup({ memoChars: 3_000 }).renderer;
    const other = watch(small);
    for (let i = 0; i < 10; i++) {
      other.slot.want(`n_${i}`, true);
      await vi.advanceTimersByTimeAsync(5);
    }
    expect(small.peek("n_9", true)).toBeDefined();
    expect(small.peek("n_0", true)).toBeUndefined();
  });
});

describe("the copy path", () => {
  const nothingFromKatex = () => vi.spyOn(katex, "renderToString");

  it("writes the source in an annotation that the parse rule reads back, and calls no KaTeX, when no render is finished", () => {
    setup();
    const spy = nothingFromKatex();
    const inner = copyMathML("a<b & \\text{</annotation>}", true);
    expect(spy).not.toHaveBeenCalled();
    expect(inner).toContain('<annotation encoding="application/x-tex">a&lt;b &amp; \\text{&lt;/annotation&gt;}</annotation>');
    expect(inner).toContain("<mtext>");
  });

  it("gives the source and does not throw for the subarray formula", () => {
    setup();
    expect(copyMathML("\\begin{subarray}\\\\\\end{subarray}", true)).toContain("\\begin{subarray}");
  });

  it("uses the MathML of a finished render, and calls no KaTeX", async () => {
    const { renderer } = setup();
    const node = watch(renderer);
    node.slot.want("\\frac{a}{b}", true);
    await vi.advanceTimersByTimeAsync(5);
    const spy = nothingFromKatex();
    const inner = copyMathML("\\frac{a}{b}", true);
    expect(spy).not.toHaveBeenCalled();
    expect(inner).toContain("<mfrac>");
    expect(inner).toContain('encoding="application/x-tex"');
  });

  it("falls back to the source for a finished render that failed", async () => {
    const { renderer } = setup();
    const node = watch(renderer);
    node.slot.want("\\begin{subarray}\\\\\\end{subarray}", true);
    await vi.advanceTimersByTimeAsync(5);
    expect(renderer.peek("\\begin{subarray}\\\\\\end{subarray}", true)?.error).toBeDefined();
    expect(copyMathML("\\begin{subarray}\\\\\\end{subarray}", true)).toContain("<mtext>\\begin{subarray}");
  });

  it("finds the inner markup of the math element", () => {
    expect(innerMathML('<span><math xmlns="x"><mi>a</mi></math></span>')).toBe("<mi>a</mi>");
    expect(innerMathML("<span>no math</span>")).toBeNull();
  });
});

describe("the message shapes", () => {
  it("answers each request with its own id, and a ready message first", async () => {
    const worker = new InProcessWorker();
    const seen: FormulaMessage[] = [];
    worker.onmessage = (event) => seen.push(event.data);
    await Promise.resolve();
    worker.postMessage({ id: 3, source: "x", displayMode: false });
    worker.postMessage({ id: 4, source: "\\frac{", displayMode: true });
    await Promise.resolve();
    expect(seen[0]).toEqual({ ready: true });
    expect(seen[1]).toMatchObject({ id: 3, ok: true });
    expect(seen[2]).toMatchObject({ id: 4, ok: false, reason: "invalid" });
    expect(MAX_MARKUP_CHARS).toBe(100_000);
  });
});
