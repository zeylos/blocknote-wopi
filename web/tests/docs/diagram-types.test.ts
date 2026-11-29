import { describe, expect, it } from "vitest";
import { blockSize, diagramFault, flowchartEdges, flowchartParts, ganttWalk, packetBits } from "../../src/profiles/docs/guards";
import { DIAGRAM_BOUNDS } from "../../src/profiles/docs/limits";

const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const nodes = (prefix: string, n: number) => many(n, (i) => `${prefix}${i}`).join(" & ");

describe("the type of the diagram", () => {
  it("refuses the swimlane type, also after a front matter, a directive, and a comment", () => {
    const body = "swimlane-beta\n  a-->b";
    expect(diagramFault(body)).toBe("type");
    expect(diagramFault(`---\ntitle: x\n---\n${body}`)).toBe("type");
    expect(diagramFault(`%%{init: {"theme": "dark"}}%%\n${body}`)).toBe("type");
    expect(diagramFault(`%% a comment\n${body}`)).toBe("type");
    expect(diagramFault(`\n  ${body}`)).toBe("type");
    expect(diagramFault(`%%{init: {}}%% ${body}`)).toBe("type");
  });

  it("does not take the word in a label for the type", () => {
    expect(diagramFault("flowchart LR\n  A[swimlane-beta] --> B")).toBeNull();
  });
});

describe("the edges of a flowchart", () => {
  it("counts a chain, a list with `&`, and a list on each side", () => {
    expect(flowchartEdges("a-->b")).toBe(1);
    expect(flowchartEdges("a-->b-->c-->d")).toBe(3);
    expect(flowchartEdges("a & b --> c")).toBe(2);
    expect(flowchartEdges("a & b & c --> d & e")).toBe(6);
    expect(flowchartEdges("a --> b & c --> d")).toBe(4);
    expect(flowchartEdges("a -.-> b\nb ==> c\nc --- d\nd ~~~ e")).toBe(4);
    expect(flowchartEdges("A[a node]\nsubgraph s\nend")).toBe(0);
  });

  it("accepts 200 edges and refuses more, for a chain and for a list", () => {
    const chain = (lines: number) => "flowchart TD\n" + many(lines, (l) => `  ${many(2, (i) => `n${l}x${i}`).join("-->")}`).join("\n");
    expect(DIAGRAM_BOUNDS.maxFlowchartEdges).toBe(200);
    expect(diagramFault(chain(99))).toBeNull();
    expect(diagramFault(`flowchart TD\n  ${nodes("A", 14)} --> ${nodes("B", 14)}`)).toBeNull();
    expect(diagramFault(`flowchart LR\n  ${nodes("A", 14)} --> ${nodes("B", 14)}`)).toBeNull();
    expect(diagramFault(`flowchart LR\n  ${nodes("A", 15)} --> ${nodes("B", 14)}`)).toBe("heavy");
    expect(diagramFault(`flowchart LR\n  ${nodes("A", 15)} --> ${nodes("B", 14)}`.replace("flowchart LR", "graph TD"))).toBe("heavy");
  });

  it("refuses the large shape of 22 by 22 nodes in one line", () => {
    expect(diagramFault(`flowchart LR\n  ${nodes("A", 22)} --> ${nodes("B", 22)}`)).toBe("heavy");
  });

  it("reads the edges after a front matter and a directive", () => {
    const many22 = `${nodes("A", 22)} --> ${nodes("B", 22)}`;
    expect(diagramFault(`---\ntitle: x\n---\n%%{init: {"theme": "dark"}}%%\nflowchart LR\n  ${many22}`)).toBe("heavy");
  });

  it("accepts the dense diagram of the cost test: 99 lines of one edge", () => {
    expect(diagramFault("graph TD\n" + many(99, (i) => `  N${i % 40} --> N${(i * 7 + 13) % 40}`).join("\n"))).toBeNull();
  });
});

