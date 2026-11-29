One profile for each file type: schema, codec, and feature list.

| Path | Purpose |
|---|---|
| `types.ts` | The `Profile` interface. The editor layer uses only this interface. |
| `index.ts` | Registry: `profiles`, `profileById`, `profileForFileName` |
| `markdown/` | The profile for `.md` files |
| `txt/` | The profile for `.txt` files |
| `docs/` | The profile for `.docs` files (the text of `document.json`) |

## Markdown profile

| Module | Purpose |
|---|---|
| `schema.ts` | The `BlockNoteSchema`: default specs with extra props, and custom blocks, atoms, and styles |
| `remark.ts` | The remark parser and the remark stringifier. YAML (`---`) and TOML (`+++`) front matter is on only when a closing fence line exists. |
| `read.ts` | The one way from Markdown text to blocks: parse, then `to-blocks.ts`. The product and the check both use it. |
| `to-blocks.ts`, `inline-to-blocks.ts` | mdast to BlockNote blocks |
| `from-blocks.ts`, `inline-from-blocks.ts` | BlockNote blocks to mdast |
| `wrap.ts` | Wrap data: how a soft line break survives an edit of its neighbours |
| `envelope.ts` | Bytes, byte order mark, line ending, final newline |
| `parse.ts` | The parse step with no editor schema. `parseRun` gives the result and a `check` that reuses the tree and the blocks. `profiles/parsers.ts` lists it, and the parse worker of the app loads it. |
| `serialise.ts` | The serialiser: blocks to Markdown text, and the envelope. `index.ts` and `check.ts` use it. |
| `check.ts` | The check at open (see below) |
| `../check-result.ts` | `validCheckResult`: the shape test for a stored check result, the list of kinds, and `MILD_KINDS`. A line or a total is a safe integer up to 10 million. A `mild` result holds only mild kinds, and a `risky` result holds at least one other kind. |
| `limits.ts` | Hard limits only: size, marker chain on one line, nesting, table size, element counts, and the byte budget of inline values (see below). They do not predict time. A worker with a time limit ends a slow parse. |
| `features.ts` | What the editor can offer for `.md` |

### Byte budget of inline values

A link, a link reference, or a mark wrapper copies its values into each leaf inside it: the loader writes the address and the title of a link into each atom and each text run, and the `nest` chain of the wrappers into each leaf inside two wrappers or more. The element counts do not see these copies, so a file of 224 KB (one link with 3990 image references and an address of 200 000 bytes) made a seed of 799 MB.

`measureTree` sums, over each leaf of the Markdown tree, the bytes that the leaf carries from its wrappers and the bytes of its own values (address, title, label, identifier, alt text, HTML). Plain text counts only the carried bytes. A file with a sum above `maxInlineBytes` (500 000) gets `too-complex` with the message "The links and inline elements of the document repeat more than 500000 bytes of data." The notice for a save refusal is `saveRefusedInline`. The sum is made before `to-blocks`, so a refused file builds no blocks.

The largest sum in the tests is 23 753 (a foreign changelog with many links): the 55 feature files give 96 at most. The limit is 21 times the foreign value. With the limit, the worst seed that the tests build is 11.53 MB, 73 % of the frame limit (`tests/app/seed-size.test.ts`). Other copies of a value are bounded: a block prop (`wrap`, `alert`, list props, definition address, code meta) is written once for each block, and its size comes from the file text.

### Wrap data

A Markdown soft line break loads as one space. Each block that holds inline content has a hidden `wrap`
prop: a hash of the loaded text and the offsets of the spaces that were soft breaks. At save, the
codec writes a newline at each offset when the hash of the current text is equal. When the text
changed, the codec writes the block on one line. An edit changes only its own block.
`"\n"` in the text is a hard break, written as a backslash break.

### The check at open

`Profile.check` is optional. A profile with no `check` opens with no check. `profiles/parsers.ts` lists the parser of each profile. Its `run` gives a `ParseRun`: the parse result and a `check` function that reuses the tree and the blocks of that parse. The parse worker parses the file one time and calls `check`.

`checkOpened(text, tree, blocks)` saves the blocks, reads the saved text with the same function as the product (`readMarkdown`), and compares the two Markdown trees block by block. It also saves a second time and compares the two saved texts. `checkMarkdown(bytes)` is the same check for a caller that has only bytes: it reads the file first. It does not compare the block trees: the Markdown tree shows a change that the blocks hide (a left table alignment, a row longer than the header). Formatting alone is no change: a bullet character, a list number, a setext heading, a blank line, an escape, the white space inside a paragraph.

Each leaf block gives one record: its containers (`quote`, list, footnote), its type, its words, its inline styles and links, its code, its line in the file, the start of a list item, and the start number of an ordered list. A no-break space and other Unicode spaces are content: only space, tab, and line ends collapse. A diff pairs the records. A pair with a difference gives one entry, with the first kind that applies.

| Kind | Meaning | Class |
|---|---|---|
| `structure` | The block type or the container changes (a list becomes plain text), an item starts or ends elsewhere, or the start number of a list changes | risky |
| `lost`, `added` | A block disappears or appears | risky |
| `text` | The words change, or a hard break becomes a space | risky |
| `code` | The content or the language of a code, math, HTML, or front matter block changes | risky |
| `link` | A link address, a title, or the text range of a link changes. A bare address after a character other than white space, `*`, `_`, `~`, or `(` is no link for GitHub, but the parser reads it as one. | risky |
| `inline` | Bold, italic, strike, or code changes, or a math span splits or joins | risky |
| `math-form` | The form of a math span changes (`$$x$$` becomes `$x$`) and the formula text stays the same | mild |
| `task` | The state of a task item changes | risky |
| `alert` | The `[!NOTE]` line of a note changes. The check reads the tree, so a marker in code or in an HTML block is no note. | risky |
| `columns` | A row has more cells than the header, so the editor adds a column | risky |
| `align` | The alignment of a column changes | risky |
| `align-left` | A left alignment (`:--`) becomes the default alignment (`---`) | mild |
| `unstable` | The second save differs from the first one | risky |
| `failed` | The conversion throws | risky |

