import { request } from "node:http";
import { FAST_SAVE, expect, test } from "./fixtures";
import { assetEntries, mp4Bytes, slash, uploadInPanel, waitForHostArchive } from "./docsHelpers";
import { FAST, editorBlocks, editorLocator, newPage, openFile, tune, uniqueName, waitEditable } from "./helpers";
import { startFakeHost, startServer } from "../tests/helpers/server";
import type { Page } from "@playwright/test";

// A media upload that a shutdown of the server cuts must survive in each browser, with one server and no proxy in front of it.

const MIB = 1024 * 1024;

type Block = { type: string; props: { url: string } };
const urlOf = async (page: Page, type: string) => ((await editorBlocks(page)) as Block[]).find((block) => block.type === type)?.props.url ?? "";

/** What the page saw of each upload request: the status of its answer, or the failure of the request. */
function watchUploads(page: Page) {
  const seen: string[] = [];
  const isUpload = (url: string, method: string) => url.includes("/api/assets") && !url.includes("/api/assets/") && method === "POST";
  page.on("response", (response) => {
    if (isUpload(response.url(), response.request().method())) seen.push(String(response.status()));
  });
  page.on("requestfailed", (failed) => {
    if (isUpload(failed.url(), failed.method())) seen.push(`failed: ${failed.failure()?.errorText ?? ""}`);
  });
  return seen;
}

async function holdSlot(url: string, page: Page): Promise<void> {
  const config = await page.evaluate(() => JSON.parse(document.getElementById("mw-config")!.textContent!) as { sessionToken: string; fileId: string });
  const headers = { Authorization: `Bearer ${config.sessionToken}`, "Content-Type": "application/octet-stream", "Content-Length": String(20 * MIB) };
  const req = request(`${url}/api/assets?room=${encodeURIComponent(config.fileId)}&kind=file`, { method: "POST", headers });
  req.on("error", () => undefined);
  await new Promise<void>((done) => req.write(Buffer.alloc(1024), () => done()));
}

test.describe("a media upload that the shutdown of the server cuts", () => {
  // The waits of one test add up to more than 130 s: a stop (15 s), a start (20 s), a poll (40 s), and the archive (60 s).
  test.describe.configure({ timeout: 180_000 });

  test("a large body that waits for the slot goes through when the server is back", async ({ browser }, info) => {
    const host = await startFakeHost();
    const server = await startServer({ webdist: true, host, save: FAST_SAVE });
    try {
      const { page, context } = await newPage(browser, false);
      await tune(page, { ...FAST, uploadRetryWaitMs: 300, uploadTries: 200 });
      const seen = watchUploads(page);
      const name = uniqueName("shutdown-large", "docs");
      await host.putFile(name, new Uint8Array());
      await openFile(page, server, "alice", name);
      await waitEditable(page);
      await editorLocator(page).locator(".bn-block-content").first().click();
      await holdSlot(server.url, page);
      await slash(page, "file", "File");
      const started = page.waitForRequest((req) => req.method() === "POST" && req.url().includes("/api/assets"));
      await uploadInPanel(page, { name: "big.bin", type: "application/octet-stream", bytes: Buffer.concat([Buffer.from(mp4Bytes()), Buffer.alloc(12 * MIB, 7)]) });
      await started;

      await server.stopProcess("SIGTERM");
      await expect.poll(() => seen.length).toBeGreaterThanOrEqual(1);
      info.annotations.push({ type: "first attempt that the shutdown cut", description: seen[0] ?? "" });
      expect(await urlOf(page, "file")).toBe("");
      await server.start({ restoreWindowMs: 2000 });
      await expect.poll(() => urlOf(page, "file"), { timeout: 40_000 }).toMatch(/^asset:[0-9a-f]{32}$/);
      // A save of 12 MiB has 43 s (TransferTimeout) before the next pass tries again, and the sandbox loopback can stall one PutFile.
      const archive = await waitForHostArchive(host, name, (bytes) => assetEntries(bytes).length === 1, 60_000);
      expect(assetEntries(archive)).toHaveLength(1);
      info.annotations.push({ type: "answers", description: seen.join(", ") });
      await context.close();
    } finally {
      await server.stop();
      await host.stop();
    }
  });

  test("a small media body that finds the server down keeps its block and file, and the page sends the file when the server is back", async ({ browser }, info) => {
    const host = await startFakeHost();
    const server = await startServer({ webdist: true, host, save: FAST_SAVE });
    try {
      const { page, context } = await newPage(browser, false);
      await tune(page, { ...FAST, uploadRetryWaitMs: 100, uploadTries: 5 });
      const seen = watchUploads(page);
      const name = uniqueName("shutdown-small", "docs");
      await host.putFile(name, new Uint8Array());
      await openFile(page, server, "alice", name);
      await waitEditable(page);
      await editorLocator(page).locator(".bn-block-content").first().click();
      // The page sends the request while the server runs. The test holds it until the server is down, so the first try and each next try find no server.
      let sendNow: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (sendNow = resolve));
      let held = false;
      await page.route(/\/api\/assets\?/, async (route) => {
        if (route.request().method() === "POST" && !held) {
          held = true;
          await gate;
        }
        await route.continue();
      });
      await slash(page, "video", "Video");
      await uploadInPanel(page, { name: "clip.mp4", type: "video/mp4", bytes: Buffer.from(mp4Bytes()) });
      await expect.poll(() => held).toBe(true);
      await server.stopProcess("SIGTERM");
      await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
      sendNow();
      await expect.poll(() => seen.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(6);
      await expect.poll(() => urlOf(page, "video"), { timeout: 10_000 }).toMatch(/^asset:[0-9a-f]{32}$/);
      const kept = await urlOf(page, "video");
      info.annotations.push({ type: "answers", description: seen.join(", ") });

      await server.start({ restoreWindowMs: 2000 });
      await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 30_000 });
      const archive = await waitForHostArchive(host, name, (bytes) => assetEntries(bytes).length === 1, 30_000);
      expect(assetEntries(archive)[0]).toContain(kept.slice("asset:".length));
      expect(await urlOf(page, "video")).toBe(kept);
      await context.close();
    } finally {
      await server.stop();
      await host.stop();
    }
  });
});
