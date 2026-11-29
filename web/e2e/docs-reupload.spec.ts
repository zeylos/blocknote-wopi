import type { Page } from "@playwright/test";
import { FAST_SAVE, expect, test } from "./fixtures";
import { archiveEntries, assetEntries, imageBlocks, pasteWithFiles, pngBytes, shownImages, waitForHostArchive } from "./docsHelpers";
import { controlSockets, editorLocator, newPage, openFile, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import { startFakeHost, startServer } from "../tests/helpers/server";

const png = () => ({ name: "shot.png", type: "image/png", bytes: pngBytes([20, 90, 200]) });

/** The requests of the page to the asset routes, in order. */
function watchAssets(page: Page) {
  const seen: { method: string; bytes: Buffer | null }[] = [];
  const errors: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/assets")) seen.push({ method: request.method(), bytes: request.postDataBuffer() });
  });
  page.on("console", (message) => {
    // The 404 of a test route and a server that is down make the browser log these lines.
    if (message.type() === "error" && !/^(Failed to load resource|WebSocket connection to)/.test(message.text())) errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return { seen, errors, count: (method: string) => seen.filter((item) => item.method === method).length };
}

async function insertImage(page: Page, hostHolds = true) {
  await editorLocator(page).locator(".bn-block-content").first().click();
  await pasteWithFiles(page, {}, [png()]);
  await expect.poll(async () => (await imageBlocks(page))[0]?.props.url ?? "").toMatch(/^asset:[0-9a-f]{32}$/);
  if (hostHolds) await waitServerHolds(page);
  const [block] = await imageBlocks(page);
  return block!.props.url.slice("asset:".length);
}

test("a page that is online again after a lost connection sends an image again when the server lost it, and the image shows", async ({ browser, server }) => {
  const page = (await newPage(browser)).page;
  const net = await controlSockets(page);
  const assets = watchAssets(page);
  // The first load of the image answers 404: the page shows the missing image, as after a server that lost the asset.
  let lost = 0;
  await page.route(/\/api\/assets\/[0-9a-f]{32}\?/, async (route) => {
    const method = route.request().method();
    if ((method === "GET" && lost === 0) || (method === "HEAD" && lost === 1)) {
      lost++;
      await route.fulfill({ status: 404, body: "" });
    } else await route.continue();
  });
  const name = uniqueName("reup", "docs");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await insertImage(page);
  await expect.poll(() => shownImages(page)).toMatchObject([{ missing: true }]);
  expect(assets.count("POST")).toBe(1);
  expect(assets.count("HEAD")).toBe(0);

  net.goOffline();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
  net.goOnline();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);

  await expect.poll(() => assets.count("POST")).toBe(2);
  expect(assets.count("HEAD")).toBe(1);
  expect(assets.seen.filter((item) => item.method === "POST").map((item) => item.bytes?.equals(Buffer.from(png().bytes)))).toEqual([true, true]);
  await expect.poll(() => shownImages(page)).toMatchObject([{ missing: false }]);
  const [shown] = await shownImages(page);
  expect(shown!.src.startsWith("blob:")).toBe(true);
  await expect.poll(async () => (await shownImages(page))[0]!.width).toBeGreaterThan(0);
  expect(assets.errors).toEqual([]);
  await page.context().close();
});

test("a page that asks again after a reconnect and finds the asset sends nothing", async ({ browser, server }) => {
  const page = (await newPage(browser)).page;
  const net = await controlSockets(page);
  const assets = watchAssets(page);
  const name = uniqueName("reup-held", "docs");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await insertImage(page);
  net.goOffline();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
  net.goOnline();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);
  await expect.poll(() => assets.count("HEAD")).toBe(1);
  await page.waitForTimeout(300);
  expect(assets.count("POST")).toBe(1);
  expect((await shownImages(page))[0]!.missing).toBe(false);
  await page.context().close();
});

test("after a restart that no save preceded, the page restores the room, sends the image again, and the host archive holds it", async ({ browser }) => {
  const host = await startFakeHost();
  const server = await startServer({ webdist: true, host, save: FAST_SAVE });
  try {
    const { page, context } = await newPage(browser);
    const assets = watchAssets(page);
    const name = uniqueName("reup-restart", "docs");
    await host.putFile(name, new Uint8Array());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    // The host refuses each save, so no save of the host holds the image when the server dies.
    await host.failNext("PutFile", 503, 1000, name);
    const id = await insertImage(page, false);
    await page.waitForTimeout(500);
    expect(assets.count("POST")).toBe(1);
    expect((await host.getFile(name)).length).toBe(0);

    await server.kill();
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: 2000 });
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 30_000 });
    await waitEditable(page);

    await expect.poll(() => assets.count("POST")).toBe(2);
    expect(assets.count("HEAD")).toBe(1);
    expect(assets.seen.filter((item) => item.method === "POST").map((item) => item.bytes?.equals(Buffer.from(png().bytes)))).toEqual([true, true]);
    await expect.poll(async () => (await imageBlocks(page)).map((block) => block.props.url)).toEqual([`asset:${id}`]);
    await expect.poll(() => shownImages(page)).toMatchObject([{ missing: false }]);
    const archive = await waitForHostArchive(host, name, (bytes) => assetEntries(bytes).includes(`assets/${id}.png`));
    expect(Buffer.from(archiveEntries(archive)[`assets/${id}.png`]!).equals(Buffer.from(png().bytes))).toBe(true);
    await expect(page.getByTestId("notice-fatal")).toHaveCount(0);
    await expect(page.getByTestId("notice-discarded")).toHaveCount(0);
    expect(assets.errors).toEqual([]);
    await context.close();
  } finally {
    await server.stop();
    await host.stop();
  }
});
