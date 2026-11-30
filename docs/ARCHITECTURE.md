# Architecture tour

A compact map of how `blocknote-wopi` fits together: the trust
boundaries, the request flow, the package layout, the page, the file
formats, the save model, the restore, the lock lifecycle, and the
session model. This document describes what the code, as built,
does. The wire protocol is in [`docs/PROTOCOL.md`](PROTOCOL.md). The
operator guide is in [`docs/DEPLOYMENT.md`](DEPLOYMENT.md). Several
replicas are in [`docs/HIGH-AVAILABILITY.md`](HIGH-AVAILABILITY.md).

## What the service does

The service makes BlockNote a WOPI editor for La Suite Drive. A user
opens an `.md`, `.txt`, or `.docs` file in Drive. The editor loads in
the browser. Several users edit the same file at the same time. The
file body stays in Drive. The service keeps no file on its own disk.

One Go binary serves every request on one port. It embeds the page, a
React app, with `go:embed`.

Three parties meet in the service. Each one has its own trust level.

| Party | Trust | Why |
|---|---|---|
| The WOPI host (Drive) | Trusted for the identity of the user and for the file bytes, after the proof and the allow list. | The service calls the host with a signed request. It reads the allowed host origins from `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS`, and it does not start when an entry is not a valid `scheme://host[:port]` origin. |
| The browser page | Trusted with the session token only. | A page can send any update and any file push. The server checks the session, the editor, the schema, and the sizes. |
| The file content | Not trusted. | A file can be hostile. The page parses it in a worker, applies hard limits, and refuses what it cannot keep. |

Three rules follow from these levels:

- The browser never talks to the host. Every WOPI call runs from the
  Go server and carries the proof signature.
- The relay never sees the WOPI access token. It moves Yjs updates and
  does not read them.
- The server never reads the blocks of a `.md` or `.txt` file. The
  browser serialises the document. The server holds the bytes and
  writes them to the host.

## Request flow

```
Drive ── GET /hosting/discovery ──────────────────────────────> Go binary (internal/discovery)
Drive ── iframe form POST /launch?WOPISrc=... (form: access_token, access_token_ttl) ──> POST /launch
Browser <── index.html with #mw-config (session JWT inside) ───── POST /launch response
Browser <── static files (go:embed of web/dist) ───────────────── GET / and GET /assets/...
Browser ── WebSocket /ws?room=<fileId>, first frame JOIN (session JWT) ──> Go binary (internal/relay)
Browser ── GET/PUT /api/file, /api/assets (bearer: session JWT) ──> Go binary (internal/fileapi)
Go binary ── CheckFileInfo / GetFile / Lock / RefreshLock / PutFile / Unlock, proof-signed ──> Drive {WOPISrc}
```

One repository, two parts, one binary:

```
/web      TypeScript React SPA (Vite)
          BlockNote 0.57, Yjs, y-prosemirror; the relay client,
          the three profiles, import and export
/internal Go packages
          discovery, launch, session, WOPI client and Drive profile,
          file API, room save and lock orchestrator, relay, the .docs
          codec, peer routing
/cmd      blocknote-wopi (the service) and fakewopi (a test host)
```

Every request lands on one process, on one port
(`BLOCKNOTE_WOPI_LISTEN_ADDR`). One `http.ServeMux` routes the request.
`internal/httpserver` builds the mux and `internal/app.NewService` adds
the other routes.

| Route | Handler package | Notes |
|---|---|---|
| `GET /healthz` | `internal/httpserver` | Readiness. 200 `ok`. From the start of a shutdown, the listener is closed, so a check gets a refused connection. |
| `GET /hosting/discovery` | `internal/discovery` | The WOPI discovery XML. It publishes the public parts of the proof key. |
| `POST /launch` | `internal/launch` | Checks the access token live, mints the session JWT, serves `index.html` with the page configuration injected. |
| `GET /ws` | `internal/relay` | The WebSocket of the relay. |
| `GET /api/file`, `PUT /api/file` | `internal/fileapi` | Load and push of the file bytes (for `docs`, the bytes of `document.json`). |
| `GET /api/file/conflict`, `POST /api/file/conflict/resolve` | `internal/fileapi` | Conflict state and its resolution. See "Lock lifecycle and conflicts". |
| `POST /api/assets`, `GET /api/assets/{id}` | `internal/fileapi` | Upload and download of the assets of a `.docs` file. |
| `/` | `internal/httpserver` | The embedded page. A path with no file extension gives `index.html`. A path with an unknown extension gives 404. |
| `/fakewopi/*` | `internal/fakehost`, `internal/app` | Mounted only in the fake host mode. See "Test pyramid". |

