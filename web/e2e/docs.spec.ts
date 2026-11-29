import { expect, test } from "./fixtures";
import { fakeFileId } from "../tests/helpers/server";
import { docsFeatureCases, docsHostBytes, documentText, liveBlocks, parsedBlocks, waitForHostDocument } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, status, tune, uniqueName, waitEditable, waitServerHolds, watchForeign } from "./helpers";
import type { Page } from "@playwright/test";

const t = (text: string, styles?: object) => (styles ? { type: "text", text, styles } : { type: "text", text });
const newDocsName = (prefix: string) => uniqueName(prefix, "docs");

/** Console errors and page errors, and the policy violations that the page reports. */
async function watchProblems(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  const foreign = await watchForeign(page);
  return { errors, violations: () => foreign.list() };
}

async function openNew(page: Page, server: Parameters<typeof openFile>[1], prefix = "docs-new") {
  await tune(page);
  const name = newDocsName(prefix);
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  return name;
}

/** Opens the slash menu, filters it with a word without a space (a space closes the menu), and clicks the item with this title. */
async function slash(page: Page, query: string, title: string) {
  await page.keyboard.type(`/${query}`);
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await page.locator(".bn-suggestion-menu-item", { hasText: title }).first().click();
}

/** The floating toolbar moves while it appears: a click on it before it settles can miss its menu. */
async function settledToolbar(page: Page) {
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();
  await page.waitForTimeout(500);
  return toolbar;
}

