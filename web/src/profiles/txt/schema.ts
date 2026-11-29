import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";

// Only the paragraph and plain text stay: no style and no link, so no shortcut, paste rule, or input rule can add markup.
// The `eol` prop holds the line end before the line, when it differs from the majority of the file. It is empty otherwise.
const paragraph = {
  ...defaultBlockSpecs.paragraph,
  config: { ...defaultBlockSpecs.paragraph.config, propSchema: { eol: { default: "" } } },
};

export const txtSchema = BlockNoteSchema.create({
  blockSpecs: { paragraph },
  inlineContentSpecs: { text: defaultInlineContentSpecs.text } as unknown as typeof defaultInlineContentSpecs,
  styleSpecs: {},
});
