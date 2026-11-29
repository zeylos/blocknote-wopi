import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorLocator, newPage, openFile, uniqueName, waitEditable } from "./helpers";

const SOURCE = "# Title\n\nA normal file with a [link](https://example.org/).\n";
const WORKER_FILE = /parse\.worker-[^/]+\.js/;
const FILE_GET = /\/file(\?|$)/;
const NOT_UTF8 = new Uint8Array([0x23, 0x20, 0x54, 0x0a, 0xff, 0xfe, 0x41, 0x0a]);

/** The left edge of the title, and of the first line of content (the message box for a message view). */
async function lefts(page: Page, anchor: string, box = false): Promise<{ title: number; content: number }> {
  return page.evaluate(
    ([selector, useBox]) => {
      const title = document.querySelector('[data-testid="file-name"]')!.getBoundingClientRect().left;
      const root = document.querySelector(selector!)!;
      if (useBox) return { title, content: root.getBoundingClientRect().left };
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
      const range = document.createRange();
      range.selectNodeContents(walker.nextNode()!);
      return { title, content: range.getClientRects()[0]!.left };
    },
    [anchor, box] as const,
  );
}

const expectAligned = async (page: Page, anchor: string, box = false) => {
  await expect.poll(async () => {
    const { title, content } = await lefts(page, anchor, box);
    return Math.abs(title - content);
  }).toBeLessThanOrEqual(1);
};

function hold() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { release, handler: async (route: Route) => { await gate; await route.continue(); } };
}

test.describe("the title of the page starts where the first line of content starts", () => {
  test("a collab editor, in each profile", async ({ browser, server }) => {
    for (const ext of ["md", "txt", "docs"]) {
      const { context, page } = await newPage(browser);
      const name = uniqueName("inset", ext);
      await server.putFile(name, ext === "docs" ? docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "A line" }] }])) : SOURCE);
      await openFile(page, server, "alice", name);
      await waitEditable(page);
      await expectAligned(page, ".bn-editor .bn-inline-content");
      await context.close();
    }
  });

  test("a reader that sees blocks before any writer", async ({ browser, server }) => {
    const { context, page } = await newPage(browser);
    const name = uniqueName("inset-solo");
    await server.putFile(name, SOURCE);
    await openFile(page, server, "bob", name);
    await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
    await expectAligned(page, ".bn-editor .bn-inline-content");
    await context.close();
  });

  test("a message view: the refused file, for a writer and for a reader", async ({ browser, server }) => {
    for (const user of ["alice", "bob"] as const) {
      const { context, page } = await newPage(browser);
      const name = uniqueName("inset-refused");
      await server.putFile(name, NOT_UTF8);
      await openFile(page, server, user, name);
      await expect(page.getByTestId("refused-message")).toBeVisible();
      await expectAligned(page, '[data-testid="refused-message"]', true);
      await context.close();
    }
  });

  test("the local view of a page that cannot convert the file", async ({ browser, server }) => {
    const { context, page } = await newPage(browser);
    const name = uniqueName("inset-local");
    await server.putFile(name, SOURCE);
    await page.route(WORKER_FILE, (route) => route.fulfill({ status: 404, body: "not found" }));
    await openFile(page, server, "alice", name);
    await expect(page.getByTestId("local-notice")).toBeVisible();
    await expectAligned(page, '[data-testid="refused-message"]', true);
    await context.close();
  });

  test("the loading text of a writer and of a reader, and the failure of a reader", async ({ browser, server }) => {
    const name = uniqueName("inset-load");
    await server.putFile(name, SOURCE);

    const writer = await newPage(browser);
    const held = hold();
    await writer.page.route(WORKER_FILE, held.handler);
    await writer.page.goto(server.launchUrl("alice", name));
    await expect(writer.page.locator(".loading")).toBeVisible();
    await expectAligned(writer.page, ".loading");
    held.release();
    await writer.context.close();

    const reader = await newPage(browser);
    const slow = hold();
    await reader.page.route(FILE_GET, slow.handler);
    await reader.page.goto(server.launchUrl("bob", name));
    await expect(reader.page.getByTestId("refused")).toBeVisible();
    await expectAligned(reader.page, '[data-testid="refused"] > p:last-child');
    slow.release();
    await reader.context.close();

    const failed = await newPage(browser);
    await failed.page.route(FILE_GET, (route) => route.fulfill({ status: 500, body: "no" }));
    await failed.page.goto(server.launchUrl("bob", name));
    await expect(failed.page.getByTestId("refused")).toBeVisible();
    await expectAligned(failed.page, '[data-testid="refused"] > p:last-child');
    await failed.context.close();
  });
});
