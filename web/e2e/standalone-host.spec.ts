import { expect, test, FAST_SAVE } from "./fixtures";
import { caretAtEnd, editorLocator, newPage, openFile, uniqueName, waitEditable } from "./helpers";
import { startFakeHost, startServer } from "../tests/helpers/server";

const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

test("a page launched from the standalone host goes offline when the server is killed, and works again after the start", async ({ browser }) => {
  const host = await startFakeHost();
  const server = await startServer({ webdist: true, save: FAST_SAVE, host });
  try {
    const name = uniqueName("kill");
    await host.putFile(name, DOC);
    const a = await newPage(browser);
    await openFile(a.page, server, "alice", name);
    await waitEditable(a.page);

    await server.kill();
    await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
    await expect(editorLocator(a.page)).toHaveAttribute("contenteditable", "false");

    await server.start();
    await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 20_000 });
    await waitEditable(a.page);
    await expect(a.page.getByTestId("notice-fatal")).toHaveCount(0);

    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" after the start");
    await expect
      .poll(async () => new TextDecoder().decode(await host.getFile(name)), { timeout: 15_000 })
      .toContain("Alpha line after the start");
    await a.context.close();
  } finally {
    await server.stop();
    await host.stop();
  }
});
