React shell and editor. It joins the relay client, the profile, and BlockNote.

| Module | Purpose |
|---|---|
| `App.tsx` | Reads the configuration, selects the profile with `config.editor`, creates the session, picks the view |
| `session.ts` | Non-React life cycle: `RelayClient`, browser hooks, seed, serialise, and the snapshot that the UI reads |
| `parse/` | `parseInWorker`: the parse of the file bytes, and the check at open, in a module worker with a time limit (`parse.worker.ts` is the worker) |
| `model.ts` | The names of the fragment and the meta map, `seedDocument`, `serialiseDocument`, the refusal mark |
| `CollabEditor.tsx` | One BlockNote editor bound to one `Y.Doc`. The app gives it a new `key` for a new document. |
| `menus.tsx`, `features.ts` | The menus, limited to `profile.features`. With `features.menus === false` no menu mounts. |
| `editorOptions.ts` | `profileEditorOptions` (the options of the headless editor of `model.ts`), `profileViewEditorOptions` (the options of every editor that a page shows, the collab editor and the read-only views: it adds `inputGuards`, so a view cannot lack the clipboard plugin), `profileDictionary`, `profileViewProps` (the floating controls that stay off), `isPlainText` |
| `plainClipboard.ts` | Copy, cut, and drag of a plain text profile: the exact text on `text/plain` and nothing else |
| `guards.ts` | Key guards (Tab does not indent under a block that cannot hold children, ArrowDown adds no block; in a plain text profile Tab inserts a tab character and Shift+Enter splits the block) and `structureRepair`, the repair of a local change |
| `paste.ts`, `pasteHandler.ts`, `pasteInsert.ts`, `pasteLimits.ts` | The paste handler of the editor: Markdown through the codec, HTML through the sanitiser, the place of the blocks, and the limits |
| `LocalView.tsx` | Plain text for a refused file, and the read-only view for a reader while no writer has opened the room |
| `StatusBar.tsx` | File name, connection state, users, notices |
| `i18n.ts` | English and French text, selected by `navigator.languages` |
| `saveRefusal.ts` | The text key of the notice for a file that the page does not push |
| `links.ts`, `LinkGuard.tsx`, `LinkToolbar.tsx` | Which link addresses the page opens, the guard for the editor and the plain text view, and the link toolbar |
| `colour.ts` | A stable colour for a user id |

## Life cycle

1. `App` builds the `Config`, looks up the profile, and calls `createSession` in an effect. The effect cleanup calls `destroy()`.
2. `createSession` makes the `RelayClient` with `onSeed` and `serialise`, attaches the browser hooks, and connects.
3. The UI does not show an editor until the current document has reached the state `synced`. It then mounts `CollabEditor` with `key={docId}`.
4. At an epoch change the client makes a new `Y.Doc` and emits `doc`. The session raises `docId`, so React unmounts the old editor with its undo history and binds a new editor after the next `synced`.
5. The editor is editable only when `status.editable` is true: a writer in the state `synced`. It is read-only for a reader and while the client reconnects.

## The shared document

| Name | Type | Content |
|---|---|---|
| `blocknote` | `Y.XmlFragment` | The blocks. Only BlockNote and `seedDocument` write it. |
| `meta` | `Y.Map<string>` | The `meta` record of the profile, and the keys `$refused`, `$check`, and `$accepted`. A key that starts with `$` is never profile meta. |

`serialise()` returns `null` for a refused document and for a locked one (see "The check at open"). It reads the Yjs data (`yXmlFragmentToBlocks` on a headless editor with the schema of the profile) and calls `profile.serialise(blocks, meta)`. It never reads the live editor, so every client writes the same bytes for the same document.

## The parse and its time limit

The seeder does not call `profile.parse` on the main thread. `parseInWorker(profileId, bytes, { timeoutMs })` starts a new worker for each parse and ends it after the answer.

- The worker does not answer in time: the page calls `terminate()` and the result is a refusal with the code `too-slow`. The limit is 60 s: a machine with a quarter of the processor still parses a normal file. The server gives a seed to another client after 90 s with no `UPDATE` (`SeedTimeout`), so the parse always ends first.
- The worker fails (an `error` event, for example out of memory): the result is a refusal with the code `internal`.
- The browser has no `Worker`: the result is a refusal with the code `internal`. Only the option `mode: "direct"` parses on the calling thread. The unit tests use it.
- The worker loads `profiles/parsers.ts`, not the editor schema. A browser build of `decode-named-character-reference` needs `document`, so `vite.config.ts` aliases it to its generic build, and `scripts/check-dist.mjs` checks the worker file.
- The browser tests set `parseTimeoutMs` in `window.__BLOCKNOTE_WOPI_TUNING` (only when `config.testHooks` is true). It also sets `maxUpdateBytes` (the frame limit of the relay client). A seed state above it makes the room refuse the file with `too-complex` (`seedWithinLimit`), so every user sees the text and nobody writes.

The checks before the parse are hard limits only (size, marker chain on a line, nesting, table size). They do not predict time.

## The check at open

A profile can have an optional `check` (see `profiles/README.md`). The seeder asks for it in the same call as the parse: `parseInWorker(id, bytes, { check: true })`. The worker answers the parse first, and then `{ check }`. The wrapper waits for both and returns `{ ok: true, blocks, meta, check }`. The time limit covers both. Only the seeder runs the check. Another client reads the stored result, so the result is the same on each client. A reader that opens the room before a writer (`SoloView`) does not run it.

| Result | When | What the page does |
|---|---|---|
| `none` | No change | Nothing. `seedDocument` writes no key, so a file with no change has the same seed as before the check. |
| `mild` | Content and structure stay, a detail of the look changes | The document is editable. A notice with the entries and a "Close" button shows to each user. |
| `risky` | Content or structure changes | The document is read-only for each user until a writer chooses "Edit anyway". |
| `unchecked` | The check passes the time limit after the parse (`too-slow`), the worker fails after the parse, or the check throws (`failed`) | As `risky`, with the reason "the editor could not check this file". |

The parse itself keeps its rules. A parse that passes the time limit is still a refusal of the page (`too-slow`).

The seeder stores a result other than `none` in `meta.$check` as a JSON text of `CheckResult` (`class`, `items`, `total`, or `class` and `reason`). The seed holds it, so it is not an edit. A stored value that the page cannot read counts as `unchecked`.

