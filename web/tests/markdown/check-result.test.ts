import { describe, expect, it } from "vitest";
import { CHANGE_KINDS, MILD_KINDS, validCheckResult } from "../../src/profiles/check-result";
import { summarise } from "../../src/profiles/markdown/check";
import type { CheckResult } from "../../src/profiles/types";

const item = (extra: Record<string, unknown> = {}) => ({ kind: "text", line: 3, ...extra });
const risky = (extra: Record<string, unknown> = {}) => ({ class: "risky", items: [item()], total: 1, ...extra });

describe("the list of kinds", () => {
  it("holds each kind of change once", () => {
    expect(new Set(CHANGE_KINDS).size).toBe(CHANGE_KINDS.length);
    expect(CHANGE_KINDS).toContain("align-left");
    expect(CHANGE_KINDS).toContain("math-form");
    expect(CHANGE_KINDS).toContain("failed");
  });
});

describe("validCheckResult accepts what the check gives", () => {
  it("accepts each class", () => {
    const results: CheckResult[] = [
      { class: "none" },
      { class: "unchecked", reason: "too-slow" },
      { class: "unchecked", reason: "failed" },
      { class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 },
      { class: "mild", items: [{ kind: "math-form", line: 2 }], total: 1 },
      { class: "risky", items: [{ kind: "structure", line: 4, from: "list", to: "paragraph" }, { kind: "unstable", line: null }], total: 9 },
    ];
    for (const result of results) expect(validCheckResult(JSON.parse(JSON.stringify(result)))).toEqual(result);
  });

  it("accepts five items and a total above the item count", () => {
    expect(validCheckResult(risky({ items: Array.from({ length: 5 }, () => item()), total: 500 }))).toMatchObject({ total: 500 });
  });

  it("builds a new object with no unknown key", () => {
    const result = validCheckResult({ class: "none", extra: 1 });
    expect(result).toEqual({ class: "none" });
    expect(validCheckResult(risky({ items: [item({ extra: "x" })], more: 1 }))).toEqual({ class: "risky", items: [{ kind: "text", line: 3 }], total: 1 });
  });

  it("cuts a long `from` or `to` at 200 characters", () => {
    const result = validCheckResult(risky({ items: [item({ from: "a".repeat(100_000), to: "b".repeat(201) })] }));
    expect(result).toMatchObject({ items: [{ from: "a".repeat(200), to: "b".repeat(200) }] });
  });
});

