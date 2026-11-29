import type { PropSchema } from "@blocknote/core";
import {
  BlockNoteSchema,
  createBlockSpec,
  createInlineContentSpec,
  createStyleSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
} from "@blocknote/core";

// A spread of a default spec keeps its render, parse, and keyboard code, so the editor menus stay unchanged.
function extend<S extends { config: { propSchema: PropSchema } }>(spec: S, props: PropSchema): S {
  return { ...spec, config: { ...spec.config, propSchema: { ...spec.config.propSchema, ...props } } };
}

const optional = (type: "string" | "number" | "boolean") => ({ default: undefined, type }) as const;
const flag = { default: false } as const;
const wrap = { wrap: { default: "" } } as const;

function element(tag: string, className?: string): HTMLElement {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
}
const withContent = (tag: string, className: string) => () => {
  const el = element(tag, className);
  return { dom: el, contentDOM: el };
};
const label = (tag: string, className: string, text: string) => {
  const el = element(tag, className);
  el.textContent = text;
  return { dom: el };
};

// `loose`, `ordered`, and `sameNumber` are unset on an item that the user created: the save then reads the form of the list from its other items.
const listProps = { spread: flag, loose: optional("boolean"), sameNumber: optional("boolean"), newList: flag, ...wrap } as const;

// Blocks and styles that the Markdown codec cannot write. Leaving them out of the schema removes their
// shortcuts and their paste and drop handlers, which a menu filter cannot do.
function omit<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...source };
  for (const key of keys) delete copy[key];
  return copy;
}
const baseBlockSpecs = omit(defaultBlockSpecs, ["image", "video", "audio", "file", "toggleListItem"]);
const baseStyleSpecs = omit(defaultStyleSpecs, ["underline", "textColor", "backgroundColor"]);

const blockSpecs = {
  ...baseBlockSpecs,
  paragraph: extend(defaultBlockSpecs.paragraph, wrap),
  heading: extend(defaultBlockSpecs.heading, wrap),
  bulletListItem: extend(defaultBlockSpecs.bulletListItem, listProps),
  numberedListItem: extend(defaultBlockSpecs.numberedListItem, listProps),
  checkListItem: extend(defaultBlockSpecs.checkListItem, { ...listProps, ordered: optional("boolean"), start: optional("number") }),
  quote: extend(defaultBlockSpecs.quote, { alert: { default: "" }, ...wrap }),
  codeBlock: extend(defaultBlockSpecs.codeBlock, { meta: { default: "" } }),
  htmlBlock: createBlockSpec({ type: "htmlBlock", propSchema: {}, content: "plain" }, { render: withContent("pre", "md-html") })(),
  frontMatter: createBlockSpec(
    { type: "frontMatter", propSchema: { kind: { default: "yaml" } }, content: "plain" },
    { render: withContent("pre", "md-front-matter") },
  )(),
  mathBlock: createBlockSpec(
    { type: "mathBlock", propSchema: { meta: { default: "" } }, content: "plain" },
    { render: withContent("pre", "md-math-block") },
  )(),
  definition: createBlockSpec(
    {
      type: "definition",
      propSchema: { identifier: { default: "" }, label: optional("string"), url: { default: "" }, title: optional("string") },
      content: "none",
    },
    { render: (block) => label("div", "md-definition", `[${block.props.label ?? block.props.identifier}]: ${block.props.url}`) },
  )(),
  footnoteDefinition: createBlockSpec(
    { type: "footnoteDefinition", propSchema: { identifier: { default: "" }, label: optional("string"), ...wrap }, content: "inline" },
    { render: withContent("div", "md-footnote-definition") },
  )(),
};

// Props that let an atom carry the link and emphasis wrappers it sits in: an atom cannot hold marks.
const wrapperProps = {
  href: optional("string"),
  linkTitle: optional("string"),
  refId: optional("string"),
  refLabel: optional("string"),
  refType: optional("string"),
  bold: optional("boolean"),
  italic: optional("boolean"),
  strike: optional("boolean"),
  nest: optional("string"),
} as const;

const atom = (type: string, props: PropSchema, text: (p: Record<string, string>) => string) =>
  createInlineContentSpec(
    { type, propSchema: { ...props, ...wrapperProps }, content: "none" },
    { render: (item) => label("span", `md-${type}`, text(item.props as Record<string, string>)) },
  );

const inlineContentSpecs = {
  ...defaultInlineContentSpecs,
  inlineImage: atom(
    "inlineImage",
    { url: { default: "" }, alt: { default: "" }, title: optional("string") },
    (p) => `![${p.alt}]`,
  ),
  imageReference: atom(
    "imageReference",
    { identifier: { default: "" }, label: optional("string"), alt: { default: "" }, referenceType: { default: "full" } },
    (p) => `![${p.alt}]`,
  ),
  htmlInline: atom("htmlInline", { value: { default: "" } }, (p) => p.value ?? ""),
  footnoteReference: atom(
    "footnoteReference",
    { identifier: { default: "" }, label: optional("string") },
    (p) => `[^${p.label ?? p.identifier}]`,
  ),
  emptyLink: atom("emptyLink", { url: { default: "" }, title: optional("string") }, () => "[]()"),
  emptyLinkReference: atom(
    "emptyLinkReference",
    { identifier: { default: "" }, label: optional("string"), referenceType: { default: "full" } },
    () => "[][]",
  ),
  linkReference: createInlineContentSpec(
    {
      type: "linkReference",
      propSchema: { identifier: { default: "" }, label: optional("string"), referenceType: { default: "full" } },
      content: "styled",
    },
    { render: () => withContent("span", "md-link-reference")() },
  ),
};

// The default code mark excludes every other mark, so "**`x`**" would fail the schema check of a real editor.
const code = {
  ...defaultStyleSpecs.code,
  implementation: {
    ...defaultStyleSpecs.code.implementation,
    mark: defaultStyleSpecs.code.implementation.mark.extend({ excludes: "code" }),
  },
} as typeof defaultStyleSpecs.code;

const styleSpecs = {
  ...baseStyleSpecs,
  code,
  inlineMath: createStyleSpec({ type: "inlineMath", propSchema: "boolean" }, { render: withContent("span", "md-math") }),
  mathDouble: createStyleSpec({ type: "mathDouble", propSchema: "boolean" }, { render: withContent("span", "") }),
  linkTitle: createStyleSpec(
    { type: "linkTitle", propSchema: "string" },
    {
      render: (value) => {
        const el = element("span");
        el.title = value;
        return { dom: el, contentDOM: el };
      },
    },
  ),
  nest: createStyleSpec({ type: "nest", propSchema: "string" }, { render: withContent("span", "") }),
};

export const markdownSchema = BlockNoteSchema.create({ blockSpecs, inlineContentSpecs, styleSpecs });