test.describe("a new docs document", () => {
  test("opens with an editor, the docs profile, and the menus", async ({ page, server }) => {
    await openNew(page, server);
    await expect(page.locator('.drop-scope[data-profile="docs"]')).toBeVisible();
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("Hello docs");
    await page.keyboard.press("Shift+Home");
    const toolbar = await settledToolbar(page);
    for (const present of ["bold", "italic", "underline", "strike", "code", "colors", "alignTextLeft", "alignTextCenter", "alignTextRight", "createLink"]) {
      await expect(toolbar.locator(`[data-test="${present}"]`), present).toHaveCount(1);
    }
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
    const titles = await page.locator(".bn-suggestion-menu-item .bn-mt-suggestion-menu-item-title").allInnerTexts();
    for (const wanted of ["Heading 1", "Heading 3", "Toggle Heading 1", "Toggle Heading 3", "Toggle List", "Check List", "Quote", "Code Block", "Table", "Image", "Video", "Audio", "File", "Divider", "Callout", "Page Break", "Block Equation", "Inline Equation", "Diagram"]) {
      expect(titles, wanted).toContain(wanted);
    }
  });

  test("a .md file has none of the docs additions in the slash menu", async ({ page, server }) => {
    await tune(page);
    const name = uniqueName("md-slash");
    await server.putFile(name, "text\n");
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
    const titles = await page.locator(".bn-suggestion-menu-item .bn-mt-suggestion-menu-item-title").allInnerTexts();
    for (const banned of [/callout/i, /page break/i, /equation/i, /diagram/i, /toggle/i]) expect(titles.filter((title) => banned.test(title)), String(banned)).toEqual([]);
  });

  test("the slash menu inserts a callout, a math block, a diagram, and a page break, and each renders", async ({ page, server }) => {
    const problems = await watchProblems(page);
    await tune(page);
    const name = newDocsName("docs-insert");
    // Four empty paragraphs: a block of code or math keeps the caret in its source, so each insert starts in its own paragraph.
    await server.putFile(name, docsHostBytes(documentText(Array.from({ length: 4 }, () => ({ type: "paragraph" })))));
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const block = (index: number) => editorLocator(page).locator(".bn-block-content").nth(index);

    await block(0).click();
    await slash(page, "callout", "Callout");
    const callout = editorLocator(page).locator('.bn-block-content[data-content-type="callout"]');
    await expect(callout).toBeVisible();
    await expect(callout).toHaveAttribute("data-background-color", "yellow");
    await page.keyboard.type("Remember this");
    await expect(callout).toContainText("Remember this");

    await block(1).click();
    await slash(page, "page", "Page Break");
    await expect(editorLocator(page).locator("[data-page-break]")).toHaveCount(1);

    await block(2).click();
    await slash(page, "diagram", "Diagram");
    const diagram = editorLocator(page).locator('.bn-block-content[data-content-type="diagram"]');
    await expect(diagram).toBeVisible();
    await expect(diagram.locator("svg").first()).toBeVisible({ timeout: 20_000 });

    await block(3).click();
    await slash(page, "equation", "Block Equation");
    const math = editorLocator(page).locator('.bn-block-content[data-content-type="mathBlock"]');
    await expect(math).toBeVisible();
    await page.keyboard.type("E = mc^2");
    await page.keyboard.press("Escape");
    await expect(math.locator(".katex").first()).toBeVisible();

    const types = (await editorBlocks(page)).map((item) => (item as { type: string }).type);
    expect(types).toEqual(expect.arrayContaining(["callout", "pageBreak", "diagram", "mathBlock"]));
    expect(await problems.violations(), "policy violations and foreign requests").toEqual([]);
    expect(problems.errors, "console errors").toEqual([]);
  });

  test("inline math from the slash menu renders in a paragraph", async ({ page, server }) => {
    const problems = await watchProblems(page);
    await openNew(page, server);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("before ");
    await slash(page, "equation", "Inline Equation");
    await page.keyboard.type("a+b");
    await page.keyboard.press("Escape");
    await expect(editorLocator(page).locator(".katex").first()).toBeVisible();
    const blocks = JSON.stringify(await editorBlocks(page));
    expect(blocks).toContain('"type":"math"');
    expect(blocks).toContain('"content":"a+b"');
    expect(await problems.violations()).toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("the user types in a callout, changes its emoji and its colour, and the document keeps them", async ({ page, server }) => {
    await openNew(page, server);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await slash(page, "callout", "Callout");
    await page.keyboard.type("Pay attention");
    const callout = editorLocator(page).locator('.bn-block-content[data-content-type="callout"]');
    const marker = callout.locator(".bn-callout-emoji");
    await expect(marker).toHaveText("💡");
    await marker.click();
    const dialog = callout.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "🔥" }).click();
    await expect(marker).toHaveText("🔥");
    await expect(dialog).toHaveCount(0);
    await marker.click();
    await callout.getByRole("button", { name: "Green" }).click();
    await expect(callout).toHaveAttribute("data-background-color", "green");
    // The keyboard reaches the emoji button and the popup, and Escape gives the focus back.
    await marker.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(marker).toBeFocused();
    const block = (await editorBlocks(page)).find((b) => (b as { type: string }).type === "callout") as { props: object; content: { text: string }[] };
    expect(block.props).toMatchObject({ emoji: "🔥", backgroundColor: "green" });
    expect(block.content[0]!.text).toBe("Pay attention");
  });

  test("the keyboard opens the callout picker from the text with Alt+Shift+E, chooses with Enter, and a Tab does not nest the block", async ({ page, server }) => {
    await openNew(page, server);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await slash(page, "callout", "Callout");
    await page.keyboard.type("Pay attention");
    const callout = editorLocator(page).locator('.bn-block-content[data-content-type="callout"]');
    const marker = callout.locator(".bn-callout-emoji");
    await page.keyboard.press("Alt+Shift+E");
    const dialog = callout.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("button").first()).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(marker).toHaveText("📝");
    await expect(dialog).toHaveCount(0);
    await expect(marker).toBeFocused();
    await page.keyboard.press("Tab");
    const blocks = (await editorBlocks(page)) as { type: string; children?: unknown[] }[];
    expect(blocks.filter((block) => block.type === "callout")).toHaveLength(1);
    expect(blocks.every((block) => (block.children ?? []).length === 0), "no block was nested").toBe(true);
    expect(blocks[0]!.type).toBe("callout");
  });

  test("a table gets a merged cell and a coloured cell, and the file keeps both", async ({ page, server }) => {
    const name = await openNew(page, server);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await slash(page, "table", "Table");
    const table = editorLocator(page).locator("table").first();
    await expect(table).toBeVisible();
    const cells = table.locator("td, th");
    await cells.nth(0).click();
    await page.keyboard.type("a");
    await page.keyboard.press("Tab");
    await page.keyboard.type("b");
    // Select the two first cells (click, then Shift+click). Colour their background, then merge them, both from the toolbar.
    await cells.nth(0).click();
    await cells.nth(1).click({ modifiers: ["Shift"] });
    const toolbar = await settledToolbar(page);
    await toolbar.locator('[data-test="colors"]').click();
    await page.locator(".bn-color-picker-dropdown").getByText("Red", { exact: true }).last().click();
    await expect(page.locator(".bn-color-picker-dropdown")).toHaveCount(0);
    const merge = (await settledToolbar(page)).locator('[data-test="mergecells"]');
    await expect(merge).toBeVisible();
    await merge.click();
    await expect(table.locator('td[colspan="2"], th[colspan="2"]')).toHaveCount(1);
    const merged = JSON.stringify(await liveBlocks(page));
    expect(merged).toContain('"colspan":2');
    expect(merged).toContain('"backgroundColor":"red"');
    await waitServerHolds(page);
    await page.close();
    const saved = (await waitForHostDocument(server, name, (json) => json.includes('"colspan":2') && json.includes('"backgroundColor":"red"'))).json;
    expect(saved).toContain('"colspan":2');
    expect(saved).toContain('"backgroundColor":"red"');
  });

  test("the text colour and the alignment come from the toolbar", async ({ page, server }) => {
    await openNew(page, server);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("coloured and centred");
    await page.keyboard.press("Shift+Home");
    const toolbar = await settledToolbar(page);
    await toolbar.locator('[data-test="alignTextCenter"]').click();
    await settledToolbar(page);
    await toolbar.locator('[data-test="colors"]').click();
    await page.waitForTimeout(300);
    await page.locator(".bn-color-picker-dropdown").getByText("Red", { exact: true }).first().click();
    const [block] = (await editorBlocks(page)) as { props: Record<string, unknown>; content: { styles: Record<string, unknown> }[] }[];
    expect(block!.props["textAlignment"]).toBe("center");
    expect(JSON.stringify(block!.content)).toContain('"textColor":"red"');
  });
});

