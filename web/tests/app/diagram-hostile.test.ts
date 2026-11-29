// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { sniffImageType } from "../../src/app/assets";
import { readDeclarations, readSheet } from "../../src/app/diagramCss";
import { svgOutputSize, textRefusal } from "../../src/app/diagramPng";

const LENIENT = { looks: new Set<string>() };
const sheetOf = (text: string) => readSheet(text, LENIENT);

// Each stage of the check reads a hostile text of 10 MiB (the size limit of the page). A scan to the end from many starts would take 94 s
// for 1 MB. The bound is for all stages together.
const SIZE = 10 * 1024 * 1024;
const head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">';
const fill = (unit: string, length = SIZE) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

const TEXTS: [string, string][] = [
  ["39 990 openings with no `>` and filler", head + "<a".repeat(39_990) + "x".repeat(SIZE)],
  ["`<!DOCTYPE ` repeated", head + fill("<!DOCTYPE ")],
  ["many `<!DOCTYPE a>` and one `[` at the end", head + fill("<!DOCTYPE a>") + "["],
  ["one `<` and a long name with dots", head + "<" + fill("a.")],
  ["`<` repeated", fill("<")],
  ["`</a>` repeated", head + fill("</a>")],
  ["`<?` after the declaration", '<?xml version="1.0"?>' + fill("x") + "<?pi?>"],
  ["comment starts", head + fill("<!--")],
];

const STYLES: [string, string, (text: string) => unknown][] = [
  ["`/*` repeated, never closed", fill("/*"), sheetOf],
  ["`/**/` repeated", fill("/**/"), sheetOf],
  ["one value with 10 MiB of text", "fill:" + fill("a"), readDeclarations],
  ["`fill:red;` repeated", fill("fill:red;"), readDeclarations],
  ["`;` repeated", fill(";"), readDeclarations],
  ["one string that is never closed", 'font-family:"' + fill("x"), readDeclarations],
  ["`url(#a) ` repeated in one value", "fill:" + fill("url(#a) "), readDeclarations],
  ["one selector with 5 million commas", fill("a,") + "{}", sheetOf],
  ["`'a'` strings repeated", "font-family:" + fill("'a' "), readDeclarations],
];

const SIZES: [string, string][] = [
  ["a width with 10 MiB of digits and a letter", `<svg xmlns="http://www.w3.org/2000/svg" width="${fill("9")}x" height="3"/>`],
  ["a viewBox of 10 MiB of separators", `<svg viewBox="${fill(" , ")}"/>`],
  ["a tag with no end", "<svg " + fill(' width="1" ')],
  ["many spaces before the equals sign", "<svg width" + fill(" ") + 'x="1">'],
  ["a prefix of 10 MiB", "<" + fill("a") + ":svg>"],
];

const BYTES: [string, Uint8Array][] = [
  ["comments", new TextEncoder().encode(fill("<!--x-->"))],
  ["a doctype with brackets", new TextEncoder().encode("<!DOCTYPE a [" + fill("[]"))],
];

describe("the check on hostile texts of 10 MiB", () => {
  it("reads each stage in less than 2 s all together", () => {
    const times: string[] = [];
    const worst: Record<string, number> = {};
    let total = 0;
    const run = (stage: string, label: string, action: () => unknown): void => {
      const began = performance.now();
      action();
      const ms = performance.now() - began;
      total += ms;
      worst[stage] = Math.max(worst[stage] ?? 0, ms);
      times.push(`${Math.round(ms)} ms ${stage}: ${label}`);
    };
    for (const [label, text] of TEXTS) run("text stage", label, () => textRefusal(text));
    for (const [label, text, read] of STYLES) run("style reader", label, () => read(text));
    for (const [label, text] of SIZES) run("size", label, () => svgOutputSize(text));
    for (const [label, bytes] of BYTES) run("sniff", label, () => sniffImageType(bytes));
    const sum = Object.values(worst).reduce((a, b) => a + b, 0);
    console.log(`HOSTILE all cases=${Math.round(total)} ms, the worst case of each stage added=${Math.round(sum)} ms\n${times.join("\n")}`);
    for (const [stage, ms] of Object.entries(worst)) expect(ms, stage).toBeLessThan(1500);
    expect(sum).toBeLessThan(2000);
  });

  it("refuses the quadratic texts with the right reason", () => {
    expect(textRefusal(head + "<a".repeat(39_990) + "x".repeat(400_000))).toBeNull();
    expect(textRefusal(head + "<!DOCTYPE ".repeat(30_000))).toBeNull();
    expect(textRefusal(head + "<!DOCTYPE ".repeat(30_000) + "[")).toEqual({ reason: "entity" });
    expect(textRefusal(head + "<!DOCTYPE a>".repeat(1000))).toBeNull();
    expect(textRefusal(head + "<!DOCTYPE a>".repeat(1000) + "<!DOCTYPE b [")).toEqual({ reason: "entity" });
    expect(textRefusal('<!DOCTYPE a><!DOCTYPE b [ ]>' + head)).toEqual({ reason: "entity" });
    expect(textRefusal('<!DOCTYPE a PUBLIC "x" "y"><svg/>')).toBeNull();
    expect(textRefusal('<!DOCTYPE a [ <!ENTITY x "y"> ]>')).toEqual({ reason: "entity" });
  });
});
