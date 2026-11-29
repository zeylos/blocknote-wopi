import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkMarkdown } from "../../src/profiles/markdown/check";

type Save = (blocks: never) => string;
const control = vi.hoisted(() => ({ calls: 0, replace: null as null | ((call: number, real: Save, blocks: never) => string) }));

vi.mock("../../src/profiles/markdown/serialise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/profiles/markdown/serialise")>();
  return {
    ...actual,
    blocksToMarkdown: (blocks: never) => {
      control.calls++;
      const real = actual.blocksToMarkdown as unknown as Save;
      return control.replace ? control.replace(control.calls, real, blocks) : real(blocks);
    },
  };
});

const encoder = new TextEncoder();
const check = (text: string) => checkMarkdown(encoder.encode(text));

beforeEach(() => {
  control.calls = 0;
  control.replace = null;
});

describe("the check when the conversion misbehaves", () => {
  it("saves two times for a file, and finds no change when both saves agree", () => {
    expect(check("# T\n\n- a\n")).toEqual({ class: "none" });
    expect(control.calls).toBe(2);
  });

  it("adds an `unstable` entry when the second save differs from the first", () => {
    control.replace = (call, real, blocks) => (call === 2 ? `${real(blocks)}\nmore\n` : real(blocks));
    expect(check("a\n")).toEqual({ class: "risky", items: [{ kind: "unstable", line: null }], total: 1 });
  });

  it("gives a risky `failed` result, not `none`, when the first save throws", () => {
    control.replace = () => {
      throw new Error("boom");
    };
    expect(check("a\n")).toEqual({ class: "risky", items: [{ kind: "failed", line: null }], total: 1 });
  });

  it("gives a risky `failed` result when the second save throws", () => {
    control.replace = (call, real, blocks) => {
      if (call === 2) throw new Error("boom");
      return real(blocks);
    };
    expect(check("a\n")).toEqual({ class: "risky", items: [{ kind: "failed", line: null }], total: 1 });
  });
});
