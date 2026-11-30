Playwright tests, in Chromium and Firefox, against the built app in the real Go binary with the fake WOPI host.

Run `npm run build` in `web/` first. The fixture builds the binary with the tag `webdist`.

A global setup (`global-setup.ts`) fails the run at once when `web/dist/index.html` is absent or older than a file of `src`, `index.html`, `vite.config.ts`, or `package-lock.json`. The suite does not build the page itself. Set `BN_E2E_SKIP_BUILD_CHECK=1` to skip this check.

| File | Test |
|---|---|
| `edit.spec.ts` | Open and edit a file, save in place, reload, a new zero-byte file |
| `no-edit.spec.ts` | No update and no write for each file of `tests/corpus/features`, for a read-only file and a mild file of the check at open, and, with `BN_CORPUS_DIR`, 10 foreign files. A file that opens read-only must also cause no write. |
| `check.spec.ts` | The check at open: read-only for each user with the message, "Edit anyway" for all users, a late writer, a reader, a mild notice, no notice, a check that does not end, French text |
| `paste.spec.ts` | Paste of Markdown text, plain text, HTML, and files, the notice, a reader. Each result must survive the codec. |
| `paste-rules.spec.ts` | The rules of a paste: VS Code text, plain-content blocks, the place of the blocks, the limits (table span, deep list), plain text that is not Markdown, a long Markdown text, a pasted `javascript:` link |
| `docs.spec.ts` | The `docs` profile: a new zero-byte file, the menus, the four additions from the slash menu (callout, math, diagram, page break), the callout emoji and colour, a merged and a coloured table cell, text colour and alignment, push and reload, each feature document (no write, no local update, live blocks equal the parse), the page policy for KaTeX and Mermaid (no violation, fonts from our origin), no KaTeX or Mermaid file for a `.md` or `.txt` page, hostile diagram texts, and the refusal notices in English and French |
| `docs-svg.spec.ts` | An SVG that a user inserts (file panel, paste, a file that claims to be a PNG, drop, pasted data address) is refused with one notice, no block, and no upload request; a script and an external reference in it run nothing and send no request (probe with a control request); an archive that holds an SVG asset shows the missing image; a PNG of 20000 by 20000 pixels is refused before the upload |
| `docs-paste-selection.spec.ts` | A paste over two cells that the mouse selected goes into the first cell (one undo); HTML pasted into a code block keeps `text/plain` |
| `docs-images.spec.ts` | The images of a `.docs` file: the upload by the file panel (upload tab only), by paste, and by drop; the four raster types, and an SVG that is refused with the notice; one asset entry for equal bytes; delete and undo; a reload, a second writer, and a reader (also a reader with no writer in the room); a foreign address that shows the missing image and makes no request; "no edit, no write" for an archive with images |
| `docs-image-preview.spec.ts` | The larger view of an image: open by the button, the keyboard, and a double press; close; a reader; a small or missing image; no change of the document |
| `bar.spec.ts` | The top bar: the large title, the file name in the bar after a scroll, the reading view, the menu, the circles of the users |
| `title-inset.spec.ts` | The left edge of the large title equals the left edge of the content in each view |
| `toc.spec.ts` | The side panel with the table of contents: open and close, the scroll to a heading, the active entry, a remote change, a narrow window, a closed toggle block, 10 000 headings |
| `heading-side-menu.spec.ts` | The side menu (plus and drag handle) is level with the first line of a heading of each level 1 to 6, in the `docs` and `md` profiles, for a wrapped heading, and for a nested heading |
| `docs-files.spec.ts` | The answers of the server in the page: a file that is not an archive, an archive with no `document.json`, the format 2, and an archive above the limit (message in English and French, no text, no write); a refused push (422, 413, 409 with the code `editor-mismatch`, 409 with no code); the limits of a server with small limits; the conflict flow of a `.docs` file |
| `docs-paste.spec.ts` | The rich paste of the `docs` profile: a callout of Docs in its three forms, hostile text and props, the Docs blocks that the schema lacks, structure and tables, the count limits, images in pasted content, and the clipboard of a copy of an image |
| `docs-draw-breaker.spec.ts` | The breaker for a hostile diagram: one freeze, then a notice for each diagram, no draw after a reload, the two buttons, a page that dies in the middle of a draw (closed 0.5 s and 1.5 s into the freeze: both leave a dead mark), another file that draws as normal, a second tab, a slow diagram that a second user adds, 20 normal diagrams under machine load with no trip (the stall limit and the budget of the breaker, and the wait, are multiplied by the measured speed factor of the machine), a page with no local storage (a click draws one diagram), the budget (8 spinning diagrams and 8 real mindmaps, then a quiet load), a code chunk that loads slowly (no trip), the choice to draw again (no trip after it), and a dead mark that trips an allowed document. |
| `docs-cost.spec.ts` | The cost of the worst accepted `.docs` documents (most formulas, formulas of the largest size, most math blocks, diagrams of the largest size, 17 000 callouts, the largest coloured table, and 17 000 paragraphs as the reference): the editor must show within a time bound, a key press must show in the text, and each document just above a new limit must open as text with the notice. Marked slow. Each time bound (editor ready, key press to text) is multiplied by the speed factor of the machine; node and markup counts stay exact. It prints the speed factor (`MACHINE ...`) and the measured times (`COST ...`). |
| `txt.spec.ts` | The `txt` profile: an edit changes only its line (LF, CRLF, CR, mixed, byte order mark, no final newline), Enter, Backspace, Shift+Enter, Tab, literal Markdown and addresses, no style shortcut, no menu, the view, paste rules, control characters, two users, a reader, refused files, a zero-byte file, a paste of 16 000 lines, no emoji picker, the text direction, select all and type, the French notice |
| `txt-clipboard.spec.ts` | The `txt` profile: copy, cut, and paste keep the bytes (synthetic and real clipboard), what copy puts on the clipboard, the real clipboard and NUL, a drag inside the editor (`text/plain` only), a reader with no writer in the room, and the Markdown copy that stays |
| `txt-no-edit.spec.ts` | For each file of `tests/corpus/txt-features` and, when `tests/corpus/txt-real` exists (or `BN_TXT_CORPUS_DIR`), each foreign file: no update, no write, no check notice, and the blocks of the live editor write the exact bytes of the file |
| `bind.spec.ts` | The blocks of the live editor after the bind equal the blocks of the parse, for each feature file and, with `BN_CORPUS_DIR`, each foreign file under 120 000 bytes |
| `network-guard.spec.ts` | The guard of the fixture: a request to a foreign host (a probe on `127.0.0.2`) fails and the probe gets no hit, for the fixture context and for `browser.newContext()`; a request to the local probe reaches it |
| `save-limit.spec.ts` | A file above the size limit is not pushed (also at page close), the next push works when the file is small again, and a file that grows at save shows no state before an edit |
| `save-gate.spec.ts` | The gate with the timing of production: a hidden page goes through the check, a page close after a paste that the open path refuses, the early check, an edit after an undo of a refused change, 4100 lines in a code block and a math block, and a clipboard text above the size limit |
| `large-edit.spec.ts` | One edit is one frame: two writers, a paste of 16 000 lines in a `.txt` file and of 4000 list items in a `.md` file (both updates are above 1 MiB), and both pages and the host file keep every line |
| `collab.spec.ts` | Two writers, a reader, three pages at the seed |
| `connection.spec.ts` | Loss of the connection and recovery |
| `notices.spec.ts` | Token warning, conflict choices, server restart |
| `standalone-host.spec.ts` | Kill and start of the server with a standalone fake host |
| `refused.spec.ts` | A file that the profile refuses (the refusal is shared by each user), and the worst refused input of the node limits |
| `page-refusal.spec.ts` | A refusal of the page (worker 404, time limit): a local view for this page only, and a healthy writer seeds |
| `slow.spec.ts` | A file that needs too much time to convert, and the worker |
| `features.spec.ts` | Menus, Tab, ArrowDown, dropped files, shortcuts |
| `locale.spec.ts` | French and English, a page with no session |
| `links.spec.ts` | A click on a link opens a new tab only for `http:`, `https:`, and `mailto:` |
| `close.spec.ts` | A tab that closes after the last key |
| `close-guard.spec.ts` | The `beforeunload` handler and confirmation: present while an edit is not stored, absent after the save, with no local edit offline, and for a reader |
| `status.spec.ts` | The `aria-live` region, and the label of a writer that is not the syncer |

