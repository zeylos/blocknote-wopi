import type { Browser, Page } from "@playwright/test";
import { expect, test, FAST_SAVE } from "./fixtures";
import { assetEntries, assetFile, imageBlocks, pasteWithFiles, pngBytes, shownImages } from "./docsHelpers";
import { blockTexts, caretAtEnd, controlSockets, decode, editorLocator, newPage, openFile, uniqueName, waitEditable } from "./helpers";
import { caretInLine, lineTexts } from "./txtHelpers";
import { startFakeHost, startServer, type FakeHostProcess, type RunningServer } from "../tests/helpers/server";

const WINDOW_MS = Number(process.env["BN_RESTORE_WINDOW_MS"] ?? 4000);
const BACK = /^(saved|saving)$/;
const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

async function withEnv(fn: (env: { host: FakeHostProcess; server: RunningServer }) => Promise<void>): Promise<void> {
  const host = await startFakeHost();
  const server = await startServer({ webdist: true, save: FAST_SAVE, host });
  try {
    await fn({ host, server });
  } finally {
    await server.stop();
    await host.stop();
  }
}

const connection = (page: Page) => page.getByTestId("connection");

async function expectOffline(page: Page): Promise<void> {
  await expect(connection(page)).toHaveAttribute("data-state", "offline");
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
}

async function expectBack(page: Page): Promise<void> {
  await expect(connection(page)).toHaveAttribute("data-state", BACK, { timeout: WINDOW_MS + 20_000 });
  await waitEditable(page);
  await expect(page.getByTestId("notice-discarded")).toHaveCount(0);
  await expect(page.getByTestId("notice-fatal")).toHaveCount(0);
}

async function expectBlock(page: Page, text: string): Promise<void> {
  await expect.poll(async () => (await blockTexts(page)).some((t) => t.includes(text))).toBe(true);
}

async function expectHost(host: FakeHostProcess, name: string, ...parts: string[]): Promise<void> {
  await expect
    .poll(async () => {
      const text = decode(await host.getFile(name));
      return parts.every((p) => text.includes(p));
    }, { timeout: 20_000 })
    .toBe(true);
}

async function twoPages(browser: Browser, server: RunningServer, name: string) {
  const a = await newPage(browser);
  const b = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await waitEditable(a.page);
  await openFile(b.page, server, "carol", name);
  await waitEditable(b.page);
  return { a, b };
}

test("two pages edit a .md file; the server is killed 300 ms after the last key; both pages come back with every edit", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-md");
    await host.putFile(name, DOC);
    const { a, b } = await twoPages(browser, server, name);
    await host.failNext("PutFile", 503, 1000, name);
    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" AAA");
    await caretAtEnd(b.page, "Beta line");
    await b.page.keyboard.type(" BBB");
    await expectBlock(a.page, "Beta line BBB");
    await expectBlock(b.page, "Alpha line AAA");
    await a.page.waitForTimeout(300);
    await server.kill();
    expect(decode(await host.getFile(name))).not.toContain("AAA");
    await expectOffline(a.page);
    await expectOffline(b.page);

    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: WINDOW_MS });
    await expectBack(a.page);
    await expectBack(b.page);
    for (const page of [a.page, b.page]) {
      await expectBlock(page, "Alpha line AAA");
      await expectBlock(page, "Beta line BBB");
    }
    await expectHost(host, name, "Alpha line AAA", "Beta line BBB");
    await a.context.close();
    await b.context.close();
  });
});

test("a graceful stop of the server gives the same result as a kill", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-term");
    await host.putFile(name, DOC);
    const { a, b } = await twoPages(browser, server, name);
    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" AAA");
    await caretAtEnd(b.page, "Beta line");
    await b.page.keyboard.type(" BBB");
    await expectBlock(a.page, "Beta line BBB");
    await expectBlock(b.page, "Alpha line AAA");
    await a.page.waitForTimeout(300);
    await server.stopProcess();
    await expectOffline(a.page);
    await expectOffline(b.page);
    await server.start({ restoreWindowMs: WINDOW_MS });
    await expectBack(a.page);
    await expectBack(b.page);
    for (const page of [a.page, b.page]) {
      await expectBlock(page, "Alpha line AAA");
      await expectBlock(page, "Beta line BBB");
    }
    await expectHost(host, name, "Alpha line AAA", "Beta line BBB");
    await a.context.close();
    await b.context.close();
  });
});

test("the same for a .txt file", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-txt", "txt");
    await host.putFile(name, "one\ntwo\nthree\n");
    const { a, b } = await twoPages(browser, server, name);
    await host.failNext("PutFile", 503, 1000, name);
    await caretInLine(a.page, 0);
    await a.page.keyboard.type(" AAA");
    await caretInLine(b.page, 2);
    await b.page.keyboard.type(" BBB");
    for (const page of [a.page, b.page]) await expect.poll(() => lineTexts(page)).toEqual(["one AAA", "two", "three BBB"]);
    await a.page.waitForTimeout(300);
    await server.kill();
    await expectOffline(a.page);
    await expectOffline(b.page);
    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: WINDOW_MS });
    await expectBack(a.page);
    await expectBack(b.page);
    for (const page of [a.page, b.page]) expect(await lineTexts(page)).toEqual(["one AAA", "two", "three BBB"]);
    await expect.poll(async () => decode(await host.getFile(name)), { timeout: 20_000 }).toBe("one AAA\ntwo\nthree BBB\n");
    await a.context.close();
    await b.context.close();
  });
});

