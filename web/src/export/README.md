## Word

`docx.ts` writes the blocks of the rich format as a Word file (DOCX). `omml.ts` turns the MathML of a formula into Word math (OMML). Both files are pure modules. They use no editor, no session, no network, and no DOM. The library is `docx` 9.15.3 (MIT).

The call is `exportDocx(blocks, resources, options)`. It gives a `Uint8Array`. `options` is `DocxOptions`: the `ExportOptions` of `types.ts` and an optional `onLoss(key)`.

### Contract

- The caller must convert a WebP image to PNG before the call. The `docx` library has no WebP type.
- A WebP image that reaches the function is written as its caption or its name, in italics. The export calls `onLoss("image-webp")`.
- Each resource function can give `null` or fail. The export then uses a fallback and calls `onLoss` one time for each element.
- Nothing is dropped with no trace. Each element that the export writes in another form is one `onLoss` call.

| Key | Meaning |
|---|---|
| `image-missing` | The image is `null`, empty, or its function failed. The caption or the name is written in italics ("[image]" when there is none). |
| `image-webp`, `image-type` | The image type is not PNG, JPEG, or GIF. The caption or the name is written in italics. |
| `diagram-source` | The diagram is `null`. The Mermaid source is written as a code block with the first line "mermaid". |
| `formula-source` | The formula has no MathML, or `omml.ts` cannot map it (an empty matrix, or any error of the mapper). The TeX source is written in monospace. |
| `link-text` | The address is not `http`, `https`, or `mailto`. The text is written with no link, then the address in brackets. |
| `text-control` | The text holds a character that XML forbids. The character is removed (also in the text of a formula). |
| `media` | A video, audio, or file block. A paragraph holds the kind ("Video", "Audio", "File") and the name in italics, and a `Caption` paragraph holds the caption. No address and no file. |
| `block-unknown` | The block type is not known. Its text is written as a paragraph. |

### Mapping

| Block or inline element | Word result |
|---|---|
| Page | A4, margins of 2.5 cm, font Arial 11 pt (the code font is Courier New). No font file is embedded. The language is `en-GB` or `fr-FR`. The title is in the core properties. The author fields are empty. |
| Heading 1 to 6 | The styles `Heading1` to `Heading6`, with an outline level (the Word navigation pane). |
| Paragraph | A paragraph. Block colour is a paragraph shade, and block text colour is the colour of its runs. Alignment is `w:jc`. |
| Quote | The style `Quote`: indent, grey left border, italic. |
| Bold, italic, underline, strike | Run properties. |
| Inline code | The character style `InlineCode`: monospace, light shade. |
| Text colour, background colour | `w:color` and `w:shd` of the run. The 10 names use the light colours of BlockNote. |
| Hard line break, tab | `w:br`, `w:tab`. |
| Link | `w:hyperlink` with an external relation, for `http`, `https`, and `mailto` only. |
| Bullet list item | Real numbering, 9 levels, marks `•`, `◦`, `▪`. A level deeper than 9 stays at level 9. |
| Numbered list item | Real numbering with one `w:num` for each list. A list restarts at 1 or at its `start` value. Formats: 1, a, i, repeated. |
| Check list item | The characters `☐` or `☑`, a tab, and the text, with a hanging indent. No numbering. |
| Toggle list item | A bullet. |
| Child of a list item | A list item is one level deeper. Another block is a paragraph that starts at the text of its parent. |
| Child of another block | Indent of 1 cm for each level. |
| Code block | One paragraph for each line, style `Code` (monospace, shade). The language is not shown. Tabs and spaces stay. |
| Divider | An empty paragraph with a bottom border. |
| Page break | A paragraph with `w:br w:type="page"`. |
| Callout | One paragraph, style `Callout`: the emoji, a shade (the block colour or light grey), and a left border (the text colour of the block). |
| Table | Borders, `w:tblGrid`, fixed layout. Widths come from `columnWidths` (1 px is 15 twips). A null width uses the mean of the others. A table that is wider than the text scales down. Cell colour is `w:shd`. Cell text colour and alignment are kept. |
| Table header | Rows below `headerRows` have `w:tblHeader` (repeated on each page). Header rows and header columns are bold with a light shade. |
| Table merges | `colspan` is `w:gridSpan`. `rowspan` is `w:vMerge` (`docx` writes the continuation cells). |
| Paragraph after a table | A small empty paragraph, so that Word does not join two tables. |
| Image | `w:drawing`. PNG, JPEG, and GIF as they are. The width is `previewWidth` or the natural width, at most the text width (16 cm). The height is at most 880 px. A caption is a paragraph with the style `Caption`. Alignment is kept. `showPreview` is ignored. |
| Video, audio, file | A paragraph with the kind label, a colon, and the name in italics. A caption is a `Caption` paragraph. Loss `media`. The Markdown export writes `*[Video: name]*` and the caption in its own paragraph, with the same loss key. |
| Diagram | The PNG from `resources.diagram` as a centred image. |
| Inline formula | `m:oMath` in the paragraph. |
| Math block | `m:oMathPara` in a centred paragraph. |
| Formula that cannot map | The TeX source in the `InlineCode` style. A math block gives a centred paragraph. |