"Edit anyway" is `session.acceptChanges()`. A writer in the state `synced` sets `meta.$accepted` to `{"id","name"}` of the user. It is a normal update: the relay sends it, and the client pushes the file after it. The document is then unlocked for each user. A reader never sees the button, and `acceptChanges()` does nothing for a reader.

While the document is locked, `App` makes the editor read-only, the label is "Read-only", and `serialiseDocument` returns `null`. So nothing can write the file, also not from a faulty client.

| Notice | Cause | Action |
|---|---|---|
| `check-readonly` | A locked document | The entries (up to 5, then "and N more"), what the button means, and the button "Edit anyway" for a writer. A reader gets the text of the hint instead of the button. |
| `check-mild` | A mild result | "Close" |
| `check-accepted` | Another user set `$accepted` | "Close". The user that clicked sees no notice. |

The test hook: a browser test can drop the second answer of the worker (see `e2e/check.spec.ts`) to test `unchecked`.

## A file that the profile refuses

There are two kinds of refusal.

| Kind | Codes | Fact of | What happens |
|---|---|---|---|
| Refusal of the file | `too-large`, `not-utf8`, `too-deep`, `too-complex`, `invalid`, `newer`, `unsupported` | The file. Each client gets the same answer. | The seeder writes the code into `meta.$refused` and no blocks. Each client that sees the mark shows the file text read-only (`RefusedView`) with a message that names the reason. `serialise()` returns `null` for such a document, and the relay client then pushes nothing. |
| Refusal of the page | `too-slow`, `internal` | One page: its machine was too slow, or its worker failed to start, crashed, or is missing | The page writes nothing into the document. See below. |

A refusal of the page must not reach the room: a slow machine or a missing worker file (after a deploy) would make each user of the room read-only, and the healthy writers could not seed.

In `onSeed`, the page does this when the parse gives `too-slow` or `internal` (and the seed was not cancelled):

1. It keeps the code and the file text in the snapshot (`localRefusal`).
2. It calls `client.destroy()`. The client closes the socket with 1000 before `SEEDED`, so the server drops the seed and asks another writer. The page does not join again.
3. The UI shows `LocalView`: the file text read-only, the reason, and the line "This page is not connected to other users. It shows the file as it was when you opened it." The status label is "Read-only".

`onSeed` cannot throw instead. An error with no HTTP status closes the socket with 4000, and the client reconnects and seeds again, in a loop. The relay has no call that fails a seed and does not reconnect. A cleaner interface is an error class (for example `SeedGiveUp`) that makes the client close with 1000 and stay in the state `closed`, with the action `destroyed`.

A page that reads the file for a reader (`SoloView`) also shows a refusal of the page as text, and it is local by nature.

## The limits on the size of the result

The worker limit does not cover the seed and the render, which run on the main thread. `profiles/markdown/limits.ts` therefore checks the tree in the worker. A file above a limit is a refusal of the file with the code `too-complex`.

| Limit | Value | What it counts |
|---|---|---|
| `maxNodes` | 40 000 | Blocks, inline nodes that are not plain text, and table cells after the padding |
| `maxBlocks` | 17 000 | Blocks. A list item and its paragraph are two blocks. |
| `maxInlineNodes` | 4 000 | Inline nodes in one paragraph, heading, or table cell. The render of one block costs more than its count. |
| `maxInlineBytes` | 500 000 | Bytes that the inline leaves of the document carry: the address, title, and label of each link around a leaf, the `nest` chain, and the values of each atom |
| `maxTableCells` | 10 000 | Cells of one table after the padding |
| `maxTableAddedCells` | 2 000 | Cells that the padding of one table adds |

Each of the first three is at least twice the count of the largest normal file of the tests (the synthetic files of 235 KiB, the 55 feature files, the foreign corpus). `tests/markdown/limits-margin.test.ts` checks the margin. The time on the main thread grows faster than the block count. A file at the limit (for example 17 000 short paragraphs) can block the page for 20 to 40 s, and a normal file of 8 000 blocks needs about 8 s in Firefox. A lower limit would refuse a normal file, so the limits stay at twice the count of the largest normal file.

## No edit, no write

The tests measure it (`tests/app/no-edit.test.ts` in jsdom, `e2e/no-edit.spec.ts` in two browsers). What the app does for it:

- The seed makes an empty file one empty paragraph with the id `initialBlockId`, the block that an editor makes for an empty collaborative document. Without it, the editor would write the block at the first edit.
- The Markdown profile pads the rows of a ragged table at load. BlockNote repairs such a table at bind time, which wrote to the document.
- `inputGuards` consumes ArrowDown on a selected last block with no text. BlockNote answers that key with a new paragraph.
- The editor leaves out `uploadFile`, so a dropped or pasted file does nothing. The schema of the `md` profile has no image, video, audio, file, or toggle list block, and no underline or colour style.

## Paste

The editor option `pasteHandler` (BlockNote 0.57, `BlockNoteEditorOptions`) replaces the default handler. `createPasteHandler` in `pasteHandler.ts` runs only for an editable editor, so a reader and a writer that is not synced cannot paste. The order of the clipboard types is the order of BlockNote: `vscode-editor-data`, `blocknote/html`, `text/markdown`, `text/html`, `text/plain`, `Files`.

The handler never calls the default handler of BlockNote, and never calls `editor.pasteText`: both read Markdown or put text into HTML with no escape. The handler builds the blocks with its own code, and inserts plain text itself (`insertPlain`).