The routing middleware of `internal/peers` wraps `/ws` and each
`/api/` route. It forwards a request to the owner replica of the file
that the `room` query parameter names (see "Several replicas").

Every answer that serves the page sets the security headers of
`internal/pageheaders`.

### From Drive to the page

1. **Discovery.** Drive reads `GET /hosting/discovery`. The XML holds
   one app (`BLOCKNOTE_WOPI_APP_NAME`). The app has one `edit` action
   for each extension of `BLOCKNOTE_WOPI_EXTENSIONS`, and each action
   points to `<PUBLIC_URL>/launch`. The XML also holds the current and
   the old proof key.
2. **Launch.** Drive posts a form to `POST /launch?WOPISrc=<url>`.
   The form has `access_token` and `access_token_ttl`. The handler
   refuses a `WOPISrc` whose origin is not in the allow list (403).
   The path of the `WOPISrc` must end with `/wopi/files/<id>`, with no
   empty, `.`, or `..` segment, no percent-encoded character, no user,
   no query, and no fragment. The id has 1 to 64 characters from
   `a-z`, `A-Z`, `0-9`, `_`, and `-`. Each other form gives 400. The
   handler calls `CheckFileInfo` with the access token. A rejected
   token gives 403. Any other failure of the host gives 502.
3. **Editor choice.** `internal/editors` maps the extension of
   `BaseFileName` to an editor: `md`, `txt`, or `docs`. A file with
   another extension gets 415 and no session.
4. **Session.** `internal/session` mints the session JWT. The handler
   writes the page configuration into `index.html`, in the element
   `<script type="application/json" id="mw-config">`. The answer has
   `Cache-Control: no-store`. See "Session JWT model".
5. **Page start.** `web/src/main.tsx` reads the configuration
   (`web/src/config.ts`) and `App.tsx` selects the profile from the
   `editor` key. The page then makes a `RelayClient`.
6. **Socket JOIN.** The client opens `/ws?room=<fileId>` and sends
   `JOIN` as the first frame. The relay checks, in this order: the
   protocol version (4426), the token (4401), the replica that owns the
   file (4421), the `WOPISrc` of the room (4403), then the editor and
   the schema. The room then applies the limits of connections, also
   the limit for one user in one room (1013). A failure closes the
   socket with a code from `docs/PROTOCOL.md` section 15. The relay
   then sends `WELCOME`.
7. **Seed.** A room with no history needs a seed. The first writer is
   the seeder. The relay sends `SEED_REQUEST`. The seeder page loads the
   file with `GET /api/file`, parses it in a worker, builds a Yjs
   document, and sends it as one update. Other pages get the replay.
   A room can also start from the document of a page. See "Restore".
8. **Edits.** Each edit is one `UPDATE` frame. The relay logs it, sends
   an `ACK` to the sender, and sends an `ENTRY` to the other pages.
   The relay does not read the update.
9. **File push.** The syncer is one writer, chosen by the relay. It
   serialises the document in the browser and sends the bytes with
   `PUT /api/file`. The route stores the bytes in the room manager, but
   only when the room holds a real edit.
10. **Save to the host.** `internal/room` saves the stored bytes to the
    host with `PutFile`, under a WOPI lock, after it checks the host
    version. See "The save model".
11. **Lock and conflict.** The manager keeps one deterministic lock for
    each file. A changed host file or a foreign lock puts the room in
    conflict. See "Lock lifecycle and conflicts".

