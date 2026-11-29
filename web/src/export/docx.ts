import {
  AlignmentType,
  BorderStyle,
  BuilderElement,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Math as OMath,
  PageBreak,
  Packer,
  Paragraph,
  ShadingType,
  Tab,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  UnderlineType,
  VerticalAlign,
  WidthType,
  type FileChild,
  type ILevelsOptions,
  type IParagraphOptions,
  type ParagraphChild,
} from "docx";
import { mathmlToOmml, XML_ILLEGAL_SOURCE } from "./omml";
import type { ExportBlocks, ExportOptions, ExportResources } from "./types";

/** The keys of what an export writes in another form. Each key stands for one block or one inline element. */
export type DocxLoss =
  | "image-missing"
  | "image-webp"
  | "image-type"
  | "diagram-source"
  | "formula-source"
  | "link-text"
  | "block-unknown"
  | "media"
  | "text-control";

export interface DocxOptions extends ExportOptions {
  /** Called once for each element that the export wrote in another form than the one in the document. */
  onLoss?: (key: DocxLoss) => void;
}

const MEDIA_LABELS: Readonly<Record<string, string>> = { video: "Video", audio: "Audio", file: "File" };

const PAGE = { width: 11906, height: 16838, margin: 1417 };
const TEXT_WIDTH = PAGE.width - 2 * PAGE.margin;
const MAX_IMAGE_HEIGHT_PX = 880;
const BODY_FONT = "Arial";
const CODE_FONT = "Courier New";
const CODE_FILL = "F2F2F2";
const LANGUAGE = { en: "en-GB", fr: "fr-FR" } as const;
const LEVELS = 9;
const NEST_INDENT = 567;
const YIELD_MS = 12;

const TEXT_COLOURS: Record<string, string> = {
  gray: "9B9A97",
  brown: "64473A",
  red: "E03E3E",
  orange: "D9730D",
  yellow: "DFAB01",
  green: "4D6461",
  blue: "0B6E99",
  purple: "6940A5",
  pink: "AD1A72",
};
const FILL_COLOURS: Record<string, string> = {
  gray: "EBECED",
  brown: "E9E5E3",
  red: "FBE4E4",
  orange: "F6E9D9",
  yellow: "FBF3DB",
  green: "DDEDEA",
  blue: "DDEBF1",
  purple: "EAE4F2",
  pink: "F4DFEB",
};

const ALIGNMENT: Record<string, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
  left: AlignmentType.LEFT,
  center: AlignmentType.CENTER,
  right: AlignmentType.RIGHT,
  justify: AlignmentType.JUSTIFIED,
};

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

const BULLETS = ["•", "◦", "▪"];
const ORDERED_FORMATS = [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN];

const SAFE_LINK = /^(https?:|mailto:)/i;
const XML_ILLEGAL = new RegExp(XML_ILLEGAL_SOURCE);
const XML_ILLEGAL_ALL = new RegExp(XML_ILLEGAL_SOURCE, "g");

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

interface RunFormat {
  bold?: boolean;
  italics?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  color?: string;
  fill?: string;
}

interface Ctx {
  /** Extra left indent in twips from blocks that are not list items. */
  indent: number;
  /** Level of the list item that holds this block, or -1. */
  list: number;
}

const listLeft = (level: number): number => 720 + 360 * Math.min(level, LEVELS - 1);

const shade = (fill: string | undefined) => (fill ? { type: ShadingType.CLEAR, fill, color: "auto" } : undefined);
const fillOf = (name: unknown): string | undefined => (typeof name === "string" ? FILL_COLOURS[name] : undefined);
const colourOf = (name: unknown): string | undefined => (typeof name === "string" ? TEXT_COLOURS[name] : undefined);

function levelsOf(kind: "bullet" | "ordered", start: number): ILevelsOptions[] {
  return Array.from({ length: LEVELS }, (_, level) => ({
    level,
    format: kind === "bullet" ? LevelFormat.BULLET : ORDERED_FORMATS[level % ORDERED_FORMATS.length]!,
    text: kind === "bullet" ? BULLETS[level % BULLETS.length]! : `%${level + 1}.`,
    start,
    alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: listLeft(level), hanging: 360 } } },
  }));
}

class Builder {
  private yieldAt = now();
  private readonly orderedStarts = new Set<number>();
  private instances = 0;
  private readonly formulas = new Map<string, Promise<Pick<ReturnType<typeof mathmlToOmml>, "nodes" | "stripped"> | null>>();

