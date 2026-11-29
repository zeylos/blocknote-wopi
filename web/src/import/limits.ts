export const MIB = 1024 * 1024;

export const IMPORT_LIMITS = {
  /** Largest Markdown text, in characters, with the `data:` images in it. The text without them must fit the Markdown codec (1 MiB). */
  markdownChars: 140 * MIB,
  /** A `data:` address shorter than this stays in the text. A longer one goes out before the parse. */
  inlineDataChars: 2_000,
  docxBytes: 20 * MIB,
  docxEntries: 2_000,
  docxUnpackedBytes: 100 * MIB,
  docxDocumentXmlBytes: 20 * MIB,
  /** Largest HTML text that `mammoth` gives, in characters. */
  htmlChars: 4 * MIB,
  /** Most nodes that the HTML mapper visits. */
  htmlNodes: 120_000,
  /** The time that the conversion has, in ms. */
  docxMs: 20_000,
  images: 200,
  imageBytes: 10 * MIB,
  imagesBytes: 100 * MIB,
} as const;