## Package map

**Go, `internal/`:**

| Package | One-line role |
|---|---|
| `config` | Loads and validates every `BLOCKNOTE_WOPI_*` variable into one `Config`. |
| `proof` | Owns the RSA proof key set: load or generate and persist, PEM injection, public parts for discovery, request signing. |
| `discovery` | Renders and serves the WOPI discovery XML. |
| `editors` | Maps a file extension to an editor name, and holds the largest join schema of each editor. |
| `wopiclient` | The signed WOPI HTTP client: `CheckFileInfo`, `GetFile`, `PutFile`, `Lock`, `GetLock`, `RefreshLock`, `Unlock`, `UnlockAndRelock`. |
| `hostadapter` | Every Drive-specific WOPI quirk (status mapping, the item version header, the save and lock timing constants) behind one profile. |
| `session` | Mints and verifies the session JWT. HS256-signed, with the WOPI access token sealed inside with AES-256-GCM. |
| `launch` | `POST /launch`: validates the access token, mints the session, serves the page with the configuration injected. |
| `pageheaders` | The Content-Security-Policy and the other security headers of each answer that serves the page. |
| `fileapi` | The file REST API and the asset routes: load, push, conflict, upload, download. |
| `docsfile` | Reads and writes the `.docs` ZIP archive. It also holds the asset store, the image and media checks, and the codec that the room uses to pack and unpack. |
| `room` | The save and lock orchestrator: one `Manager` per process, one room state for each open file. It also holds the restore proof and the handoff of a room. |
| `relay` | The Yjs relay over WebSocket: join, rooms, log, seed, restore seed, snapshot, syncer, awareness, events, limits. |
| `peers` | Several replicas: the rendezvous-hash owner function, the peer sources (DNS, static list, file), the health probe, and the routing middleware. |
| `httpserver` | Builds the `http.Server`, the health route, and the static page handler. |
| `app` | Wires every package into one `*http.Server` and one `Service` with an ordered shutdown. It also holds the handoff driver and the fake host mode. |
| `fakehost` | The fake WOPI host of the browser tests, with the test endpoints. |
| `wopitest` | An in-memory WOPI host that mimics the status codes and the lock rules of Drive, for tests and for the fake host. |
| `relay/relaytest` | A small test client of the relay protocol. It shares no code with `internal/relay`. |

**Commands, `cmd/`:** `blocknote-wopi` is the service. It also has the
flag `-healthcheck` for the container. `fakewopi` runs the fake host as
its own process.

**TypeScript, `web/src/`:**

| Area | One-line role |
|---|---|
| `main.tsx`, `config.ts` | Entry point and the typed page configuration. |
| `app/` | The React shell: `App.tsx`, the session life cycle (`session.ts`), the editor (`CollabEditor.tsx`), the menus, the paste handler, the status bar, the side panel, the guards, the asset client (`assets.ts`), and the file menu (`file/`). |
| `app/parse/` | The parse in a module worker with a time limit. |
| `relay/` | The client of `docs/PROTOCOL.md`. No React. |
| `profiles/` | One profile for each file type: `markdown/`, `txt/`, and `docs/`. |
| `import/` | The import of Markdown and Word files into blocks of the `docs` profile. |
| `export/` | The export of `docs` blocks to Markdown and Word files. |

The tests of the page are in `web/tests` (Vitest, some with a real Go
server) and in `web/e2e` (Playwright, with the fake host).

## The page

The page holds all knowledge of the file formats. The server holds the
bytes only, except for the `.docs` archive.

### The relay client

`web/src/relay/client.ts` holds `RelayClient`. It owns the socket, one
`Y.Doc` for each epoch, the replay, the seed, the push of the file, and
the awareness. `frames.ts` encodes and decodes each frame with `lib0`.
`pack.ts` merges whole Yjs updates into frames below the size limit and
never cuts an update. `browser.ts` sends the last edits when the page
becomes hidden or unloads, and it asks for a confirmation at
`beforeunload` only while the page holds an edit that the server did
not store.