  constructor(
    private readonly resources: ExportResources,
    private readonly options: DocxOptions,
  ) {}

  private loss(key: DocxLoss): void {
    this.options.onLoss?.(key);
  }

  async tick(): Promise<void> {
    if (now() - this.yieldAt < YIELD_MS) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    this.yieldAt = now();
  }

  clean(text: string): string {
    if (!XML_ILLEGAL.test(text)) return text;
    this.loss("text-control");
    return text.replace(XML_ILLEGAL_ALL, "");
  }

  runs(text: string, format: RunFormat, extra: { style?: string } = {}): TextRun[] {
    const lines = this.clean(text).split(/\r\n|\r|\n/);
    return lines.map((line, index) => {
      const children: (string | Tab)[] = [];
      line.split("\t").forEach((part, i) => {
        if (i > 0) children.push(new Tab());
        if (part) children.push(part);
      });
      return new TextRun({
        children,
        ...(index > 0 ? { break: 1 } : {}),
        ...(format.bold ? { bold: true } : {}),
        ...(format.italics ? { italics: true } : {}),
        ...(format.underline ? { underline: { type: UnderlineType.SINGLE } } : {}),
        ...(format.strike ? { strike: true } : {}),
        ...(format.color ? { color: format.color } : {}),
        ...(format.fill || format.code ? { shading: shade(format.fill ?? CODE_FILL) } : {}),
        ...(format.code ? { style: "InlineCode" } : extra.style ? { style: extra.style } : {}),
      });
    });
  }

  private async formula(source: string, display: boolean) {
    const found = await this.convertedFormula(source, display);
    if (found?.stripped) this.loss("text-control");
    return found;
  }

  private async convertedFormula(source: string, display: boolean) {
    const key = `${display ? "d" : "i"}:${source}`;
    let found = this.formulas.get(key);
    if (!found) {
      found = (async () => {
        const mathml = await this.resources.mathml(source, display).catch(() => null);
        if (!mathml) return null;
        try {
          const { nodes, stripped } = mathmlToOmml(mathml);
          return nodes.length > 0 ? { nodes, stripped } : null;
        } catch {
          return null;
        }
      })();
      this.formulas.set(key, found);
    }
    return found;
  }

  async inline(content: unknown, base: RunFormat): Promise<ParagraphChild[]> {
    if (typeof content === "string") return this.runs(content, base);
    if (!Array.isArray(content)) return [];
    const out: ParagraphChild[] = [];
    for (const item of content as unknown[]) {
      if (!isRecord(item)) continue;
      const type = item["type"];
      if (type === "text") out.push(...this.runs(str(item["text"]) ?? "", styled(item["styles"], base)));
      else if (type === "link") out.push(...(await this.link(item, base)));
      else if (type === "math") out.push(...(await this.inlineMath(str(item["content"]) ?? "", base)));
      else if (typeof item["text"] === "string") out.push(...this.runs(item["text"], base));
    }
    return out;
  }

  private async link(item: Rec, base: RunFormat): Promise<ParagraphChild[]> {
    const href = (str(item["href"]) ?? "").trim();
    const parts: unknown[] = Array.isArray(item["content"]) ? (item["content"] as unknown[]) : [];
    const runs: TextRun[] = [];
    for (const part of parts) {
      if (isRecord(part) && typeof part["text"] === "string") runs.push(...this.runs(part["text"], styled(part["styles"], base), { style: "Hyperlink" }));
    }
    if (SAFE_LINK.test(href) && !/[\s<>"]/.test(href)) return [new ExternalHyperlink({ link: href, children: runs })];
    this.loss("link-text");
    const text = parts.map((part) => (isRecord(part) ? (str(part["text"]) ?? "") : "")).join("");
    const plain = parts.flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? this.runs(part["text"], styled(part["styles"], base)) : []));
    return href && href !== text ? [...plain, ...this.runs(` (${href})`, base)] : plain;
  }

  private async inlineMath(source: string, base: RunFormat): Promise<ParagraphChild[]> {
    if (!source) return [];
    const found = await this.formula(source, false);
    if (found) return [new OMath({ children: found.nodes })];
    this.loss("formula-source");
    return this.runs(source, { ...base, code: true });
  }

