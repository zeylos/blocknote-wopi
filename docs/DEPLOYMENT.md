# Deployment guide

This guide tells an operator how to run `blocknote-wopi` and how to connect it to Drive (`suitenumerique/drive`).

## Run the image

The image is `ghcr.io/zeylos/blocknote-wopi`. Use a release tag. Do not use `latest` in production.

```sh
docker run --rm -p 8080:8080 \
  -e BLOCKNOTE_WOPI_PUBLIC_URL=https://blocknote.example.org \
  -e BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS=https://drive.example.org \
  -e BLOCKNOTE_WOPI_SESSION_SECRET="$(openssl rand -hex 32)" \
  -v blocknote-proof-key:/var/lib/blocknote-wopi \
  ghcr.io/zeylos/blocknote-wopi:<tag>
```

- The image holds one static binary. It runs as user 65532 on a distroless base.
- The image exposes port 8080. The `HEALTHCHECK` runs `blocknote-wopi -healthcheck`.
- The image holds the folder `/var/lib/blocknote-wopi`, owned by user 65532. A new named volume gets this owner, so the service can write the proof key. A bind mount keeps the owner of the host folder: run `chown 65532:65532` on it first.
- Build the image yourself with `make docker-build`.

Ready examples:

- Docker Compose with Caddy: `deploy/docker/compose.yaml` and `deploy/docker/blocknote-wopi.env.example`. Set `BLOCKNOTE_WOPI_VERSION` to the release tag (the default is `0.1.0`).
- Helm chart: `deploy/helm/blocknote-wopi`. The render fails when `config.publicUrl` is empty, or when neither `secret.existingSecret` nor `secret.create` is set. Run `sh deploy/helm/check.sh` to check the chart.

## Environment variables

The binary reads each variable at start (`internal/config`). Each name has the prefix `BLOCKNOTE_WOPI_`.