A note is a quote whose first line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, or `[!CAUTION]`, in any letter case (`isAlertType` in `to-blocks.ts`). Such a tag followed by trailing spaces is a note only in a quote that is a direct child of the document, because GitHub shows no alert in a nested quote, a list item, or a footnote: there the quote keeps its hard break and is no note (`alert` is empty). In a top-level note, the save writes a newline in place of the hard break. A nested quote with a tag alone on its line (plain line end) is still a note. Another tag with trailing spaces, a tag followed by a backslash break, by text on the same line, or an escaped tag is a normal quote that keeps its break. Another tag alone on its line, with a plain line end, keeps the bytes of fd50946 (`> [!FOO]`).

The result is `none`, `mild` (only `align-left` and `math-form`), `risky`, or `unchecked` (see `src/app/README.md`). A result keeps the first five entries, risky first, and the total.

### Math spans

The text `$$x$$` inside a paragraph is display math on GitHub, so the source form stays (`mathDouble`). A break next to the span does not change the form. The codec writes `$x$` for a span in a table cell, for a span with a line end or a dollar sign inside, and for a span that touches another math span. The check reads the form from the source text of both trees, so this change gives a `math-form` entry (mild) when only the form differs: the formula text and its place stay the same. A span that splits or joins gives `inline` (risky).

Limit: the check does not run the editor, so it cannot see a change that BlockNote makes when it opens the document. The page guards that case with the rules of "No edit, no write". The check also uses the parser of the page for both sides, so a construct that the parser reads in the same wrong way on both sides gives no entry.

## Fields for the page layer

| Field | Meaning |
|---|---|
| `features.menus` | `false`: the page shows no formatting toolbar, no slash menu, no side menu, and no link toolbar |
| `paste` | `markdown`: a paste is read as Markdown or HTML. `plain`: each paste goes in as plain text, one paragraph for each line. `rich`: the paste keeps the structure and the styles that the schema has. The `docs` profile uses it. |
| `load`, `extras` | Optional. A profile whose schema needs big libraries gives `load()`: the page calls it and waits before it makes a session. `schema` throws before `load()` ends. `extras` (after the load) gives the slash menu items and the dictionary sections of the blocks that the profile adds. |
| `features.toggleHeadings`, `richTables`, `autolinks`, `wrapperBlocks` | Optional. Toggle headings; merged cells, cell colours, and header rows (the editor gets the `tables` options); text that looks like an address is a link (the save estimate counts it); the block types that count as two blocks in the limits (default `childrenAllowedUnder`, as in Markdown). |
| `limits` | The count limits of the open path: `maxBlocks`, `maxNodes`, `maxInlineNodes`, `maxNesting`, `maxTableCells`. A value of 0 means that the profile has no such structure. |

## Text profile

One line of the file is one paragraph block. The schema holds the `paragraph` block and plain text: no style, no link, no colour, no child block. The `paragraph` has one hidden prop, `eol`.

| Module | Purpose |
|---|---|
| `schema.ts` | The `BlockNoteSchema` with one block type and the `text` inline type |
| `envelope.ts` | Bytes to lines: byte order mark, line ends, final newline |
| `parse.ts` | The parse step with no editor schema. `profiles/parsers.ts` lists it. |
| `serialise.ts` | Blocks to bytes. It never throws. |
| `check.ts` | The check at open |
| `limits.ts` | Size limit and line count limit |
| `features.ts` | No menus, no styles, no links |

### File facts

| Fact | Where | Values |
|---|---|---|
| Byte order mark | `meta.bom` | `1` or `0` |
| Line end of the majority | `meta.eol` | `lf`, `crlf`, `cr`. A tie gives `lf`. |
| Final line end | `meta.finalNewline` | `1` or `0` |
| Final line end, when it is not the majority | `meta.finalEol` | `lf`, `crlf`, `cr`. The key is absent otherwise. |
| Line end before a line, when it is not the majority | block prop `eol` | `lf`, `crlf`, `cr`. Empty means the majority. |

The `eol` prop holds the line end before the block, not after it. A split keeps the old line end before the first half, and the new line end (the majority) goes before the second half. A join removes the line end before the second block, which is the removed one. The first block never has an `eol` prop, and the save ignores it if it has one.

In a file with one kind of line end, an edit changes only the line that the user edits. The tests prove this with a byte comparison of the other lines (LF, CRLF, and CR files).

### Known limit: files with mixed line ends

BlockNote keeps the props on the first half of a split, and the profile has no editor plugin that repairs props. So in a file with mixed line ends, some edits change the line end bytes of a line next to the edit. The text of each line never changes. A file with one kind of line end is never affected.

