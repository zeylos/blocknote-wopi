# Test stack with a real Drive

This folder holds a Docker stack with La Suite Drive `v1.1.1`. Our service runs against it in production mode (no fake host). The browser tests in `web/e2e-drive/` use it.

**Warning.** The Drive image has an endpoint (`POST /api/v1.0/e2e/user-auth/`) that logs in as any user with no password. Run the stack on a trusted machine only.

## What runs

| Port | Process | Started by |
|---|---|---|
| 5432 | Postgres 18 | Compose |
| 6379 | Redis 8 | Compose |
| 9000 | rustfs (S3 object storage) | Compose |
| 8071 | Drive backend (`Development` configuration) | Compose |
| none | Drive Celery worker (runs the discovery task) | Compose |
| 8090 | our service, built with `-tags webdist` | `scripts/up.sh`, as a host process |
| 3000 | Drive web interface (optional) | Compose, profile `ui` |
| 3001, 3002 | static host pages of the iframe test | Playwright (`webServer`) |

Every container uses `network_mode: host`. Each service listens on the loopback address only, so the local network cannot reach it: Postgres with `listen_addresses=localhost`, Redis with `--bind 127.0.0.1 -::1`, rustfs with `RUSTFS_ADDRESS` and `RUSTFS_CONSOLE_ADDRESS`, Drive with `runserver 127.0.0.1:8071`, our service with `BLOCKNOTE_WOPI_LISTEN_ADDR=127.0.0.1:8090`, and nginx with `listen 127.0.0.1:3000` (`build-frontend.sh` writes it). The Celery worker and the bucket job open no port. All listen addresses can be checked with `ss -ltnp | grep -E ':(5432|6379|9000|9001|8071|8090|3000|3001|3002)\b'`: no line can show `0.0.0.0`, `*`, or `[::]`. Every URL uses the host name `localhost`, never `127.0.0.1`: the S3 signatures and the cookies depend on the host name.

## Files

| File | Purpose |
|---|---|
| `compose.yaml` | The containers |
| `env/drive.env.dist` | Settings of Drive. Test-only values. |
| `env/blocknote.env.dist` | Settings of our service (`BLOCKNOTE_WOPI_*`) |
| `scripts/fetch-drive.sh` | Clones Drive. The pin `v1.1.1` is in this file only. `DRIVE_LOCAL_SOURCE` points to a local clone. |
| `scripts/up.sh` | Builds the Drive image if it is absent, starts the stack, migrates, builds and starts our service, loads the discovery in Drive |
| `scripts/down.sh` | Stops our service, removes the containers and the volumes |
| `scripts/build-frontend.sh` | Builds the static Drive web interface (optional) |
| `scripts/common.sh` | Shared variables and `is_our_process`: `up.sh` and `down.sh` stop the PID of the PID file only when its command line is our binary. `scripts/test-common.sh` tests it. |

The Drive suite (`npm run e2e:drive` in `web/`) fails at once when the binary `bin/blocknote-wopi` is absent or older than a file of `web/src`, `web/dist`, `cmd`, or `internal`. Run `scripts/up.sh` again to build it. Set `BN_E2E_SKIP_BUILD_CHECK=1` to skip this check.

The scripts write to `e2e/.work/` (Git ignores it). `E2E_WORK_DIR` moves it. It holds the Drive clone, the binary, the proof key, the PID file, and the log of our service (`run/blocknote-wopi.log`).

## Settings that matter

- Drive: `WOPI_CLIENTS=blocknote`, `WOPI_BLOCKNOTE_DISCOVERY_URL=http://localhost:8090/hosting/discovery`, `WOPI_SRC_BASE_URL=http://localhost:8071`.
- Drive: `RESTRICT_UPLOAD_FILE_TYPE=off`. The default allow list refuses the extension `docs`.
- Drive: `MALWARE_DETECTION_BACKEND=...DummyBackend`. An upload is `ready` at once.
- Our service: `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS` lists `http://localhost:8071` (the `WOPISrc` origin) and the origins that can frame the editor: `http://localhost:3000` (Drive interface) and `http://localhost:3001` (host page of the iframe test). The same list sets `frame-ancestors`.
- Drive `v1.1.1` needs a `size` field when it creates an upload. The presigned PUT signs `Content-Length` and `x-amz-acl: private`.

