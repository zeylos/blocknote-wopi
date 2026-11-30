# blocknote-wopi

This file guides a contributor or a coding agent who works in this
repository. It describes the codebase as built.
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
[`docs/PROTOCOL.md`](docs/PROTOCOL.md),
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), and
[`docs/HIGH-AVAILABILITY.md`](docs/HIGH-AVAILABILITY.md) hold the full
detail. This file is the short map.

## What the service does

The service makes BlockNote a WOPI editor for La Suite Drive. A user
opens an `.md`, `.txt`, or `.docs` file in Drive. The editor loads in
the browser. Several users edit the same file at the same time. The
file body stays in Drive.

One Go binary serves every request on one port:

- the WOPI discovery XML (`GET /hosting/discovery`),
- the launch endpoint (`POST /launch`),
- the file API (`/api/file`, `/api/file/conflict`, `/api/assets`),
- the Yjs relay over a plain WebSocket (`GET /ws`),
- the embedded React page (`go:embed` of the `web/` build).

Every WOPI call to Drive goes through the Go server, proof-signed. The
browser never talks to Drive directly. A browser serialises the
document. The server holds the bytes and writes them to Drive.

## Repository layout

```
/cmd/blocknote-wopi   the service binary
/cmd/fakewopi         the fake WOPI host as its own process (tests)
/internal             the Go packages (see the map below)
/web                  the React page (Vite), embedded by go:embed
/web/tests            Vitest tests; some start the real Go binary
/web/e2e              Playwright tests with the fake host
/web/e2e-drive        Playwright tests with a real Drive
/e2e                  the Docker stack with a real Drive
/docs                 the architecture, protocol, and operator guides
/deploy               a Docker Compose example and the Helm chart
/tools/proofvectors   the generator of the proof signature test vectors
```

### Go packages (`internal/`)

| Package | Role |
|---|---|
| `config` | Loads and validates every `BLOCKNOTE_WOPI_*` variable into one `Config`. |
| `proof` | Owns the RSA proof key set: load or generate and persist, PEM injection, public parts, request signing. |
| `discovery` | Renders and serves the WOPI discovery XML. |
| `editors` | Maps a file extension to an editor (`md`, `txt`, `docs`) and holds the largest join schema of each. |
| `wopiclient` | The signed WOPI HTTP client: `CheckFileInfo`, `GetFile`, `PutFile`, and the lock calls. |
| `hostadapter` | Every Drive-specific WOPI quirk behind one profile, so the rest of the code speaks plain WOPI. |
| `session` | Mints and verifies the session JWT: HS256-signed, with the WOPI access token sealed inside (AES-256-GCM). |
| `launch` | `POST /launch`: validates the access token, mints the session, serves the page with the configuration injected. |
| `pageheaders` | The Content-Security-Policy and the other security headers of the page. |
| `fileapi` | The file REST API and the asset routes. |
| `docsfile` | The `.docs` ZIP archive: reader, writer, asset store, image and media checks, and the codec. |
| `room` | The save and lock orchestrator: one `Manager` per process, one room state for each open file. It also holds the restore proof and the handoff of a room. |
| `relay` | The Yjs relay over WebSocket: join, log, seed, restore seed, snapshot, syncer, awareness, events. |
| `peers` | Several replicas: the rendezvous-hash owner function, the peer sources (DNS, static list, file), the health probe, and the routing middleware. |
| `httpserver` | Builds the `http.Server`, the health route, and the static page handler. |
| `app` | Wires every package into one `Service` with an ordered shutdown. It also holds the handoff driver and the fake host mode. |
| `fakehost` | The fake WOPI host of the browser tests, with its test endpoints. |
| `wopitest` | An in-memory WOPI host that mimics Drive, for tests and for the fake host. |
| `relay/relaytest` | A test client of the relay protocol. It shares no code with `internal/relay`. |

### Frontend (`web/src/`)

- `main.tsx` and `config.ts` read the launch configuration from the
  element `#mw-config` and mount `app/App.tsx`.
- `relay/` is the client of `docs/PROTOCOL.md`. It has no React.
  `client.ts` holds `RelayClient`.
- `profiles/` holds one profile for each file type: `markdown/`,
  `txt/`, and `docs/`. `types.ts` holds the `Profile` interface.
  `parsers.ts` lists the parse step that the worker loads.