  private paragraph(children: ParagraphChild[], block: Rec | undefined, ctx: Ctx, options: Partial<IParagraphOptions> = {}): Paragraph {
    const props = isRecord(block?.["props"]) ? block["props"] : {};
    const alignment = ALIGNMENT[str(props["textAlignment"]) ?? ""];
    const fill = fillOf(props["backgroundColor"]);
    return new Paragraph({
      children,
      ...(alignment ? { alignment } : {}),
      ...(fill ? { shading: shade(fill) } : {}),
      ...(ctx.indent > 0 ? { indent: { left: ctx.indent } } : {}),
      ...options,
    });
  }

  private baseFormat(block: Rec): RunFormat {
    const props = isRecord(block["props"]) ? block["props"] : {};
    const color = colourOf(props["textColor"]);
    return color ? { color } : {};
  }

  async blocks(list: readonly unknown[], ctx: Ctx): Promise<FileChild[]> {
    const out: FileChild[] = [];
    let run: { ref: string; instance: number } | null = null;
    for (const raw of list) {
      await this.tick();
      if (!isRecord(raw)) continue;
      const type = str(raw["type"]) ?? "";
      const props = isRecord(raw["props"]) ? raw["props"] : {};
      if (type !== "numberedListItem") run = null;
      if (type === "numberedListItem") {
        const start = Math.trunc(num(props["start"]) ?? 1);
        if (!run || props["start"] !== undefined) {
          this.orderedStarts.add(start);
          run = { ref: `ordered-${start}`, instance: ++this.instances };
        }
      }
      out.push(...(await this.block(raw, type, props, ctx, run)));
    }
    return out;
  }

  private async children(raw: Rec, ctx: Ctx, item: boolean): Promise<FileChild[]> {
    const kids = raw["children"];
    if (!Array.isArray(kids) || kids.length === 0) return [];
    if (!item) return this.blocks(kids, { indent: ctx.indent + NEST_INDENT, list: -1 });
    // A block that is not a list item sits at the text start of its parent item. A list item sits one level deeper.
    return this.blocksUnderItem(kids, ctx);
  }

  private async blocksUnderItem(kids: unknown[], ctx: Ctx): Promise<FileChild[]> {
    const level = ctx.list;
    const out: FileChild[] = [];
    let batch: unknown[] = [];
    const flush = async (isList: boolean) => {
      if (batch.length === 0) return;
      out.push(...(await this.blocks(batch, isList ? { indent: ctx.indent, list: level + 1 } : { indent: ctx.indent + listLeft(level), list: -1 })));
      batch = [];
    };
    let mode: boolean | undefined;
    for (const kid of kids) {
      const type = isRecord(kid) ? str(kid["type"]) : undefined;
      const isList = type === "bulletListItem" || type === "numberedListItem" || type === "checkListItem" || type === "toggleListItem";
      if (mode !== undefined && mode !== isList) await flush(mode);
      mode = isList;
      batch.push(kid);
    }
    if (mode !== undefined) await flush(mode);
    return out;
  }

  private async block(raw: Rec, type: string, props: Rec, ctx: Ctx, run: { ref: string; instance: number } | null): Promise<FileChild[]> {
    const base = this.baseFormat(raw);
    if (LIST_TYPES.has(type)) return this.listItem(raw, type, props, ctx, run, base);
    const head = await this.blockHead(raw, type, props, ctx, base);
    return [...head, ...(await this.children(raw, ctx, false))];
  }

  private async blockHead(raw: Rec, type: string, props: Rec, ctx: Ctx, base: RunFormat): Promise<FileChild[]> {
    switch (type) {
      case "paragraph":
        return [this.paragraph(await this.inline(raw["content"], base), raw, ctx)];
      case "heading": {
        const level = Math.min(6, Math.max(1, Math.trunc(num(props["level"]) ?? 1)));
        return [this.paragraph(await this.inline(raw["content"], base), raw, ctx, { heading: HEADINGS[level - 1]! })];
      }
      case "quote":
        return [this.paragraph(await this.inline(raw["content"], base), raw, ctx, { style: "Quote" })];
      case "codeBlock":
        return this.codeLines(sourceOf(raw), ctx);
      case "divider":
        return [dividerParagraph(ctx)];
      case "pageBreak":
        return [new Paragraph({ children: [new PageBreak()] })];
      case "table":
        return this.table(raw, props, ctx);
      case "image":
        return this.image(props, ctx);
      case "video":
      case "audio":
      case "file":
        return this.media(type, props, ctx);
      case "callout":
        return [await this.callout(raw, props, ctx, base)];
      case "mathBlock":
        return this.mathBlock(sourceOf(raw), ctx);
      case "diagram":
        return this.diagram(sourceOf(raw), ctx);
      default: {
        this.loss("block-unknown");
        const text = textOfContent(raw["content"]);
        return [this.paragraph(text ? this.runs(text, base) : [], raw, ctx)];
      }
    }
  }

