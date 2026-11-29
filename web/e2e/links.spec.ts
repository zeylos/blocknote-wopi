import { expect, test } from "./fixtures";
import { editorLocator, newPage, openFile, tune, uniqueName, waitEditable } from "./helpers";
import { exerciseLink, expectOpened, opened, recordOpen, watchTabs, type Address } from "./linkHelpers";

const ADDRESSES: Address[] = [
  { id: "https", href: "https://example.org/page", permitted: true },
  { id: "mailto", href: "mailto:a@example.org", permitted: true },
  { id: "ftp", href: "ftp://example.org/x", permitted: false },
  { id: "tel", href: "tel:+123", permitted: false },
  { id: "relative", href: "./other.md", permitted: false },
  { id: "fragment", href: "#heading", permitted: false },
  { id: "script", href: "javascript:alert(1)", permitted: false },
];


const markdown = (id: string, href: string) => `# heading\n\n[L-${id}](${href})\n`;

for (const address of ADDRESSES) {
  test(`${address.id}: a writer follows the link by each way, and only a permitted address opens`, async ({ page, server }) => {
    await tune(page);
    await recordOpen(page);
    const tabs = watchTabs(page);
    const name = uniqueName("links-writer");
    await server.putFile(name, markdown(address.id, address.href));
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const link = editorLocator(page).locator("a", { hasText: `L-${address.id}` });

    await link.hover();
    const toolbar = page.locator(".bn-link-toolbar");
    await toolbar.waitFor({ state: "visible" });
    const button = toolbar.getByRole("button", { name: "Open in new tab" });
    if (address.permitted) {
      await expect(button).toBeEnabled();
      await button.click();
      expectOpened(await opened(page), address.href, 1);
      await page.evaluate(() => ((window as unknown as { __opened: unknown[] }).__opened.length = 0));
    } else {
      await expect(button).toBeDisabled();
      await button.click({ force: true });
      expect(await opened(page)).toEqual([]);
    }
    await page.mouse.move(0, 0);

    await exerciseLink(page, tabs, address, { click: (options) => link.click(options), enter: () => page.keyboard.press("Enter") }, false);
  });

  test(`${address.id}: a reader follows the link by each way, and only a permitted address opens`, async ({ page, server }) => {
    await tune(page);
    await recordOpen(page);
    const tabs = watchTabs(page);
    const name = uniqueName("links-reader");
    await server.putFile(name, markdown(address.id, address.href));
    await openFile(page, server, "bob", name);
    const link = editorLocator(page).locator("a", { hasText: `L-${address.id}` });
    await expect(link).toBeVisible();
    await link.hover();
    await page.waitForTimeout(500);
    await expect(page.locator(".bn-link-toolbar")).toHaveCount(0);
    await exerciseLink(page, tabs, address, { click: (options) => link.click(options), enter: async () => (await link.focus(), await page.keyboard.press("Enter")) }, true);
  });

  test(`${address.id}: a refused file shows plain text with no link that opens`, async ({ page, server }) => {
    await tune(page);
    await recordOpen(page);
    const tabs = watchTabs(page);
    const name = uniqueName("links-refused");
    const filler = Array.from({ length: 6000 }, (_, i) => `Paragraph number ${String(i).padStart(5, "0")} of a very big file. `.repeat(5).trimEnd()).join("\n\n");
    await server.putFile(name, `${markdown(address.id, address.href)}\n${filler}\n`);
    await openFile(page, server, "alice", name);
    const text = page.getByTestId("refused-text");
    await expect(text).toContainText(address.href);
    await expect(text.locator("a")).toHaveCount(0);
    const at = { position: { x: 20, y: 10 } };
    await exerciseLink(
      page,
      tabs,
      { ...address, permitted: false },
      { click: (options) => text.click({ ...at, ...options }), enter: () => page.keyboard.press("Enter") },
      false,
    );
  });
}

test("a reader in a room with a writer gets the same rule for each address", async ({ browser, server }) => {
  const name = uniqueName("links-live");
  await server.putFile(name, ADDRESSES.map((a) => `[L-${a.id}](${a.href})`).join("\n\n") + "\n");
  const writer = await newPage(browser);
  const reader = await newPage(browser);
  await openFile(writer.page, server, "alice", name);
  await waitEditable(writer.page);
  await recordOpen(reader.page);
  const tabs = watchTabs(reader.page);
  await openFile(reader.page, server, "bob", name);
  await expect(editorLocator(reader.page)).toHaveAttribute("contenteditable", "false");
  await expect(editorLocator(reader.page).locator("a")).toHaveCount(ADDRESSES.length);
  for (const address of ADDRESSES) {
    const link = editorLocator(reader.page).locator("a", { hasText: `L-${address.id}` });
    await reader.page.evaluate(() => ((window as unknown as { __opened: unknown[] }).__opened.length = 0));
    await exerciseLink(reader.page, tabs, address, { click: (options) => link.click(options), enter: async () => (await link.focus(), await reader.page.keyboard.press("Enter")) }, true);
  }
  await Promise.all([writer.context.close(), reader.context.close()]);
});

for (const [way, options] of [
  ["a plain click", {}],
  ["a Ctrl+click", { modifiers: ["Control"] as const }],
  ["a middle click", { button: "middle" as const }],
] as const) {
  test(`${way} on an https link opens one real tab, and an ftp link opens none`, async ({ page, server }) => {
    await tune(page);
    const tabs = watchTabs(page);
    const name = uniqueName("popup");
    await server.putFile(name, "[web](https://example.org/page)\n\n[file](ftp://example.org/x)\n");
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const popup = page.context().waitForEvent("page");
    await editorLocator(page).locator("a", { hasText: "web" }).click({ ...options, modifiers: options.modifiers ? [...options.modifiers] : undefined });
    await popup;
    expect(tabs).toHaveLength(1);
    await editorLocator(page).locator("a", { hasText: "file" }).click({ ...options, modifiers: options.modifiers ? [...options.modifiers] : undefined });
    await page.waitForTimeout(500);
    expect(tabs).toHaveLength(1);
  });
}
