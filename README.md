# blocknote-wopi

`blocknote-wopi` is a WOPI editor for [Drive](https://github.com/suitenumerique/drive) (`suitenumerique/drive`). It opens text files in a BlockNote editor in the browser. Many users can edit one file at the same time.

## What it does

- It serves a discovery XML at `/hosting/discovery`, so Drive can send files to it.
- It edits `md`, `txt`, and `docs` files.
- It relays the edits of the browsers of one file (Yjs over a WebSocket) and saves the file to Drive with WOPI.
- The server is one Go binary. It embeds the page (`web/`, React and Vite).

The service runs with one replica or with several replicas. It needs no sticky sessions: each replica forwards a request to the owner replica of the file. See "Several replicas" in `docs/DEPLOYMENT.md`.

## Text files

The editor shows one paragraph for each line of a `.txt` file, with no formatting. The file keeps its byte order mark, its line ends, and its final newline. An edit changes only the lines that the user changes. A file above 256 KiB, or a file that is not UTF-8, opens as read-only text.

## Rich documents (`.docs`)

A `.docs` file holds a rich document: headings, lists, tables, callouts, math, diagrams, images, videos, audio files, and files. The file is a ZIP archive with the entries `info.json`, `document.json`, and `assets/<id>.<ext>`.

To make a new document, upload an empty file named `x.docs`. The editor treats a file of zero bytes as a new document. Drive cannot create a `.docs` file. See "Upload allow list" in `docs/DEPLOYMENT.md`.

A writer can add a PNG, JPEG, GIF, or WebP image. The editor refuses an SVG image. The limits are:

- `BLOCKNOTE_WOPI_MAX_IMAGE_BYTES`: one image. The default is 10 MiB.
- `BLOCKNOTE_WOPI_MAX_MEDIA_BYTES`: one video, audio file, or file. The default is 50 MiB.
- `BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT`: the longest time that a large upload waits for a free slot of its file. The default is 45 s.
- `BLOCKNOTE_WOPI_MAX_DOCS_BYTES`: the whole `.docs` file, and the images, videos, and files of one open file. The default is 100 MiB. The assets can use 96 MiB of it, so two files of 50 MiB do not fit.
- `BLOCKNOTE_WOPI_MAX_DOCUMENT_BYTES`: the unpacked `document.json`. The default is 50 MiB. It must be below `MAX_DOCS_BYTES` when `BLOCKNOTE_WOPI_EXTENSIONS` holds `docs`.

A writer can also add a video (MP4, WebM), an audio file (M4A, Ogg, MP3, WAV, FLAC), or any other file. The server finds the type from the bytes. Readers play the video and the audio in the page, and they download a file. A file that the browser cannot play gets the download button. Each save sends the whole `.docs` file to the host, so a small edit in a file with 100 MiB of media sends 100 MiB. See "Assets in a `.docs` file" in `docs/DEPLOYMENT.md`.

Image rules of a `.docs` file:

- The editor stores an image in the file, as an entry of the archive. The four stored types are PNG, JPEG, GIF, and WebP. One image can have 10 MiB at most, and the whole file can have 100 MiB at most.
- An image from another web address is not shown. A paste drops such an image and shows a notice.
- A copy of an image block into another document drops the image, because the other file does not hold it.
- The editor does not accept an SVG image. The page finds an SVG from the first bytes of the file, and not from its name or its declared type. The page does not parse or draw the SVG, and it sends nothing. It makes no block and shows one notice: the user must export the image as PNG, then add the PNG. This rule applies to the file panel, a paste, a drop, and a pasted `data:image/svg+xml` address.
- An image can have 16 384 pixels on the longest side and 50 000 000 pixels in all. The page and the server refuse a larger image. The editor makes no automatic smaller copy: this is a known limit, and the user must reduce the image first.
- An archive that holds an SVG asset (from another program) shows the missing image in its place.
- An image that no save has written yet is lost when the server restarts or the page closes. An image that no block uses leaves the file at the next save.

`docs/PROTOCOL.md` section 20 describes the file and the asset routes.

## Quick start with the fake host

The fake host replaces Drive for local tests. It has no authentication. Use it on a loopback address only.

```sh
make build
BLOCKNOTE_WOPI_FAKE_HOST=1 \
BLOCKNOTE_WOPI_PUBLIC_URL=http://localhost:8080 \
bin/blocknote-wopi
```

Open `http://localhost:8080/fakewopi/launch?user=alice&file=notes.md` in a browser. Open the same URL with `user=carol` in a second window to edit together. The user `bob` can only read.

## Commands

| Command | Action |
|---|---|
| `make build` | Build the page, then the binary `bin/blocknote-wopi` with the tag `webdist`. |
| `make test` | Run the Go tests and the web unit tests. |
| `make e2e` | Run the Playwright tests (Chromium and Firefox) with the fake host. |
| `make lint` | Run `golangci-lint`, ESLint, and the type check. |
| `make docker-build` | Build the image `blocknote-wopi:dev`. |
| `make helm-lint` | Lint and render the Helm chart. It needs `helm`. |

See `web/README.md` for the frontend.

## Deployment

- `docs/DEPLOYMENT.md`: the image, the variables, the routes, and the Drive settings.
- `docs/HIGH-AVAILABILITY.md`: the use of several replicas.
- `docs/ARCHITECTURE.md`: the parts of the server and the page.
- `deploy/docker`: a Docker Compose example with Caddy.
- `deploy/helm/blocknote-wopi`: a Helm chart.

## Protocol

`docs/PROTOCOL.md` describes the relay protocol between the Go server and the browser.

## Licence

MIT. See `LICENSE`.