| Clipboard | Result |
|---|---|
| The selection touches a block with plain content (the schema says `content: "plain"`: code, math, HTML, front matter) | The text of `text/plain` goes in as it is, line breaks included. No other clipboard type counts. |
| The selection touches a table cell | The text of `text/plain` goes in as inline text. A line break becomes a line break of the cell. |
| `vscode-editor-data` with a mode other than `markdown` | One code block of `text/plain`, with no change. The language comes from the mode (`typescriptreact` gives `tsx`). The mode `markdown` goes through the codec. |
| `text/markdown`, or `text/plain` that has strong evidence of Markdown (`looksLikeMarkdown`) with no HTML | `profile.parse`, then the blocks go in at the selection. A text above 8 KiB goes to the parse worker (see below). A refusal of the codec gives a plain text paste and a notice. |
| `blocknote/html` or `text/html` | `prepareHtml` checks the size, the tags, the depth, and the table cells, lowers `colspan` and `rowspan`, and removes the media elements (the notice shows). `editor.tryParseHTMLToBlocks` makes blocks. `sanitise` then removes colours, alignment, and toggle headings, makes a table with no merged cell, moves the children of a block that cannot hold children to siblings, and makes a paragraph of a block type that the profile lacks. |
| `text/plain` with no strong evidence of Markdown | One line goes into the text of the current block. Several lines make one paragraph for each line. |
| The selection touches a literal target, and the clipboard has no `text/plain` | The `text/markdown` source goes in as plain text. Else the text of the HTML goes in (`textOfHtml`: an inert parse, a line end after a block element and for each `<br>`, a tab between table cells). With no text at all, the notice `paste-refused` shows. Only `Files` shows the media notice. `textOfHtml` keeps the text of `<pre>` as it is (line ends and outer spaces), skips an element with `hidden` or `display:none`, and calls the media notice when the HTML held an image or another medium (only for a plain text profile: the Markdown profile keeps its notice `paste-refused` for HTML with only an image). |
| Only `Files` | No block. The notice shows. |

`looksLikeMarkdown` needs strong evidence, and only for `text/plain` with no HTML. The evidence is one of: a code fence with a closing fence, a table with a delimiter row, a link or an image `[text](target)` whose target is an address or a path, or a task marker line (`- [ ] `, `- [x] `). A `[` directly after a word character (`a[i](y)`) and a target with a space are not a link. A heading, a list line, a numbered line, a quote line, emphasis, and inline code are no evidence, alone or together: shell scripts, YAML, diffs, logs, and chat text use them. A `text/markdown` type is always Markdown.

### The place of the blocks

`insertAtCursor` (`pasteInsert.ts`) deletes the selection first, also a selection that spans blocks. One pasted paragraph then goes into the text of the current block. Other blocks go: before the block when the caret is at its start, after the block (and its children) when the caret is at its end, in place of the block when it is empty and has no children, and before it when it is empty and has children. With the caret in the text, the block splits at the caret and the blocks go between the two halves. The marks and the links of both halves stay. The children of the block stay with the second half. A list that goes into a list item gives the items first half, pasted items, second half, all at one level.

### The limits of a paste

A paste never loses the text that the user pasted (a medium excepted) and never throws. After a paste, the document can be saved and opened again, so the paste keeps the limits of the open path (`profile.limits`; `pasteLimits.ts` keeps only the limits of the HTML and the recursion).

| Check | When | Value |
|---|---|---|
| Size of the HTML | Before the HTML parse | 1 MiB |
| Count of tags | Before the HTML parse | 120 000 (3 for each element of the limit below) |
| Elements, depth (a loop, no recursion) | After the HTML parse of the browser, before the parse of the editor | 40 000 elements, 80 levels |
| `colspan`, `rowspan` | Same | Lowered to 100 |
| Cells of one table | Same, and in `flattenTable` | `maxTableCells` (10 000) |
| Document with the pasted blocks | Before the insert | `maxBlocks`, `maxNodes`, `maxInlineNodes`, `maxTableCells`, and `maxNesting` of the open path, counted with the same rules (a list item counts its paragraph, a table counts its rows and cells). One pasted paragraph that merges into a paragraph counts the inline nodes of both. |
| Plain text in a table cell | Before the insert | The inline nodes of the cell plus one line break for each line break of the text. A code block or a math block counts no line break. |
| Size of a clipboard text | First, before any scan | `text/plain` and `text/markdown` above `profile.maxBytes` give the notice `paste-refused` at once |
| Recursion over pasted blocks | In `sanitise` and `withoutIds` | `maxNesting` + 20 |

When a rich paste breaks a limit, or when any step throws, the text of `text/plain` goes in with no format. A limit shows the notice `paste-plain`. An error that is not a limit (for example a parse that throws) shows the notice `paste-unreadable`. When that text does not fit either (above `profile.maxBytes`, more lines than the block limit leaves, or more line breaks than a table cell holds), or when the clipboard has no text, nothing goes in and the notice `paste-refused` shows.

The estimate cannot be exact, and typing or an edit of another user can break a limit too. The gate before a push (see "The gate before a push") is the backstop: it uses the real parse and the real limits.

### A long Markdown text

A text of more than 8 KiB goes to the parse worker (`parseInWorker`, no check, time limit 5 s). The editor stays usable. The handler saves the selection as Yjs relative positions, so edits of the user and of other users do not move it: a ProseMirror position does not survive, because `y-prosemirror` replaces the whole document at a remote change. When the result comes, the handler puts the selection back and inserts. The result is dropped with no notice when the editor is gone. When the editor is read-only or has lost the writer role, the notice `paste-refused` shows. When the position is lost, or the worker is too slow or refuses, the text goes in as plain text with the notice.

A drop of files shows the same media notice (`onDropCapture` in `CollabEditor`). The text of the notice (`mediaDropped`) is a `Notice` of the status bar with a "Close" button. A drop of HTML or text from another page still uses the default drop of BlockNote. `structureRepair` covers it.

### A plain text profile

A profile with `paste: "rich"` (`docs`) has a rich paste: the structure and the styles that the schema has stay in the document. The same limits as for the other profiles apply.

## The images and the rich paste of the `docs` profile

