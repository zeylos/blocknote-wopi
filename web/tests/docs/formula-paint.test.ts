// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { COST_PER_EM2, MAX_MARKUP_CHARS, type FormulaMessage, type FormulaRequest } from "../../src/profiles/docs/formula-protocol";
import { renderRequest, paintOf } from "../../src/profiles/docs/katex-core";
import { DEFAULT_OPTIONS, FormulaRenderer, type FormulaState, type FormulaWorkerLike, type Slot } from "../../src/profiles/docs/formula-service";

const SIZE = 2.488 ** 2;
const draw = (source: string, displayMode = false) => renderRequest({ id: 1, source, displayMode });
const costOf = (source: string): number => {
  const reply = draw(source);
  return reply.ok ? reply.cost : Number.POSITIVE_INFINITY;
};
const markupOf = (source: string): string => {
  const reply = draw(source);
  if (!reply.ok) throw new Error(`no markup: ${reply.reason}`);
  return reply.markup;
};

describe("the paint estimate of a formula", () => {
  it("counts a rule as width times height times the square of the largest size", () => {
    expect(paintOf(markupOf(String.raw`\rule{10em}{2em}`))).toBeCloseTo(20 * SIZE, 5);
    expect(paintOf(markupOf(String.raw`\rule{3em}{2em}\Huge\rule{3em}{2em}`))).toBeCloseTo(12 * SIZE, 5);
  });

  it("counts a thin rule and the lines of a fraction, an overline, a box, and an array as nothing", () => {
    for (const source of [String.raw`\rule{10em}{0.4pt}`, String.raw`\frac{a}{b}`, String.raw`\overline{x}`, String.raw`\fbox{x}`, String.raw`\boxed{x}`, String.raw`\cancel{x}`, String.raw`\begin{array}{|c|}\hline a\\\hline\end{array}`]) {
      expect(paintOf(markupOf(source)), source).toBeLessThan(3);
    }
  });

  it("counts a negative size and an invisible element as nothing, and a rule inside a smash and a rlap in full", () => {
    expect(paintOf(markupOf(String.raw`\rule{3em}{-2em}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\raisebox{5em}{x}\hphantom{xxx}\vphantom{y}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\smash{\rlap{\rule{17em}{17em}}}`))).toBeCloseTo(289 * SIZE, 5);
  });

  it("counts a colour box and a framed colour box as height times 10 em times the largest size", () => {
    const one = paintOf(markupOf(String.raw`\colorbox{yellow}{x}`));
    expect(one).toBeGreaterThan(1.0306 * 2.488 * 10 - 0.01);
    expect(one).toBeLessThan(1.1 * 2.488 * 10);
    expect(paintOf(markupOf(String.raw`\fcolorbox{red}{yellow}{x}`))).toBeGreaterThan(1.1106 * 2.488 * 10 - 0.01);
    expect(paintOf(markupOf(String.raw`\textcolor{red}{x}\color{blue}y`))).toBe(0);
  });

  it("widens a colour box with the spaces of the formula", () => {
    expect(paintOf(markupOf(String.raw`\colorbox{red}{x\hspace{30em}}`))).toBeGreaterThan(paintOf(markupOf(String.raw`\colorbox{red}{x}`)) * 1.5);
  });

  it("counts the bar of \\genfrac and \\above as thickness times 10 em times the square of the largest size", () => {
    expect(paintOf(markupOf(String.raw`\genfrac{}{}{1em}{}{a}{b}`))).toBeCloseTo(10 * SIZE, 3);
    expect(paintOf(markupOf(String.raw`\genfrac{}{}{0.3em}{}{a}{b}`))).toBeCloseTo(3 * SIZE, 3);
    expect(paintOf(markupOf(String.raw`{a\above 5em b}`))).toBeCloseTo(50 * SIZE, 3);
  });

  it("counts a bar of 0.2 em or less as nothing, and the bar of a normal fraction too", () => {
    expect(paintOf(markupOf(String.raw`\genfrac{}{}{0.2em}{}{a}{b}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\genfrac{}{}{0.1em}{}{a}{b}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\frac{a}{b}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\genfrac{}{}{0pt}{}{a}{b}`))).toBe(0);
    expect(paintOf(markupOf(String.raw`\binom{a}{b}`))).toBe(0);
  });

  it("widens a thick bar with the spaces of the formula, as it widens a colour box", () => {
    const narrow = paintOf(markupOf(String.raw`\genfrac{}{}{1em}{}{a}{b}`));
    const wide = paintOf(markupOf(String.raw`\genfrac{}{}{1em}{}{\hspace{30em}}{}`));
    expect(wide).toBeCloseTo(40 * SIZE, 3);
    expect(wide).toBeGreaterThan(narrow * 3);
  });

  it("makes bars that are too large: a bar of 30 em, a bar by \\above, and ten stacked bars", () => {
    expect(draw(String.raw`\Huge\genfrac{}{}{30em}{}{\hspace{30em}}{}`)).toMatchObject({ ok: false, reason: "large" });
    expect(draw(String.raw`\Huge{\hspace{30em}\above 30em x}`)).toMatchObject({ ok: false, reason: "large" });
    expect(draw(String.raw`\Huge${String.raw`\mathrlap{\genfrac{}{}{30em}{}{\hspace{30em}}{}}`.repeat(10)}`)).toMatchObject({ ok: false, reason: "large" });
  });

  it("keeps a bar of a size that a document uses", () => {
    expect(draw(String.raw`\genfrac{}{}{1em}{}{a+b}{c}`)).toMatchObject({ ok: true });
    expect(costOf(String.raw`\genfrac{}{}{1em}{}{a}{b}`)).toBeLessThan(MAX_MARKUP_CHARS / 10);
  });

  it("does not read a style text that the source writes", () => {
    expect(paintOf(markupOf(String.raw`\text{ style="border-right-width:30em;border-top-width:30em" }`))).toBe(0);
  });

  it("gets no style, no picture, and no address from the source (trust is off)", () => {
    for (const source of [String.raw`\htmlStyle{background-color:red;height:30em}{x}`, String.raw`\includegraphics{a.png}`, String.raw`\href{https://x.example}{x}`]) {
      const reply = draw(source);
      expect(reply.ok && /style="[^"]*background-color|<img|href="/.test(reply.markup), source).not.toBe(true);
    }
  });
});