  private async listItem(raw: Rec, type: string, props: Rec, ctx: Ctx, run: { ref: string; instance: number } | null, base: RunFormat): Promise<FileChild[]> {
    const level = ctx.list < 0 ? 0 : ctx.list;
    const ilvl = Math.min(level, LEVELS - 1);
    const content = await this.inline(raw["content"], base);
    const indent = ctx.indent > 0 ? { indent: { left: listLeft(level) + ctx.indent, hanging: 360 } } : {};
    let paragraph: Paragraph;
    if (type === "checkListItem") {
      const mark = props["checked"] === true ? "☑" : "☐";
      paragraph = this.paragraph([new TextRun({ children: [mark, new Tab()], ...(base.color ? { color: base.color } : {}) }), ...content], raw, ctx, {
        style: "ListParagraph",
        indent: { left: listLeft(level) + ctx.indent, hanging: 360 },
      });
    } else {
      const numbering = type === "numberedListItem" && run ? { reference: run.ref, level: ilvl, instance: run.instance } : { reference: "bullet", level: ilvl };
      paragraph = this.paragraph(content, raw, { indent: 0, list: ctx.list }, { style: "ListParagraph", numbering, ...indent });
    }
    return [paragraph, ...(await this.children(raw, { indent: ctx.indent, list: level }, true))];
  }

  private codeLines(text: string, ctx: Ctx): Paragraph[] {
    return this.clean(text)
      .split(/\r\n|\r|\n/)
      .map((line) => new Paragraph({ style: "Code", children: this.runs(line, {}), ...(ctx.indent > 0 ? { indent: { left: ctx.indent } } : {}) }));
  }

  private async callout(raw: Rec, props: Rec, ctx: Ctx, base: RunFormat): Promise<Paragraph> {
    const emoji = str(props["emoji"]) ?? "💡";
    const name = str(props["backgroundColor"]) ?? "default";
    const edge = colourOf(name) ?? "A6A6A6";
    const content = await this.inline(raw["content"], base);
    return this.paragraph([...this.runs(`${emoji} `, {}), ...content], raw, ctx, {
      style: "Callout",
      shading: shade(fillOf(name) ?? "F5F5F5"),
      border: { left: { style: BorderStyle.SINGLE, size: 24, color: edge, space: 6 } },
    });
  }

  private async mathBlock(source: string, ctx: Ctx): Promise<Paragraph[]> {
    if (!source.trim()) return [];
    const found = await this.formula(source, true);
    const indent = ctx.indent > 0 ? { indent: { left: ctx.indent } } : {};
    if (found) {
      const display = new BuilderElement({ name: "m:oMathPara", children: [new OMath({ children: found.nodes })] });
      return [new Paragraph({ alignment: AlignmentType.CENTER, children: [display as unknown as ParagraphChild], ...indent })];
    }
    this.loss("formula-source");
    return [new Paragraph({ alignment: AlignmentType.CENTER, children: this.runs(source, { code: true }), ...indent })];
  }