- **Display.** `AssetClient` (`assets.ts`) is made for each session (`session.assets`). `resolveFileUrl("asset:<id>")` fetches `GET /api/assets/<id>?room=<fileId>` with the bearer token, checks that the type of the answer and the first bytes agree on one of the four raster types, and makes an address. An SVG asset, or any other type, gives the missing image: the page never draws SVG bytes. The four raster types get a `blob:` address with the type from a fixed table, never the value of the header. The client keeps one address for each id, and `dispose` revokes each `blob:` address when the session ends. A 404, another failure, a wrong type, and each address that is not `asset:` and 32 lower-case hexadecimal characters give `MISSING_IMAGE` (a `data:` image, with no request). The image spec of `docs` gives the picture of a missing image an accessible text (`Missing image: <name>`). The parser of the profile accepts any address of at most 4096 characters, so that an old or foreign document opens and keeps its blocks. The headless editor and a view with no session use a placeholder resolver and never fetch.
- **Second upload.** `AssetClient.upload` keeps the bytes of each upload that succeeded (a `Blob` with its name) by asset id, in memory only. The sum is at most 100 MiB (`KEPT_BYTES`): a new entry that passes the bound drops the oldest entries first, and one entry above the bound is not kept. `session.ts` starts `createReuploader` (`reupload.ts`) at each `synced` state that follows a lost connection or a new document, never at the first `synced` of the page. A run does nothing for a read-only session. It walks the Yjs document (`assetIdsOf`), asks `HEAD` for each kept id that the document names (at most 4 requests at a time), and calls `AssetClient.reupload` after a 404 only. Each other status, and each failed upload, changes nothing and shows no notice. A call during a run makes one more run after it, so two runs never overlap. After a success, `AssetClient.onRestored` calls `redrawImages` (`images.ts`, set in `CollabEditor`): each image block of this id that shows the missing image resolves its address again. The client keeps no result for a failed load, so no cache entry needs a drop.
- **Media.** `sniff.ts` holds the media table (MP4 brands, WebM, Ogg, MP3, WAV, FLAC), `downloadName`, and `displayName`; it imports no editor code. `AssetClient.upload(file, kind)` takes `image`, `media`, or `file`; the last two send the `File` itself with `kind=` in the address and read the first 64 KiB only. `media(url)` refuses an answer whose `Content-Type` is not a media type of the table before it reads the body, then fetches with `res.blob()`, sniffs the bytes, and makes one `blob:` address for each id. At most two loads run at one time (`MEDIA_CAP`): a third load aborts the oldest load, `media(url)` gives "aborted" for it, and that block shows Play and Download again (not the error state), because the asset is good. `download(url, name)` gives an `application/octet-stream` blob to a short-lived `<a download>` and revokes the address after 10 s. The upload answer gives `used` and `budget`; the launch config gives `maxMediaBytes` and `assetBudget`. The reupload sends the kept `File` with `kind=file`, large bodies one at a time after the small ones, and tries again after a 429, a 503, or a network error (2 s; 5 times for a 503 or a network error, and 3 for a 429).
- **Eviction of a media address.** The client holds two media addresses at most (`MEDIA_CAP`, local addresses of an upload count too). A new address revokes the oldest address that does not play. "Plays" means a `play` event with no later `pause` or `ended` (`holdMedia`). When both addresses play, the oldest one goes too: the user asked for a third player, the evicted block goes back to "Play" (`onMediaEvicted`), and the memory stays at two bodies. A block that shows "Play" also shows "Download", for a reader too.
- **Retries of an upload (`sendQueued`).** A `media` or `file` upload of any size waits 2 s and tries again after a 503 or a network error, up to `UPLOAD_TRIES` (60, about 2 minutes), and after a 429 up to `BUSY_TRIES` (3). The server waits up to 45 s for a free large slot before it answers 429, so the 4 tries of a 429 give a slot about 3 minutes. `send` ends its own request (`AbortController`) when it has an answer with a status other than 200 and 201. This saves nothing in Chromium and Firefox over HTTP/1.1: they give the status to `fetch` only when the body is nearly or fully sent (measured), so each try of a 429 sends the whole file (4 tries: 4 times the size, 200 MiB for 50 MiB). The wait of the server before the 429 costs no bytes. A body above the image limit waits in one queue (`largeQueue`), so the large bodies of a drop, an upload, and a reupload go one at a time. An image upload never tries again after an error, but it is sent again after a restart of the uploads. A last 429 gives the notice `busy`. After the tries, `keepCancelled` keeps the block when the last error is a 503, or a network error while the page connection is down (`connected()` is false: the session is not `synced`) or `navigator.onLine` is false: it gives the id from the SHA-256 of the bytes (the id that the server gives), keeps the `File`, and calls the `onKeptLate` listeners. `session.ts` then starts a reupload run 1 s later when the connection is up (the block names the id by then), or at the next reconnect when it is down. The user sees no notice: the block shows as usual (a media file plays from the local copy). This needs `crypto.subtle` (a secure context) and a file within `KEPT_BYTES`; else the upload fails as for any other answer. When the connection of the page comes back (`synced` after a loss), `session.ts` calls `AssetClient.restartUploads(leftAt)` only when the relay did not resume the same room (the `join` mode is not `resume`) and the last close code is not 4421 (a room hand-off, HTTP works): each upload request of any kind that started before the loss ends and is sent again at once, with no notice (an image too, through `sendRestarting`). A request that started after the loss stays. A browser can keep the request pending for ever when a server answered early and then closed the connection under the body (measured in Chromium and Firefox). The page cannot measure the progress of a body, so a healthy upload that crosses a restart of the server restarts too. A network error with the connection up (a proxy that refuses the body) removes the block and shows the notice `network`; each other failure removes the block and shows its notice.
- **Reservation of pasted blocks.** `pasteFiles` (`images.ts`) keeps, for each editor, the blocks of the pastes in progress that it has not inserted yet. The count check of the next paste or drop adds them to the blocks of the document, so a second paste during the uploads of a first one cannot pass the limit of 200 media blocks. A reservation ends when its placeholder block is in the document, or when its insert failed, or when the paste ends. When a first file that replaced an empty paragraph fails, the next file goes after the block that was before that paragraph.
- **Drop and paste of files.** `takeFileDrop` and the paste handler call `pasteFiles` (`images.ts`). `pasteFiles` plans each file by its first bytes, asks `accept` (the count limits of the paste, with the planned block types) before it makes a block, checks the sum against the room of the store (a file of the same size as a kept upload counts as 0, because the store holds it), and then uploads the files one by one. A failed file leaves no block, the next file goes after the last block that stayed, and each failed file gives its own notice. A foreign `div[data-file-block]` in pasted HTML is read as a file block, and `resolveHeld` (`HEAD`) drops it when the room does not hold the address. The blocks read a `MediaHost` from `editor.resolveFileUrl.media` (`editorOptions.ts`).
- **Upload.** `createUploadFile` (`images.ts`) gives `uploadFile` to the collaboration editor. `AssetClient.upload` checks the size (10 MiB, the default of the server), the first bytes (PNG, JPEG, GIF, WebP; the file type of the browser does not count), and the pixel size from the header of a raster image (`imageSize`, no decode: above 16 384 pixels on a side or 50 000 000 pixels gives `image-dimensions`). The page does not accept an SVG image. `sniffImageType` finds an SVG from the first bytes only (a byte order mark, white space, comments, a doctype, and an XML declaration, then `<svg`), so a file that claims to be a PNG but holds SVG text is refused too. `AssetClient.check` then throws `image-svg`: the page never parses the SVG (no `DOMParser`), never draws it (no `<img>`, canvas, or `createImageBitmap`), and sends nothing. The refusal gives the one notice `image-svg` ("export the image as PNG") on each path: the file panel, a paste of a file, a drop, and a pasted `data:image/svg+xml` address (`resolveImageBlocks` sets `svg`, and the paste handler shows `image-svg` in place of the notice `dropped`). The failed upload removes the empty image block. The SVG that the page draws itself with Mermaid (after `cleanSvg`) goes through `mermaidSvgRefusal` (`diagramPng.ts`, with the style reader `diagramCss.ts`) before the PNG of a Word export: it permits `marker`, a `filter` that holds only `feDropShadow` with a small blur, `filter` values `none`, a local `url()`, `drop-shadow()` and `brightness()` with lengths of at most 20 px, and the style sheet of Mermaid (a lenient read: a property that the reader does not know is skipped, a part with no colon is skipped, `@keyframes` blocks go out, small geometry properties pass, a mask, a path, or a large size is refused). It reads which elements a rule with a layer reaches from the document (`querySelectorAll`), keeps the cost checks, and refuses `use`, `pattern`, `mask`, `image`, `foreignObject`, and each other `fe*` element. The conversion of a diagram for a Word export runs inside the measured draw of the breaker (`drawDiagramSvg`) with the render time limit. An `<img>` with a `data:` address is decoded (limit 5 s) and drawn on a canvas (twice the intrinsic size, 256 to 4096 pixels on the longest side) for the PNG of the export. Each refusal gives a notice (`ImageNotice`, keys `imageNotice.*`): `image-type`, `image-too-large`, `image-dimensions`, `image-svg`, `file-too-large`, `read-only`, `network`, `editor-mismatch`, `session`, `failed`, and `dropped` for a paste. A failed upload removes the empty image block that BlockNote inserted (the only block of a document becomes an empty paragraph).
- **File panel.** `UploadOnlyFilePanel` (`menus.tsx`) shows the upload tab only. `BlockNoteView` gets `filePanel={false}`. The download button of the toolbar is off: it opens the address in a new tab, and an SVG that opens as a page of our origin could run its script.
- **Drop.** `refuseFileDrop` stops a drop that holds a file with no `image/*` type (BlockNote would make the block type `file`, which the schema lacks) and gives the notice `image-type`. A drop of images goes to BlockNote, which calls `uploadFile`.
- **Copy and cut.** The default clipboard of BlockNote stays. `cleanCopyData` (on the `copy` and `cut` events of the wrapper) writes `asset:<id>` in place of each `blob:` address that this page made, in `blocknote/html` and `text/html`, and removes any other `blob:` or SVG `data:` value.
- **Paste.** `pasteRich` takes the clipboard in this order: `vscode-editor-data` (a code block), `blocknote/html`, `text/html`, image files, `text/plain`. HTML goes through `prepareHtml` (1 MiB, tag, depth, and table limits; `img` stays), `editor.tryParseHTMLToBlocks`, `resolveImageBlocks`, `sanitise`, and the profile itself: `profile.parse(profile.serialise(blocks))` repairs each prop that the shape does not know (a colour, an emoji, an alignment, a language) and applies the count limits. The whole document with the pasted blocks must pass `profile.parse` too. A limit that breaks gives the plain text and the notice `paste-plain`, or `paste-refused`. Plain text goes in as paragraphs and is never read as Markdown or HTML. The default handler of BlockNote is never called.
- **Images in a paste.** An `asset:<id>` stays when `HEAD /api/assets/<id>` of this file answers 200. An image `data:` address of the five types within the size limit becomes an upload. Every other address (`http`, `https`, `blob:`, a media address of Docs) is dropped with its block, and one notice tells the user: `imageNotice.dropped-remote` when an `http` or `https` image went out (it names the two ways to insert it), `imageNotice.dropped` for the other cases. At most 20 images go in with one paste. An image file of the clipboard takes the place of an image that the HTML named with an address that the page cannot use.
- **Paste into a cell, a code block, or a source.** `pasteRichLiteral` handles a selection in a table cell, a code block, a math block, an inline formula, or a diagram. The text of `text/plain` is the Markdown export of BlockNote there, so the handler reads the HTML first (`blocknote/html`, then `text/html`; `vscode-editor-data` keeps `text/plain`). A source takes `textOfBlocks`: the text of each block on its own line, with its spaces, and no line for a block with no text. A cell takes the inline content of the blocks (`inlineOfBlocks`): text with its styles, links, and inline formulas, with a hard break between two blocks. An image goes out and gives `imageNotice.dropped`. A table, a code block, a math block, a diagram, a divider, a page break, and nested children become text or go out, and give `paste-plain`. A limit (4000 inline nodes in a cell, the length of a formula, a math block, or a diagram) gives `paste-refused` and pastes nothing. With no HTML, the text goes in as it is; a cell drops one last line end.
- **Copy from a `docs` file into `md` and `txt`.** `prepareHtml` removes each image, video, audio, and file block and each page break from the internal HTML, with the children of the block, so no empty paragraph stays. It counts the media blocks: the `md` notice `mediaDropped` shows. A diagram becomes a code block with the language `mermaid`. A code block and a diagram go in a `pre`, because the editor collapses the white space of a `div`. MathML becomes the style `inlineMath` (inline) or a `mathBlock` (display), with the source once. A callout becomes a paragraph. In `txt`, a clipboard with `blocknote/html` gives `textOfBlocks` in place of the Markdown export, one line for each block and no line for an image.
- **Known BlockNote fault.** After a change, the side menu plugin looks for the block under the mouse. A block with a React node view (math, diagram) has no content element yet, so the plugin throws after the change is applied. `placeBlocks` ignores this one error (`isUndrawnBlockError`), because the change is valid. Check again at each BlockNote upgrade whether the plugin still throws, because the page must not swallow another error by this rule.