The states are `idle`, `connecting`, `solo`, `waiting`, `seeding`,
`replay`, `synced`, `reconnecting`, and `closed`. The editor is
editable in `synced` only, and only for a writer.

`web/src/app/session.ts` joins the client, the profile, and the
editor. It starts the seed (`GET /api/file`, then the parse), gives the
client the function that serialises the document, and holds the notices
that the UI reads. The page pushes the file 2 s after the last change,
and at the latest 10 s after the first change that no push covers.

### The profile interface

`web/src/profiles/types.ts` defines `Profile`. The editor layer uses
only this interface. A profile holds:

- `id`, `extensions`, `editor`, `schemaVersion`, and `maxBytes`. The
  editor name and the schema version go in `JOIN`.
- The BlockNote `schema`, the `features` that the menus can offer, the
  `paste` mode, and the `limits`.
- `parse(bytes)`. It never throws. A failure gives a typed error code,
  and the file then opens as read-only text.
- `serialise(blocks, meta)`. It is deterministic and never throws.
- An optional `check(bytes)`, an optional `load()` for a schema that
  needs big libraries, and optional `extras` (slash menu items and
  dictionary sections) that exist after `load()`.

`web/src/profiles/index.ts` lists the profiles.
`web/src/profiles/parsers.ts` lists the parse step of each profile
with no editor schema. The parse worker loads only that module.

### The three profiles

| Profile | File | Stored form | Notes |
|---|---|---|---|
| `md` | `.md` | The Markdown text, as bytes. | `remark` parses it. The codec keeps the byte order mark, the line ends, and the soft line breaks. The limit is 1 MiB. |
| `txt` | `.txt` | One paragraph for each line. | No style, no link, no menu. The envelope keeps the byte order mark, each line end, and the final newline. The limit is 256 KiB. |
| `docs` | `.docs` | `document.json`: a JSON envelope with the blocks. | Headings, lists, tables, callouts, math, diagrams, images, video, audio, and files. The page holds `document.json`. The server packs the archive. The limit of `document.json` on the page is 2 MiB. |

For `md` and `txt`, the file is the bytes that the profile writes. The
profile reads a file and writes it again with the same bytes when no
user edits it. For `docs`, the page writes a canonical `document.json`
with a fixed key order. The `docs` profile loads KaTeX and Mermaid
lazily, so a `.md` or `.txt` page loads neither.

### The shared document

`web/src/app/model.ts` names the two shared types of the `Y.Doc`. The
fragment `blocknote` holds the blocks. The map `meta` holds the file
facts of the profile and the keys `$refused`, `$check`, and
`$accepted`. A key that starts with `$` is never profile data.

`serialiseDocument` reads the Yjs data on a headless editor. It never
reads the live editor, so each client writes the same bytes for the
same document. It returns `null` for a refused or a locked document,
and the relay client then pushes nothing.

### Guards on hostile content

The page treats each file and each paste as hostile input.

- **Parse in a worker.** `app/parse/` parses in a module worker with a
  time limit. A parse that passes the limit ends in a refusal of the
  page (`too-slow`) that stays local to that page.
- **Hard limits.** Each profile has a `limits.ts`: size, nesting,
  blocks, elements, table cells, and inline bytes. The `docs` profile
  adds limits for formulas, diagrams, and media blocks. A file above a
  limit is a refusal of the file. Each user then sees the text,
  read-only, and nobody writes.
- **The check at open.** Each profile can check that a read and a write
  keep the content. A `risky` result locks the document read-only until
  a writer chooses "Edit anyway". A `mild` result shows a notice.
- **No edit, no write.** A page that only reads a file must not change
  it. The seed makes no edit, and the server stores a push only when
  the room holds an edit. See "The save model".
- **Links.** `app/links.ts` opens only absolute `http:`, `https:`, and
  `mailto:` addresses, with no opener and no referrer.
- **Paste and drop.** The paste handler (`app/paste*.ts`) never calls
  the default handler of BlockNote. It sanitises HTML, removes media,
  and applies the limits of the open path.