  private async diagram(source: string, ctx: Ctx): Promise<Paragraph[]> {
    const drawn = source.trim() ? await this.resources.diagram(source).catch(() => null) : null;
    if (drawn && drawn.png.byteLength > 0) {
      const size = fit(drawn.width, drawn.height, undefined, ctx.indent);
      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [new ImageRun({ type: "png", data: drawn.png, transformation: size, altText: { name: "Diagram", description: source.slice(0, 500), title: "Diagram" } })],
          ...(ctx.indent > 0 ? { indent: { left: ctx.indent } } : {}),
        }),
      ];
    }
    this.loss("diagram-source");
    return this.codeLines(`mermaid\n${source}`, ctx);
  }

  private async image(props: Rec, ctx: Ctx): Promise<Paragraph[]> {
    const name = str(props["name"]) ?? "";
    const caption = str(props["caption"]) ?? "";
    const label = caption || name;
    const url = str(props["url"]) ?? "";
    const keep = keepOf(props, ctx);
    const image = url ? await this.resources.image(url).catch(() => null) : null;
    const type = image ? IMAGE_RUN_TYPES.get(image.type) : undefined;
    if (!image || image.bytes.byteLength === 0) {
      this.loss("image-missing");
      return [new Paragraph({ children: this.runs(label || "[image]", { italics: true }), ...keep })];
    }
    if (!type) {
      this.loss(image.type === "image/webp" ? "image-webp" : "image-type");
      return [new Paragraph({ children: this.runs(label || "[image]", { italics: true }), ...keep })];
    }
    const size = fit(image.width, image.height, num(props["previewWidth"]), ctx.indent);
    const picture = new Paragraph({
      children: [new ImageRun({ type, data: image.bytes, transformation: size, altText: { name: name || "Image", description: label || "Image", title: label || "Image" } })],
      ...(caption ? { keepNext: true } : {}),
      ...keep,
    });
    return this.withCaption(picture, caption, keep);
  }

  private withCaption(main: Paragraph, caption: string, keep: Partial<IParagraphOptions>): Paragraph[] {
    if (!caption) return [main];
    return [main, new Paragraph({ style: "Caption", children: this.runs(caption, {}), ...keep })];
  }

  /** A video, an audio, or a file block: the file cannot go into the document, so the kind, the name, and the caption stay. */
  private media(type: string, props: Rec, ctx: Ctx): Paragraph[] {
    this.loss("media");
    const name = (str(props["name"]) ?? "").trim();
    const caption = str(props["caption"]) ?? "";
    const label = MEDIA_LABELS[type] ?? "File";
    const keep = keepOf(props, ctx);
    const line = new Paragraph({
      children: [...this.runs(name ? `${label}: ` : `[${label}]`, {}), ...(name ? this.runs(name, { italics: true }) : [])],
      ...(caption ? { keepNext: true } : {}),
      ...keep,
    });
    return this.withCaption(line, caption, keep);
  }

  private async tableCell(cell: Rec, r: number, col: number, layout: TableLayout): Promise<{ cell: TableCell; colspan: number; rowspan: number }> {
    const colspan = Math.min(span(cell, "colspan"), Math.max(1, layout.columns - col));
    const rowspan = span(cell, "rowspan");
    const cellProps = isRecord(cell["props"]) ? cell["props"] : {};
    const header = r < layout.headerRows || col < layout.headerCols;
    const fill = fillOf(cellProps["backgroundColor"]) ?? (header ? CODE_FILL : undefined);
    const color = colourOf(cellProps["textColor"]) ?? layout.colour;
    const alignment = ALIGNMENT[str(cellProps["textAlignment"]) ?? ""];
    const children = await this.inline(cell["content"], { ...(header ? { bold: true } : {}), ...(color ? { color } : {}) });
    const width = layout.widths.slice(col, col + colspan).reduce((sum, w) => sum + w, 0);
    const built = new TableCell({
      children: [new Paragraph({ children, spacing: { after: 0 }, ...(alignment ? { alignment } : {}) })],
      width: { size: Math.max(1, width), type: WidthType.DXA },
      verticalAlign: VerticalAlign.TOP,
      ...(colspan > 1 ? { columnSpan: colspan } : {}),
      ...(rowspan > 1 ? { rowSpan: rowspan } : {}),
      ...(fill ? { shading: shade(fill) } : {}),
    });
    return { cell: built, colspan, rowspan };
  }

  private async table(raw: Rec, props: Rec, ctx: Ctx): Promise<FileChild[]> {
    const content = isRecord(raw["content"]) ? raw["content"] : {};
    const sourceRows = (Array.isArray(content["rows"]) ? content["rows"] : []).filter(isRecord);
    const rowCells = sourceRows.map((row) => (Array.isArray(row["cells"]) ? row["cells"] : []).map((cell: unknown) => (isRecord(cell) ? cell : { content: [] })));
    const first = rowCells[0] ?? [];
    const columns = Math.max(1, first.reduce((total, cell) => total + span(cell, "colspan"), 0));
    const widths = columnWidths(content["columnWidths"], columns, TEXT_WIDTH - ctx.indent);
    const layout: TableLayout = {
      columns,
      widths,
      headerRows: Math.trunc(num(content["headerRows"]) ?? 0),
      headerCols: Math.trunc(num(content["headerCols"]) ?? 0),
      colour: colourOf(props["textColor"]),
    };
    const total = widths.reduce((sum, width) => sum + width, 0);

    const used: number[] = [];
    const rows: TableRow[] = [];
    for (let r = 0; r < rowCells.length; r++) {
      const cells: TableCell[] = [];
      let col = 0;
      for (const cell of rowCells[r]!) {
        await this.tick();
        while ((used[col] ?? 0) > 0 && col < columns) col++;
        const built = await this.tableCell(cell, r, col, layout);
        cells.push(built.cell);
        for (let c = col; c < col + built.colspan; c++) used[c] = built.rowspan;
        col += built.colspan;
      }
      for (let c = 0; c < columns; c++) if ((used[c] ?? 0) > 0) used[c] = used[c]! - 1;
      rows.push(new TableRow({ children: cells, cantSplit: true, ...(r < layout.headerRows ? { tableHeader: true } : {}) }));
    }
    if (rows.length === 0) return [];
    const line = { style: BorderStyle.SINGLE, size: 4, color: "808080" };
    const table = new Table({
      rows,
      columnWidths: widths,
      width: { size: total, type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      margins: { top: 60, bottom: 60, left: 100, right: 100 },
      borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
      ...(ctx.indent > 0 ? { indent: { size: ctx.indent, type: WidthType.DXA } } : {}),
    });
    // A paragraph after the table stops Word from joining it with the next table.
    return [table, new Paragraph({ spacing: { after: 0 }, run: { size: 8 } })];
  }

  numbering() {
    const config = [{ reference: "bullet", levels: levelsOf("bullet", 1) }];
    for (const start of this.orderedStarts) config.push({ reference: `ordered-${start}`, levels: levelsOf("ordered", start) });
    return config;
  }
}