### Formulas

`omml.ts` has its own small XML reader. It starts at the first `math` element, so the HTML part of a KaTeX result does not matter. It needs no `DOMParser`.

| MathML | OMML |
|---|---|
| `mi`, `mn`, `mo`, `mtext`, `mspace` | `m:r` (`mathvariant` gives the style or the alphabet; `mtext` is normal text) |
| `mfrac` | `m:f` (a zero `linethickness` gives `noBar`) |
| `msqrt`, `mroot` | `m:rad` |
| `msup`, `msub`, `msubsup` | `m:sSup`, `m:sSub`, `m:sSubSup` |
| `msub` with `lim`, `max`, `min`, `sup`, `inf`, `det`, `gcd` | `m:limLow` |
| `mo` of a sum, product, integral, or union, with or without scripts | `m:nary` (the body is the next elements, up to a relation or `+` or `-`) |
| `munder`, `mover`, `munderover` | `m:limLow`, `m:limUpp`, `m:bar`, `m:acc`, `m:groupChr` |
| `mrow` with fence `mo` | `m:d` (or `m:m` with brackets for a matrix) |
| `mtable` | `m:m`, or `m:eqArr` for `aligned` |
| `menclose` | `m:borderBox` |
| `mphantom` | `m:phant` |
| `mstyle`, `mpadded`, `semantics` | The children only. |

Any other element makes the whole formula fall back to its TeX source.

Known limits: the colour of a formula part is not kept. The size of a delimiter is chosen by Word. A `\tag` is refused by KaTeX in an inline formula, so it falls back.

### Tests

- `tests/export/docx-rules.test.ts`: the XML of each rule.
- `tests/export/docx-omml.test.ts`: 16 named formulas, and 61 more (60 map, 1 falls back because KaTeX refuses it).
- `tests/export/docx-property.test.ts`: 60 random documents, nests to depth 6.
- `tests/export/docx-smoke.test.ts`: each sample document of `tests/corpus/docs-features`.
- `tests/export/docxValidate.ts`: the checks that Word makes and LibreOffice does not (child order of `w:pPr`, `w:rPr`, `w:tcPr`, `w:tblPr`, `w:sectPr` last, a paragraph at the end of each cell, the table grid and the merges, defined numbering and styles, content types, relations, image sizes). Each test runs it.
- `tests/export/docx-office.test.ts`: needs LibreOffice and the package `libreoffice-math`. Run it with `BN_OFFICE=1`.
- `tests/export/docx-cost.test.ts`: the cost numbers. Run it with `BN_DOCX_COST=1`.

LibreOffice 26.8 result (PDF by `soffice`, text by `pdftotext`, round trip by `--convert-to docx`). "Structure kept" means that the headings, the list numbering, the merges, the images, and the formulas of the first file are in the round trip file.

| Document | Opens | Text complete | Structure kept |
|---|---|---|---|
| 6 rule documents (headings and styles, lists, code and quote and callout, table merges, images, formulas) | yes | yes | yes |
| 29 sample documents, `01` to `28` and `15b` | yes | yes | yes |
| `99-large` (17 000 blocks) | yes | yes | yes |

The text check drops emoji, astral characters, and right-to-left text from both sides, because `pdftotext` gives them in another form.