| Variable | Default | Meaning |
|---|---|---|
| `BLOCKNOTE_WOPI_LISTEN_ADDR` | `:8080` | The address of the HTTP server. In fake host mode the default is `127.0.0.1:8080`. |
| `BLOCKNOTE_WOPI_PUBLIC_URL` | `http://localhost:8080` | The absolute URL that Drive and browsers use to reach the service. The service builds the discovery links from it. Set it correctly. |
| `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS` | empty | The WOPI host origins, separated by commas (`https://drive.example.org`). `/launch` refuses each other origin. The page sends the same list as `frame-ancestors`. Each entry must have the form `scheme://host[:port]`, with the scheme `http` or `https` and no user, path, final `/`, query, fragment, or wildcard. The port is from 1 to 65535, and an empty port (`https://drive.example.org:`) is not valid. The service reads an entry in lower case and removes a default port (`:443` for `https`, `:80` for `http`), so `HTTPS://Drive.Example.org:443` is `https://drive.example.org`. The service does not start when an entry is not valid. With an empty list, `/launch` refuses every request. |
| `BLOCKNOTE_WOPI_SESSION_SECRET` | random at each start | The secret for the session tokens. It must have 32 bytes or more. The service refuses a known placeholder (such as `change-me` repeated) and one character repeated. Create one with `openssl rand -hex 32`. Without it, a restart ends all sessions, and no page can restore its document after a restart: set it in production. See "Restore after a crash or a restart". |
| `BLOCKNOTE_WOPI_SESSION_SECRET_FILE` | empty | A file that holds the session secret. Do not set it together with `SESSION_SECRET`. |
| `BLOCKNOTE_WOPI_PROOF_KEY_PATH` | `/var/lib/blocknote-wopi/proof-key.pem` | The file of the proof key. See "Proof key". |
| `BLOCKNOTE_WOPI_MAX_DOCUMENT_BYTES` | `52428800` | The largest document, in bytes. |
| `BLOCKNOTE_WOPI_MAX_IMAGE_BYTES` | `10485760` | The largest image that a writer uploads to a `.docs` file, in bytes. The value must be positive. |
| `BLOCKNOTE_WOPI_MAX_MEDIA_BYTES` | `52428800` | The largest video, audio file, or file that a writer adds to a `.docs` file, in bytes. When you do not set it, the limit is 50 MiB, raised to `MAX_IMAGE_BYTES` and lowered to the asset budget (`MAX_DOCS_BYTES` minus a reserve of 4 MiB, or a quarter of `MAX_DOCS_BYTES` when that is smaller; 96 MiB with the defaults). A value that you set must be positive, not below `MAX_IMAGE_BYTES`, and not above the asset budget. The launch gives this value to the page. The server logs the effective limits at the start. |
| `BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT` | `45s` | The longest time that an upload of a body above `MAX_IMAGE_BYTES` waits for a free slot of its file before it gets 429 (a Go duration). During the wait the server reads no part of the body. Keep it below the read timeout of the proxy in front (60 s for an nginx ingress by default). The value must be positive. |
| `BLOCKNOTE_WOPI_MAX_IMAGE_PIXELS` | `50000000` | The largest count of pixels (width times height) of one image in a `.docs` file. The value must be positive. The longest side is also limited, to 16 384 pixels, and this limit is fixed. A browser needs four bytes of memory for each pixel of each image that it shows. The server reads the size from the header of the image and refuses an upload above the limit with 413 `image-dimensions`. An image above the limit in a host file is not shown, and the file keeps it (see section 20 of `docs/PROTOCOL.md`). The launch gives this value and `MAX_IMAGE_BYTES` to the page, so the page checks the same limits. |
| `BLOCKNOTE_WOPI_MAX_DOCS_BYTES` | `104857600` | The largest `.docs` file on the host, and the largest sum of the images of one open file, in bytes. The value must be positive, at most 2 GiB, and not below `MAX_IMAGE_BYTES`. When `BLOCKNOTE_WOPI_EXTENSIONS` holds `docs`, `MAX_DOCUMENT_BYTES` must be below this value. The server keeps these images in memory while the file is open. |
| `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` | `150s` | The time that the flush of the unsaved rooms can take when the process stops (a Go duration, for example `40s`). A flush of a `.docs` file with 100 MiB of media needs about 130 s. The stop of the HTTP server gets the same time, but it cancels the uploads in progress at once, so a stop takes at most twice this value. The value must be positive. See "Stop the service". |
| `BLOCKNOTE_WOPI_RESTORE_SEED_TIMEOUT` | `10s` | The time that a restore seed can take with no update of the seeder (a Go duration). The seed is one update with the full state of the page, so a page with a large document on a slow upload needs a larger value. The relay never uses a value above its seed timeout (90 s). The value must be positive. |
| `BLOCKNOTE_WOPI_RESTORE_WINDOW` | `5s` | The time after the first request to the process in which a file that nobody has opened yet waits for a page that can restore its own document, before the server loads the host file (a Go duration, for example `30s`). `0` turns the wait off. The value must not be negative. See "Restore after a crash or a restart". |
| `BLOCKNOTE_WOPI_APP_NAME` | `blocknote` | The name of the `<app>` element in the discovery XML. |
| `BLOCKNOTE_WOPI_EXTENSIONS` | `md,txt,docs` | The extensions that discovery publishes. Each one must have an editor. The default holds the extensions that have a profile in the page. |
| `BLOCKNOTE_WOPI_DNS_PEERS` | empty | Peer source for several replicas: `<host>:<port>`. The service looks up `<host>` every 5 s and takes each address as one peer. The service does no health probe for this source. Use a headless Service. See "Several replicas". |
| `BLOCKNOTE_WOPI_PEERS` | empty | Peer source for several replicas: a list of peer URLs, for example `http://10.0.0.1:8080,http://10.0.0.2:8080`. Use the same list on each replica. A change of the list needs a restart of each replica. The replicas probe each other with `GET /healthz`. A peer URL has the scheme `http`, a host, and an optional port, and no path. |
| `BLOCKNOTE_WOPI_PEERS_FILE` | empty | Peer source for several replicas: the path of a file with one peer URL for each line. The service ignores empty lines and lines that start with `#`. It reads the file again every 5 s, so a change needs no restart. A file with no entry is a start error. After the start, a read error, an empty file, or an invalid line keeps the last good list. Replace the file in one step (write a temporary file, then rename it). The service warns when group or others can write the file. A peer URL follows the same rules as for `PEERS`. The replicas probe each other with `GET /healthz`. |
| `BLOCKNOTE_WOPI_PEER_SELF` | empty | The URL of this replica, for example `http://10.0.0.1:8080`. It is required with each of the three peer sources. The URL must be the one that the other replicas use to reach this replica. With `PEERS`, it must be one of the listed peers. The URL has the scheme `http` (`https` is refused), a host, and an optional port, and no path. The service writes the host in lower case. A replica that `PEERS_FILE` does not list owns no file: it forwards each request, or answers 503 when no listed peer is live. |

Set at most one of `DNS_PEERS`, `PEERS`, and `PEERS_FILE`. If none is set, the service runs as one replica.

The binary reads seven more variables outside `internal/config`:

| Variable | Meaning |
|---|---|
| `BLOCKNOTE_WOPI_PROOF_KEY_PEM` | The content of the proof key. It wins over the file. A mounted file is safer: an environment value can leak. |
| `BLOCKNOTE_WOPI_FAKE_HOST` | Set to `1` to mount a fake WOPI host at `/fakewopi/`. For tests only. It needs a loopback `PUBLIC_URL` and a loopback `LISTEN_ADDR` (`127.0.0.1:8080` is the default in this mode). A `LISTEN_ADDR` with no host, such as `:8080`, is refused. It has no authentication. In this mode `/launch` also accepts a `WOPISrc` path that ends with `/fakewopi/files/<id>`. |
| `BLOCKNOTE_WOPI_FAKE_RELAY`, `BLOCKNOTE_WOPI_FAKE_SAVE` | Test tuning. The binary reads them in fake host mode only. The keys of `FAKE_SAVE` are `saveIntervalMs`, `idleFlushMs`, `closeGraceMs`, `lockRefreshMs`, `stalledWindowMs`, and `pollMs`. |
| `BLOCKNOTE_WOPI_FAKE_HOST_URL` | The loopback URL of a `cmd/fakewopi` process. The binary then uses this host in place of its own fake host. For tests only. It needs a loopback `PUBLIC_URL` and a loopback `LISTEN_ADDR`. |
| `BLOCKNOTE_WOPI_FAKE_PEERS` | The path of a file with one peer for each line (`host:port` or an `http` URL). The cluster reads the file at each poll in place of the DNS lookup. `BLOCKNOTE_WOPI_PEER_SELF` is the URL of this replica; it defaults to `PUBLIC_URL`. For tests only. It needs a loopback `PUBLIC_URL`. |
| `BLOCKNOTE_WOPI_FAKE_PEERS_POLL_MS` | The poll interval of the peers file, in milliseconds. The default is `100`. |

