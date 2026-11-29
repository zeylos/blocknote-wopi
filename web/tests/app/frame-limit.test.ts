import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { DEFAULT_MAX_UPDATE_BYTES } from "../../src/relay/client";

const relayFile = (name: string) => readFileSync(resolve(__dirname, "../../../internal/relay", name), "utf8");

// The relay closes a connection with 1009 for an UPDATE above MaxFrameBytes, and for a frame above MaxFrameBytes plus frameOverhead.
// The client has no way to ask for these values.
test("the update limit of the client plus the frame overhead is not above the default MaxFrameBytes of the Go relay", () => {
  const config = /^\s*MaxFrameBytes:\s*(\d+)\s*<<\s*(\d+),/m.exec(relayFile("config.go"));
  expect(config, "DefaultConfig sets MaxFrameBytes as a shift").not.toBeNull();
  const serverLimit = Number(config![1]) * 2 ** Number(config![2]);
  const overhead = /^\s*frameOverhead\s*=\s*(\d+)\s*$/m.exec(relayFile("frame.go"));
  expect(overhead, "frame.go sets frameOverhead").not.toBeNull();
  expect(DEFAULT_MAX_UPDATE_BYTES + Number(overhead![1])).toBeLessThanOrEqual(serverLimit);
});
