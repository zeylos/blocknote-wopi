# Frontend

The frontend is a React app, built with Vite and embedded in the Go binary.

## Layout

| Path | Purpose |
|---|---|
| `index.html`, `src/main.tsx` | Vite entry |
| `src/config.ts` | Reads the launch configuration |
| `src/relay/` | Client of `docs/PROTOCOL.md` (no React) |
| `src/profiles/` | One profile for each file type |
| `src/app/` | React shell and editor |
| `e2e/` | Playwright tests (Chromium and Firefox) |
| `tests/helpers/server.ts` | Starts the Go binary in fake host mode for tests |
| `scripts/` | Licence gate, build check |
| `static/` | Committed placeholder page for the default Go build |
| `tests/app/` | Unit tests of the shell with a real editor in jsdom |
| `dist/` | Vite output (ignored by git) |

## Commands

Run these in `web/`, or use the `make` targets in the repository root.

| Command | Action |
|---|---|
| `npm ci` | Install dependencies (`make web-install`) |
| `npm run build` | Type check, build to `dist/`, check the page (`make web-build`) |
| `npm test` | Vitest (`make web-test`). The test in `tests/server.test.ts` builds the Go binary. |
| `npm run e2e` | Playwright. It needs `dist/` (`make e2e`) |
| `npm run licenses` | Fail on a licence that is not in the allow list of `scripts/licence-expression.mjs` (MIT, ISC, BSD-2-Clause, BSD-3-Clause, 0BSD, Apache-2.0, MPL-2.0, Unlicense, CC0-1.0, CC-BY-4.0, BlueOak-1.0.0, Python-2.0), on a malformed expression, and on a missing licence. `OR` needs one permitted branch, `AND` needs each part permitted. A package with no licence field passes only with an entry in that file whose SHA-256 digest of the normalised licence text matches (now `khroma` 2.1, MIT). |
| `npm run lint`, `npm run typecheck` | ESLint, `tsc --noEmit` |
| `npm run dev` | Vite dev server. It proxies `/api` and `/ws` to `BLOCKNOTE_WOPI_DEV_TARGET` (default `http://localhost:8080`). |

`make build` builds the frontend, then runs `go build -tags webdist`.

## Embedding

- The default Go build embeds `static/`. `go test ./...` needs no frontend build.
- The `webdist` build tag embeds `dist/` instead (`embed_dist.go`). A frontend build changes no tracked file.
- `POST /launch` reads `index.html` and replaces the exact text `<script type="application/json" id="mw-config">{}</script>`. Keep this element in `index.html`. `scripts/check-dist.mjs` checks it after each build.
- The configuration keys are `fileId`, `fileName`, `editor`, `userId`, `userName`, `canWrite`, `sessionToken`, `apiBase`, `wsPath`, and `testHooks` (fake host mode only).
- The page must need no inline script, no `eval`, and no foreign origin: the server sends a strict Content-Security-Policy.
- The page makes no request to another origin. The build has no remote URL: `scripts/check-dist.mjs` checks it.
- `npm install` writes `node_modules/go.mod`, so that `go build ./...` ignores Go files inside npm packages.

## Tests with the real server

`startServer()` in `tests/helpers/server.ts` builds the binary, starts it on a free port with `BLOCKNOTE_WOPI_FAKE_HOST=1`, and waits for `/healthz`. It returns `launchUrl(user)`, `fakeState()`, `restart()`, and `stop()`. Set `BLOCKNOTE_WOPI_BIN` to skip the build. The option `save` shortens the save schedule of the server (`BLOCKNOTE_WOPI_FAKE_SAVE`, fake host mode only).

### Crash, lock loss, and two replicas

