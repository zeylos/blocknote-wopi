// @vitest-environment jsdom
import mermaid from "mermaid";
import { describe, expect, it } from "vitest";
import { DIAGRAM_BOUNDS } from "../../src/profiles/docs/limits";
import { diagramFault, ganttFormatLength, ganttTaskCount, ganttWalk } from "../../src/profiles/docs/guards";
import "./support/profile";

const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const head = "gantt\n  dateFormat YYYY-MM-DD\n  excludes weekends\n";
const tasks = (n: number, name: (i: number) => string, spec = "9999d") => many(n, (i) => `  ${name(i)} :t${i}, 2000-01-01, ${spec}`).join("\n");

async function mermaidTasks(source: string): Promise<number> {
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
  return (diagram.db as unknown as { getTasks: () => unknown[] }).getTasks().length;
}

describe("a task that is named like a statement is still a task", () => {
  const names = ["Weekend", "weekend 3", "WEEKDAY", "Gantt", "Title", "Section", "Click", "topAxis", "inclusiveEndDates", "dateFormat", "excludes", "includes", "axisFormat", "tickInterval", "todayMarker", "accTitle", "accDescr", "accDescription", "displayMode"];
  it.each(names)("counts %s as a task with the same result as Mermaid", async (name) => {
    const source = `${head}  ${name} 7 :t0, 2000-01-01, 3d`;
    const expected = await mermaidTasks(source).catch(() => -1);
    // A name that Mermaid reads as a statement gives no task, or a parse error. The guard counts at least the tasks that Mermaid reads.
    expect(ganttTaskCount(source)).toBeGreaterThanOrEqual(Math.max(expected, 0));
  });

  it.each(["Weekend", "weekend", "Weekday", "Gantt", "Click", "TopAxis", "accTitle", "accDescr", "displayMode"])("refuses 40 tasks named %s with 9999 days each", (name) => {
    expect(diagramFault(head + tasks(40, (i) => `${name} ${i}`))).toBe("heavy");
  });

  it("skips a line that Mermaid reads as one statement, because it is no task", () => {
    for (const name of ["Title", "Section", "Excludes", "Includes", "DateFormat", "AxisFormat", "TickInterval", "TodayMarker"]) expect(ganttTaskCount(`${head}  ${name} x :t0, 2000-01-01, 9999d`)).toBe(0);
  });

  it("refuses a task that follows a statement on the same line", () => {
    expect(diagramFault(`${head}  topAxis T :t0, 2000-01-01, 9999d\n  topAxis U :t1, 2000-01-01, 9999d\n  topAxis V :t2, 2000-01-01, 9999d`)).toBe("heavy");
    expect(diagramFault(`${head}  weekend friday T :t0, 2000-01-01, 9999d\n  weekend friday U :t1, 2000-01-01, 9999d\n  weekend friday V :t2, 2000-01-01, 9999d`)).toBe("heavy");
    expect(diagramFault(`${head}  excludes weekends # T :t0, 2000-01-01, 9999d\n  excludes weekends # U :t1, 2000-01-01, 9999d\n  excludes weekends # V :t2, 2000-01-01, 9999d`)).toBe("heavy");
  });

  it("does not count the statements of the gantt lexer as tasks", () => {
    const body = "gantt\n  title A: B\n  dateFormat YYYY-MM-DD HH:mm\n  axisFormat %H:%M\n  tickInterval 1day\n  excludes weekends\n  includes 2024-01-01\n  todayMarker stroke-width:5px\n  weekday monday\n  topAxis\n  accTitle: x: y\n  section S: 1\n  A :a, 2024-01-01, 2d";
    expect(ganttTaskCount(body)).toBe(1);
  });
});

describe("a long dateFormat", () => {
  const format = (text: string) => `gantt\n  dateFormat ${text}\n  excludes weekends\n${tasks(2, (i) => `T${i}`)}`;
  it("reads the longest format", () => {
    expect(ganttFormatLength("gantt\n dateFormat YYYY-MM-DD\n dateFormat YYYY-MM-DD HH:mm")).toBe(16);
  });
  it("refuses a format of more than 32 characters", () => {
    expect(DIAGRAM_BOUNDS.maxGanttFormat).toBe(32);
    expect(diagramFault(format("YYYY-MM-DD" + " [x]YYYY".repeat(300)))).toBe("heavy");
    expect(diagramFault(format("YYYY-MM-DD" + "YY".repeat(900)))).toBe("heavy");
    expect(diagramFault("gantt\n  dateFormat " + "Y".repeat(33) + "\n  A :a, 2024-01-01, 1d")).toBe("heavy");
  });
  it("accepts the usual formats", () => {
    for (const text of ["YYYY-MM-DD", "YYYY-MM-DD HH:mm", "YYYY-MM-DD HH:mm:ss.SSS", "X", "DD/MM/YYYY"]) expect(diagramFault(`gantt\n  dateFormat ${text}\n  A :a, 1d`)).toBeNull();
  });
  it("reads each dateFormat line, not only the first", () => {
    expect(diagramFault(`gantt\n  dateFormat YYYY-MM-DD\n  dateFormat ${"Y".repeat(40)}\n  A :a, 2024-01-01, 1d`)).toBe("heavy");
    expect(diagramFault("gantt\n  dateFormat YYYY-MM-DD\n  dateFormat [d]YYYY-MM-DD\n  excludes weekends\n  A :a, d2000-01-01, d9999-12-12")).toBe("heavy");
  });
});