## Stop the service

On SIGTERM or SIGINT, the process stops in this order:

1. It cancels each asset upload in progress and each wait for an upload slot, so that the stop does not wait for a large body. The answer is 503 `shutting-down`, and the server reads and drops the body that still comes for 2 s at most, so that the browser shows the answer and does not report a network error. A `media` or `file` upload waits 2 s and tries again after a 503 or a network error (60 times). When the server stays down for all the tries, the page keeps the block and the file if its connection to the server is down or the browser is offline, and it sends the file after it reconnects. When the connection of the page is up, the user sees the notice that the connection failed. It stops new requests, and it waits for the other requests in progress (at most `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT`).
2. It stops the save loop and saves each room that has an unsaved document to the host, at once and in parallel (at most `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT`). A save that runs at the stop does not delay the other rooms: the flush waits for it inside the same bound and saves the room again when it is still dirty. The process does not exit before this step ends.
3. It closes the WebSockets with the code 4410.
4. It stops the peer discovery.

A handoff of a room (see "Several replicas") that runs at this time runs in parallel with the flush and has its own time inside the same bound: the transfer time of the room, which is 30 s plus 1 s for each started MiB. The flush does not save that room a second time, and the process does not unlock it. The pages of that room get the close code 4421.

The process does not unlock the files. The lock stays at the host for up to 30 minutes, and the next process uses the same lock value.

From the start of the shutdown, the replica accepts no new connection, so `GET /healthz` gets a refused connection. A load balancer drops the replica, and the peers drop it after 2 failed probes. The open WebSockets work until the flush ends. New HTTP requests are refused.

The container runtime must wait longer than the two bounds together. Set the stop time of the container (`docker stop --time`, `stop_grace_period` in Compose) above twice `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT`. The worst case of a stop is the HTTP stop, the flush, the queued close (3 s), and the stop of the relay (3 s), so about twice the bound plus 6 s. The Helm chart sets `terminationGracePeriodSeconds` to twice `config.shutdownTimeoutSeconds` plus 15 (315 s by default, and the Compose file has the same value). One save takes 30 s plus 1 s for each MiB of the file, so the default of 150 s covers a `.docs` file of 100 MiB. Lower the value only when your files are small.

## Restore after a crash or a restart

The server keeps the edits of an open file in memory only. When the process crashes or restarts, a page that stays open still holds its document. The page reconnects and sends its epoch, its last known host version, and a flag for unsaved content. The server then lets this page restore the history: the page sends its full state, and the other pages of the file merge with it. The restore happens only when the server can prove that the page holds all that the host file and the server hold. In each other case the server loads the host file, and the pages show their unsaved copy.

- **The session secret must be fixed.** With the random secret of a default start (`BLOCKNOTE_WOPI_SESSION_SECRET` and `BLOCKNOTE_WOPI_SESSION_SECRET_FILE` empty), each page gets close code 4401 after a restart, and no restore is possible. The server logs one warning at start when it makes a random secret. The Helm chart always takes the secret from a Kubernetes Secret (see below).
- **The restore window.** A page that reconnects after a restart can reach the new process before the page that holds the right document. In the first `BLOCKNOTE_WOPI_RESTORE_WINDOW` after the first request that reaches the process (any HTTP request, for example a readiness probe), the server therefore waits before it loads the host file for a file that nobody has opened yet. It also waits 3 s after a page with an epoch that it refused. During the wait, the first page that passes the proof restores. A page that opens the file in this wait shows the loading state, so a window of 5 s can delay the first open after a start by up to 5 s. The window must stay above the largest reconnect delay of a page that holds a document (3 s). Set `0` for no wait: then the page that arrives first decides. With several replicas, the window starts again each time the peer set changes (see "Several replicas").
- **A host that fails at a restart.** When the host answers a check of a page with a timeout, a network error, or a 5xx status, the server does not refuse the page. It waits 2 s, asks again one time, and loads the host file only after 7 s with no pass. A 401, 403, or 404 status is a refusal, and the wait is 3 s.
- **Limit of checks.** The server makes at most 6 checks for one session and one file in 60 s. A page above this limit joins with no claim and loses its restore. A normal page never reaches it. A restart of the process clears the count.
- **A restore seed that does not end.** A page that must send its document for a restore has 10 s from the request of the server to the end, and each update restarts the 10 s. After two failed restore seeds of one page, or three failed restore seeds of all pages, in one wait, the server loads the host file. A page that loses its socket in a restore can come back in 5 s and restore. The wait with no live room is 20 s to 25 s at most for one page. It is 30 s to 50 s for several pages. No variable sets these times, as for the wait of 3 s after a refused page.
- **The host file must be unchanged.** A restore is refused when the host version differs from the version that the page knows, unless the server itself wrote it (the server keeps the version of its last save of each file for 24 h, for at most 10 000 files).
- **A restore writes nothing when nobody has unsaved content.** The server writes to the host only after a real edit.
- **A restore writes nothing when the host already holds the content.** The server keeps the hash of the bytes of its last save. A save of equal bytes, for a host that still has the version of that save, makes no write.
- **Limits.** A crash after the host write and before the page got the new version refuses the restore. The server keeps no log on disk, so content that no page holds is lost.