- **Assets.** The page finds the type of an image or a medium from the
  bytes (`app/sniff.ts`, `app/assets.ts`). It refuses an SVG image,
  loads no image from another address, and checks the pixel limits.
  The server repeats each check.
- **Formulas and diagrams.** KaTeX runs in a worker with `trust` off
  and a bound on macro expansion. Mermaid runs with
  `securityLevel: "strict"` and a sanitiser. Both are drawn only near
  the visible part of the page, with a cost budget and a breaker
  (`profiles/docs/drawMarks.ts`) that stops a source that freezes the
  page. A diagram source and a formula source have size limits.
- **No foreign origin.** The page makes no request to another origin.
  `web/scripts/check-dist.mjs` checks the build, and the strict
  Content-Security-Policy of the server blocks the rest.

### Import and export

`web/src/app/FileMenu.tsx` offers the file actions. Print is available
in each profile. The `docs` profile also offers the export to Markdown
and to Word, and, for a writer, the import of Markdown and Word files.

- `web/src/import/` holds pure modules that read text or bytes and give
  blocks in the shape of `document.json`. `importMarkdown` uses the
  Markdown codec. `importDocx` checks the ZIP, converts it in a worker
  with `mammoth`, and maps the HTML to blocks. A file above a bound is
  refused with a reason. Content is never cut in silence: the import
  reports each loss.
- `web/src/export/` holds pure modules that write blocks as a Markdown
  text or as a Word file (`docx`). Each element that the export writes
  in another form is reported as a loss.
- `web/src/app/file/transfer.ts` joins the import and the export with
  the editor, the asset client, and the notices.

## File formats and version numbers

Each format and protocol has a version number. The rule for a change
of a number is in `CLAUDE.md`, section "Version numbers".

| Item | Where the code defines it | Value |
|---|---|---|
| `format` of `info.json` | `ArchiveFormat` in `internal/docsfile/archive.go` | 1 |
| `format` of `document.json` | `DocumentFormat` in `internal/docsfile/archive.go`; `FORMAT_VERSION` in `web/src/profiles/docs/shape.ts` | 1 |
| `schema` of `document.json` | `SCHEMA_VERSION` in `web/src/profiles/docs/shape.ts` | 1 |
| Join schema of `docs` | `SCHEMA_VERSION` (same constant); the largest value that the server accepts is in `internal/editors/editors.go` | 1 |
| Join schema of `md` | `schemaVersion` in `web/src/profiles/markdown/index.ts`; `internal/editors/editors.go` | 1 |
| Join schema of `txt` | `schemaVersion` in `web/src/profiles/txt/index.ts`; `internal/editors/editors.go` | 1 |
| Relay protocol version | `protocolVersion` in `internal/relay/frame.go`; `PROTOCOL_VERSION` in `web/src/relay/frames.ts` | 1 |

### The `.docs` archive

A `.docs` file is a ZIP archive. `internal/docsfile` reads and writes
it. `docs/PROTOCOL.md` section 20 holds the full rules.

| Entry | Content |
|---|---|
| `info.json` | `{"format":1,"schema":<n>,"generator":"blocknote-wopi"}` |
| `document.json` | `{"format":1,"schema":<n>,"blocks":[...]}`. The page writes it. |
| `assets/<id>.<ext>` | The bytes of one image, one video or audio file, or one file. |

- The id is the first 32 hexadecimal characters of the SHA-256 of the
  bytes. A block names an asset with the text `asset:<id>`.
- The extension gives the class: `png`, `jpg`, `gif`, `webp` for an
  image; `mp4`, `m4a`, `webm`, `ogg`, `mp3`, `wav`, `flac` for a
  medium; `bin` for a file. There is no SVG asset.
- A host file of zero bytes is a new document.
- The writer is deterministic: sorted names, a fixed time, no extra
  field. The same content gives the same bytes.
- The reader refuses a `format` above 1 in `info.json` or
  `document.json` with the code `docs-newer`. The server does not read
  the blocks, and it does not compare `schema` with a maximum. It
  copies `schema` from `document.json` into `info.json`. The page
  refuses a `format` or a `schema` above its own number.
