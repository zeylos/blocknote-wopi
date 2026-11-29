import { test as base, type BrowserContext } from "@playwright/test";
import { startServer, type RunningServer } from "../tests/helpers/server";

// The host copy follows the document within a fraction of a second, not within a minute.
export const FAST_SAVE = { saveIntervalMs: 200, idleFlushMs: 200, closeGraceMs: 200, pollMs: 100 };

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Aborts each request to a host other than the local server, so that no test reaches the internet. */
export async function blockForeignRequests(context: BrowserContext): Promise<void> {
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && !LOCAL_HOSTS.has(url.hostname),
    (route) => route.abort("blockedbyclient"),
  );
}

// One server for each worker, with the built frontend, in fake host mode.
export const test = base.extend<{ networkGuard: void; context: BrowserContext }, { server: RunningServer }>({
  server: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const server = await startServer({ webdist: true, save: FAST_SAVE });
      await use(server);
      await server.stop();
    },
    { scope: "worker" },
  ],
  // A test makes a context with `browser.newContext()` or gets one from `page`. Both get the guard.
  networkGuard: [
    async ({ browser }, use) => {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        await blockForeignRequests(context);
        return context;
      };
      await use();
      browser.newContext = newContext;
    },
    { auto: true },
  ],
  context: async ({ context, networkGuard }, use) => {
    void networkGuard;
    await blockForeignRequests(context);
    await use(context);
  },
});

export { expect } from "@playwright/test";
