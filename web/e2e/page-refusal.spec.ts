import { expect, test } from "./fixtures";
import { editorLocator, expectHostText, newPage, newTunedPage, openFile, saveAndLeave, status, uniqueName, waitEditable, waitReady } from "./helpers";
import { fakeFileId } from "../tests/helpers/server";

const SOURCE = "# Title\n\nA normal file with a [link](https://example.org/).\n";
const WORKER_FILE = /parse\.worker-[^/]+\.js/;

async function expectLocalView(page: import("@playwright/test").Page, reason: RegExp): Promise<void> {
  await expect(page.getByTestId("refused")).toBeVisible();
  await expect(page.getByTestId("refused-message")).toContainText(reason);
  await expect(page.getByTestId("local-notice")).toContainText("shows the file as it was when you opened it");
  await expect(page.getByTestId("refused-text")).toContainText("A normal file");
  await expect(editorLocator(page)).toHaveCount(0);
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  expect((await status(page)).state).toBe("closed");
}

test("a seeder whose worker file is missing shows a local view, and a healthy writer seeds and edits", async ({ browser, server }) => {
  const name = uniqueName("pr-404");
  await server.putFile(name, SOURCE);
  const a = await newPage(browser);
  await a.page.route(WORKER_FILE, (route) => route.fulfill({ status: 404, body: "not found" }));
  await openFile(a.page, server, "alice", name);
  await expectLocalView(a.page, /cannot start the converter/);

  const c = await newPage(browser);
  await openFile(c.page, server, "carol", name);
  await waitEditable(c.page);
  await expect(editorLocator(c.page)).toContainText("A normal file");
  await expect(c.page.getByTestId("refused")).toHaveCount(0);

  await c.page.locator(".bn-block-content", { hasText: "A normal file" }).first().click({ position: { x: 400, y: 8 } });
  await c.page.keyboard.press("End");
  await c.page.keyboard.type(" Carol.");
  await saveAndLeave(c.page);
  await expectHostText(server, name, "# Title\n\nA normal file with a [link](https://example.org/). Carol.\n");

  // The page of Alice is still local: it never joined again and never wrote.
  await expect(a.page.getByTestId("local-notice")).toBeVisible();
  expect((await status(a.page)).localUpdates).toBe(0);
  await Promise.all([a.context.close(), c.context.close()]);
});

test("a writer that waits in the room gets the seed when the seeder gives up", async ({ browser, server }) => {
  const name = uniqueName("pr-wait");
  await server.putFile(name, SOURCE);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const a = await newPage(browser);
  await a.page.route(WORKER_FILE, async (route) => {
    await gate;
    await route.fulfill({ status: 404, body: "not found" });
  });
  const held = a.page.waitForRequest(WORKER_FILE);
  await a.page.goto(server.launchUrl("alice", name));
  await held;

  const c = await newPage(browser);
  await c.page.goto(server.launchUrl("carol", name));
  await expect.poll(async () => (await status(c.page)).state).toBe("waiting");
  release();

  await waitReady(c.page);
  await waitEditable(c.page);
  await expect(editorLocator(c.page)).toContainText("A normal file");
  await expectLocalView(a.page, /cannot start the converter/);
  const info = await server.relayInfo(fakeFileId(name));
  expect(info?.edited).toBe(false);
  await Promise.all([a.context.close(), c.context.close()]);
});

test("a seeder that needs too much time shows a local view, and a healthy writer seeds and edits", async ({ browser, server }) => {
  const name = uniqueName("pr-slow");
  await server.putFile(name, SOURCE);
  const a = await newTunedPage(browser, { parseTimeoutMs: 1 });
  await openFile(a.page, server, "alice", name);
  await expectLocalView(a.page, /needs too much time to convert/);

  const c = await newPage(browser);
  await openFile(c.page, server, "carol", name);
  await waitEditable(c.page);
  await expect(editorLocator(c.page)).toContainText("A normal file");
  await expect(c.page.getByTestId("refused")).toHaveCount(0);
  await c.page.locator(".bn-block-content", { hasText: "A normal file" }).first().click({ position: { x: 400, y: 8 } });
  await c.page.keyboard.press("End");
  await c.page.keyboard.type(" Carol.");
  await saveAndLeave(c.page);
  await expectHostText(server, name, "# Title\n\nA normal file with a [link](https://example.org/). Carol.\n");
  await Promise.all([a.context.close(), c.context.close()]);
});
