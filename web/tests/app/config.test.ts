// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { readLaunchConfig } from "../../src/config";

function pageWith(json: string | null): Document {
  const doc = document.implementation.createHTMLDocument("t");
  if (json !== null) {
    const el = doc.createElement("script");
    el.type = "application/json";
    el.id = "mw-config";
    el.textContent = json;
    doc.body.appendChild(el);
  }
  return doc;
}

describe("readLaunchConfig", () => {
  afterEach(() => document.body.replaceChildren());

  it("reads the configuration of the launch", () => {
    expect(readLaunchConfig(pageWith('{"fileId":"f","testHooks":true}'))).toEqual({ fileId: "f", testHooks: true });
  });

  it("gives an empty configuration for a plain page load", () => {
    expect(readLaunchConfig(pageWith("{}"))).toEqual({});
    expect(readLaunchConfig(pageWith(null))).toEqual({});
  });

  it("gives an empty configuration for malformed JSON, so that the page shows no session", () => {
    expect(readLaunchConfig(pageWith("{not json"))).toEqual({});
    expect(readLaunchConfig(pageWith(""))).toEqual({});
  });

  it("gives an empty configuration when the JSON is not an object", () => {
    for (const raw of ["null", "[1]", '"text"', "7"]) expect(readLaunchConfig(pageWith(raw)), raw).toEqual({});
  });
});