describe("tasks that wait for each other", () => {
  const fixed = tasks(18, (i) => `T${i}`, "1000d");
  it("counts a chart 11 times when an `after` names a task that is not defined yet", () => {
    const once = ganttWalk(`${head}  A :a, 2000-01-01, 10d\n  B :after a, 5d`);
    expect(once).toBeCloseTo(15 * 1.4);
    expect(ganttWalk(`${head}  B :b, after a, 5d\n  A :a, 2000-01-01, 10d`)).toBeCloseTo(15 * 1.4 * 11);
    expect(ganttWalk(`${head}  A :a, after a, 5d`)).toBeCloseTo(5 * 1.4 * 11);
    expect(ganttWalk(`${head}  A :a, after nobody, 5d`)).toBeCloseTo(5 * 1.4 * 11);
  });
  it("refuses two tasks that wait for each other", () => {
    expect(diagramFault(`${head}  F :f, after g, 1d\n  G :g, after f, 1d\n${fixed}`)).toBe("heavy");
  });
  it("accepts the same tasks with no `after`", () => {
    expect(diagramFault(`${head}${fixed}`)).toBeNull();
  });
});

describe("the steps of the walk follow the cost", () => {
  const plan = (count: number, spec: string, excludes = "weekends") => `gantt\n  dateFormat YYYY-MM-DD\n  excludes ${excludes}\n${tasks(count, (i) => `Task ${i}`, spec)}`;
  it("names the bound in steps", () => {
    expect(DIAGRAM_BOUNDS.maxGanttSteps).toBe(30_000);
  });
  it("accepts a plan of 200 tasks of six weeks with weekends excluded", () => {
    expect(ganttWalk(plan(200, "6w"))).toBeCloseTo(200 * 42 * 1.4);
    expect(ganttWalk(plan(200, "6w"))).toBeLessThan(DIAGRAM_BOUNDS.maxGanttSteps);
  });
  it("accepts 61 and 80 tasks with weekends excluded", () => {
    for (const count of [61, 80]) expect(diagramFault(plan(count, "10d"))).toBeNull();
  });
  it("accepts a plan with holidays and named weekdays", () => {
    expect(diagramFault(plan(40, "18d", "weekends, 2024-12-25, 2025-01-01, friday"))).toBeNull();
  });
  it("counts the excluded days of the week", () => {
    expect(ganttWalk(plan(1, "10d", "weekends"))).toBeCloseTo(10 * 7 / 5);
    expect(ganttWalk(plan(1, "10d", "saturday sunday"))).toBeCloseTo(10 * 7 / 5);
    expect(ganttWalk(plan(1, "10d", "weekends monday tuesday wednesday thursday"))).toBeCloseTo(10 * 7);
  });
  it("counts each excluded date as a step for each task and a small weight for each comparison", () => {
    expect(ganttWalk(plan(2, "10d", "weekends 2000-01-05 2000-01-06"))).toBeCloseTo((2 * (10 * 1.4 + 2)) * 1.02);
  });
  it("refuses costly plans", () => {
    expect(diagramFault(plan(95, "9999d"))).toBe("heavy");
    expect(diagramFault(plan(4, "14285d"))).toBe("heavy");
    expect(diagramFault(`${head}  F :f, after g, 1d\n  G :g, after f, 1d\n${tasks(8, (i) => `T${i}`, "1000d")}`)).toBe("heavy");
  });
  it("does not bound a chart with no excluded day", () => {
    expect(diagramFault(`gantt\n  dateFormat YYYY-MM-DD\n${tasks(90, (i) => `T${i}`, "9999d")}`)).toBeNull();
  });
  it("costs a few seconds at most in Mermaid at the bound", async () => {
    const source = plan(2, "9999d");
    expect(diagramFault(source)).toBeNull();
    const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
    const start = performance.now();
    (diagram.db as unknown as { getTasks: () => unknown[] }).getTasks();
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
