# High availability

This document describes how to run more than one `blocknote-wopi`
replica, and what each replica does when the set of replicas changes,
when a replica stops, or when a replica fails. It is the
deployment-facing companion to [`docs/ARCHITECTURE.md`](ARCHITECTURE.md),
which describes the general design.
[`docs/DEPLOYMENT.md`](DEPLOYMENT.md) gives the install steps and the
full list of variables. [`docs/PROTOCOL.md`](PROTOCOL.md) gives the
wire format of the relay, the shutdown order, and the steps of a
handoff.

## What the service keeps, and where

Each file has one collaboration room. The relay keeps one ordered
log of Yjs updates for each room. A log is valid on one replica only,
because two logs of one file are two histories, and two histories
cannot merge. So each file must have exactly one owner replica at a
time.

| Place | What it holds |
|---|---|
| Memory of the owner replica | The relay room: the log, the epoch, the instance, the presence of the users. The room manager: the `WOPISrc` of the room, the last pushed document, the assets of a `.docs` file, the WOPI access tokens of the open sessions, the lock state, the conflict state, the record of the last save of each file. |
| The WOPI host | The file bytes, the file version, the WOPI lock, and the write permission of each user. |
| The page | The full Yjs document, its epoch, its instance, its log position, the last host version that it knows, and a flag for content that no saved file covers. |
| Nowhere (stateless) | The session token. It holds the WOPI access token in a sealed form. Each replica that has the session secret can verify it. |

The service writes nothing to disk, except the proof key when it
generates one. A replica that loses its memory loses its rooms. The
pages and the WOPI host hold the content, and the restore rebuilds the
room (see "Restore after a server loss").

## Topologies

| | One replica | Several replicas |
|---|---|---|
| Peer discovery | None | DNS name in `BLOCKNOTE_WOPI_DNS_PEERS` |
| Owner of a file | The only replica | The rendezvous-hash winner of the peer set |
| Load balancer | Any | Any, with the rules below |
| Helm | `replicaCount: 1`, `Recreate` | `replicaCount` above 1, `peerDiscovery.enabled`, `RollingUpdate` |
| Failure of the replica | Downtime until a new process starts | Other replicas take the files of the failed replica |

### One replica

This is the default. Leave `BLOCKNOTE_WOPI_DNS_PEERS` and
`BLOCKNOTE_WOPI_DNS_SELF` empty. The service then has no routing
layer and no peer lookup. The Helm chart keeps the `Recreate`
strategy, so the old pod stops before the new pod starts. Two pods
that do not know each other never edit the same file.