| Case | Input | Action | Saved bytes | A text editor gives |
|---|---|---|---|---|
| Delete of a line with its own line end | `"a\nb\r\nc\nd\n"` | Select from the start of `b` to the start of `c`, Backspace | `"a\r\nc\nd\n"` | `"a\nc\nd\n"` |
| Enter at the start of a line with its own line end | `"a\nb\r\nc\nd\n"` | Enter at the start of `c` | `"a\nb\n\r\nc\nd\n"` | `"a\nb\r\n\nc\nd\n"` |
| Removal of the last line, when the final line end is not the majority | `"x\r\ny\r\nz\n"` | Remove `z` | `"x\r\ny\n"` | `"x\r\ny\r\n"` |
| A block that becomes the first block | `"a\r\nb\nc\nd\n"` | Remove `a`, then Enter at the start of `b` | `"\r\nb\nc\nd\n"` | `"\nb\nc\nd\n"` |

In the last case, `b` keeps its `eol` prop when it becomes the first block. The save does not write it, so the file is correct until the user adds a block before `b`. The prop then shows again. A change to `parse` and `serialise` cannot remove this case: nothing in the profile can clear a prop in the live document, and the prop of the second block is needed when the first block exists. The tests in `tests/txt/edits.test.ts` pin the exact bytes of the four cases.

The save writes the blocks in reading order (a block, then its children), one line for each block. A block with no valid prop takes the majority. A `"\n"` in a block (Shift+Enter, a paste) is a hard break: the save writes a line end of the majority. A block type that the profile does not know is written as its text. A link writes its text. A table writes one line for each row, with a tab between cells.

Tabs, outer spaces, no-break spaces, and every other character of a line stay as they are. A lone CR is a line end. The characters U+0000, other C0 control characters, U+007F, U+0085, U+2028, U+2029, and U+FEFF inside a line all survive the editor and the Yjs passage (measured), so the profile refuses no character. The save writes them as they are.

### The empty file

A zero-byte file gives zero blocks and `finalNewline` `0`. The page seeds one empty paragraph, and the save of that paragraph gives zero bytes. A file of one line end gives one empty paragraph and `finalNewline` `1`, so the save gives the line end back. When the user empties a document that had a final newline, the save gives one line end.

The final newline is a fact of the file, and the editor keeps it. A user who selects all and types `Z` in the file `"one\ntwo\n"` gets `"Z\n"`, where a text editor gives `"Z"`. A user who selects all and deletes gets `"\n"`. A file with no final newline keeps none.

### Limits

| Limit | Value | Result |
|---|---|---|
| Size | 256 KiB | `too-large` |
| Lines (blocks) | 17 000 | `too-complex` |
| Not valid UTF-8, also UTF-16 with a byte order mark | | `not-utf8` |

There is no limit for one long line: a line of 256 KiB has one block and binds in a few milliseconds. The line limit is the same as the block limit of Markdown. The worst accepted file (17 000 short lines) mounts in a jsdom editor in the same time as 17 000 short Markdown paragraphs (about 2.5 s).

### The check at open

`parseRun` gives a `check` that saves the blocks and compares the bytes with the file. Equal bytes give `none`. Different bytes give a `risky` result with one item of the kind `text` and the first line that differs, and `total` counts the lines that differ. A throw gives `risky` with the kind `failed`. `Profile.check(bytes)` gives `unchecked` with the reason `failed` for a file that the parse refuses for its bytes (`not-utf8`, `too-large`), and `risky` with `failed` for a file that it refuses for its content (`too-complex`). The design keeps every accepted file byte-exact, so the check gives `none` for each file in the test sets. The foreign text set holds only LF text, so the committed feature files carry the line end cases.

### Editor behaviour

The editor must start with `disableExtensions: ["link"]`. Then a typed or pasted address becomes no link, and the link mark is not in the editor schema. Without it, BlockNote makes a link from a typed address, because the link mark does not depend on the schema.

## Docs profile

The page never sees the ZIP archive of a `.docs` file. The server gives it the text of `document.json`, and the page pushes `document.json`. For a new file of zero bytes the page gets an empty body, and `parse` gives zero blocks.

`document.json` is `{"format":1,"schema":1,"blocks":[...]}`. The blocks are the JSON of BlockNote.

| Module | Purpose |
|---|---|
| `shape.ts` | A plain data description of the schema: each block type with its content kind and its props, the inline types, the styles, the colours. No import of the editor. `tests/docs/shape.test.ts` compares it with the real schema. |
| `canonical.ts` | The one reader of blocks, for the parse (strict: the first fault throws `Refused`) and for the save (repair). It reads with a loop, so a deep tree cannot overflow the stack. |
| `measure.ts`, `limits.ts` | The limits and the count. The count equals the save estimate of the page (`tallyBlocks`): a test compares them. |
| `parse.ts`, `serialise.ts`, `check.ts` | The parse step with no editor schema (the worker loads it), the writer, and the check at open |
| `features.ts` | What the editor offers for `.docs` |
| `index.ts` | The profile. It loads the schema with a dynamic `import()`. |
| `schema.tsx`, `callout.ts`, `math.tsx`, `diagram.tsx`, `near.tsx`, `dictionary.ts`, `*.css` | The schema, the callout, the guarded math and diagram blocks, the lazy draw, the slash items, and the dictionaries. Only a `.docs` page loads them. |
| `guards.ts` | The pure checks of a formula (length, depth of groups, macro definitions) and of a diagram (length, lines, file requests, YAML in the front matter and the node data, the type, and the bound of a type). The parse, the paste estimate, and the render share them. No import of the editor. |
| `formula-service.ts`, `formula-protocol.ts`, `formula-copy.ts` | The formula service on the main thread (queue, time limit, memo, budget), the messages, and the copy path. They import no KaTeX. |
| `katex.worker.ts`, `katex-core.ts` | The formula worker and the function that it runs. They hold KaTeX and no editor code. |

### Schema