- `app/` is the React shell. `session.ts` joins the relay client, the
  profile, and the editor. `parse/` runs the parse in a worker.
  `CollabEditor.tsx` binds one BlockNote editor to one `Y.Doc`.
- `import/` and `export/` hold the pure modules for Markdown and Word
  files. `app/file/` joins them with the editor.

Each of these folders has a `README.md` with more detail.

## Invariants a contributor must keep

These rules hold the design together. Do not break one without changing
the design on purpose.

- **The proof private key stays server-side.** Every WOPI call runs
  from the Go server, never from the browser.
- **The relay never sees the WOPI access token.**
  `internal/app` drops the unsealed token before it hands the claims to
  the relay.
- **The relay never reads an update.** It moves Yjs updates as opaque
  bytes.
- **An edit is one frame.** A client never cuts the update of a Yjs
  transaction into pieces. A piece can make a bound editor delete
  content in all pages.
- **No edit, no write.** A file that a user only opens must keep its
  bytes on the host. The relay records whether the history holds an
  update that is not part of the seed. A push for a room with no such
  update stores nothing.
- **The browser serialises, the server writes.** The server does not
  read the blocks of a file. For `docs`, the page pushes `document.json`
  only. The server packs the archive.
- **Check the host version before each `PutFile`.** A changed host file
  puts the room in conflict. The service never merges on its own.
- **One deterministic lock value per file.** It comes from the file id.
  A restarted process or a second replica then recognises its own lock.
- **One room has one owner replica.** Ownership is checked against the
  file id inside the verified token, not against the `room` query hint.
- **The session is stateless.** The server holds no session table. The
  restore needs a fixed `BLOCKNOTE_WOPI_SESSION_SECRET`.
- **Read-only sessions never push, upload, or resolve a conflict.** The
  claim comes from the token.
- **The server finds the type of an upload from its bytes only.** It
  never decodes an image, and it never accepts an SVG asset.
- **The `.docs` writer never writes what the reader refuses.** The
  writer is deterministic: the same content gives the same bytes.
- **The page makes no request to another origin.** It needs no inline
  script and no `eval`. Keep the element `#mw-config` in
  `web/index.html`: `internal/launch` replaces its exact text.
- **A page treats each file and each paste as hostile.** Keep the
  worker, the limits, the check at open, and the draw guards on formulas
  and diagrams.
- **Lock order in `internal/relay` and `internal/room`.** The relay room
  lock comes first, then the `Manager` mutex. The `Manager` calls its
  hooks after it releases its mutex.

## Version numbers

**Hard rule for agents.** Every version number is 1 at the first
release. From the first release on, each change of a file format, of a
schema, or of the relay protocol MUST raise the related number in the
same change, on the server and on the page. Do not leave the server and
the page with two values. Keep the tests that refuse a newer number.

| Number | Where the code defines it |
|---|---|
| `format` of `info.json` | `ArchiveFormat` in `internal/docsfile/archive.go` |
| `format` of `document.json` | `DocumentFormat` in `internal/docsfile/archive.go` and `FORMAT_VERSION` in `web/src/profiles/docs/shape.ts` |
| `schema` of `document.json` and join schema of `docs` | `SCHEMA_VERSION` in `web/src/profiles/docs/shape.ts`; the server maximum is in `internal/editors/editors.go` |
| Join schema of `md` | `schemaVersion` in `web/src/profiles/markdown/index.ts`; the server maximum is in `internal/editors/editors.go` |
| Join schema of `txt` | `schemaVersion` in `web/src/profiles/txt/index.ts`; the server maximum is in `internal/editors/editors.go` |
| Relay protocol version | `protocolVersion` in `internal/relay/frame.go` and `PROTOCOL_VERSION` in `web/src/relay/frames.ts` |

What each change must do:

- Change the file format of `docs`, or raise `format`: raise
  `ArchiveFormat` or `DocumentFormat`, and `FORMAT_VERSION`. The reader
  then refuses the newer file with the code `docs-newer`.
- Change the schema of a profile, or the way it stores data: raise
  `SCHEMA_VERSION` or the `schemaVersion` of that profile, and the
  maximum of that editor in `internal/editors/editors.go`. The page
  refuses a `document.json` with a newer `schema`.
- Change a frame, a field, or the meaning of a frame of the relay
  protocol: raise `protocolVersion` and `PROTOCOL_VERSION`, and update
  the title of `docs/PROTOCOL.md`. The relay closes a `JOIN` of another
  version with 4426.
