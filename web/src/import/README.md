# Import of Markdown and Word files

These modules are pure. They read text or bytes and give blocks in the shape of `document.json`. They do not touch the editor, the session, or the network.

- `importMarkdown(text)` in `markdown.ts`.
- `importDocx(bytes, options?)` in `docx.ts`.

Each function gives an `ImportResult` (see `../export/types.ts`). Each function throws `ImportRefused` (`errors.ts`) for a file that it refuses. The error has `reason` and `limit`. A refusal never cuts content and never falls back to plain text.

The blocks come out of the reader of the docs profile in strict mode (`canonicalBlocks`). So the docs parser accepts them, and the limits of the profile hold (`measure`, `checkBytes`).

## Refusal reasons

| Reason | Meaning |
|---|---|
| `too-large` | A size is above its bound. |
| `too-complex` | A count is above a bound. |
| `too-deep` | A nesting is deeper than 100 levels. |
| `too-slow` | The conversion needs more than 20 seconds. |
| `not-a-docx` | The bytes are not a Word file. |
| `unsafe` | The ZIP holds a bad entry name, or its sizes do not match its data. |
| `failed` | The converter cannot read the file. |

## Markdown

The text goes through the Markdown codec of the project (`parseInWorker("md")`: in a worker when the page has `Worker`, else on the calling thread). The codec refuses more than 1 MiB. Before the parse, each `data:` address of more than 2 000 characters goes out of the text, so that a file with images can pass. The images get their own bounds. A text of more than 140 MiB is refused. After the mapping, each name that replaced an address comes back to its original address in all text (code, inline code, and formulas too).

