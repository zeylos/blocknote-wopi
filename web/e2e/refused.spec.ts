import { expect, test } from "./fixtures";
import { encode, newPage, openFile, status, uniqueName, waitReady } from "./helpers";
import { fakeFileId } from "../tests/helpers/server";

// 6000 paragraphs of about 290 bytes are above the 1 MiB limit of the Markdown profile, and below its block limit.
const BIG = Array.from({ length: 6000 }, (_, i) => `Paragraph number ${String(i).padStart(5, "0")} of a very big file. `.repeat(5).trimEnd()).join("\n\n") + "\n";

test("a file above the size limit opens as read-only plain text, for every user, and the host bytes never change", async ({ browser, server }) => {
  expect(BIG.length).toBeGreaterThan(1024 * 1024);
  const name = uniqueName("big");
  await server.putFile(name, BIG);
  const before = await server.fakeState(name);

  const a = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await expect(a.page.getByTestId("refused")).toBeVisible();
  await expect(a.page.getByTestId("refused-message")).toContainText("too large");
  await expect(a.page.getByTestId("refused-text")).toContainText("Paragraph number 00000 of a very big file.");
  await expect(a.page.locator(".bn-editor")).toHaveCount(0);
  await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");

  const c = await newPage(browser);
  await openFile(c.page, server, "carol", name);
  await expect(c.page.getByTestId("refused-message")).toContainText("too large");
  await expect(c.page.getByTestId("local-notice")).toHaveCount(0);
  await expect(c.page.getByTestId("refused-text")).toContainText("Paragraph number 05999 of a very big file.");

  const b = await newPage(browser);
  await openFile(b.page, server, "bob", name);
  await expect(b.page.getByTestId("refused-message")).toContainText("too large");

  // The pushes run every 250 ms in these pages. None of them may write.
  await a.page.waitForTimeout(1500);
  for (const { page } of [a, c, b]) {
    const st = await status(page);
    expect(st.localUpdates).toBe(0);
    expect(st.unsaved).toBe(false);
  }
  const info = await server.relayInfo(fakeFileId(name));
  expect(info?.edited).toBe(false);
  await Promise.all([a.context.close(), c.context.close(), b.context.close()]);
  const after = await server.fakeState(name);
  expect(after.putCount).toBe(0);
  expect(after.hash).toBe(before.hash);
});

test("a file that is not UTF-8 opens as plain text and names the reason", async ({ browser, server }) => {
  const name = uniqueName("binary");
  const bytes = new Uint8Array([...encode("# Title\n\n"), 0xff, 0xfe, 0x41, 0x0a]);
  await server.putFile(name, bytes);
  const before = await server.fakeState(name);
  const a = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await expect(a.page.getByTestId("refused-message")).toContainText("not valid UTF-8");
  await expect(a.page.getByTestId("refused-text")).toContainText("# Title");
  await a.page.waitForTimeout(1000);
  await a.context.close();
  const after = await server.fakeState(name);
  expect(after.putCount).toBe(0);
  expect(after.hash).toBe(before.hash);
});

test("a reader that opens a refused file before any writer sees the file text", async ({ browser, server }) => {
  const name = uniqueName("solo");
  await server.putFile(name, BIG);
  const b = await newPage(browser);
  await openFile(b.page, server, "bob", name);
  await waitReady(b.page);
  await expect(b.page.getByTestId("refused-message")).toContainText("too large");
});
