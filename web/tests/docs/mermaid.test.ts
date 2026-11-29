// @vitest-environment jsdom
import { initializeMermaid } from "@blocknote/diagram-block";
import mermaid from "mermaid";
import { describe, expect, it } from "vitest";
import { profile } from "./support/profile";

describe("the Mermaid configuration of the docs schema", () => {
  it("holds the strict security level after the schema loaded", () => {
    expect(profile.schema).toBeDefined();
    const config = mermaid.mermaidAPI.getConfig();
    expect(config.securityLevel).toBe("strict");
    expect(config.startOnLoad).toBe(false);
    expect(config.suppressErrorRendering).toBe(true);
    expect(config.htmlLabels).toBe(false);
    expect(config.flowchart?.htmlLabels).toBe(false);
    expect(config.dompurifyConfig?.FORBID_TAGS).toEqual(expect.arrayContaining(["img", "image", "iframe", "object", "embed", "style"]));
    expect(config.dompurifyConfig?.FORBID_ATTR).toEqual(expect.arrayContaining(["src", "srcset"]));
  });

  it("keeps the strict level when the package starts its own setup later", () => {
    initializeMermaid();
    expect(mermaid.mermaidAPI.getConfig().securityLevel).toBe("strict");
  });

  it("does not let a diagram text raise the level", async () => {
    const source = '%%{init: {"securityLevel": "loose", "htmlLabels": true, "startOnLoad": true}}%%\ngraph TD\n  A --> B';
    await mermaid.parse(source).catch(() => undefined);
    expect(mermaid.mermaidAPI.getConfig().securityLevel).toBe("strict");
  });
});