describe("the cost of a formula", () => {
  it("is the markup length for a formula with no paint", () => {
    const reply = draw(String.raw`\frac{a}{b}`);
    expect(reply.ok && reply.cost).toBe(reply.ok && reply.markup.length);
  });

  it("is the markup length plus 50 characters for each em² of paint", () => {
    const reply = draw(String.raw`\rule{10em}{2em}`);
    expect(reply.ok && reply.cost).toBe(reply.ok && reply.markup.length + Math.round(20 * SIZE * COST_PER_EM2));
  });

  it("makes the paint bomb of 18 stacked 30 em rules too large", () => {
    const source = String.raw`\Huge${String.raw`\rule{30em}{30em}\kern-30em`.repeat(18)}`;
    expect(draw(source)).toMatchObject({ ok: false, reason: "large" });
  });

  it("makes one rule of 30 em too large, and stops a rule of 17 em after about 15 formulas of the budget", () => {
    expect(draw(String.raw`\rule{30em}{30em}`)).toMatchObject({ ok: false, reason: "large" });
    const cost = costOf(String.raw`\smash{\rlap{\rule{17em}{17em}}}`);
    expect(cost).toBeLessThanOrEqual(MAX_MARKUP_CHARS);
    expect(Math.floor(DEFAULT_OPTIONS.budgetChars / cost)).toBeGreaterThanOrEqual(10);
    expect(Math.floor(DEFAULT_OPTIONS.budgetChars / cost)).toBeLessThanOrEqual(20);
  });

  it("keeps the ordinary formulas: a thin rule, a colour box, and 100 formulas with two colour boxes inside the budget", () => {
    expect(draw(String.raw`\rule{10em}{0.4pt}`).ok).toBe(true);
    expect(draw(String.raw`\colorbox{yellow}{x}`).ok).toBe(true);
    const two = costOf(String.raw`\colorbox{yellow}{x}+\colorbox{lime}{x}`);
    expect(two).toBeLessThan(MAX_MARKUP_CHARS);
    expect(two * 100).toBeLessThanOrEqual(DEFAULT_OPTIONS.budgetChars);
  });
});

describe("the tuning of the service", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "__BN_FORMULA_TUNING");
    document.getElementById("mw-config")?.remove();
  });

  const page = (testHooks: boolean) => {
    const config = document.createElement("script");
    config.id = "mw-config";
    config.type = "application/json";
    config.textContent = JSON.stringify(testHooks ? { testHooks: true } : {});
    document.body.append(config);
    (window as unknown as { __BN_FORMULA_TUNING: object }).__BN_FORMULA_TUNING = { timeoutMs: 7, budgetChars: 9 };
    vi.resetModules();
    return import("../../src/profiles/docs/formula-service").then((module) => module.formulaRenderer().options);
  };

  it("is read when the configuration has testHooks", async () => {
    expect(await page(true)).toMatchObject({ timeoutMs: 7, budgetChars: 9 });
  });

  it("is not read without testHooks", async () => {
    expect(await page(false)).toMatchObject({ timeoutMs: DEFAULT_OPTIONS.timeoutMs, budgetChars: DEFAULT_OPTIONS.budgetChars });
  });
});