The default blocks of BlockNote 0.57.0, with our own `video`, `audio`, and `file` blocks (`media.ts`: no request at render, "Play" and "Download" buttons, `features.media`). At most 200 media blocks. Paragraph, headings 1 to 6 (also toggle headings), bullet, numbered, check, and toggle list items, quote, code block (no syntax colours), divider, table (merged cells, cell colours and text colours, header rows and columns), and image. The styles are bold, italic, underline, strike, code, text colour, and background colour. There are text alignment and links. The four additions have the type names of Docs, so a paste from Docs finds them: `callout` (our code), `pageBreak` (`withPageBreak` of `@blocknote/core`), `mathBlock` and the inline `math` (specs of ours with the same type names, props, and content kinds as `@blocknote/math-block`), and `diagram` (a spec of ours with the same type name as `@blocknote/diagram-block`, Mermaid).

The code mark allows other marks (as in the `md` profile), so a bold code text stays valid.

A headless editor holds the specs: the Yjs passage (`blocksToYXmlFragment`, `yXmlFragmentToBlocks`) works with the real schema, and no twin spec is needed (`tests/docs/codec.test.ts`).

### Loading KaTeX and Mermaid

`index.ts` loads `schema.tsx` with `import("./schema")`. Vite makes separate files for the schema, the formula worker, and Mermaid, and a `.md` or `.txt` page never requests them. `App` calls `profile.load()` and starts the session after it ends. `scripts/check-dist.mjs` fails when the entry chunk, a chunk that `index.html` loads at once, or the parse worker holds a string of KaTeX or Mermaid. It also fails when the formula worker chunk holds editor code, when any other chunk of the page holds KaTeX, or when the entry chunk names the worker. `vite.config.ts` gives each importer of `katex` in the page bundle (`@blocknote/math-block` and Mermaid) a stub that throws, so the page bundle holds no KaTeX. The formula worker bundle has its own plugin list and gets the real package. `check-dist.mjs` also fails when a chunk is named `katex-*.js`, or when a file other than the formula worker holds the text `KaTeX parse error`. A `$$…$$` label in a diagram (also with YAML escapes) makes Mermaid call the stub, and the diagram shows the error notice. `tests/docs/worker-graph.test.ts` checks the imports of the parse step, and `tests/docs/formula-worker.test.ts` checks the imports of the formula worker and of the page.

Mermaid runs with `securityLevel: "strict"`, set by our own call after the one of the package (the package calls `initialize` only once). The DOMPurify configuration drops `img`, `image`, `iframe`, `object`, `embed`, `style`, and the attributes `src` and `srcset` from labels, so a label cannot ask for a remote file. A diagram text cannot raise the level: it is a protected key. The page treats the source of a formula or a diagram as hostile input:

- **Guard.** The render components measure the source before they draw. A formula above the length limit or the depth limit, and a diagram above the length limit or the line limit, show the start of the source as plain text with a short notice ("This formula is too large to show", "This diagram is too large to show"; French too) in place of the picture. This also holds for text that a user types or pastes later. A diagram that names a file (`img:`, `url(`, `@import`) shows the notice "This diagram asks for an image or a file", so no request and no policy violation happens. A diagram that holds a configuration that the page does not accept (YAML in the front matter, a directive with a backslash, or the key `themeCSS`) shows the notice "This diagram has a configuration block with a key or a value that the page does not accept". Node data that the page does not accept has its own notice (see "Diagram guards"). A diagram of a type that the page does not draw, or above a bound of its type, shows the notices "The page does not draw this type of diagram" and "This diagram has more links, blocks, sets, bits, or levels than the page draws". The `click` and `link` lines of a diagram are removed before the draw (they make an event handler that the policy blocks).
- **Diagram guards.** Mermaid reads YAML in four places, and a YAML alias bomb (`l1: &a [..]`, `l2: &b [*a, *a, ..]`, ...) of 434 characters made it walk 10^8 items on the main thread (19 to 50 s). `diagramFault` (`guards.ts`) accepts a diagram only when these four places are plain. It finds the front matter with the same regular expression as Mermaid 11 (`FRONT_MATTER`, applied after the same clean-up of line ends; `tests/docs/diagram-config.test.ts` fails when the expression of the installed Mermaid differs). It reads the text in each form that Mermaid can get: the source, the trimmed source, and both without the `click` and `link` lines. `parse` and `render` of Mermaid remove the front matter, the directives, and the comment lines two times, so a front matter behind a comment line or a directive reaches the YAML reader in the second pass. The guard scans each of these texts: the text before the first pass, after it, and after the second pass (the front matter, the directives, and the node data). When it is not sure, it refuses.
  - **Front matter.** Each line of the front matter (after the indent that Mermaid removes) must be empty, a comment, or `key: value`. The indent is spaces only. The key is a word of letters, digits, `_`, and `-`, and it starts with a letter, a digit, or `_`. The value is empty, or a plain text that does not start with one of the characters `& * ! | > { [ % @` and the backtick, and does not start with `- `, `? `, or `: `, or a text in single or double quotes (a double quoted text has no backslash). YAML reads an anchor, an alias, a tag, a block scalar, a collection, or a directive only at the start of a plain value, so `title: Q&A process`, `title: "R&D roadmap"`, `50%`, `[draft]`, and `a # comment` stay accepted (`tests/docs/diagram-yaml.test.ts` reads such values with the js-yaml of Mermaid). So there is no anchor, alias, tag, merge key, flow collection, block scalar, directive, or document marker. A nest by indent stays accepted: its size is bounded by the 4 096 characters. A control character, a tab, a byte order mark, and a Unicode line break in a line refuse the front matter. Each other front matter gives the notice and no draw.
  - **Node data** (`A@{ ... }` in a flowchart, a sequence diagram, and a Kanban board; Kanban also reads `icon`, `label`, and others with `toString`, so one alias made a tab block for more than 60 s). The scan follows the YAML flow rules: a node starts after `{`, `[`, `,`, or a `:` indicator, and only there it refuses an `&`, a `*`, or a `!`. A quote opens a text only at the start of a node (an apostrophe inside a plain value is text). The scan covers the longer of the two ends that the lexers use (the first `}` outside double quotes, and the first `}`). It refuses a line end, a tab, or another control character in the data (a line end makes Mermaid read block YAML, which the scan does not follow), a backslash in a double quoted text, and a quote with no end, because the lexer and YAML can then end the data at different places. So `label: "R&D"` is accepted, and `a: 'it"s', b: &x [1]` is refused. The notice is "This diagram has node data that the page does not accept".
  - **Directives** (`%%{init: ...}%%`) are JSON and have no alias. Mermaid decodes the JSON, so an escape (`\u0050`) hides a key from a text rule. A directive with a backslash is refused, and the key rules (`bitsPerRow`, `themeCSS`, `url(`, `handDrawn`) read the text of the directive as they read the front matter. The key `themeCSS` is refused in the front matter and in a directive, and a `fontFamily` with `url(` is refused as a file request (the policy of the page also blocks the load). The deepest and the widest directive that fit in the length limit (2 000 nested arrays, 640 nested objects, 210 theme variables) cost at most 172 ms of stall in Chromium and 145 ms in Firefox.
  - **Types.** The layout of some types costs seconds for a text inside the limits, so `diagramFault` reads the type as Mermaid does (after the front matter, the directives, and the comments) and applies a bound (`limits.ts`): `swimlane-beta` is refused (a flowchart with cycles took 20 s in Chromium and 49 s in Firefox for 793 characters); a flowchart or graph has at most 200 edges (an upper bound that counts the `&` lists and the chains) and at most 400 nodes and edges together (each part of a statement counts one; the hand-drawn look, from the front matter or a directive, counts each part two times); a gantt chart has a `dateFormat` of at most 32 characters, and with `excludes` or `weekend` it takes at most 30 000 steps of the walk of `fixTaskDates` (a task of d days takes d times 7 / (7 minus the excluded days of the week) steps, plus one step for each excluded date, with a small weight for each excluded item; the sum of the tasks counts 11 times when an `after` names a task that the text does not define before it, because `getTasks` compiles the tasks again up to 11 times; an end that is neither a duration nor a strict `YYYY-MM-DD` date, such as `until` or a date in another format, counts as infinite and is refused, because Mermaid walks each day of its task; a strict `YYYY-MM-DD` end counts as 0 steps, because Mermaid does not walk a manual end). The count of tasks has no bound of its own: a plan of 200 tasks of six weeks with weekends excluded takes about 12 000 steps and passes. The gantt reader is as strict as the lexer of Mermaid: it reads a keyword only at the start of a statement, it splits a line at `;` and `#` (the task rule has no end at these characters), it reads the line after a keyword at a line end with no statement rule, and it counts each part with a `:` as a task; a block diagram has at most 300 words and 8 nested blocks (24 nested blocks block a tab for more than a minute); a packet diagram spans at most 16 383 bits and may not set `bitsPerRow`; a Venn diagram has at most 20 sets. Every other type stays below 2 s in the worst input that fits in the limits (measured in both browsers).
### What a hostile diagram can do

Mermaid draws on the main thread, and a time limit cannot stop a synchronous draw. New inputs that stall the page keep appearing, so the text rules of `guards.ts` are the first defence for the known inputs only. The second defence is a bound on the damage (`drawMarks.ts`, the breaker):

**One hostile document freezes one browser for about the budget plus one draw, at each load, until a load trips. After a trip, the page draws no diagram of that document by itself.** A document whose stalls stay below the budget (for example two draws of 1.9 s) can stall each load for up to the budget, and it never trips. A load whose sum is above the budget trips.

