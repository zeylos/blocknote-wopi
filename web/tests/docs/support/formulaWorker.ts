import { renderRequest } from "../../../src/profiles/docs/katex-core";
import type { FormulaMessage, FormulaRequest } from "../../../src/profiles/docs/formula-protocol";
import { FormulaRenderer, configureFormulas, type FormulaOptions, type FormulaWorkerLike } from "../../../src/profiles/docs/formula-service";

/** A worker object for jsdom and Node. It runs the real KaTeX function of the worker in the same thread, and it answers in a microtask. */
export class InProcessWorker implements FormulaWorkerLike {
  onmessage: FormulaWorkerLike["onmessage"] = null;
  onerror: FormulaWorkerLike["onerror"] = null;
  onmessageerror: FormulaWorkerLike["onmessageerror"] = null;
  terminated = false;
  requests: FormulaRequest[] = [];

  constructor() {
    queueMicrotask(() => this.send({ ready: true }));
  }

  postMessage(request: FormulaRequest): void {
    this.requests.push(request);
    queueMicrotask(() => this.send(renderRequest(request)));
  }

  terminate(): void {
    this.terminated = true;
  }

  private send(data: FormulaMessage): void {
    if (!this.terminated) this.onmessage?.({ data });
  }
}

/**
 * A worker that is ready and never answers a formula that `silent` accepts, as a worker in an endless loop.
 * The other formulas get the real answer.
 */
export class SilentWorker extends InProcessWorker {
  constructor(private readonly silent: (source: string) => boolean) {
    super();
  }

  override postMessage(request: FormulaRequest): void {
    if (this.silent(request.source)) this.requests.push(request);
    else super.postMessage(request);
  }
}

/** Makes the service use in-process workers. Returns the service and the list of workers that it made. */
export function useInProcessFormulas(options: Partial<FormulaOptions> = {}): { renderer: FormulaRenderer; workers: InProcessWorker[] } {
  const workers: InProcessWorker[] = [];
  const renderer = configureFormulas({
    createWorker: () => {
      const worker = new InProcessWorker();
      workers.push(worker);
      return worker;
    },
    ...options,
  });
  return { renderer, workers };
}
