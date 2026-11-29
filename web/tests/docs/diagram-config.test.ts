import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { diagramFault, FRONT_MATTER } from "../../src/profiles/docs/guards";

const BODY = "flowchart LR\n  A-->B";

// The alias bomb: 434 characters. Mermaid walks 10^8 array items for it.
const bomb = (levels: number, fan = 10): string => {
  const lines = [`l0: &l0 [${Array(fan).fill(1).join(",")}]`];
  for (let i = 1; i < levels; i++) lines.push(`l${i}: &l${i} [${Array(fan).fill(`*l${i - 1}`).join(",")}]`);
  return lines.join("\n");
};
const ALIAS_BOMB = `---\n${bomb(8)}\nconfig:\n  flowchart: *l7\n---\n${BODY}`;

const front = (yaml: string, body = BODY): string => `---\n${yaml}\n---\n${body}`;

describe("the front matter that the page accepts", () => {
  it.each([
    ["a title", front("title: My diagram")],
    ["a theme", front("config:\n  theme: dark")],
    ["a nested option", front("config:\n  flowchart:\n    curve: basis")],
    ["a title and a configuration", front("title: Plan\nconfig:\n  theme: base\n  flowchart:\n    curve: basis\n    nodeSpacing: 40\n    htmlLabels: true")],
    ["a quoted title with a colon", front('title: "Plan: phase 1"')],
    ["a single quoted colour", front("config:\n  themeVariables:\n    primaryColor: '#ff0000'")],
    ["an apostrophe in a plain title", front("title: It's a plan")],
    ["a number and a boolean", front("config:\n  maxTextSize: 1000\n  wrap: false\n  fontSize: 1.5")],
    ["comments and empty lines", front("# a comment\n\ntitle: x   \n  # another\n")],
    ["an empty value", front("title:\nconfig:\n  theme: dark")],
    ["Windows line ends", front("title: My diagram\nconfig:\n  theme: dark").replace(/\n/g, "\r\n")],
    ["an indented block", `  ---\n  title: x\n  ---\n  ${BODY}`],
    ["a key with a dash and a digit", front("config:\n  theme-2: dark")],
    ["a directive and a comment after the front matter", `---\ntitle: x\n---\n%% a comment\n%%{init: {"theme": "dark"}}%%\n${BODY}`],
  ])("accepts %s", (_label, source) => {
    expect(diagramFault(source)).toBeNull();
  });

  it("accepts a diagram with no front matter, and a text that starts with `---` but has no end", () => {
    expect(diagramFault(BODY)).toBeNull();
    expect(diagramFault(`---\ntitle: x\n${BODY}`)).toBeNull();
  });
});