| Markdown | Result |
|---|---|
| Paragraph, heading `#` to `######` | `paragraph`, `heading` with `level`. |
| Thematic break | `divider`. |
| List item (bullet, numbered, check) | The same type. A number other than 1 at the start gives `start`. A task item gives `checked`. Nested items become children. |
| Quote | `quote`. |
| Quote that starts with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, or `[!CAUTION]` | `callout`. The emoji is ℹ️, 💡, ❗, ⚠️, or ❌. An emoji that starts the text of a `NOTE` is the emoji of the callout. |
| Quote with another `[!TAG]` | `quote`. The tag stays as text. |
| Fenced code block | `codeBlock` with the language. |
| Fenced code block of the language `mermaid` | `diagram`. |
| Front matter | `codeBlock` of the language `yaml` or `toml`. |
| `$$` block | `mathBlock`. |
| `$…$` and `$$…$$` in a paragraph | Inline `math`. |
| `<!-- pagebreak -->` | `pageBreak`. |
| GFM table | `table`. The first row is the header row. The alignment `center` and `right` stays. |
| HTML `table` of the form that our export writes (`table`, `thead`, `tbody`, `tr`, `th`, `td`, with `colspan` and `rowspan`, and inline elements only) | `table` with spans. A `$…$` in a cell is a formula. |
| Other HTML block | A paragraph for each line of its text. Loss `html`. A script or a style gives no text. |
| `**`, `*`, `~~`, `` ` `` | `bold`, `italic`, `strike`, `code`. |
| `<u>`, `<b>`, `<strong>`, `<i>`, `<em>`, `<s>`, `<del>`, `<code>`, `<br>` inline | The style, or a line end. |
| `<video>` or `<audio>` tag | The tag goes, and no media block is made. Loss `media`. In an HTML block the loss `html` stays too. |
| Other inline HTML tag | The tag goes, its text stays. Loss `html`. |
| Link or reference link with an `http`, `https`, or `mailto` address | `link`. |
| Link with another address | The text only. Loss `link-dropped`. |
| Image with a `data:` address (also through a reference definition) of a PNG, JPEG, GIF, or WebP | `image` with the address `import:<key>` and the bytes in `images`. The alt text is the caption. |
| Image with a `data:` address of another type, or with bad base64 | Its alt text. Loss `image-type`. |
| Image above 10 MiB | Its alt text. Loss `image-size`. |
| Image with a remote or relative address | A link to the address (only if it is `http` or `https`). Loss `image-remote`. The page loads nothing. |
| Image in a table cell | Its alt text. Loss `image-in-cell`. |
| Footnote reference | The text `[label]`. |
| Footnote definition | A paragraph that starts with `[label]`. Loss `footnote`. |
| Definition list | Its text, as paragraphs. |

## Word

Order of work:

1. `checkDocx` (`docx-bounds.ts`, main thread). The ZIP directory is read with `fflate` and nothing is unpacked.
2. `convertInWorker` (`docx-run.ts`) starts `docx.worker.ts`, with a time limit of 20 seconds. The worker runs `verifyEntries` (each counted entry is inflated in small steps and must not give more than its declared size; two entries with one name are refused). Then it scans the XML. Then it builds a new ZIP of the verified entries only (`cleanArchive`) and gives that ZIP to `mammoth`. So `mammoth` cannot read an entry that the checks did not see (an uncounted record, a second entry of one name, or a ZIP64 record).
3. The main thread parses the HTML text with `DOMParser` into a detached document and maps it (`html-map.ts`). The mapper stops at the first block above the block limit of the docs profile.

Bounds of the file (`limits.ts`):

| What | Bound |
|---|---|
| File | 20 MiB |
| ZIP entries | 2 000 |
| Declared unpacked sizes, in all | 100 MiB |
| `word/document.xml`, unpacked | 20 MiB |
| Entry name | No `..` and no absolute path |
| Converted HTML | 4 MiB, and 120 000 nodes |
| Images | 200, each at most 10 MiB, 100 MiB in all. An image above 10 MiB is a loss. More than 200 images, or more than 100 MiB in all, refuses the import (`too-complex` with the limit `200 images`, or `too-large` with the limit `100 MiB of images in all`). |

The style map (`STYLE_MAP` in `docx-convert.ts`) sets: `Heading 1` to `6` and their names in French, German, Spanish, Italian, Dutch, Swedish, and Polish to `h1` to `h6`; `Title` to `h1`; `Subtitle` to `h2`; quote styles to `blockquote`; code styles to `pre`; code character styles to `code`; underline to `u`; a page break to `hr`. A style of the list paragraphs needs no rule: `mammoth` reads the numbering of the paragraph.

The mapper keeps only these elements: `h1`-`h6`, `p`, `ul`, `ol`, `li`, `table`, `tr`, `td`, `th`, `strong`, `em`, `u`, `s`, `code`, `pre`, `a`, `br`, `img`, `sup`, `sub`, `blockquote`, and `hr`. It reads only the attributes `href`, `colspan`, `rowspan`, `src`, `alt`, and `start` of an `ol`.

| Word | Result |
|---|---|
| Heading, Title, Subtitle | `heading`. |
| Bold, italic, underline, strike, code | Styles. |
| Superscript and subscript | Plain text. |
| Link with `http`, `https`, or `mailto` | `link`. |
| Other link | The text only. Loss `link-dropped`. |
| Nested lists | Nested list items. |
| Numbered list that starts at a number other than 1 | A list that starts at 1. `mammoth` gives no start. Loss `docx-list-start`. |
| Table | `table`. Rows with `tblHeader` are header rows. |
| Merged cells | `colspan` and `rowspan`. A grid that the editor refuses is made again with no spans (loss `table-merge`), and then as text (loss `table-flat`). |
| Table in a table cell | Its text goes into the cell. Loss `nested-table`. |
| Paragraphs and lists in a cell | Lines of text in the cell. |
| Image (PNG, JPEG, GIF, WebP) | `image` with `import:<key>`. The alt text is the caption. |
| Image of another type (EMF, WMF, SVG) | Loss `image-type`. The editor stores PNG, JPEG, GIF, and WebP only, and it refuses an SVG. |
| Image above 10 MiB | Loss `image-size`. |
| Image that `mammoth` cannot find | Loss `image-missing`. |
| Image with a remote address | A link, and loss `image-remote`. |
| Footnotes and endnotes | A numbered list at the end. The `#` links go. Loss `docx-notes` (the count of notes). |
| Page break | `pageBreak`. |
| Comments | Dropped. Loss `docx-comments` (the count). |
| Equations (`m:oMath`) | Dropped. Loss `docx-equations` (the count). |
| Text boxes | Their text stays in the flow. Loss `docx-text-boxes` (the count). |
| Element that `mammoth` ignores | Loss `docx-element`. |
| Other message of `mammoth` | Loss `docx-other`. A message about an unknown style gives no loss. |
| `script`, `style`, and similar elements in the HTML | Dropped with their content. Loss `docx-element`. |
| `video` and `audio` elements in the HTML | Dropped. Loss `media`. |

## Loss keys

| Key | Used by |
|---|---|
| `html`, `footnote` | Markdown |
| `media` | Both (a `<video>` or `<audio>` element). No import makes a video, audio, or file block. |
| `docx-list-start`, `docx-notes`, `docx-comments`, `docx-equations`, `docx-text-boxes`, `docx-element`, `docx-other`, `image-missing` | Word |
| `image-type`, `image-size`, `image-remote`, `image-in-cell`, `link-dropped`, `nested-table`, `table-merge`, `table-flat` | Both |

## Tests

`BN_CORPUS_DIR` selects the real Markdown files. `BN_OFFICE=1` makes LibreOffice write real DOCX files. `roundtrip.test.ts` runs when `src/export/markdown.ts` exists.
