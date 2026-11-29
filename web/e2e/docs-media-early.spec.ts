import { request } from "node:http";
import { FAST_SAVE, expect, test } from "./fixtures";
import { mp4Bytes, slash, uploadInPanel } from "./docsHelpers";
import { FAST, editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import { startServer, type RunningServer } from "../tests/helpers/server";
import type { Page } from "@playwright/test";

// The server waits for a free large slot, and then answers 429. It answers 413 for a body above the limit at once. These tests send large
// bodies with the browser, as `AssetClient` does, and check that each browser shows the answer while the body is still on its way.
// The default projects are Chromium and Firefox.

const MIB = 1024 * 1024;

interface Probe {
  status?: number;
  code?: string;
  error?: string;
  ms?: number;
  endedAfterAnswer?: boolean;
}

interface Auth {
  token: string;
  room: string;
}

async function authOf(page: Page): Promise<Auth> {
  const config = await page.evaluate(() => JSON.parse(document.getElementById("mw-config")!.textContent!) as { sessionToken: string; fileId: string });
  return { token: config.sessionToken, room: config.fileId };
}

/** Sends one large body from the page with `fetch`, as `AssetClient.send` does: it ends the request at an early error answer. */
function probe(page: Page, size: number, auth: Auth): Promise<Probe> {
  return page.evaluate(
    async ({ size, auth }) => {
      const started = performance.now();
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 15_000);
      try {
        const res = await fetch(`/api/assets?room=${encodeURIComponent(auth.room)}&kind=file`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/octet-stream" },
          body: new Blob([new Uint8Array(size)]),
          signal: stop.signal,
        });
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        const ms = Math.round(performance.now() - started);
        stop.abort();
        return { status: res.status, code: body.code, ms, endedAfterAnswer: stop.signal.aborted };
      } catch (error) {
        return { error: String(error), ms: Math.round(performance.now() - started) };
      } finally {
        clearTimeout(timer);
      }
    },
    { size, auth },
  );
}

/** Opens a large upload from Node and sends almost no body, so the server keeps the large slot of the room until the returned function runs. */
async function holdSlot(url: string, auth: Auth): Promise<() => void> {
  const address = `${url}/api/assets?room=${encodeURIComponent(auth.room)}&kind=file`;
  const headers = { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/octet-stream", "Content-Length": String(20 * MIB) };
  const req = request(address, { method: "POST", headers });
  req.on("error", () => undefined);
  await new Promise<void>((done) => req.write(Buffer.alloc(1024), () => done()));
  // A second large upload waits for the slot when the first one holds it. It gets no answer in 500 ms then.
  const waits = await new Promise<boolean>((done) => {
    const second = request(address, { method: "POST", headers: { ...headers, "Content-Length": String(12 * MIB) } });
    const timer = setTimeout(() => {
      done(true);
      second.destroy();
    }, 500);
    second.on("response", () => {
      clearTimeout(timer);
      done(false);
      second.destroy();
    });
    second.on("error", () => undefined);
    second.flushHeaders();
  });
  expect(waits).toBe(true);
  return () => req.destroy();
}

async function openNew(page: Page, server: RunningServer, prefix: string, tuning: object = {}) {
  await tune(page, { ...FAST, ...tuning });
  const name = uniqueName(prefix, "docs");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

type Block = { type: string; props: { url: string } };
const fileUrl = async (page: Page) => ((await editorBlocks(page)) as Block[]).find((block) => block.type === "file")?.props.url ?? "";

const isUpload = (url: string, method: string, request: { method(): string }) => url.includes("/api/assets") && !url.includes("/api/assets/") && request.method() === method;

test.describe("the early answers of a large upload", () => {
  test("a busy large slot gives the page the answer 429 after the wait of the server, for a body that the browser still sends", async ({ page }, info) => {
    const server = await startServer({ webdist: true, save: FAST_SAVE, env: { BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT: "1s" } });
    let release: () => void = () => undefined;
    try {
      await openNew(page, server, "early-429");
      const auth = await authOf(page);
      release = await holdSlot(server.url, auth);
      const results: Probe[] = [];
      for (const size of [12 * MIB, 30 * MIB]) results.push(await probe(page, size, auth));
      info.annotations.push({ type: "answers", description: JSON.stringify(results) });
      for (const result of results) expect(result).toMatchObject({ status: 429, code: "too-many-uploads" });
    } finally {
      release();
      await server.stop();
    }
  });

  test("a body above the media limit, and inside the bound of the drain, gives the page the answer 413", async ({ page }, info) => {
    const server = await startServer({ webdist: true, save: FAST_SAVE, env: { BLOCKNOTE_WOPI_MAX_MEDIA_BYTES: String(12 * MIB) } });
    try {
      await openNew(page, server, "early-413");
      const auth = await authOf(page);
      const results: Probe[] = [];
      for (const size of [12.5 * MIB, 13 * MIB]) results.push(await probe(page, size, auth));
      info.annotations.push({ type: "answers", description: JSON.stringify(results) });
      for (const result of results) expect(result).toMatchObject({ status: 413, code: "media-too-large" });
    } finally {
      await server.stop();
    }
  });

  test("an upload that the user starts while another upload holds the slot waits in one request, and the block gets its address after the release", async ({ page, server }) => {
    await openNew(page, server, "early-wait");
    const auth = await authOf(page);
    const release = await holdSlot(server.url, auth);
    try {
      const answers: number[] = [];
      let released = false;
      let answeredBeforeRelease = false;
      page.on("response", (response) => {
        if (!isUpload(response.url(), "POST", response.request())) return;
        answers.push(response.status());
        if (!released) answeredBeforeRelease = true;
      });
      await slash(page, "file", "File");
      const started = page.waitForRequest((req) => isUpload(req.url(), "POST", req));
      const big = Buffer.concat([Buffer.from(mp4Bytes()), Buffer.alloc(12 * MIB, 7)]);
      await uploadInPanel(page, { name: "big.bin", type: "application/octet-stream", bytes: big });
      await started;
      expect(await fileUrl(page)).toBe("");
      expect(answeredBeforeRelease).toBe(false);
      released = true;
      release();
      await expect.poll(() => fileUrl(page), { timeout: 30_000 }).toMatch(/^asset:[0-9a-f]{32}$/);
      expect(answers).toEqual([201]);
      await waitServerHolds(page);
    } finally {
      release();
    }
  });

  test("an upload that gets 429 after the wait tries again, and the block gets its address when the slot is free", async ({ page }) => {
    const server = await startServer({ webdist: true, save: FAST_SAVE, env: { BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT: "1s" } });
    let release: () => void = () => undefined;
    try {
      await openNew(page, server, "early-retry", { uploadRetryWaitMs: 200 });
      const auth = await authOf(page);
      release = await holdSlot(server.url, auth);
      const answers: number[] = [];
      page.on("response", (response) => {
        if (isUpload(response.url(), "POST", response.request())) answers.push(response.status());
      });
      await slash(page, "file", "File");
      const big = Buffer.concat([Buffer.from(mp4Bytes()), Buffer.alloc(12 * MIB, 7)]);
      await uploadInPanel(page, { name: "big.bin", type: "application/octet-stream", bytes: big });
      await expect.poll(() => answers.filter((status) => status === 429).length).toBeGreaterThanOrEqual(1);
      expect(await fileUrl(page)).toBe("");
      release();
      await expect.poll(() => fileUrl(page), { timeout: 30_000 }).toMatch(/^asset:[0-9a-f]{32}$/);
      expect(answers.at(-1)).toBe(201);
    } finally {
      release();
      await server.stop();
    }
  });
});