- The reader checks sizes, counts, names, and hashes. A bad file gives
  `docs-invalid` or `docs-too-large`. An asset that the server does not
  serve is a kept asset: the file keeps it, and the block shows a
  missing image.

### Join schema

`JOIN` carries the editor name and the join schema of the profile. The
server holds the largest schema of each editor in `internal/editors`.
The relay closes a `JOIN` with a schema of 0 or above that maximum. It
closes a `JOIN` with a schema below the schema of the room, and a
writer with a higher schema raises the room. This stops an old page
from deleting nodes that it does not know. The test
`web/tests/app/schema-version.test.ts` keeps the table of the server
and the profiles equal.

### Relay protocol version

The relay protocol has the version 1. `JOIN` carries it in its first
field. The relay reads it before the token and closes a `JOIN` of
another version with 4426.

## The save model

A browser serialises the document. The server holds the bytes and
writes them to the host. The server does not know the blocks of a
document.

```
BlockNote edit
      │
      └─ UPDATE frame ──> relay log ──> ENTRY to the other pages
                              │
      syncer page: 2 s after the last change, 10 s at most
      │  serialise in the browser (the profile writes the bytes)
      └─ PUT /api/file?room&epoch&pos&n ──> internal/fileapi
                              │  relay guard: epoch, position, "edit" record
                              └──> room.Manager keeps the bytes
                                      │
                                      ├─ 60 s throttle ──> WOPI PutFile
                                      ├─ 30 s idle flush ─> WOPI PutFile
                                      └─ last member leaves (10 s grace) ──> PutFile, then Unlock
```

- **The syncer.** The relay elects one writer as the syncer. It answers
  snapshot requests and pushes the file bytes. Its page serialises the
  document and sends the push. `docs/PROTOCOL.md` section 10 holds the
  rules for the push, for the positions, and for the status codes.
- **No edit, no write.** The relay records whether the history holds an
  accepted update that is not part of the seed. A push for a room with
  no such update gets 202 and stores nothing. A file that a user only
  reads keeps its bytes on the host.
- **The manager.** `room.Manager` keeps the pushed bytes for each room.
  It calls `PutFile` at most once every 60 s for a room
  (`hostadapter.ServerSaveInterval`). It saves early after 30 s with no
  new push. It saves again when the last page leaves, after a 10 s
  grace period, and then it unlocks. At shutdown it flushes each dirty
  room.
- **Version check.** Before each `PutFile`, the manager calls
  `CheckFileInfo` and compares the host version with the version that
  the room read or wrote last. A different version is a conflict.
- **Failed saves.** A failed save retries with a back-off of 1 s,
  doubled each time, up to 5 minutes. The room reports a stalled save
  after 60 s of failures.
- **The `docs` editor.** The page pushes `document.json` only. The
  server checks the envelope and the size, and it keeps the assets in
  an asset store of the room. At save time the manager asks the
  `docsfile` codec to pack the archive from `document.json` and the
  store. If the store is not loaded, the manager first reads the host
  file and merges its assets. An upload is not an edit. It does not
  make the room dirty.
- **Whole file.** Each save sends the whole file. A small edit in a
  `.docs` file with much media sends all of it.
- **Snapshots.** The relay compacts its log with a snapshot of the
  syncer. This concerns the memory of the relay, not the host file.

The relay log is in memory. The server writes no log to disk.

## Restore

A page that stays open holds its document. After a crash, a restart,
or a move of the room, the room can start again from the document of a
page. A room can then keep its epoch and does not seed from the host
file.

1. The page sends `JOIN` with its epoch, its instance, its position,
   its last host version, and a flag for unsaved content.
2. The relay asks the restore check for a writer whose epoch has the
   right form. `internal/app` wires the check to
   `room.Manager.VerifyRestore`. The check unseals the session token
   itself, because the relay never holds the access token.