const LIST_TYPES = new Set(["bulletListItem", "toggleListItem", "numberedListItem", "checkListItem"]);

const IMAGE_RUN_TYPES = new Map<string, "png" | "jpg" | "gif">([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
]);

interface TableLayout {
  columns: number;
  widths: number[];
  headerRows: number;
  headerCols: number;
  colour: string | undefined;
}

const sourceOf = (raw: Rec): string => str(raw["content"]) ?? textOfContent(raw["content"]);

function keepOf(props: Rec, ctx: Ctx) {
  const alignment = ALIGNMENT[str(props["textAlignment"]) ?? ""];
  const fill = fillOf(props["backgroundColor"]);
  return { ...(alignment ? { alignment } : {}), ...(fill ? { shading: shade(fill) } : {}), ...(ctx.indent > 0 ? { indent: { left: ctx.indent } } : {}) };
}

function dividerParagraph(ctx: Ctx): Paragraph {
  return new Paragraph({
    spacing: { before: 120, after: 120 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "A6A6A6", space: 1 } },
    ...(ctx.indent > 0 ? { indent: { left: ctx.indent } } : {}),
  });
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function styled(styles: unknown, base: RunFormat): RunFormat {
  if (!isRecord(styles)) return base;
  const color = colourOf(styles["textColor"]);
  const fill = fillOf(styles["backgroundColor"]);
  return {
    ...base,
    ...(styles["bold"] === true ? { bold: true } : {}),
    ...(styles["italic"] === true ? { italics: true } : {}),
    ...(styles["underline"] === true ? { underline: true } : {}),
    ...(styles["strike"] === true ? { strike: true } : {}),
    ...(styles["code"] === true ? { code: true } : {}),
    ...(color ? { color } : {}),
    ...(fill ? { fill } : {}),
  };
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((item) => (isRecord(item) ? (str(item["text"]) ?? textOfContent(item["content"])) : "")).join("");
}

const span = (cell: Rec, key: "colspan" | "rowspan"): number => {
  const props = isRecord(cell["props"]) ? cell["props"] : {};
  return Math.min(100, Math.max(1, Math.trunc(num(props[key]) ?? 1)));
};

/** The width of each column in twips, scaled down when the table is wider than the space. */
function columnWidths(source: unknown, columns: number, space: number): number[] {
  const given = Array.isArray(source) && source.length === columns ? (source as unknown[]).map((w) => (typeof w === "number" && w > 0 ? w * 15 : null)) : [];
  const known = given.filter((w): w is number => w !== null);
  let widths: number[];
  if (known.length === 0) widths = Array.from({ length: columns }, () => space / columns);
  else {
    const fallback = known.reduce((a, b) => a + b, 0) / known.length;
    widths = given.map((w) => w ?? fallback);
  }
  const sum = widths.reduce((a, b) => a + b, 0);
  const scale = sum > space ? space / sum : 1;
  return widths.map((w) => Math.max(1, Math.floor(w * scale)));
}

