import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PARSE_TIMEOUT_MS, parseInWorker, type WorkerLike } from "../../src/app/parse/parse-in-worker";
import type { ParseRequest } from "../../src/app/parse/protocol";
import { refusalKey } from "../../src/app/i18n";
import { markdownProfile } from "../../src/profiles/markdown";

const encode = (text: string) => new TextEncoder().encode(text);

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
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("parseInWorker with a fake worker", () => {
  it("sends the profile and the bytes, returns the answer, and ends the worker", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("# T\n"), { createWorker: () => worker, timeoutMs: 1000 });
    expect(worker.sent).toHaveLength(1);
    expect(worker.sent[0]?.profileId).toBe("md");
    expect(new TextDecoder().decode(worker.sent[0]?.bytes)).toBe("# T\n");
    const answer = { ok: true as const, blocks: [], meta: {} };
    worker.onmessage?.({ data: answer });
    await expect(pending).resolves.toBe(answer);
    expect(worker.terminated).toBe(1);
  });

  it("ends the worker and refuses as too-slow when the time limit passes", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(499);
    expect(worker.terminated).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "too-slow" } });
    expect(worker.terminated).toBe(1);
  });

  it("has a default time limit of 60 s", async () => {
    expect(DEFAULT_PARSE_TIMEOUT_MS).toBe(60_000);
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(worker.terminated).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "too-slow" } });
  });

  it("ignores an answer that comes after the time limit", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    worker.onmessage?.({ data: { ok: true, blocks: [], meta: {} } });
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "too-slow" } });
    expect(worker.terminated).toBe(1);
  });

  it("refuses as internal on an error event, and does not wait for the time limit", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, timeoutMs: 60_000 });
    worker.onerror?.({ message: "out of memory" });
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "internal", message: "out of memory" } });
    expect(worker.terminated).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses as internal when the worker sends a message that cannot be read", async () => {
    const worker = new FakeWorker();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker });
    worker.onmessageerror?.();
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "internal" } });
  });

  it("refuses as internal when the worker cannot start or the message cannot be sent", async () => {
    await expect(
      parseInWorker("md", encode("a"), {
        createWorker: () => {
          throw new Error("blocked");
        },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "internal", message: "blocked" } });

    const worker = new FakeWorker();
    worker.postMessage = () => {
      throw new Error("clone failed");
    };
    await expect(parseInWorker("md", encode("a"), { createWorker: () => worker })).resolves.toMatchObject({ ok: false, error: { code: "internal" } });
    expect(worker.terminated).toBe(1);
  });

  it("ends the worker when the signal aborts", async () => {
    const worker = new FakeWorker();
    const abort = new AbortController();
    const pending = parseInWorker("md", encode("a"), { createWorker: () => worker, signal: abort.signal });
    abort.abort();
    await pending;
    expect(worker.terminated).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    const late = new FakeWorker();
    const done = new AbortController();
    done.abort();
    await parseInWorker("md", encode("a"), { createWorker: () => late, signal: done.signal });
    expect(late.sent).toEqual([]);
    expect(late.terminated).toBe(1);
  });

  it("uses a new worker for each parse", async () => {
    const made: FakeWorker[] = [];
    const createWorker = () => {
      const worker = new FakeWorker();
      made.push(worker);
      return worker;
    };
    const first = parseInWorker("md", encode("a"), { createWorker });
    made[0]?.onmessage?.({ data: { ok: true, blocks: [], meta: {} } });
    await first;
    const second = parseInWorker("md", encode("b"), { createWorker });
    made[1]?.onmessage?.({ data: { ok: true, blocks: [], meta: {} } });
    await second;
    expect(made).toHaveLength(2);
    expect(made.map((worker) => worker.terminated)).toEqual([1, 1]);
  });
});

describe("parseInWorker without a Worker", () => {
  it("refuses in worker mode when the environment has no Worker", async () => {
    vi.stubGlobal("Worker", undefined);
    await expect(parseInWorker("md", encode("# T\n"))).resolves.toMatchObject({ ok: false, error: { code: "internal", message: "This browser cannot start a worker." } });
  });

  it("parses on the calling thread in direct mode", async () => {
    const result = await parseInWorker("md", encode("# T\n"), { mode: "direct" });
    expect(result).toEqual(markdownProfile.parse(encode("# T\n")));
    expect(result.ok).toBe(true);
  });

  it("returns the refusal of the profile in direct mode", async () => {
    await expect(parseInWorker("md", new Uint8Array([0xff]), { mode: "direct" })).resolves.toMatchObject({ ok: false, error: { code: "not-utf8" } });
  });
});

describe("the refusal text", () => {
  it("has a message for too-slow", () => {
    expect(refusalKey("too-slow")).toBe("refused.too-slow");
  });
});