describe("the nodes and the edges of a flowchart together", () => {
  const line = (n: number) => `flowchart TD\n  ${many(n, (i) => `n${i}`).join(";")}`;
  it("counts each part of a statement, and the edges again", () => {
    expect(flowchartParts("a")).toBe(1);
    expect(flowchartParts("a;b;c")).toBe(3);
    expect(flowchartParts("a-->b")).toBe(3);
    expect(flowchartParts("a & b --> c")).toBe(3 + 2);
    expect(flowchartParts("A[a node]\nsubgraph s\nend")).toBe(3);
  });

  it("accepts 400 parts and refuses one more, for nodes with no edge", () => {
    expect(DIAGRAM_BOUNDS.maxFlowchartParts).toBe(400);
    expect(diagramFault(line(399))).toBeNull();
    expect(diagramFault(line(401))).toBe("heavy");
  });

  it("refuses the large shape of 1350 nodes with no edge, in one line and in many lines", () => {
    expect(diagramFault(`flowchart TD\n  a${many(1000, (i) => `;${(i + 36).toString(36)}`).join("")}`.slice(0, 4096))).toBe("heavy");
    expect(diagramFault(`flowchart TD\n${many(98, (i) => `  a${i};b${i};c${i};d${i};e${i}`).join("\n")}`)).toBe("heavy");
  });

  it("counts the hand-drawn look two times, from the front matter and from a directive", () => {
    const body = `\n  ${many(250, (i) => `n${i}`).join(";")}`;
    expect(diagramFault(`flowchart TD${body}`)).toBeNull();
    expect(diagramFault(`---\nconfig:\n  look: handDrawn\n---\nflowchart TD${body}`)).toBe("heavy");
    expect(diagramFault(`---\nlook: handDrawn\n---\nflowchart TD${body}`)).toBe("heavy");
    expect(diagramFault(`%%{init: {"look": "handDrawn"}}%%\nflowchart TD${body}`)).toBe("heavy");
    expect(diagramFault(`%%{init: {'look': 'handDrawn'}}%%\ngraph LR${body}`)).toBe("heavy");
    expect(diagramFault(`---\nconfig:\n  look: handDrawn\n---\nflowchart TD\n  ${many(190, (i) => `n${i}`).join(";")}`)).toBeNull();
  });
});