### The answers of the server

- `GET /api/file` 422 (`docs-invalid`, `docs-newer`, `docs-too-large`) and 409 `editor-mismatch`: `fileRefusalCode` gives the code, `onSeed` sets `localRefusal` with no text, destroys the client, and seeds nothing. `LocalView` shows one text for each code (`refused.<code>`) and no text of the file. A reader with no writer gets the same message (`SoloView`).
- `PUT /api/file` 422 gives `pushStopped: "invalid-document"` (notice `push-invalid`, with the copy of the text); 413 gives `file-too-large` (a `docs` page shows `fileTooLargeDocs`); 409 with the JSON code `editor-mismatch` gives `pushStopped: "editor-mismatch"` (notice `editor-mismatch`, with the copy of the text) and is not the stale epoch. A 409 with no such code keeps the wait for a reset.

For `profile.paste === "plain"` (`txt`) the handler takes `text/plain`, else `text/markdown`, else the text of the HTML. It does not parse Markdown, does not sanitise HTML, and does not use `looksLikeMarkdown`. VS Code data is not read. When `text/plain` is empty, `plainOfOther` reads `text/markdown`, then the text of `blocknote/html` or `text/html`. `insertLines` (`pasteInsert.ts`) puts the text in as a text editor does: the first line at the caret, each later line in a new paragraph with default props, and the rest of the caret paragraph after the last line. It makes all the lines with one replace step of one slice, and it gives each new block an id. The id plugin of BlockNote makes one step for each block with no id, and each step copies the list of blocks, so the time would grow with the square of the number of lines. A paste of 16 000 lines needs about 5 s in Chromium and 6 s in Firefox on the test machine. Every character stays: outer spaces, tabs, and empty lines. `\r\n`, `\r`, and `\n` split lines and do not go into the text. A clipboard with only a file inserts nothing and shows the media notice. A text above `profile.maxBytes`, or one that makes more lines than `limits.maxBlocks` allows, shows `paste-refused`. The page does not change NUL or any other character. A lone surrogate (`x\uD800y`) goes into the editor, and the save writes it as U+FFFD, because the file is UTF-8. The page gives no notice for it.