test("the page pushes document.json, and a reload shows the same document", async ({ page, server }) => {
  const name = await openNew(page, server);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await page.keyboard.type("First line");
  await page.keyboard.press("Enter");
  await slash(page, "callout", "Callout");
  await page.keyboard.type("Second");
  await waitServerHolds(page);
  const before = await liveBlocks(page);
  await page.reload();
  await waitEditable(page);
  await expect(editorLocator(page)).toContainText("Second");
  expect(await liveBlocks(page)).toEqual(before);
  await page.close();
  const hostJson = (await waitForHostDocument(server, name, (json) => json.includes("First line") && json.includes('"type":"callout"'))).json;
  expect(hostJson).toContain("First line");
});

test("an edit after the open saves a document that parses and keeps each block of the file", async ({ page, server }) => {
  await tune(page);
  const name = newDocsName("docs-edit");
  const blocks = [{ type: "heading", props: { level: 2 }, content: [t("Title")] }, { type: "mathBlock", content: [t("x^2")] }, { type: "callout", props: { emoji: "🎯" }, content: [t("goal")] }];
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator('.bn-block-content[data-content-type="callout"] .bn-inline-content').click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await waitServerHolds(page);
  await page.close();
  const saved = (await waitForHostDocument(server, name, (json) => json.includes("goal!"))).blocks;
  expect(saved.slice(0, 2)).toEqual(parsedBlocks(new TextEncoder().encode(documentText(blocks))).slice(0, 2));
  expect(JSON.stringify(saved[2])).toContain("goal!");
  expect(JSON.stringify(saved[2])).toContain("🎯");
});

