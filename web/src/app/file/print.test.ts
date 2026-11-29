// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawn, printPage, settled } from "./print";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const page = (html: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};

describe("the page that is drawn", () => {
  it("does not wait for a video or an audio element", () => {
    expect(drawn(page("<video></video><audio></audio><div class='bn-media-block'></div>"))).toBe(true);
  });

  it("waits for a formula or a diagram that shows its source, and for an image with no data", () => {
    expect(drawn(page("<p>text</p><div class='bn-guard-fallback'>x</div>"))).toBe(true);
    expect(drawn(page("<div class='bn-guard-lazy'>x</div>"))).toBe(false);
    const root = page("<img>");
    Object.defineProperty(root.querySelector("img")!, "complete", { value: false });
    expect(drawn(root)).toBe(false);
  });

  it("ends when the page stays drawn, and gives up at the bound", async () => {
    const root = page("<div class='bn-guard-lazy'></div>");
    setTimeout(() => root.replaceChildren(), 150);
    expect(await settled(root, 3000)).toBe(true);
    const stuck = page("<div class='bn-guard-lazy'></div>");
    expect(await settled(stuck, 350)).toBe(false);
  });
});

describe("the print", () => {
  it("draws everything, prints once, and stops the draw of everything", async () => {
    const near = await import("../../profiles/docs/near");
    const calls: string[] = [];
    const spy = vi.spyOn(near, "setDrawAll").mockImplementation((on) => void calls.push(`draw:${on}`));
    vi.spyOn(window, "print").mockImplementation(() => void calls.push("print"));
    await printPage({ draw: true, root: page("<p>x</p>"), limitMs: 2000 });
    expect(calls).toEqual(["draw:true", "print", "draw:false"]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("tells the breaker that the wait for the dialog is not a stall, also when the print throws", async () => {
    const near = await import("../../profiles/docs/near");
    const marks = await import("../../profiles/docs/drawMarks");
    vi.spyOn(near, "setDrawAll").mockImplementation(() => undefined);
    const calls: string[] = [];
    vi.spyOn(marks.drawBreaker(), "ignoreGap").mockImplementation((before) => void calls.push(typeof before === "number" && before <= performance.now() ? "ignore" : "bad"));
    const print = vi.spyOn(window, "print").mockImplementation(() => void calls.push("print"));
    await printPage({ draw: true, root: page("<p>x</p>"), limitMs: 500 });
    expect(calls).toEqual(["print", "ignore"]);
    print.mockImplementation(() => {
      throw new Error("blocked");
    });
    await expect(printPage({ draw: true, root: page("<p>x</p>"), limitMs: 500 })).rejects.toThrow("blocked");
    expect(calls).toEqual(["print", "ignore", "ignore"]);
  });

  it("stops the draw of everything when the print throws, and draws nothing for another profile", async () => {
    const near = await import("../../profiles/docs/near");
    const spy = vi.spyOn(near, "setDrawAll").mockImplementation(() => undefined);
    vi.spyOn(window, "print").mockImplementation(() => {
      throw new Error("blocked");
    });
    await expect(printPage({ draw: true, root: page("<p>x</p>"), limitMs: 500 })).rejects.toThrow("blocked");
    expect(spy).toHaveBeenLastCalledWith(false);
    spy.mockClear();
    await expect(printPage({ draw: false, root: page("<p>x</p>") })).rejects.toThrow("blocked");
    expect(spy).not.toHaveBeenCalled();
  });
});
