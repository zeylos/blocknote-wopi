import { expect, test } from "vitest";
import { readLaunchConfig } from "./config";

test("readLaunchConfig reads the mw-config element", () => {
  const doc = {
    getElementById: () => ({ textContent: '{"fileName":"a.md"}' }),
  } as unknown as Document;
  expect(readLaunchConfig(doc).fileName).toBe("a.md");
});

test("readLaunchConfig reads the editor that the server names", () => {
  const doc = {
    getElementById: () => ({ textContent: '{"fileName":"a.txt","editor":"txt"}' }),
  } as unknown as Document;
  expect(readLaunchConfig(doc).editor).toBe("txt");
});

test("readLaunchConfig returns an empty object with no element", () => {
  const doc = { getElementById: () => null } as unknown as Document;
  expect(readLaunchConfig(doc)).toEqual({});
});
