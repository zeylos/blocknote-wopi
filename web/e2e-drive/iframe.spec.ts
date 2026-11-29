import type { Page } from "@playwright/test";
import { DriveUser, EDITOR_URL, storedText, uniqueName } from "./drive";
import { expect, test, watchPolicy } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n";
// The service lists 3001 in BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS (e2e/env/blocknote.env.dist). It does not list 3002.
const ALLOWED_HOST = "http://localhost:3001";
const FOREIGN_HOST = "http://localhost:3002";

async function hostPage(page: Page, origin: string, user: DriveUser, item: { id: string; filename: string }): Promise<void> {
  const launch = await user.wopiLaunch(item);
  await page.goto(`${origin}/#${encodeURIComponent(JSON.stringify(launch))}`);
}

test("the editor works in an iframe of an allowed parent origin, with no policy violation", async ({ page }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("frame"), SOURCE);
  const problems = await watchPolicy(page);
  await hostPage(page, ALLOWED_HOST, alice, item);

  const frame = page.frameLocator('iframe[name="office_frame"]');
  await expect(frame.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 30_000 });
  const editor = frame.locator(".bn-editor");
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await expect(editor).toContainText("First paragraph.");

  await editor.locator(".bn-block-content", { hasText: "First paragraph." }).click({ position: { x: 300, y: 8 } });
  await page.keyboard.press("End");
  await page.keyboard.type(" In a frame.");
  await expect(frame.locator(".bn-block-content", { hasText: "In a frame." })).toBeVisible();
  await expect(frame.getByTestId("connection")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  expect(problems()).toEqual([]);

  await page.close();
  await expect.poll(() => storedText(item), { timeout: 45_000, intervals: [1000, 2000] }).toBe("# Title\n\nFirst paragraph. In a frame.\n");
});

test("the browser refuses the frame of a parent origin that is not in the list", async ({ page }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("frame-refused"), SOURCE);

  // The test fails on an error page: first prove that the launch answers with the real page and a frame policy that names the other origin only.
  const probe = await alice.wopiLaunch(item);
  const answer = await fetch(probe.launchUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ access_token: probe.accessToken, access_token_ttl: String(probe.accessTokenTtl) }),
  });
  expect(answer.status).toBe(200);
  expect(answer.headers.get("content-type")).toMatch(/^text\/html/);
  const policy = answer.headers.get("content-security-policy") ?? "";
  expect(policy).toMatch(/frame-ancestors[^;]*http:\/\/localhost:3001/);
  expect(policy).not.toContain(FOREIGN_HOST);
  expect(await answer.text()).toContain('id="root"');

  const editorRequests: string[] = [];
  const launchRequests: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(EDITOR_URL)) return;
    if (r.url().includes("/launch")) launchRequests.push(r.url());
    else editorRequests.push(r.url());
  });
  page.on("websocket", (w) => editorRequests.push(w.url()));
  await hostPage(page, FOREIGN_HOST, alice, item);

  await expect(page.locator('iframe[name="office_frame"]')).toBeAttached();
  // The browser drops the answer of /launch. (Playwright cannot query the blocked frame in Firefox, so the test counts requests.) The page never loads its script and never opens the socket.
  await expect.poll(() => launchRequests.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(5000);
  expect(editorRequests).toEqual([]);
});
