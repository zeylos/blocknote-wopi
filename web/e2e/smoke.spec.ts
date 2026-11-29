import { expect, test } from "./fixtures";

test("the launch flow shows the file name, the state, and an editor", async ({ page, server }) => {
  await page.goto(server.launchUrl("alice"));
  await expect(page.getByTestId("file-name")).toHaveText("f-local.md");
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);
  await expect(page.locator(".bn-editor")).toHaveAttribute("contenteditable", "true");
});

test("a read-only user gets the read-only state", async ({ page, server }) => {
  await page.goto(server.launchUrl("bob"));
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
});
