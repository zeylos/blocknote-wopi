import { expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, controlSockets, editorLocator, newPage, openFile, uniqueName, waitEditable } from "./helpers";

const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

test("the editor is read-only while offline and recovers with converged documents", async ({ browser, server }) => {
  const name = uniqueName("offline");
  await server.putFile(name, DOC);
  const a = await newPage(browser);
  const c = await newPage(browser);
  const net = await controlSockets(a.page);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);

  net.goOffline();
  await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
  await expect(editorLocator(a.page)).toHaveAttribute("contenteditable", "false");

  await caretAtEnd(c.page, "Beta line");
  await c.page.keyboard.type(" from carol");
  await expect.poll(() => blockTexts(c.page)).toEqual(["Doc", "Alpha line", "Beta line from carol"]);
  expect(await blockTexts(a.page)).toEqual(["Doc", "Alpha line", "Beta line"]);

  net.goOnline();
  await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);
  await waitEditable(a.page);
  await expect.poll(() => blockTexts(a.page)).toEqual(["Doc", "Alpha line", "Beta line from carol"]);

  await caretAtEnd(a.page, "Alpha line");
  await a.page.keyboard.type(" from alice");
  const expected = ["Doc", "Alpha line from alice", "Beta line from carol"];
  await expect.poll(() => blockTexts(a.page)).toEqual(expected);
  await expect.poll(() => blockTexts(c.page)).toEqual(expected);
});