- **Mark.** Before a draw, the page writes a mark (the hash of the source, the file id, the tab) into `localStorage` under the key `mw-diagram-draw:<tab>`, and then waits 30 ms. A browser that kills a tab in the middle of a task can lose a write of the same task (Firefox lost it for a kill with SIGKILL, 3 of 3; with one task between the write and the freeze it kept it, 3 of 3; Chromium kept it each time). The page removes the mark when the draw ends. When the page cannot write the mark (no `localStorage`, or `setItem` throws), it draws no diagram by itself: each diagram shows its source, the notice "This browser cannot store a safety mark, and a draw can freeze the page. The page does not draw diagrams by itself.", and the button "Draw this diagram". A click draws that one diagram.
- **Measure.** After the yield, during a draw, and 100 ms after it for the commit of the SVG, a timer ticks every 20 ms. A late tick is a stall of the main thread. The longest late tick of a draw is its stall. The sum of the late ticks above 50 ms, over all draws of one page load, is the budget use. A wait for the network or for a code chunk is no stall. A gap that starts in a tab in the background is not counted. The page draws one diagram at a time and yields one task between two draws. It starts a draw only while it is visible: a hidden page waits for `visibilitychange`, and then writes the mark and starts.
- **Trip.** One draw with a stall above 2 s, a sum of stalls above 4 s (`BUDGET_MS`), or a mark of a dead draw makes a trip for the file: the record `mw-diagram-trip:<file id>` in `localStorage` (200 records at most, the oldest go out; memory holds the trip when the storage does not work). After a trip the sum starts again at 0. A render that does not end within 10 s (`MAX_RENDER_MS`) is only a failed draw of that one diagram: the diagram shows the notice "This diagram takes too long to draw. The page stopped to wait for it.", and no trip comes. While a trip exists, the page draws no diagram of the document by itself, in this tab and in later loads. Each diagram shows its source, the notice "The diagrams of this document are slow, and a draw can freeze the page. The page does not draw them by itself.", and two buttons. "Draw this diagram" draws that source while the block shows it (it is measured, and it does not remove the trip; an edit of the diagram needs a new click). "Draw the diagrams of this document again" removes the trip record and writes the record `mw-diagram-allow:<file id>`: the stall rules (2 s and the budget) no longer trip that document in this browser. A dead mark still trips it and removes the record. The choice stays for the document and has no control that removes it: a new or edited diagram of another user follows the same rules as before, and only a dead mark ends the choice. The notice says that a draw can freeze the page again. A diagram that is already drawn stays. A diagram that waits in the queue when the trip comes does not start.
- **Two tabs.** A mark belongs to one tab (one storage key for each tab). A load finds the marks of other tabs, for any file. A ping names the tabs that it asks for. A tab answers each ping that names it, also when it draws nothing at that moment, so a tab that has just ended its draw does not look dead. After the wait, the asking tab ignores each mark that is no longer in the storage. A mark is alive when its tab answers within 2.5 s and the mark is younger than 30 s. Else the draw is dead, and the load makes a trip for the file of the mark (a frozen tab does not answer, so it is dead too). A dead mark never expires: a mark that is older than one day also makes a trip. A second tab that loads while the first tab draws a normal diagram draws as normal. Without `BroadcastChannel`, a mark older than 10 s is dead.
- **Leave.** On `pagehide` the page removes its marks, so a normal close during a fast draw makes no trip. The gap since the last tick (not for a tab in the background) is added to the sum. A gap above the stall threshold, or a sum above the budget, makes a trip first: Firefox runs the timers and `pagehide` when the user closes a frozen tab. A page that leaves after a gap above the stall threshold (`stallMs`, 2 s), or after a stall above it, keeps its marks, also when the choice to draw again is active. The next load finds a dead mark, makes a trip, and removes the choice. A page that leaves after a shorter gap (for example a normal task of 300 ms) removes its marks and makes no trip.
- **Hard limit.** One stall above 5 times the stall threshold (`HARD_FACTOR`, 10 s) trips the document also when the user chose to draw again. The trip removes the choice. A draw that stalls less than this limit keeps the choice.
- **Draws that the user asks for.** A print and a Word export draw each diagram of the document in one load. Their draws do not add to the sum of the page (`run` with `counted` set to false): the stall limit of one draw, the hard limit, and `MAX_RENDER_MS` still hold for each draw. Measured in Chromium and Firefox with the 26 diagrams of the foreign corpus (`tests/corpus/real`) under load 3 to 5 (4 busy processes): the sum of the load was 4.9 s (Chromium) and 6.4 s (Firefox) after a Word export before the correction, so a normal document tripped, and 2.2 s and 3.6 s after it. The rest is the lazy draw that the page makes for itself for the 18 diagrams near the screen: it reaches 3.6 s in Firefox under that load, so the margin to the budget is small there.
- **Live edits.** A diagram that another user adds, or that a paste adds, follows the same rules. After a trip, an edit of a diagram also waits for the button.
- **Numbers.** 20 normal diagrams under 10 busy processes (load above 6, 4 cores) gave a largest stall of 130 to 250 ms in both browsers. 8 mindmaps of 97 items each stall 1.0 to 1.9 s in one browser at a time, so a document with them freezes the page about 3 draws before the budget trips. The largest accepted diagrams stall from 0.3 s (gantt) to 1.8 s (block with 8 levels, Chromium, load 3.5), so a slow machine can trip on a diagram at its bound. In that case the user can choose "Draw the diagrams of this document again". The bounds of the types are in "Diagram guards". The notice for a refused heavy diagram names the causes: links, nodes, blocks, sets, bits, tasks, days, or levels.
- **Tests.** `drawMarks.test.ts` (each rule, with two storage objects for two tabs), `guarded.test.tsx`, and `e2e/docs-draw-breaker.spec.ts` (both browsers). The browser tests set `window.__BN_DRAW_TUNING` (`stallMs`, `budgetMs`, `yieldMs`, a spin for a source with a marker); the page reads it only when the configuration has `testHooks`. A hidden page is tested in the unit tests only: a headless page is always visible.

- **Boundary.** A React error boundary wraps each node. A throw of KaTeX or Mermaid (a `RangeError` too) shows the notice and the editable source, and never reaches the editor root. An edit of the source draws the node again.
- **Lazy draw.** A node draws its preview only when it is near the visible part of the page (an `IntersectionObserver` on the scroll container, with a margin of 800 px above and below). Before that it shows the start of its source in a box with the height of a line. A browser with no `IntersectionObserver` draws at once. Mermaid draws one diagram at a time, with a pause before each one, and a render above 10 s fails that one diagram and makes no trip (see "What a hostile diagram can do"). The SVG goes through `cleanSvg` (DOMPurify with the SVG profile, and a scope for the `<style>` of Mermaid) before it enters the page: no `image`, `script`, `foreignObject`, event handler, or address outside the SVG. A diagram source with `$$` goes to Mermaid like any other source. A formula in a label ends as a diagram error (see "Loading KaTeX and Mermaid").
- **Own specs.** The spec objects of the two packages hide their React render, so `math.tsx` and `diagram.tsx` build the specs with `createReactBlockSpec` and `createReactInlineContentSpec` from the public pieces of the packages (configs, parse rules, input rule extensions, `SourceBlockWithPreview`, and the Mermaid helpers) and a render of ours.