test.describe("each feature document of the corpus", () => {
  const cases = docsFeatureCases();
  const GROUP = 10;
  const groups = Array.from({ length: Math.ceil(cases.length / GROUP) }, (_, i) => cases.slice(i * GROUP, (i + 1) * GROUP));
  groups.forEach((group, index) => {
    test(`group ${index + 1} of ${groups.length}: no write, no local update, and the live blocks equal the parsed blocks (${group[0]!.label} ...)`, async ({ page, server }) => {
      test.setTimeout(group.length * 40_000);
      await tune(page);
      const problems = await watchProblems(page);
      const differences: string[] = [];
      for (const [offset, c] of group.entries()) {
        const name = `docs-bind-${index}-${offset}-${process.pid}.docs`;
        await server.putFile(name, docsHostBytes(c.json));
        const before = await server.fakeState(name);
        await openFile(page, server, "alice", name);
        await page.waitForFunction(() => window.__blocknoteWopi?.editor !== undefined);
        await waitEditable(page);
        await editorLocator(page).locator(".bn-block-content").first().click({ position: { x: 20, y: 8 } }).catch(() => undefined);
        for (const key of ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "End", "Home"]) await page.keyboard.press(key);
        await page.waitForTimeout(700);
        const st = await status(page);
        if (st.localUpdates !== 0) differences.push(`${c.label}: ${st.localUpdates} local updates`);
        if (st.unsaved) differences.push(`${c.label}: unsaved`);
        const info = await server.relayInfo(fakeFileId(name));
        if (info?.edited) differences.push(`${c.label}: the relay saw an edit`);
        const expected = JSON.stringify(parsedBlocks(c.json));
        const actual = JSON.stringify(await liveBlocks(page));
        if (parsedBlocks(c.json).length > 0 && expected !== actual) differences.push(`${c.label}: the live blocks differ from the parse`);
        const after = await server.fakeState(name);
        if (after.putCount !== 0 || after.hash !== before.hash) differences.push(`${c.label}: the host file changed`);
      }
      expect(differences).toEqual([]);
      expect(await problems.violations(), "policy violations and foreign requests").toEqual([]);
      // The image documents name assets that the archive does not hold: the server answers 404, and the page shows the missing image.
      expect(problems.errors.filter((error) => !/status of 404/.test(error)), "console errors").toEqual([]);
    });
  });
});

test.describe("the page policy for KaTeX and Mermaid", () => {
  test("a document with math, inline math, and diagrams renders with no violation, and the fonts come from our origin", async ({ page, server }) => {
    const fonts: string[] = [];
    page.on("response", (response) => {
      if (/KaTeX_.*\.(woff2?|ttf)$/.test(new URL(response.url()).pathname)) fonts.push(`${response.status()} ${response.url()}`);
    });
    const problems = await watchProblems(page);
    await tune(page);
    const name = newDocsName("docs-policy");
    const blocks = [
      { type: "mathBlock", content: [t("\\frac{a}{b} + \\sqrt{x}")] },
      { type: "paragraph", content: [t("inline "), { type: "math", content: "x^2 + y^2" }] },
      { type: "diagram", content: [t("graph TD\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]")] },
      { type: "diagram", content: [t("sequenceDiagram\n  Alice->>Bob: Hello")] },
    ];
    await server.putFile(name, docsHostBytes(documentText(blocks)));
    const policies: string[] = [];
    page.on("response", (response) => {
      const policy = response.headers()["content-security-policy"];
      if (policy && response.request().resourceType() === "document") policies.push(policy);
    });
    await openFile(page, server, "alice", name);
    const policy = policies.find((value) => value.includes("script-src")) ?? "";
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toContain("unsafe-eval");
    expect(policy).not.toContain("wasm-unsafe-eval");
    await waitEditable(page);
    await expect(editorLocator(page).locator(".katex").first()).toBeVisible();
    await expect(editorLocator(page).locator('.bn-block-content[data-content-type="diagram"] svg').nth(1)).toBeVisible({ timeout: 30_000 });
    await expect(editorLocator(page).locator('.bn-block-content[data-content-type="diagram"] svg').first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(fonts.length, "KaTeX fonts requested").toBeGreaterThan(0);
    const origin = new URL(server.url).origin;
    for (const font of fonts) {
      expect(font.startsWith("200 ")).toBe(true);
      expect(font.slice(4).startsWith(origin)).toBe(true);
    }
    expect(await problems.violations(), "policy violations and foreign requests").toEqual([]);
    expect(problems.errors, "console errors").toEqual([]);
  });

  test("a .md page and a .txt page load no KaTeX file and no Mermaid file, and a .docs page loads them", async ({ browser, server }) => {
    const assets = async (name: string, bytes: string | Uint8Array): Promise<string[]> => {
      const context = await browser.newContext();
      await tune(context);
      const page = await context.newPage();
      const seen: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/assets/")) seen.push(path.slice("/assets/".length));
      });
      await server.putFile(name, bytes);
      await openFile(page, server, "alice", name);
      await page.waitForTimeout(800);
      await context.close();
      return seen;
    };
    const lazy = (file: string) => !/^(index|parse\.worker|rolldown-runtime)-/.test(file) && !/^(en|fr)-/.test(file) && !/^emoji-data/.test(file);
    const md = await assets(uniqueName("md-assets"), "# Title\n\ntext\n");
    const txt = await assets(uniqueName("txt-assets", "txt"), "text\n");
    expect(md.filter(lazy), "files that a .md page loads besides the first load").toEqual([]);
    expect(txt.filter(lazy), "files that a .txt page loads besides the first load").toEqual([]);
    expect(md.filter((file) => /katex|mermaid|schema-|chunk-|cytoscape|diagram/i.test(file))).toEqual([]);
    const docs = await assets(newDocsName("docs-assets"), docsHostBytes(documentText([{ type: "mathBlock", content: [t("x")] }])));
    expect(docs.some((file) => /^schema-.*\.js$/.test(file)), "the docs page loads its schema").toBe(true);
    expect(docs.some((file) => /^schema-.*\.css$/.test(file)), "the docs page loads its style").toBe(true);
  });
});

