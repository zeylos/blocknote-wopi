import type { ConvertOutput, ConvertRequest, ConvertResponse } from "./docx-protocol";
import { ImportRefused } from "./errors";
import { IMPORT_LIMITS } from "./limits";

/** The part of `Worker` that the runner uses. A test gives a fake one. */
export interface DocxWorkerLike {
  onmessage: ((event: { data: ConvertResponse }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: ConvertRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface RunOptions {
  /** The time that the worker has to answer, in ms. */
  timeoutMs?: number;
  /** Makes the worker. The default is the bundled `docx.worker.ts`. */
  createWorker?: () => DocxWorkerLike;
}

const defaultWorker = (): DocxWorkerLike => new Worker(new URL("./docx.worker.ts", import.meta.url), { type: "module" }) as unknown as DocxWorkerLike;

/** Runs the conversion in a worker. The worker ends when it is too slow, and then the import is refused. */
export function convertInWorker(bytes: Uint8Array, options: RunOptions = {}): Promise<ConvertOutput> {
  const timeoutMs = options.timeoutMs ?? IMPORT_LIMITS.docxMs;
  return new Promise<ConvertOutput>((resolve, reject) => {
    let worker: DocxWorkerLike;
    try {
      worker = (options.createWorker ?? defaultWorker)();
    } catch {
      reject(new ImportRefused("failed"));
      return;
    }
    const done = (action: () => void) => {
      clearTimeout(timer);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      action();
    };
    const timer = setTimeout(() => done(() => reject(new ImportRefused("too-slow", `${timeoutMs / 1000} seconds for the conversion`))), timeoutMs);
    worker.onmessage = (event) => {
      const message = event.data;
      done(() => (message.ok ? resolve(message.output) : reject(new ImportRefused(message.reason, message.limit))));
    };
    worker.onerror = () => done(() => reject(new ImportRefused("failed")));
    worker.onmessageerror = () => done(() => reject(new ImportRefused("failed")));
    try {
      // The worker gets its own copy: the caller keeps the file.
      worker.postMessage({ bytes: bytes.slice() });
    } catch {
      done(() => reject(new ImportRefused("failed")));
    }
  });
}
