import { describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { packUpdates, type Packable } from "./pack";

const merge = vi.hoisted(() => ({ pad: 0 }));

// A merge of Yjs updates is never larger than its parts, so the test pads it to reach the branch of the fallback.
vi.mock("yjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("yjs")>();
  return {
    ...real,
    mergeUpdates: (updates: Uint8Array[]) => {
      const merged = real.mergeUpdates(updates);
      if (merge.pad === 0) return merged;
      const padded = new Uint8Array(merged.length + merge.pad);
      padded.set(merged);
      return padded;
    },
  };
});

function edits(n: number, pad: number): Packable[] {
  const doc = new Y.Doc();
  const out: Packable[] = [];
  doc.on("update", (update: Uint8Array) => out.push({ update, local: out.length + 1 }));
  for (let i = 0; i < n; i++) doc.getXmlFragment("f").push([new Y.XmlText(`${i}${"x".repeat(pad)}`)]);
  return out;
}

const sum = (items: readonly Packable[]) => items.reduce((total, item) => total + item.update.length, 0);

describe("packUpdates", () => {
  test("a merge above the limit goes out as its original updates, in order", () => {
    const items = edits(4, 50);
    const limit = sum(items);
    merge.pad = 100;
    try {
      const packed = packUpdates(items, limit);
      expect(packed.map((p) => p.update)).toEqual(items.map((i) => i.update));
      expect(packed.map((p) => p.local)).toEqual([1, 2, 3, 4]);
    } finally {
      merge.pad = 0;
    }
  });

  test("a merge at the limit stays one update", () => {
    const items = edits(4, 50);
    const packed = packUpdates(items, sum(items));
    expect(packed).toHaveLength(1);
    expect(packed[0]!.local).toBe(4);
  });

  test("the input of each group adds up to the limit or less, so no output is above the limit", () => {
    const items = edits(60, 40);
    const one = items[0]!.update.length;
    for (const perGroup of [3, 5, 7, 11]) {
      const limit = one * perGroup + 1;
      const packed = packUpdates(items, limit);
      // A group of the size of the limit is a merge, so the count is small. With no group limit, the fallback gives back all 60 updates.
      expect(packed.length).toBeLessThanOrEqual(items.length / 2);
      expect(packed.length).toBeGreaterThanOrEqual(Math.ceil(items.length / perGroup));
      for (const p of packed) expect(p.update.length).toBeLessThanOrEqual(limit);
      const doc = new Y.Doc();
      for (const p of packed) Y.applyUpdate(doc, p.update);
      expect(doc.getXmlFragment("f").length).toBe(60);
    }
  });

  test("the groups keep the order of the input and cover all of it", () => {
    const items = edits(30, 40);
    const limit = items[0]!.update.length * 4;
    const packed = packUpdates(items, limit);
    expect(packed.length).toBeGreaterThan(1);
    const locals = packed.map((p) => p.local);
    expect(locals).toEqual([...locals].sort((a, b) => a - b));
    expect(locals.at(-1)).toBe(30);
  });
});