## Run on a normal machine

Needs Docker with Compose, Go, Node 20 or later, `curl`. The first run builds the Drive image (5 to 10 minutes).

```sh
e2e/scripts/up.sh
cd web && npm ci && npx playwright install chromium firefox
npm run e2e:drive
e2e/scripts/down.sh
```

`SKIP_WEB_BUILD=1 e2e/scripts/up.sh` skips `npm run build` when `web/dist` is current.

## Run in a sandbox with no bridge network

The sandbox has no bridge, no NAT, and no port publishing. The stack already uses host networking. Two more rules:

- Do not let Compose build the Drive image. Compose 5 sends builds to bake, and bake refuses `network: host`. `up.sh` runs `BUILDX_BUILDER=default docker build --network=host`.
- The `fuse-overlayfs` driver sometimes fails a container create with `symlink /proc/mounts ... file exists`. `up.sh` retries `docker compose up` up to 5 times.

The Docker settings of the sandbox (`runc` wrapper, `fuse-overlayfs`) are in the global instructions. With a Drive source that is already on disk: `DRIVE_LOCAL_SOURCE=/path/to/drive e2e/scripts/up.sh`.

## The browser tests

`web/e2e-drive/`, configuration `web/playwright.drive.config.ts`, script `npm run e2e:drive` (not part of `npm run e2e`). Chromium and Firefox, 3 workers.

The tests log in with `POST /api/v1.0/e2e/user-auth/`, upload with the REST interface (create item with `size`, presigned PUT, `upload-ended`), share with `POST /items/{id}/accesses/`, and read the stored bytes from rustfs with a self-signed GET. They open the editor as Drive does: `GET /items/{id}/wopi/`, then a form POST of `access_token` and `access_token_ttl` to the launch URL. They read the editor through the DOM only.

The fixture aborts each request to a host other than `localhost` and `127.0.0.1`.

| File | Cases |
|---|---|
| `open.spec.ts` | open, no write, zero-byte file, file above the limit, edit, save, reload, CRLF `.txt` file, no write, edit of one line of a `.txt` file, exact bytes, two writers, `.txt` |
| `docs.spec.ts` | a new `.docs` file takes text and an image, is stored as an archive, and reloads with both, open with no edit: bytes, size, and date stay, two writers and a reader see the text and the image, a reader with no writer in the room sees the image, a file that is not an archive shows the message and is never written |
| `collab.spec.ts` | two writers, reader, no access |
| `close.spec.ts` | tab closes after 0 ms and 2500 ms |
| `lifecycle.spec.ts` | rename, replace, trash, lock |
| `iframe.spec.ts` | frame of an allowed and of a foreign parent origin |
| `last-writer.spec.ts` | page closes, context closes, browser killed, network goes away, context closes after the service stored a second edit, context closes at once after an edit; `fixme` in Chromium |

Environment variables: `DRIVE_URL`, `EDITOR_URL`, `DRIVE_S3_*`, `DRIVE_WORKERS`.

## The Drive web interface (optional)

`WITH_UI=1 e2e/scripts/up.sh` builds the static Drive interface (`scripts/build-frontend.sh`, about 3 minutes and 3 GB of memory, with `yarn`) and starts it with nginx on port 3000. `ui.spec.ts` skips when port 3000 does not answer. The test (Chromium only) logs in with the test endpoint, uploads a `.md` file with the "Import" menu, opens it with a double click (Drive opens a new tab), edits inside `iframe[name="office_frame"]`, and reads the stored bytes. Notes:

- A "What's new" dialog covers the page on the first visit of a user. The test closes it.
- The grid shows the title of the item, with no extension.
- The browser uploads straight to rustfs on port 9000, so rustfs allows the origin `http://localhost:3000` (`RUSTFS_CORS_ALLOWED_ORIGINS`).

## What Drive does to the file while the editor is open

The tests record these behaviours with Drive `v1.1.1`. They are facts of Drive, not choices of this service.

### i. Rename in Drive

The Drive interface renames with `PATCH /items/{id}/` (field `title`). A Celery task saves the new file name, copies the object to the new key `item/<id>/<new name>`, and deletes the old object. The WOPI lock does not stop this.