## Several replicas

You can run more than one replica. Each file then has one owner replica. A replica that gets a request for a file of another replica forwards it to the owner. A page can connect to any replica, so sticky sessions are not needed. A peer source is mandatory for more than one replica. A hash on the `room` query parameter in the load balancer is optional: it can save the forward, and it does not replace the peer source.

What each replica needs:

- **One shared session secret.** Set the same `BLOCKNOTE_WOPI_SESSION_SECRET` (or `BLOCKNOTE_WOPI_SESSION_SECRET_FILE`) on all replicas. A session token that one replica made must be valid on the other replicas. Without a shared secret, a page gets 4401 when it reaches another replica.
- **One peer source.** Set one of `BLOCKNOTE_WOPI_DNS_PEERS`, `BLOCKNOTE_WOPI_PEERS`, or `BLOCKNOTE_WOPI_PEERS_FILE`, and set `BLOCKNOTE_WOPI_PEER_SELF` to the URL of the replica. On VMs, use the static list or the file: each replica probes the others with `GET /healthz`, and no DNS service is needed. In Kubernetes, use the DNS name of a headless Service (`<headless-service>:<port>`, with `http://<pod-ip>:8080` as the URL of the replica). Replicas talk to each other with plain HTTP, and TLS between replicas is not supported: do not expose that port outside the private network. `docs/HIGH-AVAILABILITY.md` has a complete example for three VMs and the rules for the load balancer.
- **A headless Service (DNS source).** The lookup of the host must return one address for each ready replica. In Kubernetes use a Service with `clusterIP: None`, and do not publish addresses of pods that are not ready. A pod that is not ready then never owns a file. The Helm chart makes this Service when `peerDiscovery.enabled` is true.
- **The restore window.** Keep `BLOCKNOTE_WOPI_RESTORE_WINDOW` above 0. It protects the pages at a change of the owner (see below).

With the Helm chart, set `replicaCount` above 1 and `peerDiscovery.enabled=true`. The render fails when `replicaCount` is above 1 and `peerDiscovery.enabled` is false. With peers on and more than one replica, the chart uses a rolling update with `maxUnavailable: 0` and `maxSurge: 1`. With one replica or with no peers, the chart keeps `Recreate`.

### What happens when the peer set changes

The peer set changes at a scale up, a scale down, a rolling update, or a pod restart.

1. A replica acts on a change only when two polls in sequence (5 s apart) give the same new set. A DNS answer that misses a peer for a short time causes nothing.
2. Each replica starts its restore window again at each poll that gives a new set, and again at the confirmed change. A replica that becomes the owner of files has then the time to wait for the pages that hold the right documents.
3. The old owner moves each room that it holds and no longer owns. It saves the pushed document that the host does not have yet, it tells the pages the new host version, and it closes their sockets with the code 4421. It does not unlock the file: the new owner uses the same lock value.
4. The pages connect again, reach the new owner, and restore their documents there by the restore of "Restore after a crash or a restart". One page seeds the room with its full document. The other pages merge with it.

A user sees a short "connecting" state, and no edit is lost. A room that has no page with a valid claim is loaded from the host file after the window.

During the first poll interval after a change, the old owner can still hold a room and already forward or refuse the requests for its file. A push of a page that still holds its socket on the old owner then gets 409, and the page connects again. A DNS answer that misses a peer for one poll can also make a replica serve a file that another replica holds. The page that reaches the wrong replica gets a room with a new history, and it connects again at the first 409.

### Limits of several replicas

