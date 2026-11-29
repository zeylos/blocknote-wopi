// The real Drive web interface (static build on port 3000, see e2e/scripts/build-frontend.sh).
// The test skips when the interface is not up.
import { DRIVE_URL, storedText, uniqueName } from "./drive";
import { expect, test, watchPolicy } from "./fixtures";

const UI_URL = process.env.DRIVE_UI_URL ?? "http://localhost:3000";

async function uiIsUp(): Promise<boolean> {
  try {
    return (await fetch(UI_URL)).ok;
  } catch {
    return false;
  }
}

test("Drive interface: upload a .md file, open it with a double click, edit in the frame, and read the stored bytes", async ({ browser, browserName }) => {
  test.skip(!(await uiIsUp()), `the Drive interface is not up at ${UI_URL}`);
  test.skip(browserName !== "chromium", "The interface test runs in Chromium only, as the tests of Drive do.");

  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  const email = `ui-${Date.now().toString(36)}@example.com`;
  expect((await page.request.post(`${DRIVE_URL}/api/v1.0/e2e/user-auth/`, { data: { email } })).ok()).toBe(true);

  await page.goto(`${UI_URL}/`);
  // A "What's new" dialog opens on the first visit of a user and hides the page.
  const news = page.getByRole("dialog", { name: "What's new" });
  await expect(news.or(page.getByRole("link", { name: "My files" }))).toBeVisible({ timeout: 30_000 });
  if (await news.isVisible()) await news.getByRole("button", { name: "Close" }).click();
  await page.getByRole("link", { name: "My files" }).click();
  await expect(page.getByText("This tab is empty")).toBeVisible();

  const name = uniqueName("ui");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import" }).click();
  await page.getByRole("menuitem", { name: "Import files" }).click();
  await (await chooser).setFiles({ name, mimeType: "text/markdown", buffer: Buffer.from("# From Drive\n\nUploaded in the interface.\n") });

  // The grid shows the title, without the extension.
  const title = name.replace(/\.md$/, "");
  const row = page.getByRole("row", { name: title }).filter({ hasText: title }).filter({ visible: true }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  const [wopiPage] = await Promise.all([context.waitForEvent("page"), row.dblclick()]);
  const problems = await watchPolicy(wopiPage);

  const frame = wopiPage.frameLocator('iframe[name="office_frame"]');
  await expect(frame.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 60_000 });
  const editor = frame.locator(".bn-editor");
  await expect(editor).toContainText("Uploaded in the interface.");
  await editor.locator(".bn-block-content", { hasText: "Uploaded in the interface." }).click({ position: { x: 300, y: 8 } });
  await wopiPage.keyboard.press("End");
  await wopiPage.keyboard.type(" Edited in the frame.");
  await expect(frame.getByTestId("connection")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });

  const id = /\/wopi\/([0-9a-f-]{36})/.exec(wopiPage.url())?.[1];
  expect(id).toBeDefined();
  await wopiPage.close();
  await expect
    .poll(() => storedText({ id: id!, filename: name }), { timeout: 45_000, intervals: [1000, 2000] })
    .toBe("# From Drive\n\nUploaded in the interface. Edited in the frame.\n");
  expect(problems()).toEqual([]);
  await context.close();
});
