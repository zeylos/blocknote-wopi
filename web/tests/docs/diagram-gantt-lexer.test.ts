// @vitest-environment jsdom
import mermaid from "mermaid";
import { describe, expect, it } from "vitest";
import { diagramFault, ganttTaskCount, ganttWalk } from "../../src/profiles/docs/guards";
import "./support/profile";

// The lexer of the gantt chart of Mermaid has no `;` or `#` that ends a task name, and a keyword reads its argument with `\s`, which matches a line end.
// The guard must count at least the tasks that Mermaid reads: when a line is not surely a statement, the guard counts it as tasks.
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const head = "gantt\n  dateFormat YYYY-MM-DD\n  excludes weekends\n";
// Mermaid walks the days of a task only with `excludes`. The count of tasks is the same without it, and it takes no seconds.
const cheap = (source: string): string => source.replace("  excludes weekends\n", "  axisFormat %m\n");

async function mermaidTasks(source: string): Promise<number> {
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
  return (diagram.db as unknown as { getTasks: () => unknown[] }).getTasks().length;
}

describe("a statement word after a semicolon is a task name", () => {
  it.each(["Section", "Title", "todayMarker", "accTitle", "dateFormat", "excludes"])("counts 40 lines of ;%s as 40 tasks", async (word) => {
    const source = head + many(40, (i) => `  ;${word} ${i} :t${i}, 2000-01-01, 9999d`).join("\n");
    expect(source.length).toBeLessThan(4096);
    expect(ganttTaskCount(source)).toBeGreaterThanOrEqual(await mermaidTasks(cheap(source)));
    expect(diagramFault(source)).toBe("heavy");
  });
  it("counts a statement word in the middle of a line", () => {
    expect(diagramFault(head + many(40, (i) => `  x;Section ${i} :t${i}, 2000-01-01, 9999d`).join("\n"))).toBe("heavy");
  });
});

describe("a hash separates two tasks on one line", () => {
  const one = (i: number) => `T${i} :t${i}, 2000-01-01, 9999d`;
  it("counts each task of a line", async () => {
    for (const separator of [" # ", "#", " #", "# "]) {
      const source = head + one(1) + separator + one(2);
      expect(ganttTaskCount(source), separator).toBeGreaterThanOrEqual(await mermaidTasks(cheap(source)));
      expect(ganttTaskCount(source), separator).toBe(2);
    }
  });
  it("refuses 30 tasks on one line", () => {
    const source = head + many(30, one).join(" # ");
    expect(ganttTaskCount(source)).toBe(30);
    expect(diagramFault(source)).toBe("heavy");
  });
  it("sums the days of each task of a line", () => {
    expect(ganttWalk(`${head}  A :a, 2000-01-01, 10d # B :b, 2000-01-01, 20d`)).toBeCloseTo(30 * 1.4);
  });
});

describe("a keyword at a line end takes the next line", () => {
  it("counts the task that follows the keyword of the line before", async () => {
    for (const keyword of ["includes", "excludes", "dateFormat", "axisFormat", "tickInterval", "accDescription", "title", "section", "todayMarker"]) {
      const source = head + many(32, (i) => `${keyword}\ntitle x#T${i} :t${i}, 2000-01-01, 9999d`).join("\n");
      expect(ganttTaskCount(source), keyword).toBeGreaterThanOrEqual(await mermaidTasks(cheap(source)).catch(() => 0));
      if (keyword !== "title" && keyword !== "section") expect(diagramFault(source), keyword).toBe("heavy");
    }
  });
  it("counts the same with trailing spaces and a blank line", () => {
    expect(ganttTaskCount(head + "includes \n\ntitle x#T :t, 2000-01-01, 9999d")).toBeGreaterThanOrEqual(1);
  });
  it("still skips a statement that has its argument on its own line", () => {
    expect(ganttTaskCount("gantt\n  title A: B\n  section S: 1\n  includes 2024-01-01\n  A :a, 2024-01-01, 2d")).toBe(1);
  });
});

describe("the reader is as strict as the lexer", () => {
  // A random mix of statements, tasks, separators, and line ends. The guard never counts fewer tasks than Mermaid.
  let seed = 12345;
  const random = (n: number): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed % n;
  };
  const pick = <T>(list: T[]): T => list[random(list.length)]!;
  const spaces = ["", " ", "  ", "\t", " ", " ", "\f", "\v"];
  const forms = [
    "title X", "section X", "todayMarker off", "accTitle: x", "accDescr: x", "accDescr { x:y }", "accDescription x", "axisFormat %m", "tickInterval 1week", "includes 2000-01-03",
    "excludes weekends", "excludes sunday, 2000-01-04", "weekend friday", "weekday monday", "inclusiveEndDates", "topAxis", "dateFormat YYYY-MM-DD", "gantt", "click T href \"http://x\"", "includes", "title", "section",
  ];
  const names = ["T", "Task A", "Weekend 2", "Title 3", "Section 1", "Excludes x", "Gantt", "topAxis", "Click T", "accTitle", "DateFormat", "a%b"];
  const data = [":t1, 2000-01-01, 3d", ":2000-01-01, 2d", ":3d", ":a, after b, 2d", ":crit, c1, 2000-01-01, 1d", ": t2, 2000-01-02, 2000-01-05", ":done, 1d"];

  it("counts at least the tasks of Mermaid in 2000 random sources", async () => {
    let parsed = 0;
    for (let round = 0; round < 2000; round++) {
      const lines: string[] = [];
      for (let count = 1 + random(5); count > 0; count--) {
        const task = `${pick(names)}${pick(spaces)}${pick(data)}`;
        if (random(3) === 0) lines.push(pick(["", " ", "\t"]) + task);
        else {
          let form = pick(forms);
          if (random(2)) form = form.replace(" ", pick(spaces) || " ");
          if (random(3) === 0) form = random(2) ? form.toUpperCase() : form.toLowerCase();
          lines.push(pick(["", " "]) + form + pick(["", "", " # c", `;${task}`, ` ${task}`, `\t${task}`, ` %% c`, `${pick(spaces)}# ${task}`, `;${pick(forms)};${task}`]));
        }
      }
      const source = `gantt\n  dateFormat YYYY-MM-DD\n${lines.join(pick(["\n", "\n", ";"]))}`;
      let expected: number;
      try {
        expected = await mermaidTasks(source);
      } catch {
        continue;
      }
      parsed++;
      const body = source.replace(/^\s*%%(?!{)[^\n]+\n?/gm, "");
      expect(ganttTaskCount(body), JSON.stringify(source)).toBeGreaterThanOrEqual(expected);
    }
    expect(parsed).toBeGreaterThan(500);
  }, 120_000);
});
