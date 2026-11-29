import { expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, editorLocator, encode, expectHostText, hostText, openFile, reserialise, saveAndLeave, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import { markdownProfile } from "../src/profiles/markdown";

const NOTES = `# Notes

First paragraph that is
wrapped over two lines.

Hello world

- one
- two

> quote
`;

test("a .md file opens with its content and becomes editable", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("open");
  await server.putFile(name, NOTES);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(page.getByTestId("file-name")).toHaveText(name);
  await expect(editorLocator(page)).toContainText("Hello world");
  expect(await blockTexts(page)).toEqual(["Notes", "First paragraph that is wrapped over two lines.", "Hello world", "one", "two", "quote"]);
});

test("a typed edit is saved in place, the other lines stay identical, and a reload shows the edit", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("edit");
  await server.putFile(name, NOTES);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "Hello world");
  await page.keyboard.type(" again");
  const expected = reserialise(NOTES.replace("Hello world", "Hello world again"));
  await waitServerHolds(page);
  await page.reload();
  await waitEditable(page);
  await expect(editorLocator(page)).toContainText("Hello world again");
  await page.close();
  await expectHostText(server, name, expected);

  const before = NOTES.split("\n");
  const after = (await hostText(server, name)).split("\n");
  expect(after.length).toBe(before.length);
  after.forEach((line, i) => {
    if (before[i] !== "Hello world") expect(line).toBe(before[i]);
  });
  expect(expected).toContain("Hello world again");
  expect((await server.fakeState(name)).putCount).toBeGreaterThanOrEqual(1);
});

test("a new zero-byte file takes a heading and a list", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("new");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  expect(await server.getFile(name).then((b) => b.length)).toBe(0);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await page.keyboard.type("# Plan");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- first");
  await page.keyboard.press("Enter");
  await page.keyboard.type("second");
  const expected = "# Plan\n\n- first\n- second\n";
  await expect(editorLocator(page)).toContainText("second");
  await saveAndLeave(page);
  await expectHostText(server, name, expected);
  const blocks = markdownProfile.parse(encode(expected));
  expect(blocks.ok).toBe(true);
});
