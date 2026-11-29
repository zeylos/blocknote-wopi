import * as Y from "yjs";

// A test document with the shape that an editor makes: nested elements with formatted
// text in "blocks", and a plain Y.Text in "notes".

export function blocks(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment("blocks");
}

export function notes(doc: Y.Doc): Y.Text {
  return doc.getText("notes");
}

function paragraph(text: string, bold = false): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  p.insert(0, [t]);
  t.insert(0, text, bold ? { bold: true } : {});
  return p;
}

// Fills a fresh document from the text of a file: one paragraph per line, a list for the lines
// that start with "- ", a bold run for a line in stars. This stands for the codec of an editor.
export function seedFromFile(doc: Y.Doc, file: string): void {
  doc.transact(() => {
    const frag = blocks(doc);
    let list: Y.XmlElement | null = null;
    for (const line of file.split("\n")) {
      if (line === "") continue;
      if (line.startsWith("- ")) {
        if (!list) {
          list = new Y.XmlElement("list");
          frag.insert(frag.length, [list]);
        }
        const item = new Y.XmlElement("item");
        item.insert(0, [paragraph(line.slice(2))]);
        list.insert(list.length, [item]);
        continue;
      }
      list = null;
      const bold = line.startsWith("**") && line.endsWith("**");
      frag.insert(frag.length, [paragraph(bold ? line.slice(2, -2) : line, bold)]);
    }
    notes(doc).insert(0, "notes:");
  });
}

export const SEED_FILE = "# Title\nplain paragraph\n**bold paragraph**\n- one\n- two\nlast paragraph\n";

export function serialise(doc: Y.Doc): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ blocks: blocks(doc).toJSON(), notes: notes(doc).toString() }));
}

export function snapshotOf(doc: Y.Doc): string {
  return JSON.stringify({
    blocks: blocks(doc).toString(),
    delta: collectDeltas(blocks(doc)),
    notes: notes(doc).toDelta(),
  });
}

function collectDeltas(node: Y.XmlFragment | Y.XmlElement): unknown[] {
  const out: unknown[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) out.push(child.toDelta());
    else if (child instanceof Y.XmlElement) out.push([child.nodeName, collectDeltas(child)]);
  }
  return out;
}

export function docsEqual(a: Y.Doc, b: Y.Doc): boolean {
  return snapshotOf(a) === snapshotOf(b);
}

// A small deterministic random number generator.
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One random edit of the kind an editor makes. It is always valid for the current state of the document.
export function randomEdit(doc: Y.Doc, rand: () => number, tag: string): void {
  const frag = blocks(doc);
  const n = rand();
  doc.transact(() => {
    const paragraphs: Y.XmlText[] = [];
    const walk = (node: Y.XmlFragment | Y.XmlElement) => {
      for (const c of node.toArray()) {
        if (c instanceof Y.XmlText) paragraphs.push(c);
        else if (c instanceof Y.XmlElement) walk(c);
      }
    };
    walk(frag);
    const pick = () => paragraphs[Math.floor(rand() * paragraphs.length)];
    if (n < 0.2 || paragraphs.length === 0) {
      frag.insert(Math.floor(rand() * (frag.length + 1)), [paragraph(`${tag} block`, rand() < 0.5)]);
    } else if (n < 0.5) {
      const t = pick();
      if (t) t.insert(Math.floor(rand() * (t.length + 1)), `${tag}-${Math.floor(rand() * 1000)} `);
    } else if (n < 0.65) {
      const t = pick();
      if (t && t.length > 2) t.format(0, Math.max(1, Math.floor(rand() * t.length)), { italic: rand() < 0.5 ? true : null });
    } else if (n < 0.75) {
      const t = pick();
      if (t && t.length > 3) t.delete(Math.floor(rand() * (t.length - 1)), 1);
    } else if (n < 0.85) {
      const list = new Y.XmlElement("list");
      const item = new Y.XmlElement("item");
      item.insert(0, [paragraph(`${tag} item`)]);
      list.insert(0, [item]);
      frag.insert(Math.floor(rand() * (frag.length + 1)), [list]);
    } else {
      const t = notes(doc);
      t.insert(Math.floor(rand() * (t.length + 1)), `${tag}.`);
    }
  });
}
