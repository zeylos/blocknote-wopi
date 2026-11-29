import { expect, test } from "./fixtures";
import { editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";

test("a French browser gets a French status bar and a French editor menu", async ({ browser, server }) => {
  const context = await browser.newContext({ locale: "fr-FR" });
  await tune(context);
  const page = await context.newPage();
  const name = uniqueName("fr");
  await server.putFile(name, "# Titre\n\ntexte\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(page.getByTestId("connection")).toHaveText(/^(Enregistré|Enregistrement…|Connecté|Modifications envoyées)$/);
  await expect(page.getByTestId("users")).toContainText("Vous seul");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await editorLocator(page).locator(".bn-block-content").last().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.locator(".bn-suggestion-menu")).toContainText("Titre 1");
  await context.close();

  const bob = await browser.newContext({ locale: "fr-CA" });
  const bobPage = await bob.newPage();
  await openFile(bobPage, server, "bob", name);
  await expect(bobPage.getByTestId("connection")).toHaveText("Lecture seule");
  await bob.close();
});

test("an English browser gets English text", async ({ browser, server }) => {
  const context = await browser.newContext({ locale: "en-GB" });
  const page = await context.newPage();
  const name = uniqueName("en");
  await server.putFile(name, "text\n");
  await openFile(page, server, "alice", name);
  await expect(page.getByTestId("connection")).toHaveText(/^(Saved|Saving…|Connected|Changes sent)$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await context.close();
});

test("a page with no session shows a message", async ({ page, server }) => {
  await page.goto(server.url + "/");
  await expect(page.getByTestId("no-session")).toBeVisible();
  await expect(page.getByTestId("no-session")).toContainText("No session");
});