3. The check calls `CheckFileInfo`. It passes only when the host
   version proves that the page holds all that the host file and the
   server hold. The manager keeps a record of its last successful save
   of each file for 24 hours, for at most 10 000 files.
4. A pass makes the page a restore seeder. It sends its full state as
   one update. The other pages merge with it.
5. A refusal, or no pass, ends in a normal seed from the host file with
   a new epoch. The page then shows its unsaved content as a copy.

A room with no epoch waits for the restore window
(`BLOCKNOTE_WOPI_RESTORE_WINDOW`) before it seeds from the file, so a
page with a good document can arrive first. The restore needs a fixed
`BLOCKNOTE_WOPI_SESSION_SECRET`. The manager does not write when
nobody has unsaved content, and not when the host already holds the
same bytes. `docs/PROTOCOL.md` section 8 and the section "Restore after
a crash or a restart" of `docs/DEPLOYMENT.md` hold the rules and the
limits.

## Lock lifecycle and conflicts

One deterministic lock value for each file: `blocknote-wopi-` and 16
hexadecimal characters of the SHA-256 of the file id
(`internal/room/lockvalue.go`). A restarted process or a second replica
recognises its own lock.

1. **Acquire.** Before the first save, the manager calls `LOCK`. A 409
   that already carries this lock value counts as success.
2. **Refresh.** The manager refreshes the lock every 10 minutes
   (`hostadapter.LockRefreshInterval`) while the room is live. If the
   lock expired, it takes the lock again.
3. **Conflict.** Two causes put a room in conflict: the host version
   differs from the version that the room knows (`host-changed`), or
   another editor holds the lock (`foreign-lock`). A conflict pauses the
   saves and the refreshes. The relay sends the event `conflict-state`
   to each page. `GET /api/file/conflict` gives the same state for a
   page that missed the event.
4. **Resolution.** A writer chooses with
   `POST /api/file/conflict/resolve` and `{"overwrite": bool}`. "Keep"
   (`true`) writes the held document, bound to the version and the lock
   that the user saw. "Reload" (`false`) drops the held document, sends
   the event `reload-required`, and the relay seeds again from the host.
5. **Other reasons.** `no-write-access`, `access-lost`, `too-large`, and
   `host-error` are not conflicts. They come with a stalled save.
6. **Token ladder.** Each WOPI call tries the token of the pushing user,
   then the tokens of other writers.
7. **Unlock.** When a room closes and is not dirty, the manager calls
   `UNLOCK`. If no token can unlock, the host lock expires by itself.

The reasons and the events are in `docs/PROTOCOL.md` section 13. The
operator summary is in `docs/DEPLOYMENT.md`, section "Save and host
errors". The host has no version check at `PutFile`, so a window stays
between the check and the write.

## Session JWT model

`internal/session` mints the token once, at `POST /launch`:

- **Claims:** file id, `WOPISrc`, user id, user name, `canWrite`, the
  editor, a unique `jti`, and an `exp` that matches the end of the WOPI
  access token, at most 10 hours from the launch.
- **Signing:** HS256. A signing key is derived with HKDF from
  `BLOCKNOTE_WOPI_SESSION_SECRET`.
- **Sealing:** the WOPI access token is an AES-256-GCM sealed claim. A
  second HKDF key seals it, and the file id is the additional
  authenticated data.
- **Statelessness:** the server holds no session table. A page that
  reconnects after a restart sends the same token. The secret must stay
  fixed for this.
- **One page, one session.** The `jti` makes each launch a distinct
  session. The relay replaces a dead socket of a session by its
  connection counter.
- **No renewal:** the page does not refresh the token. The room manager
  warns before the access token ends, and a new launch makes a new
  token.
- **Relay auth:** the same token authenticates `JOIN`. The relay sees
  the file id, the user, the name, the write right, the editor, and the
  expiry. `internal/app` drops the access token before it hands the
  claims to the relay.

## Several replicas