- **A conflict state is lost at a handoff.** A room in conflict is closed with 4421 and nothing is saved. The new owner has no conflict state. The pages restore only when the host file is the one that they know. Otherwise the new owner loads the host file, and the pages show the notice for an unsaved copy and not the choice "keep my version" or "load the host version".
- **Two owners at one time can overwrite each other.** For some seconds, two replicas can see different peer sets, and both can hold a room for one file. Both send the same lock value, and Drive compares no version at `PutFile`. The check before each save finds the save of the other replica when the saves follow each other: the second replica enters the conflict state and writes nothing. When the second save runs between the check and the write of the first one, the second write replaces the first with no warning. Only a version check by the host at `PutFile` can close this window.
- **A handoff leaves the lock.** The old owner sends no `Unlock`. When nobody opens the file again, the lock stays up to 30 minutes at the host, and other WOPI editors open the file read-only for that time.
- **A rolling update between two relay protocol versions.** A page that reaches a replica of the other version gets the close 4426 and the notice "Reload the page". A reload drops the edits that no push stored. A release that changes the protocol version needs the `Recreate` strategy or a maintenance window.
- **A room that a replica made while it did not own the file.** A DNS answer that misses a replica for one poll can cause it. At each next poll that gives the confirmed set again, the replica moves the room to the owner with no `Unlock`.
- **A failed save at the handoff is not retried by the old owner.** The old owner closes the sockets in each case. The pages keep their documents and restore on the new owner, which saves them. A page that cannot prove its claim shows its unsaved copy.
- **Assets that no save wrote.** An upload of an image, a video, or a file to a `.docs` file lives in the memory of the owner until a save writes it. A handoff does not move it. The pages that are still open upload their files again after the restore.
- **An edit that no page holds is lost.** The server keeps no log on disk. After a handoff, the pages are the only copy of an edit that no save wrote.
- **A room with content that no push stored.** A page that closed at once after an edit can lose that edit when the owner changes at the same time.

## Resources

Each limit below is a fixed value of the relay, except the three `MAX_*_BYTES` variables.

- **Connections.** The relay accepts at most `MaxConns` (4096) sockets for the process. A socket above this number gets HTTP 503 with `Retry-After: 5`, before the upgrade. One file accepts at most `MaxConnsPerRoom` (100) sockets, and the next socket gets the close code 1013. One user has at most `MaxConnsPerUser` (10) sockets in one file. The next socket of that user gets the close code 1013.
- **Rooms of the relay.** A room exists only after a valid `JOIN` (a session token that the launch made), and one socket joins one room. So a room needs one socket, and the rooms with a socket are at most `MaxConns`. An empty room stays for `EmptyRoomTTL` (30 s) after its last socket, so a client that connects and leaves again can add rooms for that time. Each room needs a session token for its own file, so the count of rooms is also bound by the count of files that users opened. A room holds at most `MaxRoomBytes` (64 MiB).
- **Rooms of the room manager.** These rooms are not bound by `MaxConns`. A room starts at the first authenticated request of a file (also a request with no socket, such as `GET /api/file`). It stays while a user is connected or the room holds content that no save wrote. A room with no user and no unsaved content ends after 15 minutes at most. A room holds the last pushed document (at most `MAX_DOCUMENT_BYTES`) and, for a `.docs` file, the images of the file (at most `MAX_DOCS_BYTES`). The process has no cap on the count of these rooms: it is the count of files that have a valid session. The server also keeps the last save record of at most 10 000 files, and the refusal of at most 256 host versions.
- **Uploads in progress.** At most 64 small uploads, and at most 4 for one file (see "Assets in a `.docs` file"). Each holds its body in memory, at most `MAX_IMAGE_BYTES`. A body above `MAX_IMAGE_BYTES` (a video or a file) has its own slots: at most 8 for the process and 1 for one file. Each holds a buffer of the size of its `Content-Length`, at most `MAX_MEDIA_BYTES`, allocated at once, when the upload has its slot. An upload that waits for a slot holds no buffer.
- **Packs in progress.** The save loop works for at most 4 rooms at one time. A `.docs` save loads the host file when the room has not loaded its images, and then makes the archive. Each save needs at most about two times `MAX_DOCS_BYTES`.

The worst case of memory is the sum of these terms:

```text
relay rooms x 64 MiB
+ open files x (MAX_DOCUMENT_BYTES + MAX_DOCS_BYTES)
+ 64 x MAX_IMAGE_BYTES
+ 8 x MAX_MEDIA_BYTES
+ 4 x 2 x MAX_DOCS_BYTES
```

The second term holds for `.docs` files. For a `.md` or `.txt` file it is `MAX_DOCUMENT_BYTES` only. With the defaults and 100 open `.docs` files at full size, the terms are about 6.4 GiB, 15 GiB, 640 MiB, 400 MiB, and 800 MiB. Real files are far smaller, but a deployment with many users must set a memory limit for the container and watch the largest rooms. Reduce `MAX_DOCS_BYTES` and `MAX_DOCUMENT_BYTES` to reduce the worst case.

## Save and host errors

The service saves each file to the host with a WOPI lock. Before each save it reads `CheckFileInfo` and compares the version of the file with the version that it read or wrote last. When the version differs, the service writes nothing, and the page shows the choice "keep my version" or "load the host version". The reason is `host-changed`.

