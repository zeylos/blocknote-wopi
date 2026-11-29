import type { Page } from "@playwright/test";
import { expect, test, FAST_SAVE } from "./fixtures";
import { blockTexts, caretAtEnd, decode, editorLocator, newPage, openFile, waitEditable } from "./helpers";
import { startCluster } from "../tests/helpers/cluster";
import { fakeFileId } from "../tests/helpers/server";

const WINDOW_MS = Number(process.env["BN_RESTORE_WINDOW_MS"] ?? 3000);
const BACK = /^(saved|saving)$/;
const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

const expectBlock = (page: Page, text: string) => expect.poll(async () => (await blockTexts(page)).some((t) => t.includes(text))).toBe(true);

test("two pages on two replicas: the owner of the file moves, both pages come back with no reload and no notice, and the host file holds each edit", async ({ browser }) => {
  test.setTimeout(120_000);
  const cluster = await startCluster({ webdist: true, save: FAST_SAVE, restoreWindowMs: WINDOW_MS });
  try {
    const [s0, s1] = cluster.servers as [(typeof cluster.servers)[0], (typeof cluster.servers)[0]];
    const name = cluster.fileOwnedBy(0, "handoff", "md");
    const room = fakeFileId(name);
    await cluster.host.putFile(name, DOC);
    const a = await newPage(browser);
    const b = await newPage(browser);
    await openFile(a.page, s0, "alice", name);
    await waitEditable(a.page);
    await openFile(b.page, s0, "carol", name);
    await waitEditable(b.page);
    for (const { page } of [a, b]) await page.evaluate(() => ((window as unknown as { __stays: number }).__stays = 1));

    await cluster.host.failNext("PutFile", 503, 1000, name);
    await caretAtEnd(a.page, "Alpha line");
    await a.page.keyboard.type(" AAA");
    await caretAtEnd(b.page, "Beta line");
    await b.page.keyboard.type(" BBB");
    await expectBlock(a.page, "Beta line BBB");
    await expectBlock(b.page, "Alpha line AAA");
    await a.page.waitForTimeout(300);
    expect(decode(await cluster.host.getFile(name))).not.toContain("AAA");
    await cluster.host.resetCalls(name);

    await cluster.setPeers([s1]);
    await cluster.host.failNext("PutFile", 0, 0, name);
    for (const { page } of [a, b]) {
      await expect(page.getByTestId("connection")).toHaveAttribute("data-state", BACK, { timeout: WINDOW_MS + 30_000 });
      await waitEditable(page);
      await expect(page.getByTestId("notice-discarded")).toHaveCount(0);
      await expect(page.getByTestId("notice-fatal")).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __stays?: number }).__stays)).toBe(1);
    }
    // The pages are on the new owner, and the old owner holds no room.
    await expect.poll(async () => (await s1.relayInfo(room))?.conns ?? 0, { timeout: 30_000 }).toBe(2);
    expect(await s0.relayInfo(room)).toBeNull();
    for (const { page } of [a, b]) {
      await expectBlock(page, "Alpha line AAA");
      await expectBlock(page, "Beta line BBB");
      await expect(page.getByTestId("notice-discarded")).toHaveCount(0);
    }
    await expect
      .poll(async () => {
        const text = decode(await cluster.host.getFile(name));
        return text.includes("Alpha line AAA") && text.includes("Beta line BBB");
      }, { timeout: 30_000 })
      .toBe(true);
    const file = decode(await cluster.host.getFile(name));
    expect(file.split("AAA")).toHaveLength(2);
    expect(file.split("BBB")).toHaveLength(2);
    expect((await cluster.host.calls(name)).Unlock).toBe(0);

    // The pages still edit after the move. A click can land on another block while the layout settles, so the caret is checked.
    await expect
      .poll(async () => {
        await caretAtEnd(a.page, "Alpha line");
        return a.page.evaluate(() => getSelection()?.anchorNode?.textContent ?? "");
      })
      .toContain("Alpha line");
    await a.page.keyboard.type(" CCC");
    await expectBlock(b.page, "Alpha line AAA CCC");
    await expect.poll(async () => decode(await cluster.host.getFile(name)), { timeout: 30_000 }).toContain("Alpha line AAA CCC");
    await expect(editorLocator(a.page)).toHaveAttribute("contenteditable", "true");
    await a.context.close();
    await b.context.close();
  } finally {
    await cluster.stop();
  }
});
