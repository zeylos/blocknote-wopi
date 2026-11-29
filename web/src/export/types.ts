/** What an export needs from the page. Each function gives null when the page cannot give the resource. */
export interface ExportImage {
  bytes: Uint8Array;
  type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width: number;
  height: number;
}

export interface ExportDiagram {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface ExportResources {
  /** The image of an image block, by its address (`asset:<id>`). */
  image(url: string): Promise<ExportImage | null>;
  /** The presentation MathML of a formula (the `math` element as text). */
  mathml(source: string, display: boolean): Promise<string | null>;
  /** A drawn diagram. */
  diagram(source: string): Promise<ExportDiagram | null>;
}

export interface ExportOptions {
  title: string;
  language: "en" | "fr";
}

/** The blocks of `document.json` (the `blocks` array), as the docs profile parses and writes them. */
export type ExportBlocks = readonly unknown[];

export interface ImportedImage {
  bytes: Uint8Array;
  type: string;
}

export interface ImportResult {
  /** Blocks in the shape of `document.json`. An image block has the address `import:<key>`. */
  blocks: unknown[];
  /** The bytes for each `import:<key>` address. The caller uploads them and writes the asset address. */
  images: Map<string, ImportedImage>;
  /** What the import dropped or changed, as keys of notice texts with a count. */
  losses: Array<{ key: string; count: number }>;
}