### Copy, cut, and drag in a plain text profile

The copy of BlockNote writes its Markdown export on `text/plain`: it adds an empty line after each line, writes `\<` for `<`, and loses a NUL. For a plain text profile the `plainClipboard` plugin (in `inputGuards`) handles `copy` and `cut` before it. `text/plain` gets `doc.textBetween` of the selection with `\n` as the separator: one line end for each line boundary, and none at the end unless the selection ends at the start of the next line. A hard break of old or remote data counts as `\n`. The plugin writes no other type (no `text/html`, no `blocknote/html`, no `text/markdown`), so another program and our own paste get the plain text. Cut removes the selection in one undo step. The plugin does nothing for an empty selection, and the Markdown profile does not get the plugin. The `clipboardTextSerializer` of the plugin gives the same text to a drag out of the editor, and a `dragstart` listener of the plugin removes the `text/html` that ProseMirror sets, so a drop target gets `text/plain` only. Every view of a plain text profile has the plugin, also the read-only view of a reader while no writer has the file open (`BlocksView`). A drag of selected text inside the editor moves the text with the slice of ProseMirror, and the bytes stay exact (Chromium and Firefox). In Chromium the real clipboard keeps a NUL and U+0001 (`navigator.clipboard`, Ctrl+C and Ctrl+V). Firefox gives no clipboard permission to the test, so the tests use synthetic clipboard data there.

## The editor of a plain text profile

- `profileEditorOptions` turns off the `link` extension when `features.links` is false (a typed address stays text) and the `trailingNode` extension for a plain text profile (a click below the text adds no line).
- `profileDictionary` gives an empty placeholder to a plain text profile. The other texts stay.
- The container of the editor has `data-profile`. `app.css` gives the `txt` editor a monospace font, `tab-size: 8`, and `white-space: pre-wrap`.
- `profileViewProps` passes `emojiPicker={false}`, `tableHandles={false}`, and `comments={false}` to `BlockNoteView` when `features.menus` is false. The formatting toolbar, the slash menu, the side menu, and the link toolbar are off in every profile (`FeatureMenus` mounts them). `filePanel` is `false` for each profile: the page mounts its own panel in `FeatureMenus` for a profile with images. The read-only views use the same props.
- Tab with an empty selection inserts `\t`. Tab with a selection does nothing. Shift+Tab runs the un-nest of BlockNote: it acts on a nested block (a remote client can make one) and does nothing on a block at the top level. Shift+Enter runs the handlers of Enter, so a block never holds a hard break. Ctrl+Shift+ArrowUp and Ctrl+Shift+ArrowDown move the line (a shortcut of BlockNote that the page keeps).
- Because Tab inserts a tab, a keyboard user leaves the editor with Escape, then Tab: Escape takes the focus out of the editor (BlockNote), and Tab moves it on. The collab editor has `aria-describedby` that points to a hidden element. The element always exists in that view. It holds the text `textEditorHelp` (English and French) while the editor is editable: "Tab inserts a tab. Press Escape, then Tab, to leave the editor." The read-only view of a reader (`BlocksView`) has no help element and no `aria-describedby`.
- `app.css` sets `unicode-bidi: plaintext` on each line of the `txt` editor, so a right-to-left line shows right to left, and a left-to-right line does not change.
- The estimate at page close counts a lone `\r` and a `\r\n` in a block as one line end each, as `serialise` writes them. When the broken limit is the line count, the notice is `saveRefusedLines`.
- The notice for a file with too many lines is `saveRefusedLines`.

## A profile that loads its schema later

A profile with a `load()` (the `docs` profile: its schema holds KaTeX and Mermaid) has no schema until `load()` ends. `App` calls it, shows the loading text, and makes the session after it ends. A profile with no `load` starts at once. When the load fails (a missing file after a deploy), the page shows the crash message with the reload button. `profileEditorOptions` adds the `tables` options when `features.richTables` is on, and `resolveFileUrl` when the schema has an image block: the `AssetClient` of the session when the view has one, else a placeholder that never fetches. `profileDictionary` merges `profile.extras.dictionary(locale)`. `FeatureMenus` adds `profile.extras.slashItems(editor)` after the filtered default items.

## Repair of a local change