describe("the front matter that the page refuses", () => {
  it("refuses the alias bomb", () => {
    expect(ALIAS_BOMB.length).toBeLessThan(500);
    expect(diagramFault(ALIAS_BOMB)).toBe("config");
  });

  const hostile: [string, string][] = [
    ["an anchor on a flow sequence", front("a: &a [1, 2]")],
    ["an alias", front("a: &a 1\nb: *a")],
    ["a merge key", front("a: &a\n  x: 1\nb:\n  <<: *a")],
    ["a quoted key", front('"l0": &l0 [1]')],
    ["a single quoted key", front("'l0': &l0 [1]")],
    ["a flow mapping", front("config: {flowchart: {curve: basis}}")],
    ["a flow sequence", front("config: [1, 2]")],
    ["an anchor on a key", front("&k a: 1")],
    ["a tab as the indent", front("config:\n\tflowchart: &l 1")],
    ["a tab inside a value", front("title: a\tb")],
    ["Windows line ends", ALIAS_BOMB.replace(/\n/g, "\r\n")],
    ["old Mac line ends", ALIAS_BOMB.replace(/\n/g, "\r")],
    ["a byte order mark before the opening line", `\ufeff${ALIAS_BOMB}`],
    ["a byte order mark at the start of a line", front("\ufeffa: &a 1")],
    ["a comment line before the anchor", front("# a comment\na: &a [1]")],
    ["an indented opening line", `  ---\n  a: &a [1]\n  b: *a\n  ---\n${BODY}`],
    ["an indented opening line with a tab", `\t---\n\ta: &a [1]\n\t---\n${BODY}`],
    ["upper case names", front("L0: &L0 [1]\nL1: [*L0]")],
    ["a no-break space as the indent", `\u00a0---\n\u00a0a: &a [1]\n\u00a0---\n${BODY}`],
    ["a no-break space inside the indent", front("config:\n\u00a0\u00a0x: &a 1")],
    ["an ideographic space as the indent", `\u3000---\n\u3000a: &a [1]\n\u3000---\n${BODY}`],
    ["a line separator", front("a: 1\u2028b: &a 1")],
    ["a tag", front("a: !!binary AAAA")],
    ["a local tag", front("a: !x 1")],
    ["a block scalar", front("a: |\n  text")],
    ["a folded scalar", front("a: >\n  text")],
    ["a directive", front("%YAML 1.2\na: 1")],
    ["a document marker", front("a: 1\n...\nb: 2")],
    ["a sequence item", front("- &a 1")],
    ["a complex key", front("? a\n: &b 1")],
    ["a double quoted escape", front('a: "\\x26a"')],
    ["a quoted value with text after it", front("a: 'x' &b")],
    ["an unterminated quote", front("a: 'x\nb: &c 1")],
    ["a continuation line that starts with an anchor", front("a: x\n  &b [1]")],
    ["a continuation line that holds an alias", front("a: &b 1\nc: x\n  *b")],
    ["a double quoted value with text after it", front('a: "x" &b')],
    ["a single quoted value with a quote inside", front("a: 'x'y'")],
    ["a value that starts with a percent sign", front("a: %x")],
    ["a value that starts with a star", front("a: *x")],
    ["an at sign", front("a: @x")],
    ["a backtick", front("a: `x`")],
    ["a key with no space after the colon", front("a:&b 1")],
    ["a nested anchor", front("config:\n  flowchart: &a\n    x: 1")],
    ["a closing line with spaces after it", `---\na: &a [1]\n---   \n${BODY}`],
    ["a trailing space after the opening line", `---  \na: &a [1]\n---\n${BODY}`],
    ["a blank line before the content", `---\n\n\na: &a [1]\n---\n${BODY}`],
  ];

  it.each(hostile)("refuses %s", (_label, source) => {
    expect(diagramFault(source)).toBe("config");
  });

  it("refuses a front matter that only the text without the handler lines shows", () => {
    // The page removes a `click` line before Mermaid reads the text.
    expect(diagramFault(`---\na: &a [1]\nclick x href "y"\n---\n${BODY}`)).toBe("config");
    expect(diagramFault(`click x href "y"\n---\na: &a [1]\n---\n${BODY}`)).toBe("config");
  });

  it("refuses a front matter after a leading blank line that the page trims", () => {
    expect(diagramFault(`\n\n  ${ALIAS_BOMB}`)).toBe("config");
  });
});

