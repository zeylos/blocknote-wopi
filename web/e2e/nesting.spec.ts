import { expect, test } from "./fixtures";
import { caretAtEnd, editorBlocks, editorLocator, expectSurvivesCodec, openFile, tune, uniqueName, waitEditable } from "./helpers";
import { markdownFeatures } from "../src/profiles/markdown/features";

interface Shape {
  type: string;
  content?: unknown;
  children?: Shape[];
}

const DOC = "para\n\n- item\n  - child\n\nlast\n";

function expectNoIllegalNesting(blocks: Shape[]): void {
  for (const block of blocks) {
    if ((block.children ?? []).length > 0) expect(markdownFeatures.childrenAllowedUnder, `children under ${block.type}`).toContain(block.type);
    expectNoIllegalNesting(block.children ?? []);
  }
}

const words = (blocks: unknown[]) => [...JSON.stringify(blocks).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("|");

async function start(page: import("@playwright/test").Page, server: Parameters<typeof openFile>[1]) {
  await tune(page);
  const name = uniqueName("nest");
  await server.putFile(name, DOC);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
}

async function expectValid(page: import("@playwright/test").Page) {
  const blocks = await editorBlocks(page);
  expectNoIllegalNesting(blocks as Shape[]);
  for (const word of ["para", "item", "child", "last"]) expect(words(blocks)).toContain(word);
  expectSurvivesCodec(blocks);
}

test("a block type change of a list item with children leaves no child under the new block", async ({ page, server }) => {
  await start(page, server);
  await caretAtEnd(page, "item");
  await page.keyboard.press("Shift+Home");
  await page.locator('.bn-formatting-toolbar button[aria-haspopup="menu"]').first().click();
  await page.locator('[role="menuitem"]', { hasText: /^Paragraph$/ }).click();
  await expect.poll(async () => ((await editorBlocks(page)) as Shape[]).map((b) => b.type)).toContain("paragraph");
  await expectValid(page);
  expect(((await editorBlocks(page)) as Shape[]).map((b) => b.type)).toEqual(["paragraph", "paragraph", "bulletListItem", "paragraph"]);
});

test("the move commands leave no child under a block that cannot hold children", async ({ page, server }) => {
  await start(page, server);
  await caretAtEnd(page, "last");
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Control+Shift+ArrowUp");
    await expectValid(page);
  }
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Control+Shift+ArrowDown");
    await expectValid(page);
  }
});

test("a drag of a block with the side menu leaves no child under a block that cannot hold children", async ({ page, server }) => {
  await start(page, server);
  const last = editorLocator(page).locator(".bn-block-content", { hasText: "last" });
  await last.hover();
  const handle = page.locator(".bn-side-menu [draggable='true']").first();
  await expect(handle).toBeVisible();
  const target = await editorLocator(page).locator(".bn-block-content", { hasText: "para" }).first().boundingBox();
  const from = await handle.boundingBox();
  expect(target && from).toBeTruthy();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(target!.x + 80, target!.y + target!.height - 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await expectValid(page);
  const order = ((await editorBlocks(page)) as Shape[]).map((b) => words([b]).split("|")[0]);
  expect(order, "the drag moved the block").not.toEqual(["para", "item", "last"]);
});