describe("a gantt chart with excluded days", () => {
  const head = "gantt\n  dateFormat YYYY-MM-DD\n";
  const tasks = (n: number, spec: string) => many(n, (i) => `  T${i} :t${i}, 2000-01-01, ${spec}`).join("\n");
  it("walks no day when the chart has no `excludes` and no `weekend`", () => {
    expect(ganttWalk(`${head}${tasks(95, "9999d")}`)).toBe(0);
    expect(diagramFault(`${head}${tasks(95, "9999d")}`)).toBeNull();
  });

  it("adds the steps of the tasks in each unit", () => {
    const steps = (days: number) => days * 1.4;
    expect(ganttWalk(`${head}excludes weekends\n  A :a, 2000-01-01, 10d\n  B :b, 2000-01-01, 2w\n  C :c, 2000-01-01, 48h`)).toBeCloseTo(steps(10 + 14 + 2));
    expect(ganttWalk(`${head}excludes weekends\n  A :a, 2000-01-01, 1M\n  B :b, 2000-01-01, 1y`)).toBeCloseTo(steps(31 + 366));
    expect(ganttWalk(`${head}excludes weekends\n  A :a, 2000-01-01, 2000-01-11`)).toBe(0);
    expect(ganttWalk(`${head}excludes weekends\n  A :done, a, 2000-01-01, 5d\n  B :after a, 3d\n  C :4d`)).toBeCloseTo(steps(12));
  });

  it("counts each excluded date as one more step for each task", () => {
    expect(ganttWalk(`${head}excludes weekends, 2000-01-05, 2000-01-06\n  A :a, 2000-01-01, 10d`)).toBeCloseTo((10 * 1.4 + 2) * 1.02);
    expect(ganttWalk(`${head}excludes 2000-01-05\nexcludes 2000-01-06\n  A :a, 2000-01-01, 10d`)).toBeCloseTo(12 * 1.02);
  });

  it("accepts 30 000 steps and refuses more", () => {
    expect(DIAGRAM_BOUNDS.maxGanttSteps).toBe(30_000);
    expect(diagramFault(`${head}excludes weekends\n${tasks(2, "9999d")}`)).toBeNull();
    expect(diagramFault(`${head}excludes weekends\n${tasks(3, "9999d")}`)).toBe("heavy");
    expect(diagramFault(`${head}excludes weekends\nweekend friday\n${tasks(3, "9999d")}`)).toBe("heavy");
  });

  it("refuses the large chart: 95 tasks of 9999 days with weekends excluded", () => {
    expect(diagramFault(`${head}excludes weekends\n${tasks(95, "9999d")}`)).toBe("heavy");
  });

  it("refuses an end that the guard cannot read", () => {
    expect(diagramFault("gantt\n  dateFormat [d]YYYY-MM-DD\n  excludes 1999-01-01\n  A :t1, d2000-01-01, d2400-01-01")).toBe("heavy");
    expect(diagramFault("gantt\n  dateFormat MMM D YYYY\n  excludes weekends\n  A :t1, Jan 1 2000, Jan 1 2040")).toBe("heavy");
    expect(diagramFault(`gantt\n  dateFormat X\n  excludes weekends\n  A :a, 1, 99999999999`)).toBe("heavy");
    expect(diagramFault(`${head}excludes weekends\n  A :a, 2000-01-01, 3d\n  B :b, after a, d9999-12-31`)).toBe("heavy");
    expect(diagramFault(`${head}excludes weekends\n  A :a, 2000-01-01, 3d\n  B :b, until a`)).toBe("heavy");
  });

  it("counts a strict ISO end as no steps, because Mermaid does not walk a manual end", () => {
    expect(ganttWalk(`${head}excludes weekends\n  A :a, 2000-01-01, 2040-01-01`)).toBe(0);
    expect(diagramFault(`${head}excludes weekends, 2000-01-05\n  A :a, 2000-01-01, 9999-12-31\n  B :b, after a, 2100-01-01`)).toBeNull();
  });

  it("reads a task after a semicolon", () => {
    expect(ganttWalk(`${head}excludes weekends\n  A :a, 2000-01-01, 10d; B :b, 2000-01-01, 20d`)).toBeCloseTo(30 * 1.4);
    expect(diagramFault(`${head}excludes weekends\n  ${many(3, (i) => `T${i} :t${i}, 2000-01-01, 9999d`).join("; ")}`)).toBe("heavy");
  });

  it("accepts the gantt chart of the Mermaid documentation", () => {
    const docs = "gantt\n    title A Gantt Diagram\n    dateFormat YYYY-MM-DD\n    excludes weekends\n    section Section\n        A task          :a1, 2014-01-01, 30d\n        Another task    :after a1, 20d\n    section Another\n        Task in Another :2014-01-12, 12d\n        another task    :24d";
    expect(diagramFault(docs)).toBeNull();
  });

  it("finds the chart behind a front matter and a directive", () => {
    expect(diagramFault(`---\ntitle: x\n---\n%%{init: {"theme": "dark"}}%%\n${head}excludes weekends\n${tasks(40, "9999d")}`)).toBe("heavy");
  });
});

