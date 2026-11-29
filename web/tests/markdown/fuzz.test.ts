// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseMarkdown, stringifyMdast } from "../../src/profiles/markdown/remark";
import { semanticEqual } from "./support/judge";
import { classify, signature } from "./support/markdown-it";
import { roundtrip } from "./support/pipeline";

const COUNT = Number(process.env["BN_FUZZ_COUNT"] ?? 300);
const SEED = Number(process.env["BN_FUZZ_SEED"] ?? 777);
const SHRINK_STEPS = 200;

interface Known {
  kind: "limit" | "defect";
  reason: string;
  /** A minimal input that shows the cause. */
  input: string;
  /** Removes the cause from a source. A failure belongs to this cause when the case passes after it. */
  neutralise: (src: string) => string;
}

// Known causes of a failure. Each has a one-line reason and a minimal input. A failure that no cause explains fails the test.
const KNOWN: Record<string, Known> = {
  "space-around-raw-br": {
    kind: "limit",
    reason: "A raw <br> tag is read as a line break, so the spaces next to it go. markdown-it shows the same words.",
    input: "- <br> _em_",
    neutralise: (src) => src.replace(/[ \t]*<br>[ \t]*/g, "<br>"),
  },
};

function generator(seed: number) {
  let state = seed;
  const rnd = (n: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <T>(list: readonly T[]): T => list[rnd(list.length)] as T;

  const words = [
    "aa", "bb", "cc dd", "\u00e9", "Stra\u00dfe", "\u4e2d\u6587", "\ud83d\ude00",
    "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67", "\ud835\udc9c\ud835\udcb7",
    "x_y", "a*b", "1.", "#", "+", "&amp;", "\\*", "https://bare.org/p",
  ];
  const inlineAtoms = [
    ...words, "*em*", "_em_", "**st**", "`co`", "`` a`b ``", "[ln](https://u.org)", "[`lc`](https://u.org)", "**`bc`**", "~~del~~",
    "![im](https://u.org/i.png)", "<kbd>K</kbd>", "<br>", "[^1]", "$x^2$", "<https://auto.org>", "[ref][r]", "[r]", "![iref][r]",
    "[](https://empty.org)", "![](https://u.org/e.png)", "***bi***", "*a **b** c*", '[*x* y](https://u.org "T")',
  ];
  const seps = [" ", " ", " ", "", "\n", "  \n", "\\\n"];
  const inline = (n: number, breaks = true): string => {
    let s = "";
    for (let k = 0; k < n; k++) s += pick(inlineAtoms) + (k < n - 1 ? (breaks ? pick(seps) : pick([" ", " ", ""])) : "");
    return s.replace(/\*\*\*\*/g, "** **");
  };
  const indent = (s: string, pad: string): string => s.split("\n").map((l, i) => (i && l ? pad + l : l)).join("\n");
  const fence = (): string =>
    `\`\`\`${pick(["", "js", "md"])}\n${pick(["x = 1", "", "  indented\n\ttab", "```inner", "\u4e2d\u6587 \ud83d\ude00"])}\n\`\`\``;

  const blocks: Record<string, (d?: number) => string> = {
    para: () => inline(1 + rnd(5)),
    heading: () => `${"#".repeat(1 + rnd(6))} ${pick(["", inline(1 + rnd(3), false)])}`,
    bullets: (d = 0) =>
      Array.from({ length: 1 + rnd(3) }, () => {
        const mark = pick(["-", "*", "1.", "- [ ]", "- [x]"]);
        let item = `${mark} ${pick(["", inline(1 + rnd(3))])}`;
        const pad = " ".repeat(mark.length + 1);
        if (rnd(3) === 0) item += `\n\n${pad}${indent(fence(), pad)}`;
        if (d < 2 && rnd(3) === 0) item += `\n${pad}${indent(blocks["bullets"]!(d + 1), pad)}`;
        return item;
      }).join(rnd(2) ? "\n" : "\n\n"),
    quote: () =>
      `> ${pick(["", "[!NOTE]\n> ", ""])}${indent(pick([inline(1 + rnd(3)), blocks["bullets"]!(1), fence(), ""]), "> ")}`.replace(/\n(?!>)/g, "\n> "),
    table: () => {
      const w = 1 + rnd(3);
      const cell = () => pick(["", inline(1 + rnd(2), false), "a \\| b", "`a\\|b`", "<br>", "x<br>y"]);
      const row = (n: number) => `| ${Array.from({ length: n }, cell).join(" | ")} |`;
      return [row(w), `|${Array.from({ length: w }, () => pick([" - ", "-:", ":-:"])).join("|")}|`, row(w), row(w)].join("\n");
    },
    code: fence,
    empty: () => pick(["-", ">", "#", "1.", "- [ ]", "***", "``` ```", "<!-- -->", "$$\n$$"]),
    long: () => Array.from({ length: 2000 }, () => pick(words)).join(" ").replace(/^/, ""),
  };
  const kinds = Object.keys(blocks);
  const tail = "\n\n[^1]: note\n\n[r]: https://r.org";

  return (i: number): string => {
    const parts = Array.from({ length: 1 + rnd(3) }, () => blocks[kinds[rnd(kinds.length - (i % 10 ? 1 : 0))] as string]!());
    return `${parts.join("\n\n")}${tail}\n`;
  };
}

type Verdict =
  | { cls: "crash" | "refused"; error: string }
  | { cls: string; inherited: boolean; inheritedUnstable: boolean; directText: boolean };

const remarkOnce = (markdown: string): string => stringifyMdast(parseMarkdown(markdown));

function judge(src: string): Verdict {
  let out: string;
  let out2: string;
  let base: string;
  let remarkUnstable: boolean;
  try {
    out = roundtrip(src);
  } catch (error) {
    // A typed refusal of a hostile input is a valid answer. It is counted, and it hides the case from the other checks.
    const message = String(error);
    const cls = /parse failed: too-(deep|complex|large)/.test(message) ? ("refused" as const) : ("crash" as const);
    return { cls, error: message.slice(0, 160) };
  }
  try {
    out2 = roundtrip(out);
    base = remarkOnce(src);
    remarkUnstable = remarkOnce(base) !== base;
  } catch (error) {
    return { cls: "crash", error: String(error).slice(0, 160) };
  }
  const changed = out !== out2;
  const unstable = changed && !remarkUnstable;
  const seen = classify(base, out);
  const inherited = seen === "same" && !changed && classify(src, out) !== "same";
  const common = { inherited, inheritedUnstable: changed && remarkUnstable, directText: signature(src).text === signature(out).text };
  if (!unstable && seen === "same") return { cls: "pass", ...common };
  const same = semanticEqual(src, out);
  return { cls: `${seen}${same ? "" : "+mdast"}${unstable ? "+unstable" : ""}`, ...common };
}

const classOf = (src: string): string => judge(src).cls;

// One cause, or several joined by "+" when only the removal of all of them makes the case pass.
const causeOf = (src: string): string | null => {
  const hits: string[] = [];
  let clean = src;
  for (const [id, known] of Object.entries(KNOWN)) {
    const cleaned = known.neutralise(src);
    if (cleaned === src) continue;
    if (classOf(cleaned) === "pass") return id;
    hits.push(id);
    clean = known.neutralise(clean);
  }
  return hits.length > 1 && classOf(clean) === "pass" ? hits.join("+") : null;
};

// Removes whole blocks, then whole lines, while the class stays the same.
function shrink(src: string, matches: (candidate: string) => boolean): string {
  let best = src;
  let steps = 0;
  for (const separator of ["\n\n", "\n"]) {
    let progress = true;
    while (progress && steps < SHRINK_STEPS) {
      progress = false;
      const pieces = best.split(separator);
      for (let i = 0; i < pieces.length && steps < SHRINK_STEPS; i++) {
        const candidate = pieces.filter((_, k) => k !== i).join(separator);
        if (!candidate.trim()) continue;
        steps++;
        if (matches(candidate)) {
          best = candidate;
          progress = true;
          break;
        }
      }
    }
  }
  return best;
}

describe("seeded fuzz of the Markdown codec", () => {
  it(
    `makes ${COUNT} documents with seed ${SEED} and finds no unknown failure class`,
    () => {
      const next = generator(SEED);
      const counts: Record<string, number> = {};
      const examples: Record<string, { src: string; cls: string; cause: string | null }> = {};
      let crashes = 0;
      let refused = 0;
      let inherited = 0;
      let inheritedUnstable = 0;
      let directTextDiffers = 0;
      for (let i = 0; i < COUNT; i++) {
        const src = next(i);
        const verdict = judge(src);
        if (verdict.cls === "crash") {
          crashes++;
          process.stdout.write(`CRASH ${JSON.stringify(src).slice(0, 300)} ${"error" in verdict ? verdict.error : ""}\n`);
          continue;
        }
        if (verdict.cls === "refused") {
          refused++;
          continue;
        }
        if ("inherited" in verdict) {
          if (verdict.inherited) inherited++;
          if (verdict.inheritedUnstable) inheritedUnstable++;
          if (!verdict.directText) directTextDiffers++;
        }
        if (verdict.cls === "pass") continue;
        const cause = causeOf(src);
        const key = `${verdict.cls} <${cause ?? "unexplained"}>`;
        counts[key] = (counts[key] ?? 0) + 1;
        examples[key] ??= { src, cls: verdict.cls, cause };
      }
      const minimal: Record<string, string> = {};
      for (const [key, { src, cls, cause }] of Object.entries(examples)) {
        minimal[key] = shrink(src, (candidate) => classOf(candidate) === cls && causeOf(candidate) === cause);
      }

      process.stdout.write(
        `fuzz: ${JSON.stringify({ count: COUNT, seed: SEED, crashes, refused, inheritedFromRemark: inherited, remarkAloneUnstable: inheritedUnstable, directTextDiffersFromSource: directTextDiffers, classes: counts })}\n`,
      );
      for (const [key, src] of Object.entries(minimal)) {
        process.stdout.write(`class ${key}: ${counts[key]}\n  input:  ${JSON.stringify(src)}\n  output: ${JSON.stringify(safeRoundtrip(src))}\n`);
      }
      const unknown = Object.keys(counts).filter((key) => key.endsWith("<unexplained>"));
      expect({ crashes, unknown }).toEqual({ crashes: 0, unknown: [] });
    },
    Math.max(120000, COUNT * 500),
  );

  it("is deterministic for one seed", () => {
    const a = generator(SEED);
    const b = generator(SEED);
    for (let i = 0; i < 5; i++) expect(a(i)).toBe(b(i));
  });

  it.each(Object.entries(KNOWN))("reproduces the known cause %s", (id, known) => {
    expect(causeOf(known.input)).toBe(id);
  });

  it("keeps one link whole when an emphasis run touches its first words", () => {
    const source = "*a*[*x* y](https://u.org)\n";
    expect(roundtrip(source)).toBe(source);
  });

  it("keeps the title of each link when two links share one URL", () => {
    const source = '[a](https://u.org)[b](https://u.org "T")\n';
    expect(roundtrip(source)).toBe(source);
  });
});

function safeRoundtrip(src: string): string {
  try {
    return roundtrip(src);
  } catch (error) {
    return `throws ${String(error)}`;
  }
}
