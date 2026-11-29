import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseInWorker, type WorkerLike } from "../../src/app/parse/parse-in-worker";
import type { ParseRequest } from "../../src/app/parse/protocol";
import type { CheckResult, ProfileId } from "../../src/profiles";
import { parsers } from "../../src/profiles/parsers";

const encode = (text: string) => new TextEncoder().encode(text);
const OK = { ok: true as const, blocks: [], meta: {} };
const RISKY: CheckResult = { class: "risky", items: [{ kind: "text", line: 8 }], total: 1 };

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  onmessageerror: WorkerLike["onmessageerror"] = null;
  terminated = 0;
  sent: ParseRequest[] = [];
  postMessage(message: ParseRequest) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated++;
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("parseInWorker with a check", () => {
  it("asks the worker for the check and gives the parse and the check in one result", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 1000, check: true });
    expect(worker.sent[0]).toMatchObject({ profileId: "md", check: true });
    worker.onmessage?.({ data: OK });
    expect(worker.terminated).toBe(0);
    worker.onmessage?.({ data: { check: RISKY } });
    await expect(pending).resolves.toEqual({ ...OK, check: RISKY });
    expect(worker.terminated).toBe(1);
  });

  it("does not ask for the check unless the caller wants it, and answers after the parse", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 1000 });
    expect(worker.sent[0]).toEqual({ profileId: "md", bytes: encode("a") });
    worker.onmessage?.({ data: OK });
    await expect(pending).resolves.toBe(OK);
  });

  it("does not ask for the check for a profile that has no check", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("spreadsheet" as ProfileId, encode("a"), { createWorker: () => worker, timeoutMs: 1000, check: true });
    expect(worker.sent[0]).not.toHaveProperty("check");
    worker.onmessage?.({ data: OK });
    await expect(pending).resolves.toBe(OK);
  });

  it("answers at once for a refusal of the file, with no wait for a check", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 1000, check: true });
    const refusal = { ok: false as const, error: { code: "not-utf8" as const, message: "x" } };
    worker.onmessage?.({ data: refusal });
    await expect(pending).resolves.toBe(refusal);
  });

  it("keeps the parse and marks the check `unchecked` when only the check passes the time limit", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 500, check: true });
    await vi.advanceTimersByTimeAsync(200);
    worker.onmessage?.({ data: OK });
    await vi.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toEqual({ ...OK, check: { class: "unchecked", reason: "too-slow" } });
    expect(worker.terminated).toBe(1);
  });

  it("refuses as too-slow when the parse itself passes the limit, also with a check", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 500, check: true });
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "too-slow" } });
  });

  it("keeps the parse and marks the check `unchecked` when the worker fails after the parse", async () => {
    for (const fail of ["onerror", "onmessageerror"] as const) {
      const worker = new FakeWorker();
      const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 1000, check: true });
      worker.onmessage?.({ data: OK });
      if (fail === "onerror") worker.onerror?.({ message: "out of memory" });
      else worker.onmessageerror?.();
      await expect(pending).resolves.toEqual({ ...OK, check: { class: "unchecked", reason: "failed" } });
    }
  });

  it("refuses as internal when the worker fails before the parse", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 1000, check: true });
    worker.onerror?.({ message: "boom" });
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "internal" } });
  });

  it("ignores a check answer that comes before the parse", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 100, check: true });
    worker.onmessage?.({ data: { check: RISKY } });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "too-slow" } });
  });
});

describe("parseInWorker in direct mode with a check", () => {
  it("runs the check of the profile after the parse", async () => {
    vi.useRealTimers();
    const result = await parseInWorker("md", encode('x"https://a.org/b"\n'), { mode: "direct", check: true });
    expect(result).toMatchObject({ ok: true, check: { class: "risky", items: [{ kind: "link", line: 1 }] } });
  });

  it("adds no check when the caller does not ask", async () => {
    vi.useRealTimers();
    const result = await parseInWorker("md", encode('x"https://a.org/b"\n'), { mode: "direct" });
    expect(result).not.toHaveProperty("check");
  });

  it("marks the check `unchecked` when the check throws, and keeps the parse", async () => {
    vi.useRealTimers();
    const original = parsers.md!;
    parsers.md = {
      checks: true,
      run: (bytes) => ({
        ...original.run(bytes),
        check: () => {
          throw new Error("boom");
        },
      }),
    };
    try {
      const result = await parseInWorker("md", encode("a\n"), { mode: "direct", check: true });
      expect(result).toMatchObject({ ok: true, check: { class: "unchecked", reason: "failed" } });
    } finally {
      parsers.md = original;
    }
  });

  it("runs the check on the tree of the parse that just ran, with no second parse of the file", async () => {
    vi.useRealTimers();
    const run = parsers.md!.run(encode("# T\n\n* a\n"));
    const before = JSON.stringify(run.result);
    expect(run.check).toBeTypeOf("function");
    expect(run.check!()).toEqual({ class: "none" });
    expect(JSON.stringify(run.result)).toBe(before);
  });
});
