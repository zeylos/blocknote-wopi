import { strFromU8 } from "fflate";
import { all, kids, parseXml, type Files } from "./docxSupport";

// The order of child elements that Word enforces (ECMA-376 part 1, transitional schema). LibreOffice reads any order.
const ORDER: Record<string, string[]> = {
  "w:pPr": ["pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl", "numPr", "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens", "kinsoku", "wordWrap", "overflowPunct", "topLinePunct", "autoSpaceDE", "autoSpaceDN", "bidi", "adjustRightInd", "snapToGrid", "spacing", "ind", "contextualSpacing", "mirrorIndents", "suppressOverlap", "jc", "textDirection", "textAlignment", "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr", "sectPr", "pPrChange"],
  "w:rPr": ["rStyle", "rFonts", "b", "bCs", "i", "iCs", "caps", "smallCaps", "strike", "dstrike", "outline", "shadow", "emboss", "imprint", "noProof", "snapToGrid", "vanish", "webHidden", "color", "spacing", "w", "kern", "position", "sz", "szCs", "highlight", "u", "effect", "bdr", "shd", "fitText", "vertAlign", "rtl", "cs", "em", "lang", "eastAsianLayout", "specVanish", "oMath"],
  "w:tcPr": ["cnfStyle", "tcW", "gridSpan", "hMerge", "vMerge", "tcBorders", "shd", "noWrap", "tcMar", "textDirection", "tcFitText", "vAlign", "hideMark"],
  "w:tblPr": ["tblStyle", "tblpPr", "tblOverlap", "bidiVisual", "tblStyleRowBandSize", "tblStyleColBandSize", "tblW", "jc", "tblCellSpacing", "tblInd", "tblBorders", "shd", "tblLayout", "tblCellMar", "tblLook", "tblCaption", "tblDescription"],
  "w:sectPr": ["headerReference", "footerReference", "footnotePr", "endnotePr", "type", "pgSz", "pgMar", "paperSrc", "pgBorders", "lnNumType", "pgNumType", "cols", "formProt", "vAlign", "noEndnote", "titlePg", "textDirection", "bidi", "rtlGutter", "docGrid", "printerSettings"],
  "w:pBdr": ["top", "left", "bottom", "right", "between", "bar"],
  "w:tblBorders": ["top", "left", "start", "bottom", "right", "end", "insideH", "insideV"],
  "w:tcBorders": ["top", "left", "start", "bottom", "right", "end", "insideH", "insideV", "tl2br", "tr2bl"],
  "w:tcMar": ["top", "left", "start", "bottom", "right", "end"],
  "w:tblCellMar": ["top", "left", "start", "bottom", "right", "end"],
  "w:tbl": ["bookmarkStart", "bookmarkEnd", "tblPr", "tblGrid", "tr"],
  "w:tr": ["tblPrEx", "trPr", "tc"],
  "w:tc": ["tcPr", "p", "tbl"],
};

// Attributes that must hold a number that is not negative.
const SIZES: Record<string, string[]> = {
  "w:pgSz": ["w:w", "w:h"],
  "w:pgMar": ["w:top", "w:right", "w:bottom", "w:left"],
  "w:tcW": ["w:w"],
  "w:gridCol": ["w:w"],
  "w:tblW": ["w:w"],
  "w:ind": ["w:left", "w:right", "w:hanging", "w:firstLine"],
  "w:spacing": ["w:before", "w:after", "w:line"],
  "w:sz": ["w:val"],
  "wp:extent": ["cx", "cy"],
  "a:ext": ["cx", "cy"],
};

const local = (tag: string): string => tag.slice(tag.indexOf(":") + 1);