- Update the tests that pin the old value (for example
  `TestProtocolVersionIsOne` in `internal/relay/version_test.go`). Keep
  the refusal tests of a newer number:
  `internal/relay/version_test.go`, `internal/relay/join_test.go`,
  `internal/docsfile/safety_test.go`, `internal/fileapi/docs_test.go`,
  `web/tests/docs/refusals.test.ts`, and
  `web/tests/app/schema-version.test.ts`.
- A rolling update between two protocol versions closes pages with
  4426. Say so in `docs/DEPLOYMENT.md` when you raise the protocol
  version.

## Page rules

- **Do not use the `:has()` CSS selector** on the page or on an
  ancestor of the editor. It caused a long stall in Chromium, because
  Chromium checks `:has()` again for each node that the editor adds.
  Use a class. `web/e2e/docs-cost.spec.ts` guards the cost of the
  editor. Two older rules in `web/src/app/app.css` use `:has()` on
  `.bn-block`, inside the editor. Do not add more.
- **Never commit a change of `internal/proof/testdata/test_key.pem`.**
  Leave the file out of each commit.

## Build, test, and lint

Use the Makefile targets.

| Target | What it does |
|---|---|
| `make build` | Builds the page, then `bin/blocknote-wopi` with the tag `webdist`. |
| `make dev` | Runs the service from source on `:8080`. |
| `make test` | The unit layer: `go-test` plus `web-test`. |
| `make go-test` | `go test ./...`. |
| `make web-test` | `npm ci`, then `npm test` (Vitest) in `web/`. |
| `make web-install` | `npm ci` in `web/`. |
| `make web-build` | `npm ci`, then `npm run build` (type check, Vite build, build check). |
| `make lint` | `golangci-lint`, ESLint, and `tsc --noEmit`. |
| `make e2e` | The Playwright tests, in Chromium and Firefox, with the fake host. |
| `make docker-build` | Builds the image `blocknote-wopi:dev`. |
| `make helm-lint` | Lints and renders the Helm chart. It needs `helm`. |
| `make drive-up` / `make drive-down` | Brings the Docker stack with a real Drive up or down. |
| `make drive-test` | The Playwright tests of `web/e2e-drive` against that stack. |

The `web/package.json` scripts are `dev`, `build`, `typecheck`, `lint`,
`test`, `e2e`, `e2e:drive`, `licenses`, and `postinstall`
(`scripts/hide-from-go.mjs`, which `npm ci` runs). `npm run licenses` fails on
a dependency whose licence is not on the allow list.

Run `make test` and `make lint` before you open a pull request.

### Local development without Drive

The fake host replaces Drive. It has no authentication. The service
mounts it only when `BLOCKNOTE_WOPI_PUBLIC_URL` and the listen address
are loopback addresses. In this mode the default listen address is
`127.0.0.1:8080`.

```sh
make build
BLOCKNOTE_WOPI_FAKE_HOST=1 \
BLOCKNOTE_WOPI_PUBLIC_URL=http://localhost:8080 \
bin/blocknote-wopi
```

Open `http://localhost:8080/fakewopi/launch?user=alice&file=notes.md`
to edit as a writer. The user `carol` can also write. The user `bob`
can only read.

## Testing constraints

- `go test ./...` needs no page build. The default Go build embeds the
  placeholder in `web/static/`. The tag `webdist` embeds `web/dist/`.
- A test that binds and dials a loopback TCP port fails in a sandbox
  that refuses such dials. Let CI confirm those tests.
- Some Vitest tests build the Go binary and start it. They need a Go
  toolchain.
- `make e2e` needs real browsers and a fresh `web/dist/`. The global
  setup of Playwright fails when `web/dist/` is older than `web/src`.
  A change to the relay client, the save, or the paste logic needs a
  Playwright test, not only Vitest.
- `make drive-test` needs Docker and `make drive-up` first.
- Ignore `web/tests/corpus/.cache` and `web/node_modules`. They hold
  clones and packages of other projects.

## Licence

The project is MIT licensed. The `LICENSE` file at the repository root
holds the text. The licence gate `npm run licenses` keeps the
dependencies of the page on an allow list of permissive licences.

## Writing style

Write every comment, docstring, commit message, and document in
Simplified Technical English. Comment sparingly: state the reason a line
exists, never restate what it does. The global conventions file holds
the full rules.