describe("the node data of a diagram", () => {
  const keys = bomb(7).split("\n").join(", ");
  it.each([
    ["a flowchart node", `flowchart LR\n  A@{ ${keys}, label: *l6 }\n  A-->B`],
    ["a sequence participant", `sequenceDiagram\n  participant A@{ ${keys}, alias: *l6 }\n  A->>A: hi`],
    ["a kanban item", `kanban\n  col\n    t1[Task]@{ ${keys}, icon: *l6 }`],
    ["an anchor only", "flowchart LR\n  A@{ label: &a x }"],
    ["a tag", "flowchart LR\n  A@{ label: !!str x }"],
    ["an anchor in a text with a closing quote that YAML does not see", `flowchart LR\n  A@{ a: 'it"s', b: &x [1], c: "x" }`],
    ["an anchor after a first node", `flowchart LR\n  A@{ shape: rect }\n  B@{ a: &x 1 }`],
    ["an anchor after a closing brace inside quotes", `sequenceDiagram\n  participant A@{ "a": "}" , b: &x 1 }`],
    ["an anchor in an unterminated text", `flowchart LR\n  A@{ a: "x, b: &x 1`],
    ["an anchor in a block of lines", `flowchart LR\n  A@{\n    shape: rect\n    a: &x [1]\n  }`],
  ])("refuses %s", (_label, source) => {
    expect(diagramFault(source)).toBe("nodeData");
  });

  it.each([
    ["an anchor at the start of a key", "flowchart LR\n  A@{ &k a: 1 }"],
    ["an anchor after a single quote that holds a double quote", `flowchart LR\n  A@{ a: 'it"s', b: &x [1] }`],
    ["an alias in a list", "flowchart LR\n  A@{ a: [1, *x] }"],
    ["an anchor in a nested map", "flowchart LR\n  A@{ a: { b: &x 1 } }"],
    ["an anchor after a quoted key", `flowchart LR\n  A@{ "a":&x 1 }`],
    ["an anchor after a single quoted text with a doubled quote", "flowchart LR\n  A@{ a: 'it''s', b: &x 1 }"],
    ["an anchor after a closing brace inside a single quoted text with a doubled quote", "flowchart LR\n  A@{ a: 'a''}', b: &x 1 }"],
    ["an anchor after a quote inside a plain value", "flowchart LR\n  A@{ a: it's, b: &x 1 }"],
    ["an escape in a double quoted text", 'flowchart LR\n  A@{ a: "\\x26x" }'],
    ["a tag after a complex key sign", "flowchart LR\n  A@{ ? !x a : 1 }"],
    ["a quote that has no end", "flowchart LR\n  A@{ a: 'x, b: 1 }"],
  ])("refuses node data with %s", (_label, source) => {
    expect(diagramFault(source)).toBe("nodeData");
  });

  it("accepts node data with plain keys and quoted text", () => {
    expect(diagramFault('flowchart LR\n  A@{ shape: rect, label: "A node" }\n  A-->B')).toBeNull();
    expect(diagramFault('sequenceDiagram\n  participant A@{ "type": "database" }\n  A->>A: hi')).toBeNull();
    expect(diagramFault("flowchart LR\n  A[*not data*] --> B & C\n  B@{ shape: rect }")).toBeNull();
  });

  it.each([
    ["an ampersand in a quoted label", 'flowchart LR\n  A@{ shape: rect, label: "R&D" }'],
    ["an ampersand and a star in a quoted label", 'flowchart LR\n  A@{ label: "Ops & Support *now*" }'],
    ["an ampersand in a single quoted label", "flowchart LR\n  A@{ label: 'R&D' }"],
    ["an ampersand inside a plain label", "flowchart LR\n  A@{ label: R&D team }"],
    ["an exclamation mark inside a plain label", "flowchart LR\n  A@{ label: Go! }"],
    ["a label with a colon in quotes", 'flowchart LR\n  A@{ label: "a: &b" }'],
  ])("accepts node data with %s", (_label, source) => {
    expect(diagramFault(source)).toBeNull();
  });

  it("does not read a star or an ampersand outside the node data", () => {
    expect(diagramFault('flowchart LR\n  A["*x* & y!"] --> B\n  A@{ shape: rect }\n  B["*z*"]')).toBeNull();
  });
});

describe("node data that hides an anchor or an alias from a scan of the flow rules", () => {
  // Block YAML: a line end in the data makes Mermaid read it with no braces around it. Level 9 takes 12.7 s and 1.3 GB.
  const blockBomb = (levels: number): string => {
    const lines = ["z:", "- &a0 [0,0,0,0,0,0,0,0,0]"];
    for (let l = 1; l < levels; l++) lines.push(`- &a${l}`, ...Array.from({ length: 9 }, () => `  - *a${l - 1}`));
    lines.push("w:", `- *a${levels - 1}`);
    return `flowchart TD\n  A@{\n${lines.join("\n")}\n}`;
  };
  it.each([
    ["a block sequence bomb of 9 levels", blockBomb(9)],
    ["a block sequence of 3 levels", blockBomb(3)],
    ["a comment before a quoted brace", 'flowchart TD\n  A@{ shape: rect # "}"\n w: &x 7\n h: *x }\n  A --> B'],
    ["a tab after a colon", "flowchart TD\n  A@{ shape: rect, w:\t&a 5, h:\t*a }"],
    ["a tab after a bracket", "flowchart TD\n  A@{ shape: rect, w: [\t&a 5], h: *a }"],
    ["a carriage return", "flowchart TD\n  A@{ shape: rect,\r w: &a 5, h: *a }"],
    ["a next line character", "flowchart TD\n  A@{ shape: rect,\u0085 w: &a 5, h: *a }"],
    ["a line separator", "flowchart TD\n  A@{ shape: rect,\u2028 w: &a 5, h: *a }"],
    ["a closing brace in a comment on one line", 'flowchart TD\n  A@{ shape: rect # "}" , w: &x 7, h: *x }'],
    ["an anchor after the first brace that closes", "sequenceDiagram\n  participant A@{ a: {b: 1} , c: &x 2 }"],
    ["a data with no closing brace and a block after it", "flowchart TD\n  A@{ shape: rect\n  w: &x 7"],
    ["a kanban item with a block", "kanban\n  col\n    t1[Task]@{\n      a: &x 1\n      b: *x\n    }"],
  ])("refuses %s", (_label, source) => {
    expect(diagramFault(source)).toBe("nodeData");
  });

  it("accepts a node with several data blocks on one line", () => {
    expect(diagramFault('flowchart LR\n  A@{ shape: rect, label: "a" } --> B@{ shape: circle, label: "R&D" }')).toBeNull();
  });
});