/** Checks an exported document against the rules that Word enforces and LibreOffice does not. It gives the list of faults. */
export function validateDocx(files: Files): string[] {
  const faults: string[] = [];
  const fault = (message: string) => faults.length < 50 && faults.push(message);
  const parts = new Map<string, Document>();
  for (const [name, bytes] of Object.entries(files)) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const textOf = strFromU8(bytes);
    if (/\bNaN\b|\bundefined\b|\bInfinity\b/.test(textOf.replace(/<w:t[ >][^<]*<\/w:t>|<m:t[ >][^<]*<\/m:t>|<wp:docPr [^>]*>/g, ""))) fault(`${name} holds NaN, undefined, or Infinity`);
    try {
      parts.set(name, parseXml(textOf, name));
    } catch (error) {
      fault((error as Error).message);
    }
  }
  for (const required of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/numbering.xml", "word/_rels/document.xml.rels", "docProps/core.xml"]) {
    if (!files[required]) fault(`The part ${required} is missing`);
  }
  const document = parts.get("word/document.xml");
  const styles = parts.get("word/styles.xml");
  const numbering = parts.get("word/numbering.xml");
  const rels = parts.get("word/_rels/document.xml.rels");
  const types = parts.get("[Content_Types].xml");
  if (!document || !styles || !numbering || !rels || !types) return faults;

  // The content types list each part and each media extension.
  const defaults = new Set(all(types, "Default").map((el) => (el.getAttribute("Extension") ?? "").toLowerCase()));
  const overrides = new Set(all(types, "Override").map((el) => el.getAttribute("PartName")));
  for (const name of Object.keys(files)) {
    if (name === "[Content_Types].xml") continue;
    const ext = name.split(".").pop()!.toLowerCase();
    if (!defaults.has(ext) && !overrides.has(`/${name}`)) fault(`The content types do not list ${name}`);
  }
  for (const part of overrides) if (part && !files[part.slice(1)]) fault(`The content types list ${part}, which does not exist`);

  // Relations.
  const relIds = new Map<string, Element>();
  for (const rel of all(rels, "Relationship")) {
    const id = rel.getAttribute("Id")!;
    if (relIds.has(id)) fault(`The relation id ${id} is not unique`);
    relIds.set(id, rel);
    const target = rel.getAttribute("Target") ?? "";
    if (rel.getAttribute("TargetMode") !== "External" && !files[normalise("word", target)]) fault(`The relation ${id} points to ${target}, which does not exist`);
  }
  for (const el of all(document, "*")) {
    for (const name of ["r:id", "r:embed", "r:link"]) {
      const id = el.getAttribute(name);
      if (id !== null && !relIds.has(id)) fault(`${el.tagName} uses the relation ${id}, which is not defined`);
    }
  }

  // The body ends with the section properties.
  const body = document.getElementsByTagName("w:body")[0];
  if (!body) return [...faults, "The document has no body"];
  const bodyKids = kids(body);
  if (bodyKids.length === 0 || bodyKids[bodyKids.length - 1]!.tagName !== "w:sectPr") fault("w:sectPr is not the last child of w:body");
  if (bodyKids.filter((el) => el.tagName === "w:sectPr").length !== 1) fault("w:body must hold one w:sectPr");

  // The order of children.
  for (const [parent, order] of Object.entries(ORDER)) {
    for (const el of all(document, parent)) {
      let last = -1;
      for (const child of kids(el)) {
        if (!child.tagName.startsWith("w:")) continue;
        const at = order.indexOf(local(child.tagName));
        if (at < 0) {
          fault(`${child.tagName} is not allowed in ${parent}`);
          continue;
        }
        if (parent === "w:rPr" && child.parentElement?.parentElement?.tagName === "m:r") continue;
        if (at < last) fault(`${child.tagName} is out of order in ${parent}`);
        last = Math.max(last, at);
      }
    }
  }
  for (const el of all(styles, "w:pPr")) checkOrder(el, ORDER["w:pPr"]!, "styles pPr", fault);
  for (const el of all(styles, "w:rPr")) checkOrder(el, ORDER["w:rPr"]!, "styles rPr", fault);

  // Each table cell ends with a paragraph. Each table has a grid that the rows fill.
  for (const tc of all(document, "w:tc")) {
    const last = kids(tc).pop();
    if (!last || last.tagName !== "w:p") fault("A w:tc does not end with a w:p");
  }
  for (const tbl of all(document, "w:tbl")) checkTable(tbl, fault);

  // Numbering.
  const numIds = new Set(all(numbering, "w:num").map((el) => el.getAttribute("w:numId")));
  const abstractIds = new Set(all(numbering, "w:abstractNum").map((el) => el.getAttribute("w:abstractNumId")));
  for (const num of all(numbering, "w:num")) {
    const ref = kids(num, "w:abstractNumId")[0]?.getAttribute("w:val");
    if (!ref || !abstractIds.has(ref)) fault(`The numbering ${num.getAttribute("w:numId")} uses an abstract numbering that does not exist`);
  }
  for (const numPr of all(document, "w:numPr")) {
    const id = kids(numPr, "w:numId")[0]?.getAttribute("w:val");
    const level = Number(kids(numPr, "w:ilvl")[0]?.getAttribute("w:val"));
    if (!id || !numIds.has(id)) fault(`A paragraph uses the numbering ${id}, which is not defined`);
    if (!(level >= 0 && level <= 8)) fault(`A paragraph has the list level ${level}`);
  }

  // Styles.
  const styleIds = new Set(all(styles, "w:style").map((el) => el.getAttribute("w:styleId")));
  for (const tag of ["w:pStyle", "w:rStyle", "w:tblStyle"]) {
    for (const el of all(document, tag)) if (!styleIds.has(el.getAttribute("w:val"))) fault(`${tag} ${el.getAttribute("w:val")} is not defined in styles.xml`);
  }
  if (styleIds.size !== all(styles, "w:style").length) fault("A style id is not unique");

  // A space at the edge of a text needs xml:space.
  for (const t of [...all(document, "w:t"), ...all(document, "m:t")]) {
    const value = t.textContent ?? "";
    if (value !== value.trim() && t.getAttribute("xml:space") !== "preserve") fault(`A ${t.tagName} with edge spaces has no xml:space="preserve"`);
  }

  // Sizes.
  for (const [tag, names] of Object.entries(SIZES)) {
    for (const el of all(document, tag)) {
      for (const name of names) {
        const value = el.getAttribute(name);
        if (value !== null && !/^\d+(\.\d+)?$/.test(value)) fault(`${tag} has ${name}="${value}", which is not a size`);
      }
    }
  }

  // Drawings.
  const docPrIds = new Set<string>();
  for (const drawing of all(document, "w:drawing")) {
    const extent = drawing.getElementsByTagName("wp:extent")[0];
    if (!extent || !(Number(extent.getAttribute("cx")) > 0) || !(Number(extent.getAttribute("cy")) > 0)) fault("A w:drawing has no positive wp:extent");
    const blip = drawing.getElementsByTagName("a:blip")[0];
    const rel = blip && relIds.get(blip.getAttribute("r:embed") ?? "");
    const target = rel ? normalise("word", rel.getAttribute("Target") ?? "") : "";
    if (!rel || !target.startsWith("word/media/") || !files[target]) fault("A w:drawing does not point to a file in word/media");
    else if (!magicMatches(target, files[target]!)) fault(`${target} does not start with the bytes of its type`);
    const id = drawing.getElementsByTagName("wp:docPr")[0]?.getAttribute("id");
    if (id === null || id === undefined || docPrIds.has(id)) fault(`wp:docPr id ${id} is missing or not unique`);
    else docPrIds.add(id);
  }

  // Header rows stay at the top of the table.
  for (const tbl of all(document, "w:tbl")) {
    let ended = false;
    for (const tr of kids(tbl, "w:tr")) {
      const header = all(tr, "w:tblHeader").length > 0;
      if (header && ended) fault("w:tblHeader follows a row that is not a header row");
      if (!header) ended = true;
    }
  }
  return faults;
}

