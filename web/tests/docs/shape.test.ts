// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { BLOCKS, BOOLEAN_STYLES, COLOURS, COLOUR_STYLES, INLINES, type PropRule } from "../../src/profiles/docs/shape";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";

installDomPolyfills();

type Spec = { content: string; propSchema: Record<string, { default?: unknown; values?: readonly unknown[]; type?: string }> };
const schema = profile.schema as unknown as {
  blockSchema: Record<string, Spec>;
  inlineContentSchema: Record<string, { content: string }>;
  styleSchema: Record<string, { propSchema: string }>;
};

describe("the plain shape and the real schema", () => {
  it("has the same block types", () => {
    expect(Object.keys(BLOCKS).sort()).toEqual(Object.keys(schema.blockSchema).sort());
  });

  it("has the same content kind for each block", () => {
    for (const [type, shape] of Object.entries(BLOCKS)) expect(shape.content, type).toBe(schema.blockSchema[type]!.content);
  });

  it("has the same prop names for each block", () => {
    for (const [type, shape] of Object.entries(BLOCKS)) expect(Object.keys(shape.props).sort(), type).toEqual(Object.keys(schema.blockSchema[type]!.propSchema).sort());
  });

  it("has the same defaults, values, and types for each prop", () => {
    for (const [type, shape] of Object.entries(BLOCKS)) {
      for (const [name, rule] of Object.entries(shape.props) as [string, PropRule][]) {
        const real = schema.blockSchema[type]!.propSchema[name]!;
        const where = `${type}.${name}`;
        if (rule.kind === "enum") {
          // A colour is any string in the real schema. The shape limits it to the ten names of the editor.
          if (real.values) expect(real.values, where).toEqual(rule.values);
          else expect(rule.values, where).toEqual(COLOURS);
          expect(real.default, where).toBe(rule.default);
        } else if (rule.kind === "string") {
          expect(real.default, where).toBe(rule.default ?? "");
          expect(real.type ?? "string", where).toBe("string");
        } else if (rule.kind === "boolean") {
          expect(real.default, where).toBe(rule.default ?? false);
          expect(real.type ?? "boolean", where).toBe("boolean");
        } else {
          expect(real.type, where).toBe("number");
          expect(real.default, where).toBeUndefined();
        }
      }
    }
  });

  it("has the same inline content types", () => {
    expect(Object.keys(schema.inlineContentSchema).sort()).toEqual(["link", "math", "text"]);
    expect(Object.keys(INLINES).sort()).toEqual(["link", "math"]);
    expect(schema.inlineContentSchema["math"]!.content).toBe("plain");
  });

  it("has the same styles", () => {
    expect(Object.keys(schema.styleSchema).sort()).toEqual([...BOOLEAN_STYLES, ...COLOUR_STYLES].sort());
    for (const style of BOOLEAN_STYLES) expect(schema.styleSchema[style]!.propSchema).toBe("boolean");
    for (const style of COLOUR_STYLES) expect(schema.styleSchema[style]!.propSchema).toBe("string");
  });

  it("names only block types of the schema in the features", () => {
    for (const type of [...profile.features.blockTypes, ...profile.features.childrenAllowedUnder]) expect(Object.keys(schema.blockSchema), type).toContain(type);
  });

  it("allows no child under no type that the schema lacks, and each type can hold children", () => {
    expect([...profile.features.childrenAllowedUnder].sort()).toEqual(Object.keys(schema.blockSchema).sort());
  });
});
