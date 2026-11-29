// A plain data description of the schema. The parse worker reads it, so it must not import the editor.
// `tests/docs/shape.test.ts` compares it with the real schema.

export const COLOURS = ["default", "gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
export const ALIGNMENTS = ["left", "center", "right", "justify"] as const;

export type PropRule =
  | { kind: "string"; max: number; default?: string }
  | { kind: "number"; integer: boolean; min: number; max: number }
  | { kind: "boolean"; default?: boolean }
  | { kind: "enum"; values: readonly (string | number)[]; default: string | number };

export type ContentKind = "inline" | "plain" | "none" | "table";

export interface BlockShape {
  content: ContentKind;
  props: Readonly<Record<string, PropRule>>;
}

const colour = { kind: "enum", values: COLOURS, default: "default" } as const;
const alignment = { kind: "enum", values: ALIGNMENTS, default: "left" } as const;
const text = (max: number, fallback = ""): PropRule => ({ kind: "string", max, default: fallback });

export const LIMIT_STRING = { url: 4_096, name: 255, caption: 2_000, language: 64, emoji: 32, href: 4_096 } as const;

const styled = { backgroundColor: colour, textColor: colour, textAlignment: alignment } as const;

export const BLOCKS: Readonly<Record<string, BlockShape>> = {
  paragraph: { content: "inline", props: styled },
  heading: {
    content: "inline",
    props: { ...styled, level: { kind: "enum", values: [1, 2, 3, 4, 5, 6], default: 1 }, isToggleable: { kind: "boolean", default: false } },
  },
  bulletListItem: { content: "inline", props: styled },
  numberedListItem: { content: "inline", props: { ...styled, start: { kind: "number", integer: true, min: 0, max: 1_000_000_000 } } },
  checkListItem: { content: "inline", props: { ...styled, checked: { kind: "boolean", default: false } } },
  toggleListItem: { content: "inline", props: styled },
  quote: { content: "inline", props: { backgroundColor: colour, textColor: colour } },
  codeBlock: { content: "plain", props: { language: text(LIMIT_STRING.language, "text") } },
  divider: { content: "none", props: {} },
  table: { content: "table", props: { textColor: colour } },
  image: {
    content: "none",
    props: {
      textAlignment: alignment,
      backgroundColor: colour,
      name: text(LIMIT_STRING.name),
      url: text(LIMIT_STRING.url),
      caption: text(LIMIT_STRING.caption),
      showPreview: { kind: "boolean", default: true },
      previewWidth: { kind: "number", integer: false, min: 1, max: 100_000 },
    },
  },
  video: {
    content: "none",
    props: {
      textAlignment: alignment,
      backgroundColor: colour,
      name: text(LIMIT_STRING.name),
      url: text(LIMIT_STRING.url),
      caption: text(LIMIT_STRING.caption),
      showPreview: { kind: "boolean", default: true },
      previewWidth: { kind: "number", integer: false, min: 1, max: 100_000 },
    },
  },
  audio: {
    content: "none",
    props: {
      backgroundColor: colour,
      name: text(LIMIT_STRING.name),
      url: text(LIMIT_STRING.url),
      caption: text(LIMIT_STRING.caption),
      showPreview: { kind: "boolean", default: true },
    },
  },
  file: {
    content: "none",
    props: {
      backgroundColor: colour,
      name: text(LIMIT_STRING.name),
      url: text(LIMIT_STRING.url),
      caption: text(LIMIT_STRING.caption),
    },
  },
  callout: { content: "inline", props: { textAlignment: alignment, backgroundColor: colour, emoji: text(LIMIT_STRING.emoji, "💡") } },
  pageBreak: { content: "none", props: {} },
  mathBlock: { content: "plain", props: {} },
  diagram: { content: "plain", props: {} },
};

/** Inline content types besides plain text. `link` holds styled text. `math` holds a plain string. */
export const INLINES = { link: "styled", math: "plain" } as const;

export const BOOLEAN_STYLES = ["bold", "italic", "underline", "strike", "code"] as const;
export const COLOUR_STYLES = ["textColor", "backgroundColor"] as const;
export const STYLE_ORDER = [...BOOLEAN_STYLES, ...COLOUR_STYLES] as const;

export const CELL_PROPS = { colspan: 1, rowspan: 1 } as const;
export const MAX_SPAN = 100;

/** The blocks that hold a video, an audio file, or a file. */
export const MEDIA_BLOCKS: readonly string[] = ["video", "audio", "file"];

/** The version of the envelope of `document.json`. */
export const FORMAT_VERSION = 1;
/** The file schema. It is also the schema number in `JOIN`. The parse refuses a higher number. */
export const SCHEMA_VERSION = 1;