`structureRepair` is a ProseMirror plugin (`appendTransaction`) in the `inputGuards` extension. A local transaction can nest a block under a block that cannot hold children (drag with the side menu, `moveBlocksUp` and `moveBlocksDown`, a change of the block type, an API call), or set a colour, an alignment, or a toggle. The plugin repairs it in the same transaction: the children go to the level of the parent, after it, and a bad prop goes back to its default. A transaction with the meta `y-sync$` (a remote change, a bind, an undo from Yjs) is never touched, so two clients cannot repair each other in a loop. The Tab guard and the nest button still prevent the common case. A table with merged cells is not repaired here: the paste handler never makes one.

## The gate before a push

The rule: the page never pushes a file that the open path of the profile would refuse. `createSession` wraps the serialiser (the `serialise` option of the relay client, which can return a promise). The wrapper serialises one time, and then asks `parse` (`parseInWorker`, no check, the time limit of the parse) for a verdict on the bytes. The main thread does not parse.

| Case | What the wrapper does |
|---|---|
| The document has no bytes (refused or locked) | Returns `null` |
| The room has nothing to save (`status.unsaved` is false) | No parse and no state. A file above `maxBytes` gives `null`. Else it gives the bytes: the server answers 202. |
| Bytes above `maxBytes` | No worker call. It throws `SaveRefused` with the code `too-large`. |
| The parse gives ok | Gives the bytes |
| A refusal of the file (`too-large`, `too-deep`, `too-complex`, `not-utf8`, `invalid`, `newer`, `unsupported`) | Throws `SaveRefused` with the code and the detail of the profile. The relay client counts a failed push. |
| A refusal of the page (`too-slow`, `internal`) | Gives the bytes: such a refusal says nothing about the file. |

The state is `ShellSnapshot.saveRefused` (`{ code, message }`, or `null`). The label is "Not saved", and the notice `save-refused` names the cause with `saveRefusalKey` (`saveRefusal.ts`): a file above the size limit, a paragraph or a table cell with too many formatted parts or links, a table that is too large, too many blocks or elements, a nesting that is too deep, and one generic text for an unknown code. Each text tells the user to undo the last change or remove content. The mapping reads the English detail of `too-complex`, so `tests/app/save-refusal-key.test.ts` uses the real refusals of the profile.

- Cache: the session counts the updates of the document (`docVersion`). The bytes and the verdict stay with the version, so a second call with no change serialises and verifies no more. A call during a parse gets the same promise.
- Recovery: while the state is set, a change of the document arms one timer with the push cadence (the quiet time of 2 s, at most 10 s after the first change). The timer calls `client.pushNow("shrunk")` when the room still has an unsaved change. A later ok verdict, also one from the early check, does not cancel the timer while the change is unsaved. The next call sees a new version, so it serialises and verifies again, and it pushes when the verdict is ok. There is no loop with no change. The client keeps its back-off after a failed push.
- Reset: the state resets when the page is not the syncer (with the newest verdict), on a `doc` event, and when a later verdict is ok. A verdict of an older version than the newest verdict changes no state and arms no timer. Two parses can run at the same time.
- Early check: after an edit, when this page is the syncer, the room has an unsaved change, and the page can push, a timer starts the same serialise and verify. The quiet time is `clamp(10 x the last serialise time on the main thread, 300 ms, 2000 ms)`, and 300 ms before the first measure. Each edit restarts the timer. The verdict goes into the cache of the version, so the push that follows serialises and parses no more. The early check never pushes and never starts without an unsaved change. A refusal sets the same state. While a parse runs, the next early check waits for its end.
- Hidden page: a page that becomes hidden still runs, so `pushNow("hidden")` takes the normal path (serialise, verify, push).
- Push at page close (`"unload"`): the relay client calls `serialise` in the same tick as `pushNow("unload")`, and a worker cannot answer in time. The session replaces `client.pushNow` for its own client and sets a flag around the call for `"unload"` only (no change in the relay). The wrapper answers at once, with no promise, in this order:
  1. Bytes above `maxBytes`: throws.
  2. A verdict exists for the current version: follows it.
  3. The newest verdict (of an older version) is a refusal: throws, because the estimate did not catch that document and cannot clear the new one.
  4. Else it counts the document with `brokenInSaved` (`pasteLimits.ts`): throws when a limit is broken, and gives the bytes when not. The limits are `profile.limits`. For a profile with `paste: "plain"` a hard break (`"\n"`) and a `"\r"` in a block count as one more block each (a `"\r\n"` counts once), because the file writes each as a line end. When the broken limit is `blocks`, the refusal of the estimate says "The file has more than N lines.", so the notice is `saveRefusedLines`. For a profile with `features.links === false` the count below does not apply. This count also adds one inline node for each `www.`, `://`, and mail address (`a@b.c`) of a text that has no code style, because the editor shows these as plain text and a parser makes links of them at the next open. It skips code and math blocks.
  A push at page close can lose an edit by rules 3 and 4. It never pushes a file that the early check refused.
- Cancel: when the document changes during a parse (a seed request replaces it), `verify` throws `SaveCancelled`. The client counts a failed push and tries again with its back-off. No verdict is set and no notice shows.
- Log: when the gate pushes after `too-slow` or `internal` with no verdict, it writes one `console.warn`.
- Limits: the estimate at page close does not see every case (for example 4100 `$a$` spans typed as plain text). A page close within the quiet time of an edit uses the estimate and not the parse.

The test hook `maxBytes` in the tuning object replaces `profile.maxBytes`.

## The status label

The relay client reports `status.unsaved` and `status.unacked` for each writer, also for a writer that is not the syncer.

| Label | Condition |
|---|---|
| Saved | `status.unsaved` is false and `status.unacked` is 0 |
| Saving | A local update has no ACK, or the last change is not stored |
| Waiting to save | The file push got a 409 and waits for a reset |
| Not saved | The file push stopped (401, 403, 413, 422), the server is unreachable (`status.pushUnreachable`), the gate refused the file (`saveRefused`), or a conflict, a stalled save, or a `reason` of the server blocks it |

The `aria-live` region is a separate hidden element. It keeps one text for "Saving" and "Saved", so a screen reader does not announce each push.

## Notices