describe("validCheckResult refuses a hostile value", () => {
  it.each([null, undefined, 0, 1, "risky", true, [], [risky()], () => 1])("refuses %s as the result", (value) => {
    expect(validCheckResult(value)).toBeUndefined();
  });

  it("refuses an array that has a class key", () => {
    expect(validCheckResult(Object.assign([], { class: "none" }))).toBeUndefined();
  });

  it("refuses an unknown class, a class that is no string, and a prototype name", () => {
    for (const name of ["", "other", "toString", "__proto__", "constructor", "NONE", 1, null, ["none"], { toString: 1 }]) {
      expect(validCheckResult({ class: name })).toBeUndefined();
      expect(validCheckResult(risky({ class: name }))).toBeUndefined();
    }
  });

  it("refuses an unknown reason", () => {
    for (const reason of [undefined, "", "slow", "toString", "__proto__", 1, null]) {
      expect(validCheckResult({ class: "unchecked", reason })).toBeUndefined();
    }
  });

  it("refuses more than five items, no item, and items that are no array", () => {
    expect(validCheckResult(risky({ items: Array.from({ length: 6 }, () => item()), total: 6 }))).toBeUndefined();
    expect(validCheckResult(risky({ items: [], total: 0 }))).toBeUndefined();
    expect(validCheckResult({ class: "mild", items: [], total: 0 })).toBeUndefined();
    for (const items of [undefined, null, "text", 1, { 0: item(), length: 1 }, { kind: "text", line: 1 }]) {
      expect(validCheckResult(risky({ items }))).toBeUndefined();
    }
  });

  it("refuses an item that is null, an array, or no object", () => {
    for (const bad of [null, undefined, 1, "text", [], [item()], () => 1]) {
      expect(validCheckResult(risky({ items: [item(), bad], total: 2 }))).toBeUndefined();
    }
  });

  it("refuses an unknown kind, also a name of Object.prototype", () => {
    for (const kind of ["other", "toString", "__proto__", "constructor", "hasOwnProperty", "", "TEXT", 1, null, undefined, ["text"]]) {
      expect(validCheckResult(risky({ items: [item({ kind })] }))).toBeUndefined();
    }
  });

  it("refuses a line that is not a finite non-negative integer or null", () => {
    for (const line of [-1, 1.5, NaN, Infinity, -Infinity, "3", undefined, [3], {}, true]) {
      expect(validCheckResult(risky({ items: [item({ line })] }))).toBeUndefined();
    }
    expect(validCheckResult(risky({ items: [item({ line: 0 })] }))).toBeDefined();
    expect(validCheckResult(risky({ items: [item({ line: null })] }))).toBeDefined();
  });

  it("refuses a `from` or a `to` that is no string", () => {
    for (const bad of [1, null, {}, [], true]) {
      expect(validCheckResult(risky({ items: [item({ from: bad })] }))).toBeUndefined();
      expect(validCheckResult(risky({ items: [item({ to: bad })] }))).toBeUndefined();
    }
  });

  it("refuses a total that is not finite, not an integer, negative, or below the item count", () => {
    for (const total of [undefined, null, NaN, Infinity, -1, 0.5, "1", [1], {}]) {
      expect(validCheckResult(risky({ total }))).toBeUndefined();
    }
    expect(validCheckResult(risky({ items: [item(), item()], total: 1 }))).toBeUndefined();
  });

  it("refuses the hostile keys of a parsed JSON text, and does not pollute a prototype", () => {
    const hostile = JSON.parse('{"class":"risky","__proto__":{"polluted":true},"items":[{"kind":"__proto__","line":1}],"total":1}');
    expect(validCheckResult(hostile)).toBeUndefined();
    const accepted = validCheckResult(JSON.parse('{"class":"none","__proto__":{"polluted":true}}'));
    expect(accepted).toEqual({ class: "none" });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("validCheckResult bounds", () => {
  it("refuses a line or a total that is not a safe integer or is above ten million", () => {
    for (const big of [1e300, 1e7 + 1, Number.MAX_SAFE_INTEGER, 2 ** 53, 2 ** 60]) {
      expect(validCheckResult(risky({ items: [item({ line: big })] }))).toBeUndefined();
      expect(validCheckResult(risky({ total: big }))).toBeUndefined();
    }
  });

  it("accepts a line and a total at the maximum", () => {
    expect(validCheckResult(risky({ items: [item({ line: 10_000_000 })], total: 10_000_000 }))).toMatchObject({ total: 10_000_000 });
  });

  it("holds only mild kinds in a mild result", () => {
    const mild = (kinds: string[]) => ({ class: "mild", items: kinds.map((kind) => item({ kind })), total: kinds.length });
    expect(validCheckResult(mild(["align-left"]))).toBeDefined();
    expect(validCheckResult(mild(["math-form"]))).toBeDefined();
    expect(validCheckResult(mild(["text"]))).toBeUndefined();
    expect(validCheckResult(mild(["align-left", "inline"]))).toBeUndefined();
  });

  it("holds at least one risky kind in a risky result", () => {
    const list = (kinds: string[]) => ({ class: "risky", items: kinds.map((kind) => item({ kind })), total: kinds.length });
    expect(validCheckResult(list(["align-left"]))).toBeUndefined();
    expect(validCheckResult(list(["align-left", "align-left"]))).toBeUndefined();
    expect(validCheckResult(list(["math-form"]))).toBeUndefined();
    expect(validCheckResult(list(["math-form", "align-left"]))).toBeUndefined();
    expect(validCheckResult(list(["math-form", "text"]))).toBeDefined();
    expect(validCheckResult(list(["align-left", "text"]))).toBeDefined();
    expect(validCheckResult(list(["text"]))).toBeDefined();
  });

  it("uses the class rule of the check", () => {
    expect([...MILD_KINDS]).toEqual(["align-left", "math-form"]);
    expect(summarise([{ kind: "align-left", line: 1 }]).class).toBe("mild");
    expect(summarise([{ kind: "align-left", line: 1 }, { kind: "inline", line: 2 }]).class).toBe("risky");
  });
});
