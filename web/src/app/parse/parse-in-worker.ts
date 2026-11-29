import { parsers } from "../../profiles/parsers";
import type { CheckResult, ParseResult, ProfileId } from "../../profiles";
import { isCheckResponse, type ParseRequest, type WorkerMessage } from "./protocol";

export const DEFAULT_PARSE_TIMEOUT_MS = 60_000;

/** The part of `Worker` that the wrapper uses. A test gives a fake one. */
export interface WorkerLike {
  onmessage: ((event: { data: WorkerMessage }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: ParseRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface ParseOptions {
  /** The time that the worker has to answer. */
  timeoutMs?: number;
  /**
   * `worker` (default) parses in a new module worker. `direct` parses on the calling thread, with no time limit:
   * only for an environment with no `Worker`, such as the unit tests in Node.
   */
  mode?: "worker" | "direct";
  /**
   * Also run the check of the profile, in the same worker and inside the same time limit. A profile with no check ignores it.
   * A check that does not end in time, or that fails, gives the class `unchecked`. The parse result stays.
   */
  check?: boolean;
  /** Ends the worker at once when the signal aborts. The result is then a refusal that nobody uses. */
  signal?: AbortSignal;
  /** Makes the worker. The default is the bundled `parse.worker.ts`. */
  createWorker?: () => WorkerLike;
}

const refusal = (code: "too-slow" | "internal", message: string): ParseResult => ({ ok: false, error: { code, message } });

const unchecked = (reason: "too-slow" | "failed"): CheckResult => ({ class: "unchecked", reason });

const withCheck = (result: ParseResult, check: CheckResult): ParseResult => (result.ok ? { ...result, check } : result);

const defaultWorker = (): WorkerLike => new Worker(new URL("./parse.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike;

/** Never rejects and never throws. A slow, failed, or missing worker gives a refusal. */
export function parseInWorker(profileId: ProfileId, bytes: Uint8Array, options: ParseOptions = {}): Promise<ParseResult> {
  if (options.mode === "direct") {
    const parser = parsers[profileId];
    if (!parser) return Promise.resolve(refusal("internal", `No parser for the profile ${profileId}.`));
    const run = parser.run(bytes);
    if (!options.check || !run.result.ok || !run.check) return Promise.resolve(run.result);
    try {
      return Promise.resolve(withCheck(run.result, run.check()));
    } catch {
      return Promise.resolve(withCheck(run.result, unchecked("failed")));
    }
  }
  const wantsCheck = options.check === true && parsers[profileId]?.checks === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
  const createWorker = options.createWorker ?? (typeof Worker === "undefined" ? null : defaultWorker);
  if (!createWorker) return Promise.resolve(refusal("internal", "This browser cannot start a worker."));

  return new Promise<ParseResult>((resolve) => {
    let worker: WorkerLike;
    try {
      worker = createWorker();
    } catch (error) {
      resolve(refusal("internal", error instanceof Error ? error.message : String(error)));
      return;
    }
    // The parse answer, while the worker still runs the check.
    let parsed: ParseResult | null = null;
    const finish = (result: ParseResult) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      resolve(result);
    };
    const onAbort = () => finish(refusal("internal", "The parse was cancelled."));
    options.signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => finish(parsed ? withCheck(parsed, unchecked("too-slow")) : refusal("too-slow", `The parse needs more than ${timeoutMs} ms.`)), timeoutMs);
    worker.onmessage = (event) => {
      const message = event.data;
      if (isCheckResponse(message)) {
        if (parsed) finish(withCheck(parsed, message.check));
      } else if (wantsCheck && message.ok) parsed = message;
      else finish(message);
    };
    worker.onerror = (event) => finish(parsed ? withCheck(parsed, unchecked("failed")) : refusal("internal", event.message || "The parse worker failed."));
    worker.onmessageerror = () =>
      finish(parsed ? withCheck(parsed, unchecked("failed")) : refusal("internal", "The parse worker sent a message that the page cannot read."));
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    try {
      worker.postMessage(wantsCheck ? { profileId, bytes, check: true } : { profileId, bytes });
    } catch (error) {
      finish(refusal("internal", error instanceof Error ? error.message : String(error)));
    }
  });
}
