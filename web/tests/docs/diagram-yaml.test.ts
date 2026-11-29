// @vitest-environment jsdom
import mermaid from "mermaid";
import { beforeAll, describe, expect, it } from "vitest";
import { diagramFault } from "../../src/profiles/docs/guards";
import { profile } from "./support/profile";

// The guard lets an indicator character stand inside a plain or a quoted value. These tests show that the YAML reader of Mermaid (js-yaml)
// reads such a value as text, and not as an anchor, an alias, or a tag.
const front = (value: string): string => `---\ntitle: ${value}\n---\nflowchart LR\n  A --> B`;
const reads = async (text: string): Promise<unknown> => mermaid.mermaidAPI.getDiagramFromText(text);

beforeAll(async () => {
  await profile.load?.();
});

describe("a front matter value that the guard accepts", () => {
  it.each(["a &b", "a *b", "x !y", "Q&A process", "Rollout to 50% of users", "Release plan [draft]", "Deploy @ staging", "Flow # the title", '"R&D roadmap"', "'it\"s &b'", "a, b", "a - b", "a ? b"])(
    "is text for js-yaml: %s",
    async (value) => {
      expect(diagramFault(front(value))).toBeNull();
      await expect(reads(front(value))).resolves.toBeDefined();
    },
  );

  it("makes an error in Mermaid when the value holds a second `: `, and that costs nothing", async () => {
    expect(diagramFault(front("a: b"))).toBeNull();
    await expect(reads(front("a: b"))).rejects.toBeDefined();
  });
});

describe("a front matter value that starts with an indicator", () => {
  it.each(["&b x", "*b", "!x y", "|", ">", "{a: 1}", "[a]", "%x", "@x", "`x`"])("is refused by the guard: %s", (value) => {
    expect(diagramFault(front(value))).toBe("config");
  });
});

describe("the front matter that the second pass of Mermaid reads", () => {
  // `parse` and `render` remove the comment lines, the directives, and the first front matter two times. A front matter that follows a comment or a directive is read in the second pass.
  const bomb = (levels: number, lead: string): string => {
    const lines = ["a0: &a0 [xx]"];
    for (let level = 1; level < levels; level++) lines.push(`a${level}: &a${level} [*a${level - 1}, *a${level - 1}]`);
    lines.push(`title: *a${levels - 1}`);
    return `${lead}---\n${lines.join("\n")}\n---\nflowchart TD\n A-->B`;
  };
  const leads = ["%% c\n", "%%{init: {}}%%\n", "\n\n%% c\n%% d\n", "---\ntitle: a\n---\n", "%% c\n%%{init: {}}%%\n%% d\n", "  %% c\n", "---\ntitle: a\n---\n%% c\n"];

  it.each(leads)("refuses an alias bomb behind %j", (lead) => {
    expect(diagramFault(bomb(20, lead))).toBe("config");
  });

  it("refuses an anchor and an alias behind a comment line, a directive, and a front matter", () => {
    for (const lead of leads) {
      expect(diagramFault(`${lead}---\nx: &a [1]\ntitle: *a\n---\nflowchart TD\n A-->B`), JSON.stringify(lead)).toBe("config");
      expect(diagramFault(`${lead}---\ntitle: !!str x\n---\nflowchart TD\n A-->B`), JSON.stringify(lead)).toBe("config");
    }
  });

  it("refuses a directive that a removal joins", () => {
    expect(diagramFault('%%{init: {"themeCSS": "a"}}%%\nflowchart TD\n A-->B')).toBe("config");
    expect(diagramFault('%%{%%{init}%%init: {"themeCSS": "a"}}%%\nflowchart TD\n A-->B')).toBe("config");
  });

  it("refuses a node data that a removal of a directive joins", () => {
    expect(diagramFault('flowchart TD\n A@%%{init}%%{ label: &x [1] }\n A-->B')).toBe("nodeData");
  });

  it("accepts a plain front matter behind a comment line or a directive", () => {
    for (const lead of ["%% c\n", "%%{init: {}}%%\n"]) expect(diagramFault(`${lead}---\ntitle: Plan\n---\nflowchart TD\n A-->B`)).toBeNull();
  });

  it("reads each pass of Mermaid in a time that stays low for a refused bomb", () => {
    const start = performance.now();
    for (const lead of leads) expect(diagramFault(bomb(26, lead))).toBe("config");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("reads the same type as Mermaid after two passes", async () => {
    const source = "%% c\n---\ntitle: Plan\n---\ngantt\n  dateFormat YYYY-MM-DD\n  excludes weekends\n  A :a, 2000-01-01, 9999d\n  B :b, 2000-01-01, 9999d\n  C :c, 2000-01-01, 9999d";
    expect(diagramFault(source)).toBe("heavy");
    await expect(mermaid.parse(source)).resolves.toBeTruthy();
  });
});
