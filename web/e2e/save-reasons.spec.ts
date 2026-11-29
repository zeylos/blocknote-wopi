import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { RunningServer } from "../tests/helpers/server";
import { caretAtEnd, editorLocator, expectHostText, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

// The fake host has no knob for each host failure yet, so a route gives the page the answer of the server.
async function answerConflictPoll(page: Page, body: () => object): Promise<void> {
  await page.route(/\/api\/file\/conflict(\?|$)/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: body() });
  });
}

// The label is "not-saved" while a reason is set, so the helper `openFile` cannot wait for a ready label.
async function openWithReason(page: Page, server: RunningServer, file: string): Promise<void> {
  await page.goto(server.launchUrl("alice", file));
  await expect(editorLocator(page)).toBeVisible();
}

const connection = (page: Page) => page.getByTestId("connection");

test("access-lost shows the text for a lost session, with a copy button and a failure label", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("lost");
  await server.putFile(name, "base\n");
  await answerConflictPoll(page, () => ({ inConflict: false, saveStalled: true, reason: "access-lost" }));
  await openWithReason(page, server, name);
  await waitEditable(page);
  const notice = page.getByTestId("notice-save-stalled");
  await expect(notice).toContainText("Your session ended, or you lost access to the file");
  await expect(notice.getByTestId("copy-version")).toBeVisible();
  await expect(connection(page)).toHaveAttribute("data-state", "not-saved");
  await expect(page.getByTestId("conflict-keep")).toHaveCount(0);
});

test("foreign-lock names the lock and keeps both choices", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("lock");
  await server.putFile(name, "base\n");
  await answerConflictPoll(page, () => ({ inConflict: true, saveStalled: false, reason: "foreign-lock" }));
  await openWithReason(page, server, name);
  await waitEditable(page);
  await expect(page.getByTestId("notice-conflict")).toContainText("Another program locks the file");
  await expect(page.getByTestId("conflict-keep")).toBeVisible();
  await expect(page.getByTestId("conflict-reload")).toBeVisible();
});

test("a server with no reason gives the present texts", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("old");
  await server.putFile(name, "base\n");
  await answerConflictPoll(page, () => ({ inConflict: false, saveStalled: true }));
  await openWithReason(page, server, name);
  await waitEditable(page);
  await expect(page.getByTestId("notice-save-stalled")).toHaveText("The editor cannot save the file now. It tries again.");
});

async function failPushes(page: Page, status: number | "abort"): Promise<{ stop: () => Promise<void> }> {
  const handler = (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    return status === "abort" ? route.abort("connectionfailed") : route.fulfill({ status, body: "failure" });
  };
  await page.route(/\/api\/file\?/, handler);
  return { stop: () => page.unroute(/\/api\/file\?/, handler) };
}

for (const status of [500, "abort"] as const) {
  test(`a push that fails with ${status} shows a notice and the failure label, and a success clears them`, async ({ page, server }) => {
    await tune(page);
    const name = uniqueName("push");
    await server.putFile(name, "# T\n\nbase\n");
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const failing = await failPushes(page, status);
    await caretAtEnd(page, "base");
    await page.keyboard.type(" one");
    await expect(page.getByTestId("notice-push-unreachable")).toContainText("The page cannot reach the server. Your changes are safe on this page.");
    await expect(connection(page)).toHaveAttribute("data-state", "not-saved");
    await failing.stop();
    await expect(page.getByTestId("notice-push-unreachable")).toHaveCount(0, { timeout: 30_000 });
    await waitServerHolds(page);
    await expectHostText(server, name, "# T\n\nbase one\n");
    await expect(connection(page)).toHaveAttribute("data-state", "saved");
  });
}

test("a 403 on the push stops with a notice for a session that cannot write", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("nowrite");
  await server.putFile(name, "# T\n\nbase\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await failPushes(page, 403);
  await caretAtEnd(page, "base");
  await page.keyboard.type(" one");
  await expect(page.getByTestId("notice-push-no-write")).toContainText("your session cannot write");
  await expect(connection(page)).toHaveAttribute("data-state", "not-saved");
  await expect(page.getByTestId("notice-push-unreachable")).toHaveCount(0);
});
