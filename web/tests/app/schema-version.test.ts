import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { profiles } from "../../src/profiles";

// The relay refuses a page whose schema is above the value in the Go table, so the two must agree.
test("the Go server knows the schema version of each profile", () => {
  const source = readFileSync(resolve(__dirname, "../../../internal/editors/editors.go"), "utf8");
  const table = /var schemas = map\[string\]uint64\{([^}]*)\}/.exec(source)?.[1] ?? "";
  const server = Object.fromEntries([...table.matchAll(/"(\w+)":\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]));
  for (const profile of profiles) expect(server[profile.editor], profile.editor).toBe(profile.schemaVersion);
});