A restart of the single replica closes each socket. The pages
connect again and restore their documents (see "Restore after a
server loss"). During the restart, the service is not available.

The Compose example in `deploy/docker` runs one replica. It has no
peer discovery.

### Several replicas with DNS peer discovery

Each replica resolves a DNS name every 5 seconds. Each address that
the name returns becomes one peer at `http://<address>:<port>`. Each
replica computes the owner of a file from the file id and the peer
set. All replicas that see the same peer set pick the same owner. No
replica talks to another replica to agree on the owner.

Two variables configure it:

- `BLOCKNOTE_WOPI_DNS_PEERS` is `<host>:<port>` of the peer-discovery
  DNS name. Empty means one replica.
- `BLOCKNOTE_WOPI_DNS_SELF` is the URL of this replica, as another
  replica reaches it. The service refuses to start when `DNS_PEERS` is
  set and `DNS_SELF` is empty.

`DNS_SELF` must be equal to the URL that the service builds from its
own DNS record: `http://<ip>:<port>`, with the IP address in the
canonical text form of Go (an IPv6 address in brackets). The service
removes a final `/` and then compares the two strings. When they
differ, this replica never sees itself as an owner. The files that
the hash gives to its DNS address then fail: the replica forwards each
request for such a file to its own DNS address, the forwarded request
comes back with the hop header, and the answer is 421 (see "How a
request reaches the owner"). The pages of these files connect again
with back-off and fail again, until you correct `DNS_SELF`.

All replicas must share these values:

- The session secret (`BLOCKNOTE_WOPI_SESSION_SECRET` or
  `BLOCKNOTE_WOPI_SESSION_SECRET_FILE`). A session token that one
  replica made must be valid on the others. Without a shared secret, a
  page gets the close code 4401 on the other replica. The secret must
  also stay the same over a restart (see "Restore after a server
  loss").
- The proof key. Each replica signs its WOPI calls with its own key
  and publishes the public part in the discovery XML. The WOPI host
  reads that XML through the load balancer, so it gets the keys of one
  replica only. When the host checks the proof, it refuses the calls
  of a replica with another key. The chart mounts one key from the
  Secret on each pod.
- `BLOCKNOTE_WOPI_PUBLIC_URL`. The relay accepts a WebSocket upgrade
  only from the host of this URL.
- `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS`. Any replica can get the
  launch.
- The size limits and the timers. The launch gives the limits to the
  page, so a replica with other limits gives a different answer.

#### Kubernetes: Deployment plus a headless Service

The Helm chart at `deploy/helm/blocknote-wopi` implements this
topology. [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) gives the install
steps. These values turn it on:

```yaml
replicaCount: 3
peerDiscovery:
  enabled: true
secret:
  existingSecret: blocknote-wopi-secrets
```

The chart does these things when `peerDiscovery.enabled` is true:

- It makes a headless Service named `<release>-peers` with
  `clusterIP: None` and `publishNotReadyAddresses: false`. A pod that
  is not ready never enters the DNS answer, so it never owns a file.
- It sets `BLOCKNOTE_WOPI_DNS_PEERS` to `<release>-peers:8080`.
- It sets `BLOCKNOTE_WOPI_DNS_SELF` to `http://$(POD_IP):8080`. The
  downward API gives `POD_IP`.

The chart fixes the port at 8080. Do not change the port of
`BLOCKNOTE_WOPI_LISTEN_ADDR` with `extraEnv`. The value
`http://$(POD_IP):8080` is a valid URL for an IPv4 pod address only.
On an IPv6 pod network, the service does not start. The chart supports
IPv4 pod networks only.

The render fails when `replicaCount` is above 1 and
`peerDiscovery.enabled` is false. With more than one replica and
peers on, the chart uses `RollingUpdate` with `maxUnavailable: 0` and
`maxSurge: 1`. In each other case, the chart uses the value of
`strategy`, which is `Recreate` by default. The chart does not set an
anti-affinity rule. Set `affinity` to spread the pods over the nodes.
Set `podDisruptionBudget.enabled` to limit the voluntary evictions.

The Service of the release (`service.yaml`) stays the client-facing
Service. The ingress points to it. The chart has no autoscaler: you
set the count of replicas with `replicaCount`.

#### VMs and other platforms

The service needs one DNS name whose records list the healthy
replicas only. Any health-checked DNS works. Consul service DNS is an
example. The platform decides which replica is healthy: a replica
that fails its check must leave the answer. Set `DNS_SELF` to the
address of each node. It is not the same value on each node.

The service builds each peer from an IP address of the answer. It
uses `http://` only. TLS between replicas is not supported. A caching
resolver between the service and the DNS server must keep a low TTL.
A resolver that caches longer than the health check holds a stale
peer set (see "Empty or stale DNS answer").

### What the load balancer or ingress must do

- It must pass the WebSocket upgrade on `/ws`.
- It must keep the query string. The `room` parameter routes the
  request to the owner.
- It must keep an idle WebSocket open for more than 20 seconds. The
  server sends a ping every 20 seconds, and the page every 15 seconds.
- It must apply the upload settings of
  [`docs/DEPLOYMENT.md`](DEPLOYMENT.md), section "Routes for the
  reverse proxy". The Helm values (`ingress.annotations`) show an
  example for ingress-nginx.
- It must use `GET /healthz` for the health check. The answer is 200
  as long as the process listens. It does not test the WOPI host.

The load balancer does not need these:

- It does not need a hash on `room`. A replica that gets a request for
  a file of another replica forwards it.
- It does not need sticky sessions.

The load balancer must not do these:

- Do not expose the port of a pod outside the cluster. Replicas call
  each other on the normal routes with plain HTTP.
- Do not remove or rewrite the `room` parameter.
- Do not use more than one replica without peer discovery. Without
  `BLOCKNOTE_WOPI_DNS_PEERS`, each replica believes that it owns each
  file. A load balancer that hashes on `room` can keep each file on
  one replica, but there is then no handoff and no protection against
  two owners. The chart refuses this setup, and the service does not
  support it.

## How a request reaches the owner

The `internal/peers` package decides the owner. The `internal/app`
package wraps `/ws` and the `/api/` routes in the routing middleware
of `internal/peers`.

The owner of a file is the peer with the highest score of
`sha256(<file id> NUL <peer URL>)` (the first 8 bytes, as a number).
For equal scores, the larger URL wins. When a peer leaves, only the
files of that peer move. When a peer joins, each other peer gives up a
part of its files.

The middleware reads the `room` query parameter. The page sets it to
the file id. The service does not trust it:

1. No `room`, or the cluster is off: the replica serves the request.
2. This replica owns the room: the replica serves the request.
3. Another replica owns the room: the replica forwards the request to
   the owner with one shared reverse proxy. It keeps the `Host` header
   and sets the header `X-Blocknote-Wopi-Hop: 1`. A WebSocket upgrade
   goes through the same proxy.
4. The request already has the hop header and this replica still does
   not own the room: the two replicas disagree. The answer is 421
   with the text `misdirected request: peer ownership
   disagreement`. The replica forwards a request one time at most.
5. The forward fails (the owner is down or does not answer): the
   answer is 502.

A client cannot force a 421 with its own hop header. The middleware
removes the incoming header, and only the value `1` counts.

The `room` parameter only routes. The handlers check the owner again
with the file id of the verified session token. A non-owner replica
answers 421 `wrong replica` on a file route, and it closes a
WebSocket with 4421. It does this before it creates any room, so a
replica that does not own a file never holds a room for it. A client
that changes `room` reaches no file that its token does not name.

| Route | Does the page send `room`? | Result on a non-owner replica |
|---|---|---|
| `GET /ws` | Yes | Forwarded to the owner |
| `PUT /api/file` (file push) | Yes | Forwarded to the owner |
| `POST /api/assets`, `GET /api/assets/{id}` | Yes | Forwarded to the owner |
| `GET /api/file`, `GET /api/file/conflict` | Yes | Forwarded to the owner |
| `POST /api/file/conflict/resolve` | Yes | Forwarded to the owner |
| `POST /launch`, `GET /hosting/discovery`, `GET /healthz`, the static files | Not used | Served by the replica that gets them |

The page sends `room` on each API call. A call with no `room` that
reaches a replica that is not the owner gets 421 `wrong replica`. The
page never sends such a call.

A request for a large upload crosses two replicas. The replica that
gets the body forwards it to the owner. Both replicas apply the long
deadline of an upload. The forward sets no response timeout of its
own.

### The WebSocket path

1. The page opens `GET /ws?room=<file id>` on any replica.
2. The routing middleware forwards the upgrade to the owner, or the
   local replica serves it.
3. The page sends `JOIN` with its token. The owner verifies the token
   and the ownership. A replica that does not own the file closes the
   socket with 4421.
4. The owner sends `WELCOME`. From now on, the owner orders the
   updates of the room in its log.

The replica that gets the upgrade keeps the socket open and copies the
frames in both directions. When the owner or the link fails, the
socket closes, and the page connects again.

## Peer set changes

Each replica polls the DNS name every 5 seconds. A lookup has a limit
of 5 seconds. Each poll gives a set of peers. The service uses the
set in two ways:

- The routing follows the last poll at once. A request uses the
  newest set.
- The handoff of rooms follows the confirmed set only. A replica
  acts on a change when two polls in sequence give the same new set.
  A set that one poll gives and the next poll takes back causes no
  handoff. The first set after the start counts as confirmed at once.

At each poll that gives a set that differs from the confirmed set,
the replica restarts its restore window. It restarts the window
again when the second poll confirms the set. When the second poll
confirms a change, the replica also starts the handoff of the rooms
that it holds and does not own now. When a poll gives the confirmed
set again, the replica moves each stray room that it holds (see "A
stray room").

A failed lookup keeps the previous set. The service logs a warning
(`peers: dns lookup failed, keeping previous peer snapshot`) and tries
again at the next poll. A failed lookup does not count as a poll for
the check of two polls in sequence.

A new replica resolves the name at once when it starts. Its own
address is not in the answer until the pod is ready. Until then, the
new replica owns no file and forwards each request to another
replica.

### What happens in each case

| Event | What happens |
|---|---|
| Scale out | The new pod becomes ready and enters the DNS answer. After one poll, each replica routes a part of the files to the new pod. After the second poll, the old owners hand off those rooms (see "Handoff of a room"). |
| Scale in | The pod that leaves stops (see "Shutdown"). It saves its rooms and closes each socket with 4410. The pages connect again to the new owners and restore their documents. Only the files of the leaving pod move. |
| Rolling update | See below. |
| Crash of a replica | See below. |
| Network partition | See below. |
| Empty or stale DNS answer | See below. |

#### Rolling update

The identity of a peer is its address. A new pod does not take over
the files of the pod that it replaces. With `maxSurge: 1`, each step
is a scale out (the new pod joins, and the old owners hand off a part
of their rooms), then a stop of one old pod (it flushes its rooms and
closes the sockets with 4410).

Each file moves at least once, because each old pod leaves. A file
can move more than once: when its owner stops, the next owner can be
another old pod that stops later. A computation of the rendezvous hash
with 3 old and 3 new pods gives these values: about 56 % of the files
move once, 37 % two times, and 7 % three times.

A page sees a short "connecting" state each time its file moves. The
pages restore their documents on the new owner, and no edit is lost
when the restore passes (see "Restore after a server loss").

A release that changes the relay protocol version needs the
`Recreate` strategy or a maintenance window. A page that reaches a
replica of the other version gets the close code 4426 and the notice
"Reload the page". A reload drops the edits that no push stored.

#### Crash of a replica

A crash (an out-of-memory kill, a lost node, a `SIGKILL` after the
grace period) gives no flush and no close frame. The replica loses
these items:

- The log of each room and the documents that no save wrote.
- The assets of a `.docs` file that no save wrote.
- The conflict state of each room.
- The records of the last save.

The lock stays at the WOPI host until its TTL ends (30 minutes). The
next owner uses the same lock value.

The sockets of the failed replica break. A page sees a close with no
known code and connects again with back-off. Until the platform
removes the replica from the DNS answer, the other replicas still
forward its files to it, and they answer 502. After the answer
changes, the new owner starts each room with no history. The pages
restore their documents there. Edits that only the lost memory held
are gone. The section "Cases where edits can be lost" lists the cases.

A container that restarts in the same pod keeps its address. While the
container is down, the pod is not ready and leaves the DNS answer, so
the other replicas can take its files. When the pod is ready again, it
owns the same files as before, with empty memory.

#### Network partition between replicas

The service has no failure detector of its own. The peer set comes
from DNS only. The service does not test the link between two
replicas.

- When replica A cannot reach replica B, and DNS still lists B: A
  answers 502 for the files of B. The sockets that cross the broken
  link close, and the pages that connect through A cannot edit those
  files. The pages on B keep editing. No failover occurs, because the
  DNS answer did not change.
- When two groups of replicas get different DNS answers, both groups
  can think that they own a file. The result is a short time with two
  owners (see "Known limits"). The replicas agree again when the
  answers agree again. A forwarded request that the second replica
  does not own gets 421 `misdirected request: peer ownership
  disagreement`.

#### Empty or stale DNS answer

- A lookup that fails keeps the previous peer set. The image builds
  the binary with `CGO_ENABLED=0`, so it uses the resolver of the Go
  standard library. This resolver reports an answer with no address
  (`NXDOMAIN`, or `NOERROR` with no record) as an error. So an empty
  answer also keeps the previous set. The C resolver of a binary built
  with cgo also reports an error for such an answer.
- When a replica holds an empty set (at start, before the first
  successful lookup), it owns each file and serves it locally. This
  window ends at the first successful lookup.
- A caching resolver that holds an old answer keeps a failed replica
  in the set. The requests for its files get 502 until the cache
  entry ends. A new replica also enters the set late.
- A DNS answer that misses a replica for one poll gives its files to
  other replicas for that poll. A page that opens such a file makes a
  room on a replica that is not the real owner. The next poll that
  gives the confirmed set again moves the room (see "A stray room").

## Handoff of a room

A handoff moves a room away from a replica that is no longer the
owner. It runs after a confirmed change of the peer set. Up to 8
rooms move at the same time.
[`docs/PROTOCOL.md`](PROTOCOL.md), section "Handoff at a change of the
owner", gives the steps in full. In short, the old owner does these
steps in order for each room that it holds and does not own:

1. The room manager marks the room "handed off". The save loop, the
   flush at shutdown, and the close of the room never touch it again.
   Nothing sends `Unlock`.
2. The room manager saves the pushed document one time, when the host
   does not have it yet and the room is not in conflict. The limit is
   the transfer time of the room: 30 seconds plus 1 second for each
   started MiB of the document and the assets (never less than 25
   seconds). A save of a push that covers the whole document queues
   the event `host-version` to each connection.
3. The relay closes each socket of the room with the close code 4421
   (`room moved`), after the ordered items of the queue. A socket that
   does not drain in 3 seconds closes anyway.
4. The room manager and the relay delete their rooms.

A save that fails does not stop the close. The old owner does not
retry it. The pages keep their documents.

A room in conflict is closed with 4421 and no save. The conflict
state is lost.

The old owner never sends `Unlock`, because the new owner sends the
same lock value. When nobody opens the file again, the lock stays at
the WOPI host for up to 30 minutes, and other WOPI editors open the
file read-only for that time.

### What the page does

[`docs/PROTOCOL.md`](PROTOCOL.md), section 15, lists all close codes.
These codes matter for several replicas:

| Close code | Meaning | Action of the page |
|---|---|---|
| 4421 | This replica does not own the file now | Connect again. The first try has no delay. |
| 4410 | The server stops | Connect again with back-off |
| 4401 | The token is not valid or it expired | Open the document again from the host |
| 4403 | No permission, or the `WOPISrc` of the session is not the `WOPISrc` of the room | Show an error. Do not connect again. |
| 4426 | The client is too old | Load the page again |
| 4429, 1013 | Rate limit, overload, or a full room (also the limit of connections for one user in one room) | Connect again after at least 3 seconds |

The back-off starts at 250 ms and doubles, with a random factor from
0.5 to 1. It stops at 10 seconds. For a writer that holds an edited
document with an epoch, it stops at 3 seconds, so the page reaches a
new process inside the restore window.

After a 4421, the page sends `JOIN` with its epoch, its instance, its
log position, its host version, and its unsaved flag. The restore
decides what follows. The first writer whose claim passes seeds the
room on the new owner with its full state. The other pages merge with
that seed. A page that the check refuses gets a seed from the file
with a new epoch.

A push of a page that still holds its socket on the old owner goes to
the new owner. The new owner has no room, and it answers 409. The page
stops its pushes and waits for the close of its socket. When neither a
reset nor a close comes in 10 seconds, the page closes its own socket
with the code 4000 and connects again.

### A stray room

A replica can hold a room for a file that it does not own and that no
change of the confirmed set explains. A DNS answer that missed a
replica for one poll can cause it. At each poll that gives the
confirmed set again, the replica moves each such room with the steps
above. A replica that has no such room makes no call to the host.

## Shutdown

The process stops on `SIGTERM` or `SIGINT`.
[`docs/PROTOCOL.md`](PROTOCOL.md), section "Shutdown order", and
[`docs/DEPLOYMENT.md`](DEPLOYMENT.md), section "Stop the service", give
the steps in full. In short:

1. The HTTP server stops. It first cancels each asset upload in
   progress and each wait for an upload slot (503 `shutting-down`).
   It accepts no new request and waits for the other requests in
   progress. The limit is `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT`.
2. The room manager stops the save loop. It saves each dirty room
   that is not in conflict, with up to 4 saves at the same time. The
   limit is `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` again. A handoff in
   progress continues in parallel, inside the same limit. The process
   starts no new handoff. A room that a handoff moves is not saved a
   second time.
3. The relay closes each socket with 4410, after the ordered items of
   its queue. The relay refuses a new `JOIN` from this step on. A
   socket that does not drain in 3 seconds closes anyway.
4. The relay stops, and the peer discovery stops.

The process does not unlock the files. The lock stays at the WOPI
host for up to 30 minutes, and the next owner uses the same value. The
process does not hand its rooms to another replica. The pages restore
on the new owner after the 4410.

A room in conflict is not saved at shutdown. The pages keep their
documents, and the restore refuses them when the host file changed.

The platform must wait longer than the two limits together. The worst
case is two times `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` plus about 6
seconds: up to 3 seconds for the queued close, and up to 3 seconds for
the close handshake when the relay stops.

| Setting | Default | Rule |
|---|---|---|
| `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` | `150s` | A save takes 30 seconds plus 1 second for each MiB, so the default covers a `.docs` file of 100 MiB. |
| `terminationGracePeriodSeconds` (chart) | `315` | The chart sets it to two times `config.shutdownTimeoutSeconds` plus 15. |
| `stop_grace_period` (Compose) | `315s` | Keep it above two times the timeout plus 6 seconds. |

When the platform sends `SIGKILL` before the process ends, the crash
case applies. When the flush does not end in time, the process logs
`room: shutdown flush did not complete cleanly`. This can occur when
many large rooms are dirty, because only 4 saves run at the same time.

The service has no drain state. `/healthz` answers 200 until the
listener closes. The chart has no `preStop` hook. A pod that stops
can still get requests for a few seconds, until the platform and the
other replicas see the change. The requests that reach the closed
listener fail, and the pages try again.

An asset upload that the stop cancels gets 503. The page sends it
again every 2 seconds, up to 60 times, so the next owner can take it.
An asset that no save wrote lives only in the memory of the owner. A
handoff does not move it, and a crash loses it. The pages that are
still open send their files again after the restore. A replica that
forwards a body to the owner cancels its own read at its own
shutdown.

## Restore after a server loss

The server keeps no log on disk. After a crash, a restart, a handoff,
or the end of a room, a page still holds its document. The restore
lets that page rebuild the room.
[`docs/PROTOCOL.md`](PROTOCOL.md), section 8, gives the rules, and
[`docs/DEPLOYMENT.md`](DEPLOYMENT.md), section "Restore after a crash
or a restart", gives the times. In short:

1. The page connects and sends `JOIN` with its epoch, instance,
   position, last host version, and unsaved flag.
2. The server runs the restore check. It passes only when the server
   can prove that the page holds all that the host file holds. The
   check reads `CheckFileInfo` with the token of the page. The user
   must be able to write. The host version must equal the version that
   the page knows, or the record of the last save of the server must
   name it.
3. When the check passes, the page is the restore seeder. It sends its
   full state in one update. The room continues the old epoch. The
   other pages merge with the seed.
4. When the check refuses, or no page has a claim, the first writer
   seeds from the host file with a new epoch.

The restore needs these conditions:

- A fixed session secret. With the random secret of a default start,
  each page gets 4401 after a restart, and no restore is possible. The
  chart always takes the secret from a Kubernetes Secret.
- A host file that is unchanged since the page read or wrote it. The
  server also keeps the record of its own last save of each file (at
  most 10 000 files, 24 hours) to accept a save that no page saw.
  A handoff does not move this record. The new owner has none.
- A writer with a valid write session. A reader cannot restore.
- At most 6 checks for one session and one file in 60 seconds.

### The restore window

A page that reconnects can reach the new process before the page that
holds the right document. The room therefore waits before it starts a
seed from the file. The wait applies to a room with no epoch only.

- `BLOCKNOTE_WOPI_RESTORE_WINDOW` (5 seconds by default) counts from
  the first HTTP request to the process. It restarts at each poll that
  gives a new peer set, and again when a second poll confirms that
  set. The first request is often the readiness probe. `0` turns the
  wait off.
- After a page whose claim the check refuses, the room waits at least
  3 seconds from the `JOIN` of that page.
- A claim that the host could not decide (a timeout, a network error,
  a 408, a 429, or a 5xx status) gets one more check after 2 seconds.
  The room waits at least 7 seconds for it.
- A restore seed has `BLOCKNOTE_WOPI_RESTORE_SEED_TIMEOUT` (10
  seconds by default) without an update. After two failed seeds of one
  page, or three failed seeds in all, the server loads the host file.

The window must stay above the largest reconnect delay of a page that
holds a document (3 seconds). A new pod can become ready and routed
later than the window. Raise the window when your platform needs more
time to route traffic to a new pod. A larger window delays the first
open of a file after a start by up to the same time.

The routing moves a file to its new owner at the first poll that gives
the new set. The old owner starts the handoff only at the second poll,
5 seconds later, and its save can take 30 seconds or more. The window
of the new owner restarts at the two polls, so it ends 5 seconds after
the second poll with the default value. A save of the old owner that
takes longer is not covered (see "Known limits").

### Cases where edits can be lost

The content is safe as long as one page holds it and that page can
restore. These cases lose content, or make the pages show an unsaved
copy:

- No page holds the edit. The last page closed, or a tab closed less
  than about 2 seconds after the last key, when the file is above
  60 000 bytes and no other page has it open.
- The server crashed or restarted with a random session secret. Each
  page gets 4401.
- The host file changed after the page read it. The restore is
  refused, and the page shows its unsaved copy. This includes a save
  of the server that no page saw: a kill between `PutFile` and the
  delivery of the `host-version` event.
- The room was in conflict at the stop or at the handoff. The conflict
  state is lost.
- The check ran more than 6 times for one session in 60 seconds, or
  the host refused the token or the file (a 4xx status other than 408
  and 429, for example 401, 403, 404, or 413), or the user cannot
  write.
- The state of the page is too large to send in one frame. Such a page
  sends no claim and never restores.
- The upload of an asset that no save wrote, when no page holds the
  file any longer.
- The document of a page after a handoff when two owners saved at the
  same time (see "Known limits").

## The WOPI lock and the save conflict path

The room manager takes a WOPI lock for each open file and keeps it
for the life of the room. The lock value is a pure function of the
file id: `blocknote-wopi-` and 16 hexadecimal characters of the
SHA-256 of the id. The host keeps the lock for 30 minutes. The owner
refreshes it every 10 minutes.

Each replica sends the same value for the same file. A second
`LOCK` with the same value is a refresh at the WOPI host. So the lock
does not choose between two replicas. It protects the file against
other WOPI clients and other programs. A lock with another value is a
foreign lock, and the room enters the conflict state.

The ownership rule (the rendezvous hash on a shared peer set) and the
version check before each save decide between two replicas.

Each save follows these steps:

1. The room manager reads `CheckFileInfo`. The host version must equal
   the version that the room read or wrote last.
2. When the versions differ, the room enters the conflict state with
   the reason `host-changed`. It writes nothing. When the host holds a
   foreign lock, the reason is `foreign-lock`.
3. When the versions match, the room takes the lock (or refreshes
   it), then writes the file with `PutFile`.
4. After a successful save, the room records the new version. For a
   push that covers the whole document, the server sends
   `host-version` to the pages.

The page shows the choice "keep my version" or "load the host
version" in a conflict. "Keep my version" binds to the host version
and to the foreign lock that the page showed. A later change gives a
new conflict.

A save that fails (a 5xx status, a timeout, or a network error) is
retried after 1 second, then 2, 4, and so on up to 5 minutes. The
page shows a notice after 60 seconds of failed saves.

The first save of a room runs at once. After it, a dirty room saves
when 60 seconds passed since the last attempt, or when 30 seconds
passed since the last push. The first event wins. When the last user
leaves, the room waits 10 seconds, saves, and sends `Unlock`.

With two owners, the second save finds the version of the first save,
enters the conflict, and writes nothing. This is true when the saves
follow each other. When the second save runs between the check and
the write of the first save, the second write replaces the first with
no warning. Drive compares no version at `PutFile`.

## Configuration that matters

Each variable has the prefix `BLOCKNOTE_WOPI_`.
[`docs/DEPLOYMENT.md`](DEPLOYMENT.md) lists all variables.

| Variable | Default | Why it matters for several replicas |
|---|---|---|
| `DNS_PEERS` | empty | `<host>:<port>` of the headless name. Empty means one replica. |
| `DNS_SELF` | empty | `http://<ip>:<port>` of this replica. Required with `DNS_PEERS`. |
| `SESSION_SECRET`, `SESSION_SECRET_FILE` | random at each start | The same fixed value on each replica. 32 bytes or more. Set one of the two, not both. |
| `PROOF_KEY_PATH` | `/var/lib/blocknote-wopi/proof-key.pem` | The same key on each replica. |
| `PUBLIC_URL` | `http://localhost:8080` | The same value on each replica. |
| `WOPI_ALLOWED_ORIGINS` | empty | The same value on each replica. |
| `SHUTDOWN_TIMEOUT` | `150s` | The limit of the HTTP stop and the limit of the flush. |
| `RESTORE_WINDOW` | `5s` | The wait for a page that can restore. Keep it above 0 for several replicas. |
| `RESTORE_SEED_TIMEOUT` | `10s` | The time that a restore seed can take with no update. |
| `UPLOAD_SLOT_WAIT` | `45s` | The wait of a large upload for a slot. Keep the proxy timers above it. |
| `MAX_DOCUMENT_BYTES`, `MAX_DOCS_BYTES`, `MAX_IMAGE_BYTES`, `MAX_MEDIA_BYTES`, `MAX_IMAGE_PIXELS` | see [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) | The same values on each replica. They set the memory of a room. |

The Helm keys are `config.shutdownTimeoutSeconds`,
`config.restoreWindowSeconds`, `config.restoreSeedTimeoutSeconds`,
`config.uploadSlotWaitSeconds`, `config.wopiAllowedOrigins`,
`replicaCount`, and `peerDiscovery.enabled`.

The code fixes these timers: the DNS poll (5 seconds), the
confirmation (two polls), the close grace (3 seconds), the handoff
save limit (30 seconds plus 1 second for each MiB, never less than 25
seconds), and the lock refresh (10 minutes). No variable changes
them.

## Operator check list

Before the first start:

- [ ] `replicaCount` is above 1 only when `peerDiscovery.enabled` is
      true.
- [ ] The session secret is fixed, comes from a Secret, and is the
      same on each replica.
- [ ] The proof key is the same on each replica.
- [ ] `DNS_SELF` equals `http://<pod ip>:<port>` of the replica, and
      the DNS answer has one address family. With the chart, the pod
      network is IPv4.
- [ ] The headless Service has `publishNotReadyAddresses: false`.
- [ ] The grace period is above two times `SHUTDOWN_TIMEOUT` plus 6
      seconds. In the chart it is `2 x timeout + 15`.
- [ ] The memory limit holds the largest rooms (see "Resources" in
      [`docs/DEPLOYMENT.md`](DEPLOYMENT.md)). A kill for memory is a
      crash.
- [ ] The ingress passes `/ws`, keeps the query string, and has the
      upload settings of [`docs/DEPLOYMENT.md`](DEPLOYMENT.md).
- [ ] The pods are on different nodes (`affinity`), and a
      `podDisruptionBudget` limits the evictions.
- [ ] The port of a pod is not reachable outside the cluster.

After the start:

- [ ] Each replica logs `app: multi-replica routing enabled`.
- [ ] `GET /healthz` answers 200 on each pod.
- [ ] The logs have no repeated `peers: dns lookup failed`.
- [ ] The logs have no `peers: misdirected request` after a change
      has settled.
- [ ] A test with a `kill` of one pod shows the pages that connect
      again and restore. Look for `app: room handed off to the new
      owner` after a scale event.

To run the tests of these code paths, run `go test ./internal/peers
./internal/relay ./internal/room ./internal/app`. Some tests in
`internal/app` run two or more replicas in one process, with a fake
WOPI host.

## Known limits

- **The edits that no page holds are lost.** The server keeps no log
  on disk. After a crash, the pages are the only copy of an edit that
  no save wrote.
- **Two owners at one time can overwrite each other.** For some
  seconds, two replicas can see different peer sets. Both hold a room
  for one file, with two histories that cannot merge. Both send the
  same lock value. A save that runs between the check and the write of
  the other save replaces it with no warning. Only a version check by
  the host at `PutFile` closes this window.
- **A page that reaches the new owner during the handoff.** The
  routing moves the file one poll before the handoff starts, and the
  save of the old owner can take longer than the window. A page with
  no claim that the new owner serves before the old owner saved can
  start a room from the old host file. The pages of the old owner then
  join a room with another epoch and show their unsaved copy, or the
  next save of one of the two rooms enters the conflict state. This
  limit comes from a reading of the code. No test covers it.
- **The conflict state is lost** at a handoff and at a stop. The pages
  show the notice for an unsaved copy, not the choice "keep my
  version" or "load the host version".
- **A handoff and a stop leave the lock.** The old owner sends no
  `Unlock`. The lock stays up to 30 minutes.
- **The assets that no save wrote do not move.** The pages upload them
  again after the restore.
- **No drain state.** A stopping pod answers no readiness failure
  before its listener closes. The platform and the peers need up to
  one poll interval, plus the TTL of the resolver, to see it. In that
  time they get 502 or a refused connection.
- **A failed link between replicas is not detected.** Only the DNS
  answer changes the peer set.
- **Peers use plain HTTP.** The service has no TLS between replicas.
- **One peer for each address.** A dual-stack DNS answer gives two
  peers for one replica (one IPv4 and one IPv6 URL), and `DNS_SELF`
  names one of them. The files that the hash gives to the other URL
  get 421. Use one address family.
- **The chart supports IPv4 pod networks only.** See "Kubernetes:
  Deployment plus a headless Service".
- **A rolling update between two protocol versions** gives the close
  4426 and a reload that drops unpushed edits.
- **A room is memory.** The worst case of memory is in
  [`docs/DEPLOYMENT.md`](DEPLOYMENT.md). The service has no limit for
  the count of rooms.

## Choosing

| | One replica | Several replicas |
|---|---|---|
| Decides the owner | The process itself | The rendezvous hash on the DNS peer set, then the version check before each save |
| Failover | A new process starts, and the pages restore | The other replicas take the files after the DNS answer changes (seconds, plus the resolver TTL) |
| Extra components | None | A headless Service or a health-checked DNS name |
| Update | `Recreate`, with a short downtime | `RollingUpdate`, with a handoff for each moved file |
| Recommended for | Most deployments | Deployments that need an update without a stop, or a faster failover |

Both topologies use the same safety rules: one owner for each file,
one deterministic lock value, a version check before each save, and
the pages as the holders of the content that no save wrote. Start with
one replica. Move to several replicas when one process is not enough,
and read the known limits first.