- During the move (about one second) Drive answers a WOPI call with 500, because the object is not at the new key yet. Our service reads 500 as "proof key wrong or host failure" and retries. No data is lost.
- After the move the editor keeps working. It saves to the new key, because Drive resolves the key from its database. The test checks the new bytes and that the old key is gone.
- The editor header shows the old name until the user opens the file again.
- Risk, not tested: a `PutFile` between the database update and the copy writes the new key. The copy then writes the old bytes over it. The window is short.

Options if the product must change: poll `CheckFileInfo` to refresh the name; do nothing (current).

### j. Replace or delete while the editor has unsaved edits

Replace (a second upload to the same object key, outside Drive):

- The service sees a new version at the first save. The room enters the conflict state within seconds. The page shows the notice `conflict` with "Keep my version" and "Load the version of the host". The state is `not-saved`.
- Nothing is written before the user chooses. "Keep my version" writes the edited text. "Load the version of the host" shows the replaced text and writes nothing.
- If the user closes the tab with no choice, the stored file keeps the replaced bytes. The room keeps the edited document in memory and logs a warning (`conflicted room stuck dirty`).

Delete (Drive moves the item to the trash, soft delete):

- Drive answers 401 to `LOCK` and `PutFile`: a trashed item has no `update` ability. The service reads it as "token has no write access" and drops the token.
- The page shows the state `not-saved` and the notice `save-stalled` ("The editor cannot save the file now. It tries again."). The retry cannot succeed. The edits stay in the page only.
- The stored bytes do not change. The room stays dirty, with no usable token, and logs a warning at each retry. It does not end by itself.

Options: show a specific notice for 401 and 404 after a delete ("The file is in the trash") with "Copy my version"; end the room after the last user leaves when no token works. Both change the product behaviour.

### k. The WOPI lock

- Our service takes the lock when the first writer joins (within the poll time of 2 s). The value is `blocknote-wopi-<hex>`. Drive stores it in its Redis cache under `wopi_lock:<item id>` for 30 minutes (`WOPI_LOCK_TIMEOUT`). The service refreshes it every 10 minutes.
- A second user in the room does not change the lock. The lock stays when the first user leaves.
- After the last user leaves, the room waits 10 s, writes the file, and unlocks. The test sees the lock empty within 40 s.
- Drive has no field for the lock in its REST interface. The test reads the Redis cache with `manage.py shell`.
- What the lock stops (Drive source, `wopi/viewsets.py`): another WOPI client that calls `LOCK` with another value, `PutFile` with another `X-WOPI-Lock`, `PutFile` with no lock on a file with a size above 0, `UNLOCK` or `REFRESH_LOCK` with another value, and WOPI `RENAME_FILE` with another lock. Each gets 409 with `X-WOPI-Lock` set to the current value. Each WOPI call also needs a valid `X-WOPI-Proof` of the client that Drive routes to.
- What the lock does not stop: the Drive interface and its REST interface. `PATCH` of the title, `DELETE` (trash), and the presigned upload URL never read the lock. Test i and test j use these.

### m. Extensions with no editor

The default of `BLOCKNOTE_WOPI_EXTENSIONS` is `md,txt,docs`, because the page has a profile for each of them. `env/blocknote.env.dist` sets the same list, so that Drive routes `.docs` files to our service. A `.docs` file opens in the `docs` profile. Remove `docs` from the setting and Drive has no route for `.docs`.

### l. Frame

The page answers with `Content-Security-Policy: frame-ancestors <allowed origins>` and `form-action 'none'`. In both browsers the editor works in an iframe of `http://localhost:3001` with no console report of a policy violation. For `http://localhost:3002` (not in the list) the browser drops the answer: the page does not load its script and opens no socket. Playwright cannot query the blocked frame in Firefox, so the test counts the requests to the editor.

The same rule means that the page of the editor cannot post a form (`form-action 'none'`). A test that wants a second launch uses a new page.

## Limits

- A save to Drive takes up to 30 s after the last edit while the page stays open (the idle flush), and 10 s after the last user leaves. The tests that read the bytes wait for it. The whole suite takes about 4 minutes.
- The tests cannot call the WOPI interface of Drive directly: Drive needs a proof signature of our private key.
