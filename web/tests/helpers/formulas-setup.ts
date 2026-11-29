import { beforeEach } from "vitest";

// jsdom has no `Worker`. A test in a DOM environment gets a worker object that runs the real KaTeX function of the worker in the same thread.
if (typeof document !== "undefined") {
  beforeEach(async () => {
    const { useInProcessFormulas } = await import("../docs/support/formulaWorker");
    useInProcessFormulas();
  });
}
