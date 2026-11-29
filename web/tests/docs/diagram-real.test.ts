import { describe, expect, it } from "vitest";
import { diagramFault } from "../../src/profiles/docs/guards";

// Diagram sources in the style of the Mermaid documentation. Each one is legitimate, and the guard must accept it.
const REAL: [string, string][] = [
  ["flowchart with title front matter", "---\ntitle: Node\n---\nflowchart LR\n    id1[This is the text in the box]"],
  ["flowchart with config front matter (docs)", "---\nconfig:\n  look: handDrawn\n  theme: neutral\n---\nflowchart LR\n  A[Start] --> B{Decision}\n  B -->|Yes| C[Continue]\n  B -->|No| D[Stop]"],
  ["init directive theme and variables", "%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#ff0000'}}}%%\ngraph TD\n  A[Christmas] -->|Get money| B(Go shopping)"],
  ["node data shape", "flowchart RL\n    A@{ shape: manual-file, label: \"File Handling\"}\n    B@{ shape: manual-input, label: \"User Input\"}\n    A --> B"],
  ["node data icon with form", "flowchart TD\n    A@{ icon: \"fa:user\", form: \"square\", label: \"User Icon\", pos: \"t\", h: 60 }"],
  ["ampersand in a label", "flowchart LR\n    A[\"R&D team\"] --> B[\"Sales & Marketing\"]\n    B --> C(Q&A)"],
  ["ampersand in node data label", "flowchart LR\n    A@{ shape: rect, label: \"R&D\" } --> B@{ shape: circle, label: \"Ops & Support\" }"],
  ["edge ids and animation", "flowchart LR\n  A e1@==> B\n  e1@{ animate: true }"],
  ["sequence with front matter title and autonumber", "---\ntitle: Login\n---\nsequenceDiagram\n    autonumber\n    Alice->>John: Hello John, how are you?\n    loop HealthCheck\n        John->>John: Fight against hypochondria\n    end\n    Note right of John: Rational thoughts!\n    John-->>Alice: Great!"],
  ["sequence participant with node data", "sequenceDiagram\n    participant Alice@{ \"type\" : \"actor\" }\n    participant DB@{ \"type\" : \"database\" }\n    Alice->>DB: Query"],
  ["gantt from the docs", "gantt\n    title A Gantt Diagram\n    dateFormat YYYY-MM-DD\n    excludes weekends\n    section Section\n        A task          :a1, 2014-01-01, 30d\n        Another task    :after a1, 20d\n    section Another\n        Task in Another :2014-01-12, 12d\n        another task    :24d"],
  ["class diagram with generics", "---\ntitle: Animal example\n---\nclassDiagram\n    note \"From Duck till Zebra\"\n    Animal <|-- Duck\n    Animal : +int age\n    Animal : +isMammal() bool\n    class Duck{\n        +String beakColor\n        +List~int~ ids\n    }"],
  ["front matter config with a nested theme variables block", "---\nconfig:\n  theme: base\n  themeVariables:\n    primaryColor: \"#BB2528\"\n    primaryTextColor: \"#fff\"\n    lineColor: \"#F8B229\"\n---\nflowchart LR\n  A --> B"],
  ["front matter with a list value (docs: gantt)", "---\ndisplayMode: compact\nconfig:\n  gantt:\n    useWidth: 400\n    compact: true\n---\ngantt\n    dateFormat YYYY-MM-DD\n    A :a, 2024-01-01, 3d"],
  ["state with front matter and notes", "---\ntitle: Simple sample\n---\nstateDiagram-v2\n    [*] --> Still\n    Still --> [*]\n    Still --> Moving\n    Moving --> Crash\n    Crash --> [*]"],
  ["packet from the docs with title in front matter", "---\ntitle: \"TCP Packet\"\n---\npacket\n0-15: \"Source Port\"\n16-31: \"Destination Port\"\n32-63: \"Sequence Number\""],
  ["mindmap with icons and classes", "mindmap\n  root((mindmap))\n    Origins\n      Long history\n      ::icon(fa fa-book)\n      Popularisation\n        British popular psychology author Tony Buzan\n    Research\n      On effectiveness<br/>and features"],
  ["front matter with a comment after a value", "---\ntitle: Flow # the title\n---\nflowchart LR\n  A --> B"],
  ["front matter config flowchart curve and markdown", "---\nconfig:\n  flowchart:\n    curve: stepBefore\n    htmlLabels: false\n---\nflowchart LR\n  a[\"`**bold** and _italic_`\"] --> b"],
  ["title with an ampersand", "---\ntitle: Q&A process\n---\nflowchart LR\n  A --> B"],
  ["title with a percent sign", "---\ntitle: Rollout to 50% of users\n---\nflowchart LR\n  A --> B"],
  ["title with brackets", "---\ntitle: Release plan [draft]\n---\ngantt\n    dateFormat YYYY-MM-DD\n    A :a, 2024-01-01, 3d"],
  ["title with an at sign", "---\ntitle: Deploy @ staging\n---\nflowchart LR\n  A --> B"],
  ["quoted title with an ampersand", "---\ntitle: \"R&D roadmap\"\n---\nflowchart LR\n  A --> B"],
  ["init directive with double quotes and wrap", "%%{init: { \"sequence\": { \"wrap\": true, \"width\": 200 } } }%%\nsequenceDiagram\n  A->>B: A long message that wraps"],
];

describe("realistic diagram sources", () => {
  it.each(REAL)("accepts %s", (_label, source) => {
    expect(diagramFault(source)).toBeNull();
  });
});