- `startFakeHost()` starts `cmd/fakewopi`, a standalone fake host. It keeps its files, tokens, and locks while the editor server stops and starts. `startServer({ host })` makes the server use it (`BLOCKNOTE_WOPI_FAKE_HOST_URL`). The page launch comes from the host: `launchUrl` and `launch` do this. Set `BLOCKNOTE_WOPI_FAKEWOPI_BIN` to skip the build of the host.
- `server.kill()` sends SIGKILL and waits for the end of the process. `server.start()` starts it again on the same port with the same session secret and the same host. `restart()` is `stopProcess()` (SIGTERM) and `start()`. `running()` tells if the process runs. The helper starts the server with `BLOCKNOTE_WOPI_RESTORE_WINDOW=0`, so that a first open of a file does not wait. The option `restoreWindowMs` of `startServer`, `start()`, and `restart()` sets a window for the crash tests. The key `restoreRefusedWaitMs` of the option `relay` shortens the wait after a refused `JOIN`. `tests/helpers/crash.ts` has the tools of the crash tests: `withCrashEnv` (one host that outlives the server), `netSwitch` (a WebSocket class that a test makes offline, deaf, or unable to end a seed), and `pairWithUnsavedEdits`.
- The knobs of the fake host are in `server.host` (and in the object that `startFakeHost()` returns; the host in the server process has them too): `failNext(op, status, count?, file?)`, `delay(op, ms, file?)`, `foreignLock(file?, value?)`, `lockValue(file?)`, `expireLock(file?)`, `setCanWrite(canWrite, { file?, reported? })`, `expireToken(accessToken)`, `expireAllTokens()`, `calls(file?)`, `resetCalls(file?)`, `reset()`, `putFile(name, bytes)`, `getFile(name)`, and `fakeState(name?)`. A knob changes no file bytes. `calls` counts the calls that arrived, also the failed ones. The endpoints are `/fakewopi/_fail`, `_delay`, `_lock`, `_can-write`, `_expire-token`, `_calls`, and `_reset`; `Mount` in `internal/fakehost/routes.go` lists them.
- `startCluster({ replicas })` in `tests/helpers/cluster.ts` starts one standalone host and N servers that share a peers file (`BLOCKNOTE_WOPI_FAKE_PEERS`, poll interval 100 ms). `setPeers(servers)` rewrites the file and waits until each running server holds the set. `fileOwnedBy(index)` makes a file name that the server at `index` owns. `ownerOf(fileId)` names the owner. `server.peers()` reads `/fakewopi/_peers`.
- `internal/app/harness_test.go` is the Go harness: `newHarness` builds one fake host, `start()` builds the real app against it, and `drop()` ends the app with no flush and no call to the host. A new `start()` is a restart with no process.


## Foreign test corpus

Run `node scripts/fetch-corpus.mjs` to rebuild the 150 foreign Markdown files in `tests/corpus/real`. The script reads `tests/corpus/real-index/INDEX.tsv`, `map.tsv`, and `pins.tsv`. It fetches each repository at the commit in `pins.tsv` into `tests/corpus/.cache`, and it warns when a repository has no pin.

The pins keep the bytes of each file fixed, because upstream repositories change. To check the files, run `BN_CORPUS_DIR=$PWD/tests/corpus/real npx vitest run tests/markdown/old-bytes.test.ts`.

### Feature documents of the docs profile

`node scripts/make-docs-features.mjs` writes our own feature documents (MIT) in `tests/corpus/docs-features`: one `document.json` for each block type, prop, style, and colour, a document that another tool formatted, and a large one. The tests of `tests/docs` and `e2e/docs.spec.ts` read them.

### Foreign text corpus

The `txt` profile has a second set of foreign files: plain text files and licence files from the same pinned clones. `tests/corpus/txt-index/INDEX.tsv` lists 150 of them (name, repository, path, bytes, sha256). Run `node scripts/fetch-txt-corpus.mjs` to copy them from `tests/corpus/.cache` into `tests/corpus/txt-real` and to check the sha256. The script makes no network request. The folder is git-ignored, because the files have other licences.

`node scripts/index-txt-corpus.mjs` rebuilds the index from the clones. `node scripts/make-txt-features.mjs` rebuilds our own byte-exact files in `tests/corpus/txt-features` (the `.gitattributes` rule stops line end conversion). The tests of `tests/txt` read `tests/corpus/txt-real` when it exists. Set `BN_TXT_CORPUS_DIR` to read another folder.

## Playwright system libraries

`npx playwright install-deps` does not support Debian forky. Run `npx playwright install chromium firefox`, then install the libraries with `apt`:

```
apt-get install -y --no-install-recommends libglib2.0-0t64 libnspr4 libnss3 libatk1.0-0t64 \
  libatk-bridge2.0-0t64 libdbus-1-3 libcups2t64 libxcb1 libxkbcommon0 libasound2t64 libgbm1 \
  libx11-6 libxext6 libcairo2 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libatspi2.0-0t64 libgtk-3-0t64 libdbus-glib-1-2 libxtst6 libxt6t64 fonts-liberation
```