- Drive compares no version at `PutFile`. A program that writes the file after the check and before the write is overwritten with no warning. The window holds the `Lock` call and the full upload: a few hundred milliseconds for a small file, and several seconds for a large `.docs` file. Only a version check by the host at `PutFile` can close it.
- When the service finds a changed file, it also reads the lock of the file. A foreign lock gives the reason `foreign-lock`. "Keep my version" binds to the host version and to the foreign lock that the page showed. When the host file changes again, or another program locks the file, before the save succeeds, the service enters a new conflict and writes nothing. The user then chooses again.
- A file that comes back from the trash saves with no action of the user. The save follows the back-off of a failed save: at most 5 min plus one pass of the loop (2 s) after the access is back.
- A check, a lock refresh, or a save that fails (5xx, timeout, network) is retried after 1 s, then 2 s, 4 s, and so on up to 5 min. This is not a conflict. The page shows a notice after 60 s of failed saves.
- The page shows a notice at once for these reasons: `no-write-access` (the file is in the trash, or the permission is gone), `access-lost` (the session ended, or the access is lost), and `too-large` (the host refuses the size).
- Keep the logs: the service writes one warning for each failed save with the reason.

## Proof key

The service signs its WOPI calls to Drive with this key. It publishes the public key in the discovery XML. Drive uses it to check the `X-WOPI-Proof` header of each call.

- If the key file does not exist, the service makes a 2048-bit RSA key and writes it. The directory must be writable.
- In Kubernetes, the root file system is read-only. Mount a Secret with a ready key.
- The file holds one or two PKCS8 PEM blocks (`PRIVATE KEY`): the current key first, then the old key.

Make a key:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out proof-key.pem
openssl rand -hex 32 | tr -d '\n' > session-secret
kubectl create secret generic blocknote-wopi-secrets \
  --from-file=proof-key.pem --from-file=session-secret
```

After a key change, Drive must read the discovery again.

## Routes for the reverse proxy

The proxy must forward all of these routes to port 8080:

| Route | Use |
|---|---|
| `/` | The editor page and its static files. |
| `POST /launch` | Drive posts the launch form here. |
| `/api/` | The file API of the page. |
| `/ws` | The WebSocket of the relay. The proxy must pass the upgrade. |
| `/hosting/discovery` | The discovery XML that Drive reads. |
| `/healthz` | Liveness and readiness. The answer is 200 `ok`. From the start of a shutdown, the replica accepts no new connection, so a check gets a refused connection. A proxy can keep it private. |

Caddy passes WebSocket with no extra setting. Nginx needs the `Upgrade` and `Connection` headers.

An upload of a video or a file (`POST /api/assets`) sends up to `BLOCKNOTE_WOPI_MAX_MEDIA_BYTES` in one request. Set these values in the proxy in front of `blocknote-wopi`:

- A body limit of at least `MAX_MEDIA_BYTES`. The default of an nginx ingress is 1 MiB, and it refuses the upload.
- Request buffering off, so that the proxy streams the body to the service. With the buffering on, the proxy takes the whole body before the server decides, so each try of a refused upload (429) sends the whole file to the proxy.
- A read timeout of at least the upload deadline: 60 s between two parts of 4 MiB, and 5 minutes plus 6 s for each MiB in total (about 10 minutes for 50 MiB). The default of an nginx ingress is 60 s.
- Timers above `BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT` (45 s by default). A large upload that waits for a slot reads no body, so the proxy is still sending the request and gets no answer for that time. In nginx, the timers that apply are `proxy_send_timeout` (between two writes to the service, 60 s by default) and, with `proxy_request_buffering off`, `client_body_timeout` (between two reads from the browser, 60 s by default). ingress-nginx has no annotation for `client_body_timeout`: set the key `client-body-timeout` in the ConfigMap of the controller. `proxy_read_timeout` applies only after the proxy sent the whole body. With request buffering on, the wait starts after the browser sent the whole file to the proxy, so the 429 comes later for the user. The Helm value `config.uploadSlotWaitSeconds` sets the wait.
- A proxy that closes a request with a body above its limit (`client_max_body_size`) or with no valid session gives the page a network error: it tries again 60 times in 2 minutes and then shows the notice that the connection failed. Set the body limit of the proxy above `MAX_MEDIA_BYTES`.

The Helm values (`ingress.annotations`) show an example for ingress-nginx. The proxy in front of Drive must allow a `PutFile` body of `MAX_DOCS_BYTES` too.

## Response headers of the page

The page and its assets carry these headers:

- `Content-Security-Policy`: `default-src 'none'`, `script-src 'self'`, `connect-src 'self'`, `worker-src 'self'` (the page starts its own parse worker), `media-src blob:` (the page plays a video or an audio file from a `blob:` address that it makes of an asset), and the other directives that the build needs. `object-src 'none'` stays, and the policy has no `frame-src`. `frame-ancestors` lists the origins of `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS`. With an empty list, it is `'none'`.
- `Referrer-Policy: no-referrer`.
- `X-Content-Type-Options: nosniff`.
- `Cache-Control: no-store` on the launch answer.

The reverse proxy must not replace these headers. Drive must run from an allowed origin, or the browser refuses to show the editor in the frame.

## Drive settings

Set these values on the Drive backend and on the Drive Celery worker. They are Drive settings, not settings of `blocknote-wopi`.

```sh
WOPI_CLIENTS=blocknote
WOPI_BLOCKNOTE_DISCOVERY_URL=https://blocknote.example.org/hosting/discovery
WOPI_SRC_BASE_URL=https://drive.example.org
```

- `WOPI_CLIENTS` lists client names, separated by commas. For each name `<n>`, Drive needs `WOPI_<N>_DISCOVERY_URL`, in upper case.
- `WOPI_SRC_BASE_URL` is the base of the `WOPISrc` URL. It must be the address of Drive as `blocknote-wopi` reaches it. The service calls the `WOPISrc` URL exactly as Drive gives it.
- `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS` must contain the origin of `WOPISrc`.
- `/launch` accepts only a `WOPISrc` of the form `<origin>/<path>/wopi/files/<id>`, with one optional final `/`. The path has no `.`, `..`, empty, or percent-encoded part. The URL has no user, query, or fragment. The `<id>` has 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`. Drive sends `/api/v1.0/wopi/files/<uuid>/`. A `WOPISrc` of another form, a bad form body, or a missing access token gets 400. A `WOPISrc` on an origin that is not allowed gets 403. A host error gets 502. A file with an unknown extension gets 415.
- The service reads at most 1 MiB of a `CheckFileInfo` answer, and a larger answer fails the launch. It reads at most 4 KiB of the body of a WOPI error answer, and an error message shows at most 256 bytes of it.
- A file has one `WOPISrc` while its room lives. A session with another `WOPISrc` for the same file is refused (HTTP 401, WebSocket close 4403). The two spellings with and without a final `/` are the same `WOPISrc`. `/launch` writes the scheme and the host in lower case, removes leading zeros of the port, and removes a default port, so spellings that differ in letter case or by `:443` (also `:0443`) (`:80` for `http`) give one `WOPISrc` and one room. A file ID in the form of a UUID (32 hexadecimal digits, with or without hyphens, in any letter case) must be in the canonical form: lower case, with hyphens. `/launch` refuses any other spelling with 400, so that one file has one room and one lock value.