Several replicas can run at once. Each file has one owner replica,
chosen by a rendezvous hash over the file id and the peer set
(`internal/peers`). The peer set comes from one source: a DNS name, a
static list, or a file. A replica that receives a request for the room of
another replica forwards it to the owner. When the owner changes, the
old owner saves the room and moves its pages. Each page then restores
on the new owner. The replicas need one shared session secret.

`docs/HIGH-AVAILABILITY.md` describes the replicas, the ownership, the
handoff, and the shutdown. `docs/DEPLOYMENT.md`, section "Several
replicas", holds the operator settings.

## Security design in short

- The proof key signs each call to the host. The private key stays on
  the server. The public parts go in the discovery XML.
- `POST /launch` accepts only a `WOPISrc` from an allowed origin, with
  a path that ends with `/wopi/files/<id>`, and it validates the access
  token with a live call.
- A room has one `WOPISrc` (`internal/room`). `/launch` makes the `WOPISrc` canonical
  (scheme and host in lower case, no default port). The server ignores one
  final `/` in this comparison. The relay adds a connection to the room
  only after the room manager admits the session. The manager gives a reason for
  each refusal. The relay closes the socket of a session with another `WOPISrc`
  with 4403, and the file API answers 401. For another editor, the relay closes
  with 4409 and the file API answers 409 `editor-mismatch`. Such a session never sends its token to the URL of the room.
- The session token is signed, and it seals the access token. The relay
  never holds the access token.
- Each file route and the relay check the session. A reader cannot
  push, upload, or resolve a conflict. The server reads the file id from
  the verified token, not from the `room` hint.
- The server checks the editor and the schema at `JOIN`, and it limits
  frame size, room size, frame rate, and the count of connections: in
  the process, in one room, and for one user in one room
  (`MaxConnsPerUser`, 10 by default, in `internal/relay/config.go`).
- The server finds the type of an upload from its bytes only. It reads
  the size of an image from its header and never decodes it. It serves
  an asset with `Content-Disposition: attachment`, `nosniff`, and a
  sandbox policy.
- The `.docs` reader never uses an entry name as a path, and it checks
  each declared size against the real size.
- The page headers set a strict Content-Security-Policy, with
  `frame-ancestors` for the allowed origins only.
- The page applies the guards of the section "Guards on hostile
  content".
- The fake host mode needs a loopback `BLOCKNOTE_WOPI_PUBLIC_URL` and a
  loopback `BLOCKNOTE_WOPI_LISTEN_ADDR`. It has no authentication, and
  it is for tests only.

## Test pyramid

| Layer | Command | What it covers |
|---|---|---|
| Go tests | `make go-test` | Each `internal/` package. Some tests use real loopback sockets. |
| Web unit tests | `make web-test` | `web/src` and `web/tests`. Some tests build and start the Go binary in fake host mode. |
| Both | `make test` | The unit layer. |
| Playwright | `make e2e` | The built page in the real Go binary, with the fake host, in Chromium and Firefox. See `web/e2e/README.md`. |
| Real Drive | `make drive-up`, `make drive-test`, `make drive-down` | The Playwright tests in `web/e2e-drive` against a Drive stack in Docker. See `e2e/README.md`. |
| Chart | `make helm-lint` | Lint and render of the Helm chart. |

`make lint` runs `golangci-lint`, ESLint, and the type check. They are
style gates, not part of the pyramid.

## Other documents

| Document | Content |
|---|---|
| [`docs/PROTOCOL.md`](PROTOCOL.md) | The relay protocol, the file API, the `.docs` file, and the asset routes. |
| [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) | The image, the variables, the routes, the Drive settings, and the limits. |
| [`docs/HIGH-AVAILABILITY.md`](HIGH-AVAILABILITY.md) | Replicas, ownership, handoff, and shutdown. |
| [`web/README.md`](../web/README.md) | The frontend: layout, commands, embedding, tests with the real server. |
| [`web/e2e/README.md`](../web/e2e/README.md) | The Playwright tests. |
| [`e2e/README.md`](../e2e/README.md) | The test stack with a real Drive. |
| [`CLAUDE.md`](../CLAUDE.md) | The short map for a contributor. |
