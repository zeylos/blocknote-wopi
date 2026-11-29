// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEditor, saveFromEditor, tick, viewOf } from "./support/editor";
import { open, roundtrip } from "./support/pipeline";

interface Case {
  name: string;
  markdown: string;
  /** Source text that the editor must show as text. */
  shows?: string[];
  /** Number of links in the editor DOM. */
  links?: number;
}

const cases: Case[] = [
  { name: "javascript link", markdown: "[click](javascript:alert(1))\n", links: 1 },
  { name: "javascript autolink", markdown: "<javascript:alert(1)>\n", links: 1 },
  { name: "data link", markdown: "[d](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)\n", links: 1 },
  { name: "javascript link definition", markdown: "[x][r]\n\n[r]: javascript:alert(1)\n" },
  { name: "javascript image", markdown: "![i](javascript:alert(1))\n" },
  { name: "script html block", markdown: "<script>alert(1)</script>\n", shows: ["<script>alert(1)</script>"] },
  { name: "img onerror html block", markdown: '<img src=x onerror="alert(1)">\n', shows: ['<img src=x onerror="alert(1)">'] },
  { name: "iframe html block", markdown: '<iframe src="javascript:alert(1)"></iframe>\n', shows: ['<iframe src="javascript:alert(1)"></iframe>'] },
  { name: "inline html onerror", markdown: "a <img src=x onerror=alert(1)> b\n", shows: ["<img src=x onerror=alert(1)>"] },
  { name: "inline svg", markdown: "a <svg onload=alert(1)></svg> b\n", shows: ["<svg onload=alert(1)>", "</svg>"] },
  { name: "code language attribute", markdown: '```"><img src=x onerror=alert(1)>\nx\n```\n', shows: ["x"] },
  { name: "footnote id __proto__", markdown: "a[^__proto__]\n\n[^__proto__]: n\n", shows: ["[^__proto__]"] },
  { name: "definition label constructor", markdown: "[x][constructor]\n\n[constructor]: https://u.org\n", shows: ["x"] },
  { name: "link title with quote", markdown: '[x](https://u.org "a\\" onmouseover=\\"alert(1)")\n', links: 1 },
  { name: "front matter script", markdown: "---\ntitle: <script>alert(1)</script>\n---\n\nx\n", shows: ["<script>alert(1)</script>"] },
  { name: "math html", markdown: "$<img src=x onerror=alert(1)>$\n\n$$\n<script>alert(1)</script>\n$$\n", shows: ["<img src=x onerror=alert(1)>", "<script>alert(1)</script>"] },
  { name: "mixed case javascript link", markdown: "[x](JaVaScRiPt:alert(1))\n", links: 1 },
  { name: "entity encoded javascript link", markdown: "[x](&#106;avascript:alert(1))\n", links: 1 },
  { name: "tab inside javascript scheme", markdown: "[x](java%09script:alert(1))\n", links: 1 },
  { name: "data image link", markdown: "[![i](data:image/svg+xml,x)](data:text/html,x)\n" },
  { name: "https link as a control", markdown: "[x](https://ok.org)\n", links: 1 },
];

const FORBIDDEN_TAGS = new Set(["script", "iframe", "object", "embed", "svg", "style"]);
const URL_ATTRIBUTES = new Set(["href", "src", "action", "xlink:href"]);
// eslint-disable-next-line no-control-regex
const stripControls = (value: string) => value.replace(/[\u0000-\u0020\u007f-\u009f]/g, "");

function problems(root: Element): string[] {
  const found: string[] = [];
  for (const el of root.querySelectorAll("*")) {
    const tag = el.tagName.toLowerCase();
    if (FORBIDDEN_TAGS.has(tag)) found.push(`<${tag}>`);
    if (tag === "img" && !el.matches("img.ProseMirror-separator")) found.push("<img>");
    for (const attribute of el.attributes) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on")) found.push(`${tag}[${name}]`);
      if (URL_ATTRIBUTES.has(name) && /^(javascript|data):/i.test(stripControls(attribute.value))) found.push(`${tag}[${name}=${attribute.value}]`);
    }
  }
  return found;
}

const parseHtml = (html: string): HTMLElement => {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
};

interface Run {
  dom: string[];
  lossy: string[];
  full: string[];
  text: string;
  hrefs: string[];
  saved: string;
  headless: string;
}

describe("Markdown with unsafe content in a real editor", () => {
  const runs = new Map<string, Run>();
  const editors: ReturnType<typeof makeEditor>[] = [];

  beforeAll(async () => {
    for (const c of cases) {
      const { blocks, meta } = open(c.markdown);
      const editor = makeEditor();
      editors.push(editor);
      editor.replaceBlocks(editor.document, blocks as never);
      await tick(5);
      const dom = viewOf(editor).dom;
      runs.set(c.name, {
        dom: problems(dom),
        lossy: problems(parseHtml(await editor.blocksToHTMLLossy(editor.document))),
        full: problems(parseHtml(await editor.blocksToFullHTML(editor.document))),
        text: dom.textContent ?? "",
        hrefs: [...dom.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? ""),
        saved: saveFromEditor(editor, meta),
        headless: roundtrip(c.markdown),
      });
    }
  }, 120_000);

  afterAll(() => {
    for (const editor of editors) editor.unmount();
    document.body.innerHTML = "";
  });

  describe.each(cases)("$name", (c) => {
    const run = () => runs.get(c.name) as Run;
    it("has no active element or URL in the editor DOM", () => {
      expect(run().dom).toEqual([]);
    });
    it("has no active element or URL in the lossy HTML", () => {
      expect(run().lossy).toEqual([]);
    });
    it("has no active element or URL in the full HTML", () => {
      expect(run().full).toEqual([]);
    });
    it("saves the same Markdown as the headless codec", () => {
      expect(run().saved).toBe(run().headless);
    });
    if (c.shows) {
      it("shows the source as text", () => {
        for (const source of c.shows ?? []) expect(run().text).toContain(source);
      });
    }
    if (c.links !== undefined) {
      it("shows the link without an unsafe href", () => {
        expect(run().hrefs).toHaveLength(c.links as number);
        for (const href of run().hrefs) expect(stripControls(href)).not.toMatch(/^(javascript|data):/i);
      });
    }
  });

  it("keeps a safe link href", () => {
    expect((runs.get("https link as a control") as Run).hrefs).toEqual(["https://ok.org"]);
  });
  it("does not set the href of a javascript link", () => {
    const hrefs = (runs.get("javascript link") as Run).hrefs;
    expect(hrefs).toHaveLength(1);
    expect(hrefs[0]).not.toContain("javascript");
  });
});

describe("the problem finder", () => {
  it("finds the unsafe constructs that it must find", () => {
    const root = parseHtml(
      '<svg onload="x"></svg><a href=" JaVa\tScript:x">a</a><img src="data:x"><span data-url="javascript:x"></span><img class="ProseMirror-separator">',
    );
    expect(problems(root)).toEqual(["<svg>", "svg[onload]", "a[href= JaVa\tScript:x]", "<img>", "img[src=data:x]"]);
  });
});