| Notice | Cause | Action for the user |
|---|---|---|
| `discarded` | The client replaced a document that held changes that no push stored (`doc` event with `discardedChanges`) | "Copy my version" and "Close". It stays until the user closes it. The page never puts the text back. |
| `document-damaged` | Close action `document-damaged` | Reload the page |
| `update-too-large` | Close action `update-too-large`: one edit is above the frame limit of the relay client | "Copy my version" and reload. The client sent nothing of that edit. |
| `push-reopen` | `status.pushStopped` is `reopen-from-host` | Open the file again from the file manager. "Copy my version" |
| `file-too-large` | `status.pushStopped` is `file-too-large` (the host answered 413) | Remove content |
| `save-refused` | `ShellSnapshot.saveRefused` is set: the gate found that the open path would refuse the file | Undo the last change or remove content. The text names the cause. |
| `push-blocked` | `status.pushBlocked` (a 409) | None. The editor waits for a reset. |
| `push-no-write` | `status.pushStopped` is `no-write-session` (the push got 403: the session cannot write) | Open the file again from the file manager. "Copy my version" |
| `push-unreachable` | `status.pushUnreachable`: 3 pushes in sequence, or 30 s of pushes, failed with 5xx, 400, 404, or a network error. The next answer that is not a failure clears it. | "Copy my version". The page tries again with a back-off from 2 s to 60 s. |
| `conflict` | `conflict.inConflict`, with `reason` `host-changed` (or no reason), or `foreign-lock` | "Keep my version" and "Load the version of the host". A reader sees a text with no button. |
| `save-stalled` | `conflict.saveStalled`, or a `reason` that is not `host-changed` or `foreign-lock`. `data-reason` holds the reason. | See the table of reasons. "Copy my version" for `no-write-access`, `access-lost`, and `too-large`. |
| `reopen-from-host`, `fatal` | Close actions. After a 401 on the push, only `push-reopen` shows, and a failed seed (401 closes with `reopen-from-host`, 403, 404, and 415 with `fatal`) | A text for each case. `fatal` puts the technical message in a `<details>` element. |
| `paste-plain` | A paste broke a limit, and went in as plain text | "Close" |
| `paste-unreadable` | The editor could not read the clipboard content, and the paste went in as plain text | "Close" |
| `paste-refused` | A paste did not fit in any form | "Close" |
| `paste-selection` | The selection starts outside a table and ends in a cell | Select cells of one table only, or put the cursor in one cell. "Close" |
| `crashed` | The error boundary caught an error of the editor | Reload the page |

A page in the state `closed` shows no conflict notice and no conflict button.

The `reason` field of the `conflict-state` event and of `GET /api/file/conflict` gives the text (`src/app/saveReason.ts`). A server that sends no reason, or a reason that the page does not know, gives the generic text. The label is "Not saved" while a reason is set.

| `reason` | Text key | Controls |
|---|---|---|
| `host-changed` | `conflict` | Keep, load the host version |
| `foreign-lock` | `conflictForeignLock` | Keep, load the host version |
| `no-write-access` | `saveNoWriteAccess` | Copy my version |
| `access-lost` | `saveAccessLost` | Copy my version |
| `too-large` | `saveTooLarge` | Copy my version |
| `host-error` | `saveHostError` | None. The server tries again. |

"Copy my version" writes the text to the clipboard. When the browser refuses, it shows the text in a read-only text area that the user can select.

## Links

A link opens a new tab only for an absolute `http:`, `https:`, or `mailto:` address, always with `noopener` and `noreferrer`. For each other address nothing happens. `openLink` in `links.ts` is the only call of `window.open` for a link.

- `LinkGuard` wraps the editor, the read-only editor of a reader, and the plain text view of a refused file. It has capture listeners for `click` and `auxclick` on the root. Each event on an anchor gets `preventDefault` and `stopPropagation`. A `click` opens the address, also with Ctrl, Meta, or Shift, and also when the browser makes it from Enter on a focused link. An `auxclick` opens only for the middle button.
- The link toolbar is `GuardedLinkToolbar`. Its open button calls `openLink`, and it is disabled for an address that is not permitted. `BlockNoteView` gets `linkToolbar={false}`, and `menus.tsx` mounts `LinkToolbarController` with our component.
- `links.onClick` returns `true`, so the BlockNote click handler of the link mark never calls `window.open`.
- The anchor keeps the `href` of the document. `links.isValidLink` could blank the `href`, but it also drops a relative link at copy and paste. The guard stops the native action, so the `href` does not matter.
- Limit: the context menu of the browser ("Open link in new tab") acts on the `href` of the anchor. The page cannot cover it.

Other places in BlockNote 0.57 that can open an address:

| Place | How the rule holds |
|---|---|
| Click handler of the link mark (`window.open(href, target)`) | Replaced by `links.onClick`, and `LinkGuard` takes the click first |
| `OpenLinkButton` of the link toolbar | Not mounted. `GuardedLinkToolbar` has our button |
| Anchor of the link mark in the document (`target="_blank"`) | `LinkGuard` |
| `FileDownloadButton` (`window.open`) and the `<a href>` of the image, video, audio, and file blocks | The `md` schema has no such block, and `toolbarKeyAllowed` hides the file buttons when `features.images` is false. `LinkGuard` takes a click on the anchor if a profile adds the blocks. The download button would still bypass the rule: replace it before a profile enables files. |
| Link preview, comments, versioning | Not used in the page. `SourceWithPreview` has only a popup, no address. |

## Test hooks

The server sets `testHooks: true` in the launch configuration only in fake host mode. Only then:

- `window.__blocknoteWopi.client` is the relay client. The tests read `client.status` (`localUpdates`, `unsaved`, `unacked`).
- `window.__blocknoteWopi.editor` is the live editor (`CollabEditor` with `exposeEditor`). The tests read `editor.document`.
- The page reads `window.__BLOCKNOTE_WOPI_TUNING` (push interval, ping interval, back-off, `parseTimeoutMs`, `maxBytes`).

Otherwise the page does not read the tuning object and does not expose the client.

## Paste rules

- A code block, a formula source, or a diagram takes the text of the blocks only for the internal type `blocknote/html`. Any other clipboard gives `text/plain` as it is, and the text of the HTML only when `text/plain` is absent.
- A paste over a selection of cells (or from a cell to a place outside the table) goes into the first selected cell (`focusFirstCell`), and the other cells keep their content. A selection that starts outside a cell and ends in a cell is refused with the notice `paste-selection`.
- A profile with `paste: "plain"` takes `text/plain` as it is when the clipboard has it, also with the internal type.
- `removeBlockOf` removes only a medium block of our own form. A foreign wrapper keeps its text, and a caption stays as a paragraph. A dropped image of a `docs` paste keeps its caption as a paragraph.