function checkOrder(el: Element, order: string[], where: string, fault: (message: string) => unknown): void {
  let last = -1;
  for (const child of kids(el)) {
    const at = order.indexOf(local(child.tagName));
    if (at < 0) continue;
    if (at < last) fault(`${child.tagName} is out of order in ${where}`);
    last = Math.max(last, at);
  }
}

function normalise(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/");
  for (const piece of target.split("/")) {
    if (piece === "..") parts.pop();
    else if (piece !== ".") parts.push(piece);
  }
  return parts.join("/");
}

function magicMatches(name: string, bytes: Uint8Array): boolean {
  const ext = name.split(".").pop()!.toLowerCase();
  if (ext === "png") return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (ext === "jpg" || ext === "jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8;
  if (ext === "gif") return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  return true;
}

function checkTable(tbl: Element, fault: (message: string) => unknown): void {
  const grid = kids(tbl, "w:tblGrid")[0];
  const columns = grid ? kids(grid, "w:gridCol").length : 0;
  if (columns === 0) {
    fault("A w:tbl has no w:gridCol");
    return;
  }
  // `open[c]` is true while a vertical merge runs through column `c`.
  let open: boolean[] = Array.from({ length: columns }, () => false);
  for (const tr of kids(tbl, "w:tr")) {
    const next: boolean[] = Array.from({ length: columns }, () => false);
    let col = 0;
    const cells = kids(tr, "w:tc");
    if (cells.length === 0) fault("A w:tr has no w:tc");
    for (const tc of cells) {
      const pr = kids(tc, "w:tcPr")[0];
      const span = Number(pr ? kids(pr, "w:gridSpan")[0]?.getAttribute("w:val") ?? 1 : 1);
      const merge = pr ? kids(pr, "w:vMerge")[0] : undefined;
      const mode = merge ? (merge.getAttribute("w:val") ?? "continue") : null;
      for (let c = col; c < col + span; c++) {
        if (mode === "continue" && !open[c]) fault("A vMerge continuation cell has no cell to continue above it");
        next[c] = mode === "restart" || mode === "continue";
      }
      col += span;
    }
    if (col !== columns) fault(`A w:tr fills ${col} grid columns, and the table has ${columns}`);
    open = next;
  }
}