test.describe("hostile diagram texts", () => {
  test("a click directive with javascript:, HTML labels, and a remote image run no script and load no remote file", async ({ page, server }) => {
    const problems = await watchProblems(page);
    await page.addInitScript(() => {
      (window as unknown as { __pwned: string[] }).__pwned = [];
      window.alert = () => void (window as unknown as { __pwned: string[] }).__pwned.push("alert");
    });
    await tune(page);
    const name = newDocsName("docs-hostile");
    const sources = [
      'graph TD\n  A[Click me] --> B\n  click A "javascript:window.__pwned.push(\'click\')" "tip"\n  click B call window.__pwned.push("call")',
      'graph TD\n  A["<img src=x onerror=window.__pwned.push(\'label\')> <b>bold</b>"] --> B["<script>window.__pwned.push(\'script\')</script>"]',
      'graph TD\n  A["<img src=\'https://remote.example/pixel.png\'>"] --> B["![x](https://remote.example/a.png)"]',
      'flowchart LR\n  A@{ img: "https://remote.example/shape.png", label: "x", pos: "t", w: 60, h: 60 } --> B',
      'sequenceDiagram\n  Alice->>Bob: <img src=x onerror=window.__pwned.push("seq")>\n  link Alice: Dashboard @ javascript:window.__pwned.push("link")',
      'graph TD\n  A["`![x](https://remote.example/md.png) **bold**`"] --> B["<img src=\'https://remote.example/b.png\'>"]',
      'sequenceDiagram\n  Alice->>Bob: <img src="https://remote.example/seq.png">\n  Note right of Bob: <img src=\'https://remote.example/note.png\'>',
      'graph TD\n  A["<span style=\'background:url(https://remote.example/css.png)\'>x</span>"] --> B',
      '%%{init: {"securityLevel": "loose", "htmlLabels": true, "flowchart": {"htmlLabels": true}}}%%\ngraph TD\n  A["<img src=x onerror=window.__pwned.push(\'init\')>"] --> B\n  click A "javascript:window.__pwned.push(\'init-click\')"',
    ];
    await server.putFile(name, docsHostBytes(documentText(sources.map((source) => ({ type: "diagram", content: [t(source)] })))));
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await page.waitForTimeout(4000);
    // Click each node and each label.
    for (const node of await editorLocator(page).locator('.bn-block-content[data-content-type="diagram"] svg a, .bn-block-content[data-content-type="diagram"] svg .node').all()) {
      await node.click({ timeout: 1000, force: true }).catch(() => undefined);
    }
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { __pwned: string[] }).__pwned), "script that ran").toEqual([]);
    // No element of the diagrams is a script or an embed, none has an event handler, and no address is a script or a remote file.
    const found = await editorLocator(page)
      .locator('.bn-block-content[data-content-type="diagram"] .bn-preview-container')
      .evaluateAll((previews) => {
        const bad: string[] = [];
        for (const preview of previews) {
          for (const el of Array.from(preview.querySelectorAll("*"))) {
            const tag = el.tagName.toLowerCase();
            if (["script", "img", "iframe", "object", "embed", "link", "video", "audio"].includes(tag)) bad.push(`<${tag}> ${el.outerHTML.slice(0, 200)} in ${el.parentElement?.tagName}.${el.parentElement?.className}`);
            for (const attribute of Array.from(el.attributes)) {
              if (/^on/i.test(attribute.name)) bad.push(`${tag} ${attribute.name}`);
              if (/^(xlink:)?href$|^src$/i.test(attribute.name) && /^\s*(javascript:|https?:|\/\/|data:)/i.test(attribute.value)) bad.push(`${tag} ${attribute.name}=${attribute.value.slice(0, 40)}`);
            }
          }
        }
        return bad;
      });
    expect(found, "dangerous elements, handlers, or addresses in the diagrams").toEqual([]);
    // The page does not draw a diagram that names an image (`@{ img: ... }`), and it removes the `click` and `link` lines of a
    // diagram before the draw: no request, no policy violation, and no report for any of these inputs.
    expect(await problems.violations(), "policy violations and foreign requests").toEqual([]);
    expect(await editorLocator(page).locator('.bn-block-content[data-content-type="diagram"] .bn-guard-notice').allInnerTexts()).toEqual(Array(2).fill("This diagram asks for an image or a file. The page does not draw it"));
    const st = await status(page);
    expect(st.localUpdates).toBe(0);
  });
});