/** The size of a picture in pixels: the wanted width or the natural one, at most the text width and the page height. */
function fit(width: number, height: number, wanted: number | undefined, indent: number): { width: number; height: number } {
  const ratio = width > 0 && height > 0 ? height / width : 0.75;
  let w = wanted && wanted > 0 ? wanted : width > 0 ? width : 400;
  w = Math.min(w, Math.floor((TEXT_WIDTH - indent) / 15));
  let h = w * ratio;
  if (h > MAX_IMAGE_HEIGHT_PX) {
    h = MAX_IMAGE_HEIGHT_PX;
    w = h / ratio;
  }
  return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
}

const heading = (size: number, before: number, extra: { italics?: boolean } = {}) => ({
  run: { size, bold: true, font: BODY_FONT, ...extra },
  paragraph: { spacing: { before, after: 120 }, keepNext: true, outlineLevel: 0 },
});

/** Builds the Word document of a list of blocks of the rich format. It never throws for a block that it does not know. */
export async function exportDocx(blocks: ExportBlocks, resources: ExportResources, options: DocxOptions): Promise<Uint8Array> {
  const builder = new Builder(resources, options);
  const children = await builder.blocks(blocks, { indent: 0, list: -1 });
  if (children.length === 0) children.push(new Paragraph({}));
  await builder.tick();
  const document = new Document({
    title: options.title,
    creator: "",
    lastModifiedBy: "",
    description: "",
    numbering: { config: builder.numbering() },
    styles: {
      default: {
        document: {
          run: { font: BODY_FONT, size: 22, language: { value: LANGUAGE[options.language] } },
          paragraph: { spacing: { after: 120, line: 276 } },
        },
        heading1: { ...heading(40, 360), paragraph: { spacing: { before: 360, after: 120 }, keepNext: true, outlineLevel: 0 } },
        heading2: { ...heading(32, 300), paragraph: { spacing: { before: 300, after: 120 }, keepNext: true, outlineLevel: 1 } },
        heading3: { ...heading(28, 240), paragraph: { spacing: { before: 240, after: 120 }, keepNext: true, outlineLevel: 2 } },
        heading4: { ...heading(24, 200), paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, outlineLevel: 3 } },
        heading5: { ...heading(22, 200), paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, outlineLevel: 4 } },
        heading6: { ...heading(22, 200, { italics: true }), paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, outlineLevel: 5 } },
        listParagraph: { paragraph: { spacing: { after: 60 }, contextualSpacing: false } },
      },
      paragraphStyles: [
        {
          id: "Code",
          name: "Code",
          basedOn: "Normal",
          quickFormat: true,
          run: { font: CODE_FONT, size: 19 },
          paragraph: { spacing: { before: 0, after: 0, line: 240 }, shading: { type: ShadingType.CLEAR, fill: CODE_FILL, color: "auto" } },
        },
        {
          id: "Quote",
          name: "Quote",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          run: { italics: true, color: "595959" },
          paragraph: { indent: { left: 567 }, border: { left: { style: BorderStyle.SINGLE, size: 18, color: "BFBFBF", space: 8 } } },
        },
        {
          id: "Callout",
          name: "Callout",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          paragraph: { spacing: { before: 60, after: 120 }, indent: { left: 170 } },
        },
        {
          id: "Caption",
          name: "caption",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          run: { italics: true, size: 18, color: "595959" },
          paragraph: { spacing: { before: 60, after: 160 } },
        },
      ],
      characterStyles: [
        { id: "InlineCode", name: "Inline Code", run: { font: CODE_FONT, size: 20, shading: { type: ShadingType.CLEAR, fill: CODE_FILL, color: "auto" } } },
        { id: "Hyperlink", name: "Hyperlink", run: { color: "0563C1", underline: { type: UnderlineType.SINGLE } } },
      ],
    },
    sections: [
      {
        properties: { page: { size: { width: PAGE.width, height: PAGE.height }, margin: { top: PAGE.margin, right: PAGE.margin, bottom: PAGE.margin, left: PAGE.margin } } },
        children,
      },
    ],
  });
  return Packer.pack(document, "uint8array");
}
