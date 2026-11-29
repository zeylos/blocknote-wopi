import { writeFileSync } from "node:fs";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { openFile, tune, uniqueName, waitEditable } from "./helpers";

const FORMULA = String.raw`\frac{a}{b} + \sqrt{x^2+1} + \begin{pmatrix}1&2\\3&4\end{pmatrix} + \sum_{i=0}^{n} i`;
const t = (text: string) => ({ type: "text", text });

test("a formula with a fraction, a root, a matrix, and a sum with limits uses the KaTeX fonts of our own origin", async ({ page, server }, info) => {
  await tune(page);
  const fontRequests: { url: string; status: number }[] = [];
  page.on("response", (response) => {
    if (/KaTeX_.*\.(woff2?|ttf)/.test(response.url())) fontRequests.push({ url: response.url(), status: response.status() });
  });
  const name = uniqueName("katex", "docs");
  await server.putFile(name, docsHostBytes(documentText([{ type: "paragraph", content: [t("start")] }, { type: "mathBlock", content: [t(FORMULA)] }, { type: "paragraph", content: [t("end ")] }])));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  const katex = page.locator(".bn-editor .katex-html").first();
  await expect(katex).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.fonts.check("1em KaTeX_Main") && document.fonts.check("1em KaTeX_Math"))).toBe(true);
  const facts = await page.evaluate(async () => {
    await document.fonts.ready;
    const html = document.querySelector(".bn-editor .katex-html")!;
    const families = new Set<string>();
    for (const element of html.querySelectorAll("*")) families.add(getComputedStyle(element).fontFamily.split(",")[0]!.replaceAll('"', "").trim());
    const faces = [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family.replaceAll('"', ""));
    return {
      families: [...families],
      loaded: [...new Set(faces)],
      fraction: html.querySelectorAll(".mfrac").length,
      root: html.querySelectorAll(".sqrt").length,
      matrix: html.querySelectorAll(".mtable").length,
      sum: html.querySelectorAll(".mop.op-limits").length,
      mathml: document.querySelectorAll(".bn-editor .katex-mathml").length,
    };
  });
  expect(facts.fraction).toBeGreaterThan(0);
  expect(facts.root).toBeGreaterThan(0);
  expect(facts.matrix).toBeGreaterThan(0);
  expect(facts.sum).toBeGreaterThan(0);
  expect(facts.families.every((family) => family.startsWith("KaTeX_"))).toBe(true);
  expect(facts.loaded).toEqual(expect.arrayContaining(["KaTeX_Main", "KaTeX_Math"]));
  expect(facts.loaded.some((family) => family.startsWith("KaTeX_Size"))).toBe(true);
  expect(fontRequests.length).toBeGreaterThan(0);
  for (const request of fontRequests) {
    expect(new URL(request.url).origin).toBe(new URL(page.url()).origin);
    expect(request.status).toBe(200);
  }
  // A glyph that the font lacks shows a box: the width of each glyph element must be above zero.
  const empty = await page.evaluate(() => [...document.querySelectorAll(".bn-editor .katex-html .mord, .bn-editor .katex-html .mbin, .bn-editor .katex-html .mrel")].filter((el) => el.textContent && el.getBoundingClientRect().width === 0).length);
  expect(empty).toBe(0);
  await katex.screenshot({ path: `${process.env.KATEX_SHOT_DIR ?? info.outputDir}/katex-${info.project.name}.png` });
  writeFileSync(`${process.env.KATEX_SHOT_DIR ?? info.outputDir}/katex-${info.project.name}.json`, JSON.stringify({ facts, fontRequests: fontRequests.map((r) => r.url.split("/").pop()) }, null, 1));
});
