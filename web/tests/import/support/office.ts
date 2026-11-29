import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "./check";

export const SOFFICE = "/usr/bin/soffice";
export const officeEnabled = process.env["BN_OFFICE"] === "1" && existsSync(SOFFICE);

const NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:math="http://www.w3.org/1998/Math/MathML"';

/** A flat ODT with the features that the import has rules for. LibreOffice turns it into a real DOCX. */
export function featureDocument(): string {
  const png = Buffer.from(PNG).toString("base64");
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document ${NS} office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
<office:styles>
<style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:default-outline-level="1"><style:text-properties fo:font-size="18pt" fo:font-weight="bold"/></style:style>
<style:style style:name="Heading_20_2" style:display-name="Heading 2" style:family="paragraph" style:default-outline-level="2"><style:text-properties fo:font-size="14pt" fo:font-weight="bold"/></style:style>
</office:styles>
<office:automatic-styles>
<style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="I" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
<style:style style:name="Break" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>
<text:list-style style:name="Bullets"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/><text:list-level-style-bullet text:level="2" text:bullet-char="◦"/></text:list-style>
<text:list-style style:name="Numbers"><text:list-level-style-number text:level="1" style:num-format="1" text:start-value="1"/></text:list-style>
</office:automatic-styles>
<office:body><office:text>
<text:h text:style-name="Heading_20_1" text:outline-level="1">Feature report</text:h>
<text:p>Plain, <text:span text:style-name="B">bold</text:span>, <text:span text:style-name="I">italic</text:span>, and <text:a xlink:type="simple" xlink:href="https://example.test/page">a link</text:a>.<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>The footnote text.</text:p></text:note-body></text:note></text:p>
<text:h text:style-name="Heading_20_2" text:outline-level="2">Lists</text:h>
<text:list text:style-name="Bullets"><text:list-item><text:p>First</text:p><text:list><text:list-item><text:p>Nested one</text:p></text:list-item></text:list></text:list-item><text:list-item><text:p>Second</text:p></text:list-item></text:list>
<text:list text:style-name="Numbers"><text:list-item><text:p>One</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list>
<text:h text:style-name="Heading_20_2" text:outline-level="2">Table</text:h>
<table:table table:name="T"><table:table-column table:number-columns-repeated="3"/>
<table:table-row><table:table-cell table:number-columns-spanned="2" office:value-type="string"><text:p>Wide</text:p></table:table-cell><table:covered-table-cell/><table:table-cell office:value-type="string"><text:p>C1</text:p></table:table-cell></table:table-row>
<table:table-row><table:table-cell table:number-rows-spanned="2" office:value-type="string"><text:p>Tall</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>B2</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>C2</text:p></table:table-cell></table:table-row>
<table:table-row><table:covered-table-cell/><table:table-cell office:value-type="string"><text:p>B3</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>C3</text:p></table:table-cell></table:table-row>
</table:table>
<text:p text:style-name="Break">After the page break.</text:p>
<text:p><draw:frame draw:name="Pic" text:anchor-type="as-char" svg:width="2cm" svg:height="2cm"><draw:image><office:binary-data>${png}</office:binary-data></draw:image><svg:desc>A tiny picture</svg:desc></draw:frame></text:p>
<text:p>Formula: <draw:frame draw:name="Eq" text:anchor-type="as-char" svg:width="2cm" svg:height="1cm"><draw:object><math:math xmlns:math="http://www.w3.org/1998/Math/MathML"><math:semantics><math:mrow><math:msup><math:mi>x</math:mi><math:mn>2</math:mn></math:msup></math:mrow><math:annotation math:encoding="StarMath 5.0">x^2</math:annotation></math:semantics></math:math></draw:object></draw:frame>.</text:p>
</office:text></office:body></office:document>`;
}

/** Converts a source file with LibreOffice, one process, with its own profile folder and a time limit of 120 s. */
export function convertWithOffice(sourceName: string, source: string, target: string): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "bn-office-"));
  try {
    const path = join(dir, sourceName);
    writeFileSync(path, source);
    execFileSync(SOFFICE, ["--headless", "-env:UserInstallation=file:///tmp/bn-office-profile", "--convert-to", target, "--outdir", dir, path], { timeout: 120_000, stdio: "pipe" });
    const out = join(dir, `${sourceName.replace(/\.[^.]+$/, "")}.docx`);
    return Uint8Array.from(readFileSync(out));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const toDocx = (sourceName: string, source: string): Uint8Array => convertWithOffice(sourceName, source, 'docx:MS Word 2007 XML');