## Rules

- `docsHelpers.ts` holds the helpers of the `docs` specs. `docsHostBytes` builds the bytes that the fake host holds for a `.docs` file: a real ZIP archive (`info.json`, `document.json`, and the assets that the test names), made with `fflate` by `tests/helpers/docsArchive.ts`. `documentOfHost` and `archiveEntries` read an archive back. The file also has valid images of the four raster types (`pngBytes`, `GIF_BYTES`, `JPEG_BYTES`, `WEBP_BYTES`), `svgBytes`, `useBomb`, and `bigPngBytes` (a real PNG of any size, small in bytes), the helpers that send an image by paste (`pasteWithFiles`), by drop (`dropFiles`), and by the file panel (`slash`, `uploadInPanel`), and the readers of the shown images (`shownImages`) and of the image blocks (`imageBlocks`).

- `machineFactor` (in `helpers.ts`) runs a fixed workload in the page and gives the factor, from 1 to 4, by which a test multiplies a time limit that depends on the speed of the machine. A fast machine keeps the exact limit. Use it for time limits only.
- `txtHelpers.ts` holds the helpers of the `txt` specs (corpus cases, exact host bytes, the lines of the live editor, the bytes that the live editor writes). `helpers.ts` has `reserialiseWith`, `expectSurvivesCodecWith`, and `featureFilesIn` for any profile.
- One server for each worker. Each test uses its own file name (`uniqueName`), so each test has its own room.
- The server runs with a short save schedule (`FAST_SAVE`): the host copy follows within a fraction of a second. The default is up to 60 s, and 10 s after the last client leaves.
- The pages run with short timers (`tune`): file push every 250 ms, ping every 500 ms.
- Chromium and Firefox keep an open WebSocket when a context goes offline. `controlSockets` puts the socket behind a switch for both.
- The fake host keeps its files and its access tokens in memory. A restart of the server empties them, so a page that survives a restart cannot load the file again. The restart test checks the offline state and the notice. With a standalone host (`startFakeHost()`, `startServer({ host })`) the host keeps both: `standalone-host.spec.ts` kills and starts the server, and the page works again. See `web/README.md`.
- The fixture aborts each request to a host other than `127.0.0.1` and `localhost` (`blockForeignRequests`). It covers `page`, `context`, and `browser.newContext()`. `watchForeign` still lists such a request, and each content security policy violation.
- `openWithTokenLifetime` uses the `ttl` parameter (seconds) of the fake launch.
- The test hooks need `testHooks` in the page configuration: the fake host mode sets it.
- `close.spec.ts` uses the timers of production. The 100 KB file has a known rest risk: a push above 60 000 bytes cannot leave with the closing tab, so only the 2500 ms case runs for it.
