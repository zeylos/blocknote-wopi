import { startServer } from "../tests/helpers/server";
import { FAST_SAVE, expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, editorLocator, expectHostText, newPage, openFile, openWithTokenLifetime, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

test("the page warns when the session token expires soon", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("token");
  await server.putFile(name, "text\n");
  await openWithTokenLifetime(page, server, "alice", name, 5 * 60_000);
  await expect(page.getByTestId("notice-token-expiring")).toBeVisible();
});

test("a conflict shows the two choices, and the choice to keep writes this version", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("keep");
  await server.putFile(name, "# T\n\nbase\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "base");
  await page.keyboard.type(" one");
  await waitServerHolds(page);
  await expectHostText(server, name, "# T\n\nbase one\n");

  await server.takeForeignLock(await server.launch("carol", { file: name }));
  await caretAtEnd(page, "base one");
  await page.keyboard.type(" two");
  await expect(page.getByTestId("notice-conflict")).toBeVisible();
  await expect(page.getByTestId("conflict-keep")).toBeVisible();
  await expect(page.getByTestId("conflict-reload")).toBeVisible();
  await page.getByTestId("conflict-keep").click();
  await expect(page.getByTestId("notice-conflict")).toHaveCount(0);
  await expectHostText(server, name, "# T\n\nbase one two\n");
});

test("the choice to load the host version replaces the document in every page", async ({ browser, server }) => {
  const name = uniqueName("reload");
  await server.putFile(name, "# T\n\nbase\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);
  await caretAtEnd(a.page, "base");
  await a.page.keyboard.type(" one");
  await waitServerHolds(a.page);
  await expectHostText(server, name, "# T\n\nbase one\n");

  const lock = await server.launch("carol", { file: name });
  await server.takeForeignLock(lock);
  await caretAtEnd(a.page, "base one");
  await a.page.keyboard.type(" lost");
  await expect(a.page.getByTestId("notice-conflict")).toBeVisible();
  await expect(c.page.getByTestId("notice-conflict")).toBeVisible();

  await a.page.getByTestId("conflict-reload").click();
  await expect(a.page.getByTestId("notice-conflict")).toHaveCount(0);
  await expect(c.page.getByTestId("notice-conflict")).toHaveCount(0);
  const hostDocument = ["T", "base one"];
  await expect.poll(() => blockTexts(a.page)).toEqual(hostDocument);
  await expect.poll(() => blockTexts(c.page)).toEqual(hostDocument);
  await expect(editorLocator(a.page)).not.toContainText("lost");
});

test("after a server restart the page goes offline, reconnects, and shows a notice that names the action, because the fake host lost the session", async ({ browser }) => {
  const server = await startServer({ webdist: true, save: FAST_SAVE });
  try {
    const name = uniqueName("restart");
    await server.putFile(name, "# R\n\nAlpha\n");
    const a = await newPage(browser);
    await openFile(a.page, server, "alice", name);
    await waitEditable(a.page);
    await server.stopProcess();
    await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
    await expect(editorLocator(a.page)).toHaveAttribute("contenteditable", "false");
    await server.restart();
    // The restarted host does not know the session, so the load of the file gets a 403, which is fatal for the client.
    await expect(a.page.getByTestId("notice-fatal")).toContainText("Open the file again from the file manager", { timeout: 20_000 });
    await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "closed");
    await a.context.close();
  } finally {
    await server.stop();
  }
});