test.describe("a file that this editor does not read", () => {
  const unknownBlock = documentText([{ type: "paragraph", content: [t("keep")] }, { type: "hologram", props: { url: "x" } }]);

  test("a document with an unknown block type shows the refusal in English and is never written", async ({ page, server }) => {
    await tune(page);
    const name = newDocsName("docs-unknown");
    await server.putFile(name, docsHostBytes(unknownBlock));
    const before = await server.fakeState(name);
    await openFile(page, server, "alice", name);
    await expect(page.getByTestId("refused")).toBeVisible();
    await expect(page.getByTestId("refused-message")).toContainText("The file holds content that this editor does not know.");
    await expect(page.getByTestId("refused-text")).toContainText("keep");
    await expect(page.locator(".bn-editor")).toHaveCount(0);
    await page.waitForTimeout(1500);
    expect((await status(page)).localUpdates).toBe(0);
    expect((await server.relayInfo(fakeFileId(name)))?.edited).toBe(false);
    await page.close();
    const after = await server.fakeState(name);
    expect(after.putCount).toBe(0);
    expect(after.hash).toBe(before.hash);
  });

  test("the same refusal in French, and the refusal for a newer version and for JSON that is not a document", async ({ browser, server }) => {
    const context = await browser.newContext({ locale: "fr-FR" });
    await tune(context);
    const page = await context.newPage();
    const check = async (bytes: string, english: RegExp, french: string) => {
      const name = newDocsName("docs-fr");
      await server.putFile(name, docsHostBytes(bytes));
      await openFile(page, server, "alice", name);
      await expect(page.getByTestId("refused-message")).toContainText(french);
      await expect(page.getByTestId("refused-message")).not.toContainText(english);
      expect((await server.fakeState(name)).putCount).toBe(0);
    };
    await check(unknownBlock, /does not know/, "contient du contenu que cet éditeur ne connaît pas");
    await check(documentText([], { format: 2 }), /newer version/, "version plus récente de l'éditeur");
    // The server refuses an archive whose `document.json` is not JSON (see docs-files.spec.ts). Here the JSON is not a document.
    await check("[]", /not a valid document/, "n'est pas un document valide");
    await context.close();

    const en = await browser.newContext({ locale: "en-GB" });
    await tune(en);
    const english = await en.newPage();
    const name = newDocsName("docs-newer");
    await server.putFile(name, docsHostBytes(documentText([], { schema: 2 })));
    await openFile(english, server, "alice", name);
    await expect(english.getByTestId("refused-message")).toContainText("The file was made by a newer version of the editor.");
    await en.close();
  });
});

test("Backspace at the start of a callout makes a paragraph and leaves no colour behind", async ({ page, server }) => {
  await openNew(page, server);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await slash(page, "callout", "Callout");
  await page.keyboard.type("note text");
  const callout = editorLocator(page).locator('.bn-block-content[data-content-type="callout"]');
  await expect(callout).toHaveAttribute("data-background-color", "yellow");
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect(callout).toHaveCount(0);
  const [block] = (await editorBlocks(page)) as { type: string; props: Record<string, unknown>; content: { text: string }[] }[];
  expect(block!.type).toBe("paragraph");
  expect(block!.props["backgroundColor"]).toBe("default");
  expect(block!.content[0]!.text).toBe("note text");
});