describe("a block diagram", () => {
  const wide = (blocks: number) => `block-beta\n  columns 100\n  ${many(blocks, (i) => `b${i}`).join(" ")}`;
  const nest = (depth: number) => ["block-beta", ...many(depth, (i) => `block:g${i}`), "  a b c", ...many(depth, () => "end")].join("\n");

  it("counts the words and the nesting", () => {
    expect(blockSize("block-beta\ncolumns 2\na b")).toEqual({ words: 5, depth: 0 });
    expect(blockSize("block:a\nblock:b\nx\nend\nblock:c\nend\nend")).toEqual({ words: 7, depth: 2 });
    expect(blockSize("block:a block:b end end block:c end")).toEqual({ words: 6, depth: 2 });
  });

  it("accepts the word limit and the depth limit and refuses one more", () => {
    expect(diagramFault(wide(DIAGRAM_BOUNDS.maxBlockWords - 5))).toBeNull();
    expect(diagramFault(wide(DIAGRAM_BOUNDS.maxBlockWords))).toBe("heavy");
    expect(diagramFault(nest(DIAGRAM_BOUNDS.maxBlockDepth))).toBeNull();
    expect(diagramFault(nest(DIAGRAM_BOUNDS.maxBlockDepth + 1))).toBe("heavy");
  });

  it("refuses the 24 nested levels that block a tab for a minute", () => {
    expect(diagramFault(nest(24))).toBe("heavy");
  });
});

describe("a packet diagram", () => {
  it("adds the bits of ranges and of `+n` fields", () => {
    expect(packetBits('packet-beta\n  0-15: "a"\n  16-31: "b"')).toBe(32);
    expect(packetBits('packet-beta\n  +8: "a"\n  +24: "b"')).toBe(32);
    expect(packetBits('packet-beta\n  0: "a"')).toBe(1);
    expect(packetBits("packet-beta\n  title x")).toBe(0);
  });

  it("accepts the bit limit and refuses one more, for a range and for a count", () => {
    expect(diagramFault(`packet-beta\n  0-${DIAGRAM_BOUNDS.maxPacketBits - 1}: "x"`)).toBeNull();
    expect(diagramFault(`packet-beta\n  0-${DIAGRAM_BOUNDS.maxPacketBits}: "x"`)).toBe("heavy");
    expect(diagramFault(`packet-beta\n  +${DIAGRAM_BOUNDS.maxPacketBits + 1}: "x"`)).toBe("heavy");
    expect(diagramFault('packet-beta\n  0-9999999: "big"')).toBe("heavy");
  });

  it("accepts a TCP header, and refuses a bit count that many fields add up to", () => {
    const tcp = ["packet-beta", ...many(10, (i) => `  ${i * 16}-${i * 16 + 15}: "field ${i}"`)].join("\n");
    expect(diagramFault(tcp)).toBeNull();
    expect(diagramFault(["packet-beta", ...many(20, () => '  0-4095: "x"')].join("\n"))).toBe("heavy");
  });

  it("refuses bitsPerRow", () => {
    expect(diagramFault('---\nconfig:\n  packet:\n    bitsPerRow: 1\n---\npacket-beta\n  0-999: "x"')).toBe("heavy");
  });
});

describe("a Venn diagram", () => {
  const venn = (sets: number) => ["venn-beta", ...many(sets, (i) => `  set S${i}:10`)].join("\n");

  it("accepts the set limit and refuses one more", () => {
    expect(diagramFault(venn(DIAGRAM_BOUNDS.maxVennSets))).toBeNull();
    expect(diagramFault(venn(DIAGRAM_BOUNDS.maxVennSets + 1))).toBe("heavy");
    expect(diagramFault(venn(98))).toBe("heavy");
  });
});

describe("the types with no bound", () => {
  it("accepts a plain diagram of each other type", () => {
    for (const source of ["sequenceDiagram\n  A->>B: hi", "classDiagram\n  A <|-- B", "stateDiagram-v2\n  [*] --> a", "mindmap\n  root\n    a", "gantt\n  dateFormat YYYY-MM-DD\n  A :a, 2024-01-01, 3d", "pie\n  \"a\" : 1"]) {
      expect(diagramFault(source)).toBeNull();
    }
  });
});