test("a .docs file with an image that no save wrote: the image shows again and the host archive holds it", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-docs", "docs");
    await host.putFile(name, new Uint8Array());
    const png = { name: "shot.png", type: "image/png", bytes: pngBytes([20, 90, 200]) };
    const { a, b } = await twoPages(browser, server, name);
    await host.failNext("PutFile", 503, 1000, name);
    await editorLocator(a.page).locator(".bn-block-content").first().click();
    await pasteWithFiles(a.page, {}, [png]);
    await expect.poll(async () => (await imageBlocks(a.page))[0]?.props.url ?? "").toMatch(/^asset:[0-9a-f]{32}$/);
    await expect.poll(async () => (await imageBlocks(b.page))[0]?.props.url ?? "").toMatch(/^asset:[0-9a-f]{32}$/);
    const id = assetFile(png.bytes).id;
    await a.page.waitForTimeout(300);
    expect((await host.getFile(name)).length).toBe(0);
    await server.kill();
    await expectOffline(a.page);
    await expectOffline(b.page);
    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: WINDOW_MS });
    await expectBack(a.page);
    await expectBack(b.page);
    for (const page of [a.page, b.page]) {
      await expect.poll(async () => (await imageBlocks(page)).map((block) => block.props.url)).toEqual([`asset:${id}`]);
      await expect.poll(() => shownImages(page)).toMatchObject([{ missing: false }]);
    }
    await expect
      .poll(async () => {
        const bytes = await host.getFile(name);
        try {
          return bytes.length > 0 && assetEntries(bytes).includes(`assets/${id}.png`);
        } catch {
          return false;
        }
      }, { timeout: 20_000 })
      .toBe(true);
    await a.context.close();
    await b.context.close();
  });
});

test("the host file changes while the server is down: the pages show the notice and the unsaved copy", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-changed");
    await host.putFile(name, DOC);
    const { a, b } = await twoPages(browser, server, name);
    await host.failNext("PutFile", 503, 1000, name);
    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" AAA");
    await caretAtEnd(b.page, "Beta line");
    await b.page.keyboard.type(" BBB");
    await expectBlock(a.page, "Beta line BBB");
    await expectBlock(b.page, "Alpha line AAA");
    await a.page.waitForTimeout(300);
    await server.kill();
    await expectOffline(a.page);
    await expectOffline(b.page);
    await host.failNext("PutFile", 0, 0, name);
    const before = (await host.fakeState(name)).putCount;
    await host.putFile(name, "# Doc\n\nChanged elsewhere\n");
    const changed = (await host.fakeState(name)).putCount;
    await server.start({ restoreWindowMs: Math.min(WINDOW_MS, 1500) });
    for (const page of [a.page, b.page]) {
      await expect(connection(page)).toHaveAttribute("data-state", BACK, { timeout: 30_000 });
      await expect(page.getByTestId("notice-discarded")).toBeVisible();
      await expect(page.getByTestId("copy-version")).toBeVisible();
      await expectBlock(page, "Changed elsewhere");
      expect((await blockTexts(page)).join("|")).not.toContain("AAA");
    }
    expect(decode(await host.getFile(name))).toBe("# Doc\n\nChanged elsewhere\n");
    expect((await host.fakeState(name)).putCount).toBe(changed);
    expect(changed).toBeGreaterThanOrEqual(before);
    await a.context.close();
    await b.context.close();
  });
});

test("a page that opens the file while the server starts does not destroy the edits of the other page", async ({ browser }) => {
  await withEnv(async ({ host, server }) => {
    const name = uniqueName("restore-reload");
    await host.putFile(name, DOC);
    const a = await newPage(browser);
    const net = await controlSockets(a.page);
    await openFile(a.page, server, "alice", name);
    await waitEditable(a.page);
    await host.failNext("PutFile", 503, 1000, name);
    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" AAA");
    await a.page.waitForTimeout(300);
    await server.kill();
    await expectOffline(a.page);
    net.goOffline();

    const b = await newPage(browser);
    await b.page.reload().catch(() => undefined);
    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: 8000 });
    await b.page.goto(server.launchUrl("carol", name));
    await expect
      .poll(() => b.page.evaluate(() => window.__blocknoteWopi?.client.status.state ?? ""), { timeout: 15_000 })
      .toBe("waiting");
    await expect(connection(b.page)).toHaveAttribute("data-state", "connecting");
    net.goOnline();
    await expectBack(a.page);
    await expectBack(b.page);
    for (const page of [a.page, b.page]) await expectBlock(page, "Alpha line AAA");
    await expectHost(host, name, "Alpha line AAA");
    await a.context.close();
    await b.context.close();
  });
});