### Formulas draw in a worker

KaTeX runs on text that a user, or a pasted document, controls. A list of forbidden inputs never ends, so the page does not call KaTeX on its own thread. The correctness of the page does not depend on the guard.

- **Worker.** `katex.worker.ts` is a module worker that Vite builds. The service makes it at the first formula that is near the visible part, so a `.docs` page with no formula makes no worker. The worker policy is `worker-src 'self'`. The page sends `{ id, source, displayMode }` and gets `{ id, ok: true, markup, cost }` or `{ id, ok: false, reason: "invalid" | "large", message? }`. The worker sends `{ ready: true }` one time, after one warm-up render, so the time limit does not count the cold start. `renderRequest` (`katex-core.ts`) catches each kind of thrown value. Its options: `trust` false, `strict` ignore, `maxExpand` 1000 (the default), `maxSize` 30 em, `output` `htmlAndMathml`.
- **Time limit.** One formula is in the worker at a time. A formula with no answer after 500 ms ends the worker (`terminate`), shows its source with the notice "This formula takes too long to draw", and the service makes a new worker for the next formula. The service remembers the last 500 sources and asks for them no more. A worker that fails after it is ready counts the same. A worker that cannot start, or that is not ready after 10 s, gives the notice "This browser cannot draw formulas". The slowest formula inside the limits needs 54 ms in Node and 46 ms in a Chromium worker (`tests/docs/formula-cost.test.ts`, and a sweep over 7849 formulas that the guard accepts), so 500 ms is about ten times the worst case. The browser tests can set `window.__BN_FORMULA_TUNING = { timeoutMs, budgetChars }` before the page loads. The page reads it only when the page configuration has `testHooks`.
- **Queue.** A node asks for its drawing when it is near. The same source (and mode) is one request for all nodes. The worker answers in the order of the requests. A node that leaves the near zone before its turn withdraws its request. The service gives the results to the nodes in batches (at most 25 results or 100 000 characters for each task), and it sends no new formula while 400 000 characters of answers wait, so a long queue does not block a key press.
- **Caps on the DOM.** The worker gives each formula a `cost` in characters: the markup length plus 50 for each em² of paint. The paint is the area of the filled shapes that the source sizes. A `\rule` counts width × height × 6.2 (the square of the largest size command `\Huge`, 2.488). A box of `\colorbox` or `\fcolorbox` counts height × 2.488 × width, with a width of 10 em plus the spaces and rule widths of the formula. The bar of `\genfrac` and `\above` (a `frac-line` span with a `border-bottom-width` in em) counts when it is thicker than 0.2 em: thickness × 2.488² × the same width (a bar of 30 em in `\Huge` is a black square of 75 em). A thin line (the normal fraction bar of 0.04 em, `\hline`, `\overline`, `\fbox` border, `\cancel`) and an invisible element count nothing, and a negative size paints nothing. `trust` is false, so `\htmlStyle` and `\includegraphics` do nothing. One formula: a cost of at most 100 000, else the notice "This formula is too large to show". All drawn formulas together: a budget of 1 500 000 of cost. Each node that is drawn takes the cost of its markup from the budget. A rule of 17 em costs about 90 000, so the budget stops the draw after about 15 such formulas. A paint bomb (18 stacked rules of 30 em in `\Huge`) made Firefox draw one frame each 3.4 s, and now shows its source. A node that is beyond 2400 px from the visible part gives its markup back and shows the cheap placeholder (a block keeps its height). A node that cannot get budget shows its source with the notice "The page shows too many formulas. This one is shown as text." and draws when budget comes back. Measurements (Chromium, 250 formulas of 98 500 characters, `\vphantom{\begin{matrix}` and 160 `&`): with 3 MB a key press took 300 to 400 ms with 82 000 DOM nodes; with 1.5 MB it takes 80 to 110 ms with 45 000 nodes. A normal page with 250 small formulas is about 1 MB.
- **Memo.** The main thread keeps finished renders by source and mode: at most 1000 entries and 2 000 000 characters.
- **Guard.** `guards.ts` stays a cheap first filter: length, depth, and the macro rule. A formula that defines a macro (`\def`, `\gdef`, `\edef`, `\xdef`, `\let`, `\futurelet`, `\global`, `\long`, `\newcommand`, `\renewcommand`, `\providecommand`, `\expandafter`, `\noexpand`, `\message`, `\errmessage`, `\show`, or a name with `@`) is not a limit of the file: the file opens and keeps the text, and the page shows the source with a notice. The worker limits, the cap, and the budget are the real bounds.
- **Copy.** `toExternalHTML` is synchronous, so it cannot wait for the worker. It uses the MathML of a finished render from the memo. Else it writes a `math` element that shows the source and holds it in `<annotation encoding="application/x-tex">`, and the parse rule of the editor reads it back as the same formula. A formula above the length limit is written as `code`. The copy never calls KaTeX and never throws.

### The callout

`type: "callout"`, props `emoji` (default `💡`), `backgroundColor` (default `default`), `textAlignment`, and inline content. The render never changes the document: the yellow of a new callout comes from the slash menu item.

The callout is a plain DOM block (`createBlockSpec`), as the default blocks are: a React block cost seconds for each thousand blocks (17 000 callouts froze the tab). The emoji button is a real button. The picker is plain DOM and exists only while it is open. It has 16 emojis and the ten colours, in two groups with arrow keys (left and right by one, up and down by a row), and it takes the focus. Escape closes it and gives the focus back to the button. A choice changes one prop with `updateBlock`: one update that other users receive, and one undo step. ProseMirror draws the block again after a change, and the new button takes the focus. No key of the button or of the picker reaches the editor, so a Tab does not nest the block. A reader sees `aria-disabled` on the button and cannot open the picker.

