import { strToU8, zipSync, type Zippable } from "fflate";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const NS = `xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:v="urn:schemas-microsoft-com:vml"`;
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export const escapeXml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const style = (id: string, name: string, type = "paragraph") => `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;

export const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}">${[
  style("Normal", "Normal"),
  ...[1, 2, 3, 4, 5, 6].map((level) => style(`Heading${level}`, `heading ${level}`)),
  style("Title", "Title"),
  style("Subtitle", "Subtitle"),
  style("Quote", "Quote"),
  style("Code", "Code"),
  style("Titre1", "Titre 1"),
  style("SourceText", "Source Text", "character"),
  style("ListParagraph", "List Paragraph"),
].join("")}</w:styles>`;

const level = (index: number, format: string, text: string, start = 1) =>
  `<w:lvl w:ilvl="${index}"><w:start w:val="${start}"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`;

/** numId 1 is a bullet list, numId 2 a numbered list, numId 3 a numbered list that starts at 5. */
export const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="${W}">
<w:abstractNum w:abstractNumId="0">${[0, 1, 2].map((i) => level(i, "bullet", "•")).join("")}</w:abstractNum>
<w:abstractNum w:abstractNumId="1">${[0, 1, 2].map((i) => level(i, "decimal", `%${i + 1}.`)).join("")}</w:abstractNum>
<w:abstractNum w:abstractNumId="2">${[0, 1, 2].map((i) => level(i, "decimal", `%${i + 1}.`, i === 0 ? 5 : 1)).join("")}</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>`;

export const run = (text: string, props = ""): string => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
export const p = (inner: string, pPr = ""): string => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
export const para = (text: string, styleId?: string): string => p(run(text), styleId ? `<w:pStyle w:val="${styleId}"/>` : "");
export const item = (text: string, numId: number, ilvl = 0): string => p(run(text), `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`);
export const cell = (inner: string, props = ""): string => `<w:tc>${props ? `<w:tcPr>${props}</w:tcPr>` : ""}${inner || "<w:p/>"}</w:tc>`;
export const row = (cells: string[], header = false): string => `<w:tr>${header ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells.join("")}</w:tr>`;
export const table = (rows: string[]): string => `<w:tbl><w:tblPr/><w:tblGrid/>${rows.join("")}</w:tbl>`;
export const hyperlink = (rId: string, text: string): string => `<w:hyperlink r:id="${rId}">${run(text)}</w:hyperlink>`;
export const image = (rId: string, alt = ""): string =>
  `<w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="Picture" descr="${escapeXml(alt)}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="x"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

export interface DocxSpec {
  body: string;
  /** Extra relationships: id, type name after `relationships/`, target, and `External` for a link. */
  rels?: { id: string; type: string; target: string; external?: boolean }[];
  /** Files in the ZIP besides the standard ones, by path. */
  files?: Record<string, Uint8Array | string>;
  styles?: string;
  numbering?: string;
  /** Raw override of `word/document.xml`. */
  documentXml?: string;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="svg" ContentType="image/svg+xml"/><Default Extension="emf" ContentType="image/x-emf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`;

/** A minimal valid DOCX: the ZIP with the parts that Word needs, made from XML strings. */
export function makeDocx(spec: DocxSpec): Uint8Array {
  const rels = [
    { id: "rIdStyles", type: "styles", target: "styles.xml" },
    { id: "rIdNumbering", type: "numbering", target: "numbering.xml" },
    ...(spec.rels ?? []),
  ];
  const relationships = rels
    .map((rel) => `<Relationship Id="${rel.id}" Type="${REL}/${rel.type}" Target="${escapeXml(rel.target)}"${rel.external ? ' TargetMode="External"' : ""}/>`)
    .join("");
  const files: Zippable = {
    "[Content_Types].xml": strToU8(CONTENT_TYPES),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": strToU8(spec.documentXml ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${spec.body}<w:sectPr/></w:body></w:document>`),
    "word/_rels/document.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`),
    "word/styles.xml": strToU8(spec.styles ?? STYLES),
    "word/numbering.xml": strToU8(spec.numbering ?? NUMBERING),
  };
  for (const [path, content] of Object.entries(spec.files ?? {})) files[path] = typeof content === "string" ? strToU8(content) : content;
  return zipSync(files, { level: 6 });
}

export const FOOTNOTES = (notes: Record<number, string>): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes ${NS}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${Object.entries(notes)
    .map(([id, text]) => `<w:footnote w:id="${id}"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:footnoteRef/></w:r>${run(` ${text}`)}</w:p></w:footnote>`)
    .join("")}</w:footnotes>`;

export const footnoteRef = (id: number): string => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
export const pageBreak = (): string => p('<w:r><w:br w:type="page"/></w:r>');

export { NS };