// A worker under the control of the test. It answers when the test says, with a cost that the markup length decides.
class HandWorker implements FormulaWorkerLike {
  onmessage: FormulaWorkerLike["onmessage"] = null;
  onerror: FormulaWorkerLike["onerror"] = null;
  onmessageerror: FormulaWorkerLike["onmessageerror"] = null;
  pending: FormulaRequest[] = [];
  dead = false;
  postMessage(request: FormulaRequest): void {
    this.pending.push(request);
  }
  terminate(): void {
    this.dead = true;
  }
  send(data: FormulaMessage): void {
    if (!this.dead) this.onmessage?.({ data });
  }
}

const sizeOf = (source: string): number => Number(source.split(":")[1]);
const markup = (n: number): string => "m".repeat(n);
// The cost is above the length by an amount that depends on the length, so a test that counts the length alone fails.
const costOfLength = (n: number): number => n + (n % 7) * 900;

describe("the budget registry under random edits counts the cost", () => {
  afterEach(() => vi.useRealTimers());

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`seed ${seed}: the budget used equals the sum of held, and held equals the cost of the shown markup`, async () => {
      vi.useFakeTimers();
      let state = seed * 9973;
      const rnd = (n: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state % n;
      };
      const workers: HandWorker[] = [];
      const renderer = new FormulaRenderer({
        ...DEFAULT_OPTIONS,
        budgetChars: 200_000,
        memoEntries: 40,
        memoChars: 300_000,
        createWorker: () => {
          const w = new HandWorker();
          workers.push(w);
          queueMicrotask(() => w.send({ ready: true }));
          return w;
        },
      });
      const slots: { slot: Slot; last: FormulaState }[] = [];
      const open = () => {
        const record = { slot: null as unknown as Slot, last: { kind: "idle" } as FormulaState };
        record.slot = renderer.open((s) => (record.last = s));
        slots.push(record);
      };
      for (let i = 0; i < 300; i++) open();
      for (let step = 0; step < 6000; step++) {
        const op = rnd(10);
        const record = slots[rnd(slots.length)]!;
        if (op < 4) record.slot.want(`f:${1 + rnd(40) * 1000}:${rnd(60)}`, rnd(2) === 0);
        else if (op < 5) record.slot.idle();
        else if (op < 6) {
          record.slot.close();
          slots.splice(slots.indexOf(record), 1);
          open();
        } else if (op < 8) {
          const w = workers[workers.length - 1];
          const request = w?.pending.shift();
          if (w && request) {
            const kind = rnd(10);
            const length = sizeOf(request.source);
            if (kind < 7) w.send({ id: request.id, ok: true, markup: markup(length), cost: costOfLength(length) });
            else if (kind < 8) w.send({ id: request.id, ok: false, reason: "invalid", message: "bad" });
            else if (kind < 9) w.send({ id: request.id, ok: false, reason: "large" });
            else vi.advanceTimersByTime(600);
          }
        } else await vi.advanceTimersByTimeAsync(rnd(3));
      }
      for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(5);
      const sumHeld = slots.reduce((sum, r) => sum + r.slot.held, 0);
      expect(renderer.budgetUsed).toBe(sumHeld);
      expect(renderer.budgetUsed).toBeLessThanOrEqual(200_000);
      for (const r of slots) {
        const html = r.last.kind === "drawn" || r.last.kind === "pending" || r.last.kind === "error" ? r.last.html : "";
        expect(r.slot.held).toBe(html === "" ? 0 : costOfLength(html.length));
      }
      for (const r of slots) r.slot.close();
      expect(renderer.budgetUsed).toBe(0);
      renderer.dispose();
    });
  }

  it("a reply with a cost above the cap, or a cost below the length, is handled as a large formula or as the length", async () => {
    vi.useFakeTimers();
    const worker = new HandWorker();
    const renderer = new FormulaRenderer({ ...DEFAULT_OPTIONS, createWorker: () => worker });
    queueMicrotask(() => worker.send({ ready: true }));
    const states: string[] = [];
    const slot = renderer.open((s) => states.push(s.kind));
    slot.want("a", true);
    await vi.advanceTimersByTimeAsync(1);
    worker.send({ id: worker.pending.shift()!.id, ok: true, markup: "m".repeat(10), cost: MAX_MARKUP_CHARS + 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(states.at(-1)).toBe("large");
    slot.want("b", true);
    await vi.advanceTimersByTimeAsync(1);
    worker.send({ id: worker.pending.shift()!.id, ok: true, markup: "m".repeat(10), cost: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(slot.held).toBe(10);
    renderer.dispose();
  });
});