Keyboard: the caret cannot reach the button, so `Alt+Shift+E` in the text of a callout opens the picker (the button names it with `aria-keyshortcuts`). Tab from the browser into the editor also reaches the button.

The parse rules read the internal clipboard form (`[data-content-type=callout]`), the server form of Docs (`aside[role=note][data-emoji]`, with the emoji marker removed from the text), and the flat form of the client of Docs (a `div` with `data-emoji` and `data-background-color`, without its `button`). The flat form was derived from the code of Docs, not captured from a running Docs. `toExternalHTML` gives the server form.

Known limit: BlockNote reads each `data-*` attribute of the element itself, after the rule, so a pasted value of `data-emoji` or `data-background-color` wins over the checked value of the rule. The rich paste repairs the props of pasted and dropped HTML with `shape.ts`.

### Parse

| Fault | Code | Message |
|---|---|---|
| Not UTF-8 | `not-utf8` | |
| Above 2 MiB | `too-large` | |
| Not JSON, wrong shape, wrong type, a string above its limit, a lone surrogate, a table that is no grid (also a row with no cell, or header flags that do not settle) | `invalid` | "The file is not a valid document: ..." |
| `format` or `schema` above 1 | `newer` | "The file was made by a newer version of the editor" |
| Unknown block type, prop, style, inline type, or key | `unsupported` | "The file holds content that this editor does not know: ..." |
| Nesting above 100 | `too-deep` | |
| A count, a formula length, a group depth, or a diagram size above its limit | `too-complex` | the limit that broke |

A newer file is refused before the blocks are read. The parse never drops unknown content, never throws, and gives the same answer for the same bytes. A zero-byte file gives zero blocks.

The blocks that the parse gives are canonical: no `id`, no prop that equals its default, no empty list or empty `styles`, adjacent runs with equal styles are one run (so are adjacent links with the same address), and a table cell is always `{type, content, props?}`. Colours are one of the ten names of BlockNote. A string prop has a length limit (address 4096, name 255, caption 2000, language 64, emoji 32).

### Serialise

The same reader runs in repair mode, with a fixed key order and no white space. A block type that the schema does not know becomes a paragraph with its text (the children stay). An unknown inline element becomes its text. An unknown style, an unknown prop, and a wrong value are dropped. A table with no grid becomes a paragraph with its text. So the bytes hold only what `parse` accepts, with one exception: a value above a limit (a long address, too many blocks, a formula or a diagram above its size) stays, and the save gate refuses it with a notice. The header numbers of a table are the ones that the editor gives back for itself (the editor marks the cell number `k`, not the grid column, so a table with merged cells can change them). The bytes of a second save equal those of the first. After an internal fault the function returns `{`, which `parse` refuses with `invalid`, so the save gate never pushes it. The file facts (`meta`) are empty.

### Limits

| Limit | Value |
|---|---|
| `document.json` | 2 MiB |
| Blocks (nested ones too; a block counts one) | 17 000 |
| Elements (blocks, styles that are on, line breaks, links, formulas, table rows, table cells) | 40 000 |
| Inline elements in one block or cell | 4 000 |
| Cells in one table (rows times the widest row) | 10 000 |
| Nesting | 100 |
| Bytes that links and colours repeat (address of a link once for each text run in it) | 500 000 |
| Characters in one inline formula | 512 |
| Characters in one math block | 2 048 |
| Nesting of groups (`{`, `\left`, `\begin`) in one formula | 32 |
| Inline formulas in one block or cell | 250 |
| Inline formulas in the document | 2 500 |
| Math blocks in the document | 1 000 |
| Characters in one diagram | 4 096 |
| Lines in one diagram | 100 |
| Diagrams in the document | 200 |
| Edges of a flowchart (shown, not a limit of the file) | 200 |
| Nodes and edges of a flowchart together (hand-drawn look counts two times) | 400 |
| Steps that Mermaid takes for the tasks of a gantt chart with `excludes` or `weekend` (days, excluded days, and dates counted as in "Diagram guards") | 30 000 |
| Characters of the `dateFormat` of a gantt chart | 32 |
| Words of a block diagram | 300 |
| Nested blocks of a block diagram | 8 |
| Bits of a packet diagram | 16 383 |
| Sets of a Venn diagram | 20 |

`tests/app/seed-size.test.ts` measures the seed of the largest document that these limits accept. The worst measured seed is 7.37 MB (47 % of the 15 MiB frame limit): 16 997 empty paragraphs and 22 000 empty table cells. A block costs 190 to 255 bytes in the seed, a plain table cell about 200, a table cell with every prop 289. The file limit bounds the sum: the worst case that the limits allow is about 9.2 MB (58 %). The test fails above 75 %.

### The check at open

`parse` then `serialise` then `parse` must give equal blocks. A difference is `risky` with the kind `unstable`, and a throw is `risky` with `failed`. The format keeps every document that it accepts, so each feature file gives `none`.

### Images

The image block is in the schema: props `url`, `name`, `caption`, `previewWidth`, `showPreview`, `textAlignment`, `backgroundColor`. `features.images` is true for `docs`, so the file panel (the upload tab only), the image buttons, and the upload are on. The page shows an image through `fetch` with the bearer token. An SVG gets a `data:` address and the four other types get a `blob:` address. The `url` of an image must match `asset:<32 hex>`. A `md` or `txt` page has no image.