describe("the guard and Mermaid find the same front matter", () => {
  it("uses the front matter expression of the installed Mermaid", () => {
    const directory = new URL("../../node_modules/mermaid/dist/chunks/mermaid.core/", import.meta.url);
    const sources = readdirSync(directory)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => readFileSync(new URL(name, directory), "utf8"))
      .map((text) => /var frontMatterRegex = (\/.*\/[a-z]*);/.exec(text)?.[1])
      .filter((found): found is string => found !== undefined);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toBe(String(FRONT_MATTER));
  });
});

describe("the cost of the guard", () => {
  it("reads a hostile text of the largest size in less than 200 ms", () => {
    const texts = [
      `---\n${"a: 1\n".repeat(800)}---\n${BODY}`,
      `${" ".repeat(4000)}---\n`,
      `---\n${" ".repeat(4000)}x`,
      `---${"\n".repeat(4000)}`,
      `---\n${"a: ".padEnd(4000, " ")}b\n---\n`,
      `flowchart LR\n${"@{".repeat(2000)}`,
      `flowchart LR\n${'@{"'.repeat(1300)}`,
      `<a`.repeat(2000),
    ];
    for (const text of texts) {
      const began = performance.now();
      diagramFault(text.slice(0, 4096));
      expect(performance.now() - began).toBeLessThan(200);
    }
  });
});

describe("a directive", () => {
  const init = (json: string, body = BODY): string => `%%{init: ${json}}%%\n${body}`;
  it.each([
    ["an escape in a key", init('{"packet": {"bits\\u0050erRow": 1}}', 'packet-beta\n  0-9: "x"')],
    ["an escape in a value", init('{"theme": "d\\u0061rk"}')],
    ["an escape in themeCSS", init('{"theme\\u0043SS": "x"}')],
    ["a backslash after a newline", init('{\n"theme": "dark\\n"}')],
    ["the key themeCSS", init('{"themeCSS": ".node{fill:red}"}')],
    ["the key themeCSS in single quotes", init("{'themeCSS': '.node{fill:red}'}")],
    ["a backslash in a directive of a sequence diagram", init('{"sequence": {"wr\\u0061p": true}}', "sequenceDiagram\n  A->>B: hi")],
  ])("refuses %s", (_label, source) => {
    expect(diagramFault(source)).toBe("config");
  });

  it("refuses the key themeCSS in the front matter", () => {
    expect(diagramFault(front("config:\n  themeCSS: .node{fill:red}"))).toBe("config");
    expect(diagramFault(front("config:\n  themeCSS: x"))).toBe("config");
  });

  it("refuses a fontFamily with url( in a directive and in the front matter, also with an escape", () => {
    expect(diagramFault(init('{"fontFamily": "url(https://example.invalid/a.woff)"}'))).toBe("image");
    expect(diagramFault(front("config:\n  fontFamily: url(x)"))).toBe("image");
    expect(diagramFault(init('{"fontFamily": "\\u0075rl(x)"}'))).toBe("config");
  });

  it("refuses bitsPerRow in a directive and in the front matter", () => {
    expect(diagramFault(init('{"packet": {"bitsPerRow": 1}}', 'packet-beta\n  0-9: "x"'))).toBe("heavy");
    expect(diagramFault('---\nconfig:\n  packet:\n    bitsPerRow: 1\n---\npacket-beta\n  0-9: "x"')).toBe("heavy");
  });

  it("finds a directive in the middle of the text", () => {
    expect(diagramFault('flowchart LR\n  A-->B\n%%{init: {"themeCSS": "x"}}%%\n  B-->C')).toBe("config");
  });

  it("accepts the directives of the Mermaid documentation", () => {
    expect(diagramFault(init("{'theme': 'base', 'themeVariables': { 'primaryColor': '#ff0000'}}"))).toBeNull();
    expect(diagramFault(init('{ "sequence": { "wrap": true, "width": 200 } }', "sequenceDiagram\n  A->>B: hi"))).toBeNull();
    expect(diagramFault(init('{"flowchart": {"curve": "basis"}}'))).toBeNull();
  });
});
