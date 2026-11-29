import { formulaRenderer } from "./formula-service";

// The copy of a formula is synchronous, so it cannot wait for the worker. It uses a finished render, or it writes the source.

const escapeText = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The inner markup of the `math` element in KaTeX output, or null. */
export function innerMathML(markup: string): string | null {
  const start = markup.indexOf("<math");
  const end = markup.lastIndexOf("</math>");
  if (start < 0 || end < start) return null;
  const open = markup.indexOf(">", start);
  return open < 0 || open > end ? null : markup.slice(open + 1, end);
}

/**
 * The inner markup of the `math` element for a copy of this formula. A finished render gives the MathML of KaTeX. Else the
 * element shows the source as text and holds it in the `annotation` that the parse rules of the editor read back.
 */
export function copyMathML(source: string, inline: boolean): string {
  const known = formulaRenderer().peek(source, inline);
  const drawn = known && !known.error && !known.large && known.html !== "" ? innerMathML(known.html) : null;
  if (drawn !== null) return drawn;
  const text = escapeText(source);
  return `<semantics><mtext>${text}</mtext><annotation encoding="application/x-tex">${text}</annotation></semantics>`;
}