### Start the discovery task

Drive reads the discovery in a Celery task. Celery beat starts the task one time each day at 03:00 (the default of the `WOPI_CONFIGURATION_CRONTAB_*` settings), and a Celery worker runs it. Both must run: without Celery beat the task never starts, and without a worker it never runs. To read the discovery now, run in the Drive backend:

```sh
python manage.py trigger_wopi_configuration
```

This command also needs the Celery worker. Drive keeps the result in its cache for 24 hours.

### Which client wins an extension

Drive builds one map from the discovery of each client. For each extension, the last client in `WOPI_CLIENTS` wins. If an office suite (Collabora or OnlyOffice) on the same Drive instance also publishes an edit action for `md` or `txt`, put `blocknote` last. The last client in `WOPI_CLIENTS` wins:

```sh
WOPI_CLIENTS=collabora,blocknote
```

Check the result after the discovery task ran. Dump the map in the Drive backend:

```sh
python manage.py shell -c 'from django.core.cache import cache; print(cache.get("wopi_configuration"))'
```

In the output, find the entries `md`, `txt`, and `docs` under `extensions`. The `client` field must be `blocknote`. The extension always wins over the MIME type.

### Text files

The editor shows one paragraph for each line of a `.txt` file, with no formatting. The file keeps its byte order mark, its line ends, and its final newline. An edit changes only the lines that the user changes. A file above 256 KiB, or a file that is not UTF-8, opens as read-only text.

### Upload allow list

Drive refuses an upload by its extension. By default, `.md` and `.txt` are allowed. `.docs` is refused with the code `item_create_file_extension_not_allowed`. The default of our service publishes `md`, `txt`, and `docs`, so you must permit `.docs` in Drive before a user can upload a `.docs` file.

To accept `.docs`, use one of these:

- Set `RESTRICT_UPLOAD_FILE_TYPE=off` on the Drive backend. This is the simple way, but it removes all checks.
- Set `FILE_EXTENSIONS_ALLOWED`. This list replaces the whole default list. Copy the default list and add `.docs`.

Drive also checks the type of the content after an upload (`FILE_MIMETYPE_ALLOWED`, `upload_ended`). It detects the type with libmagic and with the extension (`mimetypes`). When libmagic gives a generic type such as `text/plain`, Drive takes the type of the extension. For a `.md` file, libmagic gives `text/plain` and the extension gives `text/markdown`, so Drive keeps `text/markdown`. Both types are in the default list, so a `.md` upload passes. If you set `FILE_MIMETYPE_ALLOWED`, keep `text/markdown`, `text/plain`, and `application/x-empty` (an empty file) in it. A refused type gives the code `file_type_not_allowed`.

### Assets in a `.docs` file

A `.docs` file stores raster images (PNG, JPEG, GIF, and WebP), video and audio files, and files. The server finds the class of an upload from its bytes only (see section 20 of `docs/PROTOCOL.md`). A media file is MP4, M4A, WebM, Ogg, MP3, WAV, or FLAC. The server reads no codec, so a file of these types can still fail to play in a browser, and the page then offers the download. QuickTime, Matroska, AVI, HEIC, and AVIF files are stored as files. A `file` asset has the type `application/octet-stream` in each answer, and the page saves it with a `Blob` of that type.

