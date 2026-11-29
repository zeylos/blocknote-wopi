import { afterEach, describe, expect, it, vi } from "vitest";
import { importDocx } from "../../src/import/docx";
import type { ConvertResponse } from "../../src/import/docx-protocol";
import { convertInWorker, type DocxWorkerLike } from "../../src/import/docx-run";
import { ImportRefused } from "../../src/import/errors";
import { makeDocx, para } from "./support/docx";

class FakeWorker implements DocxWorkerLike {
  onmessage: DocxWorkerLike["onmessage"] = null;
  onerror: DocxWorkerLike["onerror"] = null;
  onmessageerror: DocxWorkerLike["onmessageerror"] = null;
  terminated = false;
  posted: unknown[] = [];
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => vi.useRealTimers());

const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value }), (error: unknown) => ({ error }));

describe("the time limit of the conversion", () => {
  it("ends a worker that never answers after the limit, and refuses the import", async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const outcome = settle(convertInWorker(new Uint8Array(4), { createWorker: () => worker, timeoutMs: 20_000 }));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(worker.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(worker.terminated).toBe(true);
    const result = await outcome;
    expect((result as { error: ImportRefused }).error).toBeInstanceOf(ImportRefused);
    expect((result as { error: ImportRefused }).error).toMatchObject({ reason: "too-slow", limit: "20 seconds for the conversion" });
  });

  it("uses a limit of 20 seconds by default", async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const outcome = settle(importDocx(makeDocx({ body: para("x") }), { createWorker: () => worker }));
    await vi.advanceTimersByTimeAsync(19_000);
    expect(worker.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(worker.terminated).toBe(true);
    expect(((await outcome) as { error: ImportRefused }).error.reason).toBe("too-slow");
  });

  it("gives the answer of a worker that is in time, ends the worker, and stops the timer", async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const outcome = settle(convertInWorker(new Uint8Array(4), { createWorker: () => worker }));
    const response: ConvertResponse = { ok: true, output: { html: "<p>x</p>", images: [], counts: {} } };
    worker.onmessage?.({ data: response });
    expect(await outcome).toEqual({ value: response.ok ? response.output : null });
    expect(worker.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(worker.posted).toHaveLength(1);
  });

  it("passes the refusal of the worker on, with its reason and limit", async () => {
    const worker = new FakeWorker();
    const outcome = settle(convertInWorker(new Uint8Array(4), { createWorker: () => worker }));
    worker.onmessage?.({ data: { ok: false, reason: "too-large", limit: "32 MiB of converted text" } });
    expect(((await outcome) as { error: ImportRefused }).error).toMatchObject({ reason: "too-large", limit: "32 MiB of converted text" });
  });

  it("refuses when the worker fails, cannot be made, or sends an unreadable message", async () => {
    const failing = new FakeWorker();
    const first = settle(convertInWorker(new Uint8Array(4), { createWorker: () => failing }));
    failing.onerror?.({ message: "boom" });
    expect(((await first) as { error: ImportRefused }).error.reason).toBe("failed");
    const second = await settle(
      convertInWorker(new Uint8Array(4), {
        createWorker: () => {
          throw new Error("no worker");
        },
      }),
    );
    expect((second as { error: ImportRefused }).error.reason).toBe("failed");
    const unreadable = new FakeWorker();
    const third = settle(convertInWorker(new Uint8Array(4), { createWorker: () => unreadable }));
    unreadable.onmessageerror?.();
    expect(((await third) as { error: ImportRefused }).error.reason).toBe("failed");
  });

  it("does not give a late answer after the limit", async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const outcome = settle(convertInWorker(new Uint8Array(4), { createWorker: () => worker, timeoutMs: 100 }));
    const late = worker.onmessage;
    await vi.advanceTimersByTimeAsync(200);
    late?.({ data: { ok: true, output: { html: "", images: [], counts: {} } } });
    expect(((await outcome) as { error: ImportRefused }).error.reason).toBe("too-slow");
  });

  it("copies the bytes for the worker, so the caller keeps the file", async () => {
    const worker = new FakeWorker();
    const bytes = new Uint8Array([1, 2, 3]);
    void convertInWorker(bytes, { createWorker: () => worker, timeoutMs: 10 }).catch(() => undefined);
    const sent = (worker.posted[0] as { bytes: Uint8Array }).bytes;
    expect(sent).toEqual(bytes);
    expect(sent).not.toBe(bytes);
  });
});
