import { mkdirSync, writeFileSync } from "node:fs";

// A go.mod file makes node_modules a separate Go module. Then "./..." skips
// the Go sources that some npm packages ship (for example flatted/golang).
const dir = new URL("../node_modules/", import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL("go.mod", dir), "module node_modules.invalid/ignore\n");