The server refuses an SVG upload as an image with 415 `image-type`. The page refuses an SVG as an image and tells the user to export a PNG, so the file holds no vector image. A user can add an SVG as a file. The server does not show an SVG entry, or an image above `BLOCKNOTE_WOPI_MAX_IMAGE_PIXELS`, from a host file. The server keeps the entry in the room and writes it back unchanged at each save while the document names it. A lowered limit hides an image and keeps it in the file. The entry counts for `BLOCKNOTE_WOPI_MAX_DOCS_BYTES`.

A `.docs` file has `format` 1 in `info.json` and `schema` 1 in `document.json`, with or without a media or file entry. The reader refuses a `format` above 1 with `docs-newer`.

The sum of the assets of one file is limited to `MAX_DOCS_BYTES` minus a reserve of 4 MiB (96 MiB with the defaults). Two files of 50 MiB do not fit. An asset that no block names counts until the room ends, because the service has no route that deletes an asset.

Each save sends the whole archive. A text edit in a file with 100 MiB of media sends 100 MiB to the host, once for each save interval and only after a change. The network between the service and Drive must carry this, and the proxy in front of Drive must allow a body of `MAX_DOCS_BYTES`. Drive scans the whole archive for malware after each save. A file inside the archive that the scanner flags marks the whole `.docs` file.

The server accepts at most 4 uploads in progress for one file and 64 for the process. A body above `MAX_IMAGE_BYTES` has its own caps: 1 for one file and 8 for the process, and it needs a `Content-Length`. A large upload that finds no free slot waits for one (`BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT`, 45 s) and reads no part of its body in that time; at most 2 uploads of one file and 16 of the process wait, and the next ones get 429 at once. A small upload above a cap gets 429 at once. A 429 has the code `too-many-uploads`. The server answers a refused request (a status of 400 or more, for example 401, 413, 429, or 503) with a complete answer that has a `Content-Length`, and then reads and drops the rest of its body, so that a browser shows the answer. The drain reads at most `MAX_MEDIA_BYTES` plus 1 MiB. A body with a longer `Content-Length` gets the answer and a closed connection. At most 4 drains run for one file and 16 for the process: the next refused request gets its answer and a closed connection. Chromium and Firefox give the answer of a refusal to the page when the body is nearly or fully sent, so each try of a refused upload (429) sends the whole file: the worst case of a large upload that finds no slot is 4 tries, which is 4 x 45 s of wait and 4 times the size of the file (200 MiB for a file of 50 MiB), and then the user sees a notice. The wait of the server before each answer holds the sender, and it costs no bytes. The page waits 2 s and tries again after a 429 (3 times) and after a 503 or a network error (60 times, 2 minutes), for each `media` or `file` upload, one large body at a time. It never tries again an image upload. After the last try of a 429 it shows the notice that the server has too many uploads for the file. The caps are fixed values. A body must keep sending: it loses its slot after 60 s with no part of 4 MiB.

## Known limits

- With one replica (the default), the Helm chart uses the `Recreate` strategy. For more than one replica, see "Several replicas" and its limits.
- Drive cannot create a `.md` or `.docs` file. The user must upload one.
- Drive finds the type of a file from its content, not from its name. An empty `.docs` file gets `application/x-empty`, and a `.docs` archive gets `application/zip`. The routing works, because the extension wins.
- A zero-byte upload keeps the type `application/x-empty` in Drive. Drive search does not index such a file. The routing still works, because the extension wins.
- The service keeps no version history. Drive keeps the current file only.
- A tab that closes less than about 2 s after the last key can lose that last edit, when the file is above 60 000 bytes and no other page has the file open. The browser can cancel the push at close of such a file. The server keeps no room for content that no push stored: that room ends 30 s after its last page.
- A hidden page that the browser destroys before its push request starts can lose its last edit in the same way.
- The conflict state is lost at a crash and at a handoff. The pages then show the notice for an unsaved copy, not the choice "keep my version" or "load the host version".
- Two owners can race between a check and a write (see "Limits of several replicas"). A program that writes the host file in this time is also overwritten.
- A kill of the server between a `PutFile` and the delivery of its event makes the pages show their unsaved copy, because the new process has no record of the save. No content is lost.
- A page that comes back after other pages saved and closed can show the notice "changes lost" with a copy, although the host file holds all content.
- The write timeout of a socket grows with the size of the frame (30 s at least, 1 s for each 32 KiB, 10 minutes at most). A page that needs more than about 10 s for one large frame can close the socket for a missing `PONG` and connect again.
- The service keeps open rooms in memory. A restart or a change of the owner closes them, and the open pages restore their documents (see "Restore after a crash or a restart").
- The save of a file reads the host version before it writes, and a window stays between the check and the write (see "Save and host errors").
- "Keep my version" covers only what the user saw: one host version and one foreign lock (see "Save and host errors"). A later change gives a new conflict.

## Check a running service

```sh
curl -fsS https://blocknote.example.org/healthz
curl -fsS https://blocknote.example.org/hosting/discovery
```

The discovery XML must list your extensions and a `proof-key` element.

See `docs/PROTOCOL.md` for the relay protocol.

## Release limits

The release has no test gate, no signature, and no provenance attestation.
