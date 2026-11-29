import { createServer, type Server } from "node:http";
import type { BrowserContext } from "@playwright/test";
import { expect, test } from "./fixtures";
import { controlProbe, startProbe } from "./probe";

const FIRST_PORT = 38_900;
const LAST_PORT = 39_299;

interface ForeignProbe {
  port: number;
  hits: string[];
  close(): Promise<void>;
}

/** A server on 127.0.0.2: the guard treats this address as foreign, and Linux loops it back to this machine. */
async function startForeignProbe(): Promise<ForeignProbe> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("x");
  });
  const start = FIRST_PORT + Math.floor(Math.random() * (LAST_PORT - FIRST_PORT));
  for (let i = 0; i <= LAST_PORT - FIRST_PORT; i++) {
    const port = FIRST_PORT + ((start - FIRST_PORT + i) % (LAST_PORT - FIRST_PORT + 1));
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.2", () => resolve(true));
    });
    if (bound) {
      return {
        port,
        hits,
        close: () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      };
    }
  }
  throw new Error(`No free port from ${FIRST_PORT} to ${LAST_PORT} for the foreign probe`);
}

async function expectAborted(context: BrowserContext): Promise<void> {
  const probe = await startForeignProbe();
  try {
    const address = `http://127.0.0.2:${probe.port}/x`;
    expect((await fetch(address)).status).toBe(200);
    expect(probe.hits).toEqual(["GET /x"]);
    probe.hits.length = 0;

    // A navigation is not subject to the content security policy of a page, so only the guard can stop it.
    const second = await context.newPage();
    const failed: string[] = [];
    second.on("requestfailed", (request) => failed.push(request.url()));
    await expect(second.goto(address)).rejects.toThrow();
    expect(failed).toContain(address);
    expect(probe.hits).toEqual([]);
  } finally {
    await probe.close();
  }
}

test("the fixture aborts each request to a foreign host", async ({ context }) => {
  await expectAborted(context);
});

test("a context that a test makes itself has the same guard", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    await expectAborted(context);
  } finally {
    await context.close();
  }
});

test("the probe server gets a request from the browser", async ({ page }) => {
  const probe = await startProbe();
  try {
    await controlProbe(probe);
    await page.setContent(`<img src="${probe.origin}/pixel.png">`);
    await expect.poll(() => probe.hits).toContain("GET /pixel.png");
  } finally {
    await probe.close();
  }
});
