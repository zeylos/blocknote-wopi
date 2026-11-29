# Relay protocol, version 1

This document is the contract between the Go relay (`internal/relay`) and a browser client. The relay moves Yjs updates between the browsers of one room. It does not read the content of an update.

A page can restore its epoch after a crash, a restart, or a lost room (section 8, "Restore seed"). `JOIN` has the fields `counter`, `hostVersion`, and `unsaved`, `WELCOME` has the field `restore`, and `SEED_REQUEST` has the field `mode`. An edit is one frame.

## 1. Terms

| Term | Meaning |
|---|---|
| Room | All connections that edit one file. The room id is the WOPI file id. |
| Instance | A random id that the server makes when it creates a room in memory. Log indexes are valid inside one instance only. |
| History | One Yjs document from its creation. Two histories cannot merge. |
| Epoch | A random string (32 lower-case hexadecimal characters) that names one history. |
| Gen | A counter inside one instance. A room with no history has gen 0 and an empty epoch. The gen increases by 1 at each new history, and each time the room loses its history. It is the short form of the epoch on the wire. |
| Log | The ordered list of the updates of the current history. |
| Base | One update that replaces all log entries below an index named `floor`. |
| Head | The index of the next log entry. |
| Position | An index of the log. A client holds a position when its document holds all log entries below that index. A file covers a position in the same way. |
| Stored position | The position that the file of the last accepted push covers. It is 0 when the room has no stored file. |
| Writer | A connection whose session permits writes. |
| Reader | A connection whose session does not permit writes. |
| Seeder | The writer that creates the history from the file. |
| Syncer | The writer that answers snapshot requests and pushes the file bytes over HTTP. |

## 2. Transport

- The endpoint is `GET /ws?room=<fileId>` with a WebSocket upgrade.
- The `room` parameter is a routing hint for the peer middleware. The server does not trust it.
- Each WebSocket message is binary and holds exactly one frame. A text message is a protocol error.
- The session token is in the first frame, not in the URL.

## 3. Encoding

The encoding is the `lib0` encoding that Yjs uses.

| Name | Encoding |
|---|---|
| `uint` | Unsigned LEB128: 7 bits for each byte, low group first, high bit set on all bytes but the last. Maximum value 2^53 - 1. |
| `bytes` | `uint` length, then the raw bytes |
| `string` | `uint` length in bytes, then UTF-8 |

A frame is a `uint` type, then the fields in the order of the tables below. Extra bytes after the last field are a protocol error.

## 4. Frames

### Client to server

| Type | Name | Fields |
|---|---|---|
| 1 | `JOIN` | `version uint`, `token string`, `editor string`, `schema uint`, `epoch string`, `instance string`, `next uint`, `counter uint`, `hostVersion string`, `unsaved uint` |
| 2 | `UPDATE` | `gen uint`, `seq uint`, `update bytes` |
| 3 | `AWARENESS` | `data bytes` |
| 4 | `SEEDED` | `gen uint` |
| 5 | `SNAPSHOT` | `gen uint`, `k uint`, `state bytes` |
| 6 | `PING` | `nonce uint` |
| 7 | `CLIENT_ERROR` | `code uint`, `index uint`, `message string` |

### Server to client

| Type | Name | Fields |
|---|---|---|
| 32 | `WELCOME` | `canWrite uint`, `instance string`, `gen uint`, `epoch string`, `state uint`, `resume uint`, `stored uint`, `restore uint` |
| 33 | `RESET` | `gen uint`, `epoch string`, `state uint` |
| 34 | `STATE` | `k uint`, `state bytes` |
| 35 | `ENTRY` | `index uint`, `update bytes` |
| 36 | `SYNCED` | `next uint` |
| 37 | `ACK` | `seq uint`, `next uint` |
| 38 | `AWARENESS` | `data bytes` |
| 39 | `SEED_REQUEST` | `gen uint`, `mode uint` |
| 40 | `SNAPSHOT_REQUEST` | `gen uint`, `k uint` |
| 41 | `ROLE` | `syncer uint` |
| 42 | `EVENT` | `name string`, `payload string` |
| 43 | `PONG` | `nonce uint` |
| 44 | `STORED` | `gen uint`, `pos uint` |

Values of `state`:

| Value | Name | Meaning for the client |
|---|---|---|
| 0 | `solo` | The room has no history and no writer. Show the file locally, read-only. |
| 1 | `waiting` | A seed is in progress or will start. Wait. A `WELCOME` or `RESET` with this state and an empty epoch means that the room has decided nothing yet (section 8, "Restore window"). |
| 2 | `live` | The room has a history. A replay follows. |

A boolean field is a `uint` with the value 0 or 1.

## 5. Join

1. The client opens the socket and sends `JOIN` as the first frame. The server closes the socket with 4408 if no `JOIN` arrives in `AuthTimeout`. Before `WELCOME`, a frame larger than `MaxJoinBytes` closes the socket with 1009.
2. The server checks `version` (section 12). It does this before it verifies the token.
3. The server verifies the token. It reads the file id, the user id, the user name, the write permission, and the expiry time from the token.
4. The server checks that this replica owns the file. If not, it closes the socket with 4421.
5. A room has one `WOPISrc`. The server checks that the `WOPISrc` of the session is the `WOPISrc` of the room of its file. If not, it closes the socket with 4403. `/launch` writes the `WOPISrc` in one canonical form: the scheme and the host in lower case, no default port (`:443` for `https`, `:80` for `http`), and the path as the host sent it. The server ignores one final `/` in this comparison. The room manager makes the final decision when it admits the session, and the relay does not add the connection to the room when the manager refuses it. The close code follows the reason of the refusal: 4403 for another `WOPISrc`, 4409 for another editor. The server sends no frame before this close.
6. The server checks `editor` and `schema` (section 12).
7. The server checks the limits of the room. A room that already holds `MaxConnsPerRoom` connections closes the new socket with 1013. A room that already holds `MaxConnsPerUser` connections of the same `UserID` also closes the new socket of that user with 1013. Other users can still join.
8. The server sends `WELCOME`.
9. If `state` is `live`, the server sends the replay (section 6), then `SYNCED`.

One session token is one page. Each launch gives a token with a unique `jti` claim, so two tabs of one user are two sessions. `JOIN.counter` is the connection counter of the page: the client starts it at 1 and raises it by 1 for each socket that it opens, also for a socket that never got `WELCOME`. The counter lives as long as the client object. The server keeps the counter of each connection.

A `JOIN` whose token belongs to a session that already has a connection in the room is handled by the counters:

- When the counter of the `JOIN` is above the counter of the old connection, the new connection replaces the old one. The server closes the old connection at once with 4411, removes it from the room (presence, seeder, syncer), and then handles the new `JOIN` as normal. This ends a dead connection that the network did not close, which would otherwise stay syncer until the ping timeout. If the old connection was the syncer, the server elects the next synced writer. This can be the new connection.
- When the counter is equal to the counter of the old connection or below it, the server refuses the new `JOIN`: it closes the new socket with 4411 and keeps the old connection. This is a late `JOIN` of a socket that the page abandoned. Without this rule, it would replace the healthy socket of the page.

A client ignores a 4411 on a socket that is not its current socket. A token with no `jti` is not replaced.

`JOIN.version` is 1. The server reads this field before all other fields of `JOIN` and before it verifies the token. A `JOIN` of another version is closed with 4426 ("the client is too old, load the page again"). The server does not read the other fields of such a `JOIN`, so a different layout does not matter. `JOIN.epoch`, `JOIN.instance`, and `JOIN.next` describe the local copy of the client. A client with no local copy sends two empty strings and 0. `WELCOME.stored` is the stored position of the room (section 10). It is 0 for a room that is not live.

`JOIN.hostVersion` and `JOIN.unsaved` are for the restore (section 8, "Restore seed"). `hostVersion` is the last host version that the page knows for its epoch and instance, or an empty string. `unsaved` is 1 when the page holds content that no stored file covers, else 0. A page sends them only with a non-empty `epoch`. A page whose full state is above the frame limit sends an empty `hostVersion`: it never restores.

The server closes the socket with 4401 when the token expires.

The server refuses a new socket with HTTP 503 while it holds `MaxConns` connections.

### What the client does with `WELCOME`

| Condition | Action |
|---|---|
| `WELCOME.epoch` differs from the epoch of the local copy | Discard the local copy and its undo history. |
| Same epoch, `resume` is 1 | Keep the local copy. After `SYNCED`, send each update that has no `ACK` again, in order. |
| Same epoch, `resume` is 0, `restore` is 0 | Keep the local copy. After `SYNCED`, send one update that holds all that the replay lacks. This also holds while the state is `waiting`: the page waits for `RESET` with the state `live`. |
| `restore` is 1 | Keep the local copy. The page is the seeder of a restore seed (section 8). |
| `WELCOME.epoch` is empty and the state is `waiting` | The room has decided nothing. Keep the local copy, send nothing, and wait for `RESET`. Do not treat the empty epoch as another epoch. |
| `WELCOME.instance` differs from the instance of the page | Set `next` to 0, the stored position to 0, forget the host version, and clear the list of acknowledged updates. Keep the document and the updates that have no `ACK`. This holds also for the same epoch. |

For the third row, the client merges the `STATE` and `ENTRY` frames of the replay, computes their state vector, and encodes its local document against that vector.

A new connection always starts `seq` at 1.

## 6. Replay and live delivery

The server keeps one position in the log for each connection. It sends the entries from that position to the head, in index order. A slow connection does not delay the other connections.

- When the position is below `floor`, the server sends `STATE` with `k = floor`, then the entries from `floor`.
- The server sets `resume` to 1 only when `JOIN.instance` and `JOIN.epoch` match the room, the room is live, and `floor <= JOIN.next <= head`. The replay then starts at `JOIN.next`, with no `STATE`.
- In all other cases the replay starts at the base.
- `SYNCED.next` is the head at the time of the join. If a snapshot moved `floor` above that value during the replay, `SYNCED.next` is that `floor`. The server sends `SYNCED` one time for each replay.
- After `SYNCED`, the server continues to send each new entry as an `ENTRY` frame.
- A connection does not receive the entries that it sent itself. Those entries still use an index.

The client tracks `next` as the last received index plus 1. A Yjs update can be applied twice with no effect, so a repeated entry is harmless.

A client does not receive its own entries, so its `next` can be below the head. A resume then repeats some of its own entries.

`ACK.next` is the head after the last entry of the acknowledged updates. The server sends an `ACK` only after it passed all entries of other connections below `ACK.next` (it sent them before the `ACK`). A client that gets an `ACK` therefore holds all entries below `ACK.next`: those of others came before the `ACK`, and its own are in its document. The client sets `next` to the larger of its `next` and `ACK.next`. An `ACK` that follows only entries of the same connection needs no wait. The client holds position `next` at any time.

The client must apply each update inside an error handler. On an error, the client sends `CLIENT_ERROR` with the index. The server only logs and counts this frame.

A document that missed one update is not a copy of the room. After an error, the client must not push from this document again and must not stay syncer. It closes the socket with the normal code 1000 and goes to the state `closed` with the action `document-damaged` (section 19). The application tells the user to reload the page.

`CLIENT_ERROR.code` values:

| Code | Meaning | `index` |
|---|---|---|
| 1 | An `ENTRY` update failed to apply | The index of the entry |
| 2 | A `STATE` update failed to apply | `k` of the frame |
| 3 | An awareness update failed to apply | 0 |

## 7. Updates

A client sends a local change as `UPDATE`. `seq` starts at 1 on each connection and increases by 1.

One `UPDATE` of an edit is one complete Yjs transaction, or the merge of several complete transactions. A client MUST NOT cut the update of a transaction into pieces and send the pieces as several `UPDATE` frames. A receiver can apply each `UPDATE` alone, and it can bind an editor to the document, so a piece can make the editor delete an element that is not complete yet. A client whose edit does not fit in `MaxFrameBytes` MUST send nothing of that edit and stop (section 19).

The server handles an `UPDATE` in this order:

| Check | Result when the check fails |
|---|---|
| `seq` is the last `seq` of this connection plus 1 | Close with 4400 |
| The update is not empty | Close with 4400 |
| The connection is a writer | Drop and count a violation |
| `gen` is the current gen of the room | Drop |
| The room is live, or the room is in a seed and the connection is the seeder | Drop and count a violation |
| The update is not larger than `MaxFrameBytes`, and the room stays below `MaxRoomBytes` and `MaxEntries` | Close with 1009 |

When all checks pass, the server appends the update to the log, sends `ACK` to the sender, and wakes the other connections. `ACK.seq` is cumulative: it confirms all updates up to `seq`.

This design keeps the updates of each sender in the order of that sender.

- The server closes a connection with 4403 at violation number `MaxViolations`.
- The server sends no `ACK` for a dropped update. A later `ACK` can cover the `seq` of a dropped update. A client discards its updates with no `ACK` at each `RESET`, so this is safe.
- The size of a room is the base, plus each update, plus 64 bytes for each entry.
- `ACK` means that the relay holds the update in memory. It does not mean that the host holds it. The `STORED` frame (section 10) tells the clients which positions a pushed file covers.
- The relay limits each connection to 200 frames each second. A client must pace itself. It merges the local updates of a short time (6 ms or more) into one `UPDATE`. A resume that has more than 64 updates with no `ACK` merges them into few frames, because one frame for each update could break the burst limit and end in a loop of 4429 closes.
- A client ignores an `ACK` for a `seq` that it does not wait for. Such an `ACK` can arrive after a `RESET`. The seeder is the exception: the end of its seed is not a `RESET` for it, and it gets the `ACK` of each seed update.
- At a new epoch, the changes of the client that no stored file covers are lost. The client reports this in the `doc` event (section 19) and keeps the old document, so that the application can offer the changes to the user as a copy before it discards them. A room that the server removed (`EmptyRoomTTL`, section 17) has no log: the acknowledged edits of a client that was offline for a long time are lost in the same way. A page that holds its document can restore the epoch after a restart (section 8, "Restore seed"), but only when the proof there holds.

## 8. Seed

A room with no history needs one seed. The steps below describe the seed from the file. A restore seed (below) takes the place of it for a page that can prove its document.

1. When a room has no history and at least one writer, the server increases the gen, makes a new epoch, and selects the writer that joined first as the seeder.
2. The server sends `RESET` with the state `waiting` to all connections that got other values before. Then it sends `SEED_REQUEST` to the seeder.
3. The seeder loads the file bytes with `GET /api/file?room=<fileId>`, builds the Yjs document, and sends it as one `UPDATE`. The seed is one complete transaction: a client MUST NOT send it in pieces (section 7). A seed that does not fit in `maxUpdateBytes` (the limit of the client, section 19) is not sent. The browser client then makes the room refuse the file (section 19).
4. The seeder sends `SEEDED`. A seed with no `UPDATE` is valid: the document is empty.
5. The server sets the room to live. It sends `SYNCED` to the seeder. It sends `RESET` with the state `live` to all other connections, then the replay and `SYNCED`.

Failure of the seeder:

- The server discards the log of this seed in three cases: the seeder disconnects before `SEEDED`, no `UPDATE` of the seeder arrives for `SeedTimeout` (`RestoreSeedTimeout` for a restore seed), or the seed is not complete after `SeedDeadline`.
- In the two timeout cases, the server closes the seeder with 4408.
- The server then starts at step 1 again with the next writer. For the loss of a restore seeder, see "Restore seed". If no writer is connected, the room has no history, and the readers get `RESET` with the state `solo`.

The server accepts `SEEDED` only from the seeder and only for the current gen.

The client ignores a `SEED_REQUEST` whose gen is not above the last gen that it seeded in this instance. A second seed with the same gen would write clocks from 0 again with the same client id, and the two seeds would not merge. A new instance (`WELCOME.instance`) restarts the count.

### Restore seed

After a server crash, a restart, or a room that ended, a page still holds its document. It sends its `epoch`, its `instance`, its position `next`, its last `hostVersion`, and `unsaved` with `JOIN`. When the server can prove that this page holds all that the host file and the server hold, the new room continues the old epoch from the full state of this page. The other pages of the epoch merge with the `diff` rule of section 5. In each other case the rules above run: a new epoch and a seed from the file.

The relay asks the restore check for a writer `JOIN` that meets all these conditions: `epoch` has the form that the relay makes (32 lower-case hexadecimal characters) and `hostVersion` is not empty, the editor and the schema fit the room, and the room has no epoch or waits for a restore of this epoch. A `JOIN` with another epoch text makes no claim: the page joins as a page with no claim. This keeps a claim from setting an epoch that no file push accepts. The relay asks before it takes the lock of the room, with the raw session token, the file id, and the fields of `JOIN`. The limit is 5 s (`RestoreCheckTimeout`). The room checks its state again when it uses the answer: a room that has an epoch meanwhile ignores it.

The check has three results. It passes with a version. It refuses. It fails because the host failed (a timeout, a network error, a 5xx or 429 status, or a failure of the proof): the claim is then not decided. A 401, 403, 404, or 413 status from the host is a refusal. The relay asks again one time for a claim that is not decided (below, "Restore window").

The relay lets one session (the session id of the token, else the user id) make at most 6 check calls for one file in 60 s. This count includes the second call for a claim that is not decided and the calls for the other writers after a failed restore seed. A claim above the limit is refused with no call to the host: the page joins as a page with no claim. The relay keeps the counts of at most 16 384 sessions and removes the old ones. When the table is full of recent entries, it refuses a new session. The count is in memory, so a restart of the process clears it. A page asks only while the room is solo or waits, and one socket costs two calls at most, so a page that reconnects every 3 s makes 6 calls at most in the wait of 7 s that a claim that is not decided starts, and never makes a 7th. A server that restarts three times in a minute gives the page a new limit at each start.

The application answers true only when all of these hold:

1. The room manager holds no document for the file, or it holds one with the epoch and the instance of the `JOIN` and a position that is not above `next`.
2. The room manager is not in a conflict and does not reload.
3. `CheckFileInfo` with the token of the session answers a version, and `UserCanWrite` is true.
4. The manager keeps the record of its last successful save of the file (version, epoch, instance, position, and the `full` mark of the push), also after it deleted its room. The record is valid for 24 h, and the manager keeps at most 10 000 of them. When the record names the version of `CheckFileInfo` and has the epoch and the instance of the `JOIN`, the record decides: the push of the record had `full=1`, and its position is not above `next`. This is the case of a final save that no page saw. In each other case the version of `CheckFileInfo` must equal `JOIN.hostVersion`. This includes a record of another epoch or instance: the page proves the version by itself.

The verified version is the version of `CheckFileInfo`. It can differ from `JOIN.hostVersion`.

When the answer is true, the room starts a restore seed:

- The room takes the epoch of the `JOIN`. The gen is new. The room keeps its own instance.
- The connection is the seeder. Its `WELCOME` has `restore` 1, the state `waiting`, and the epoch of the `JOIN`. `restore` is 0 in each other `WELCOME`.
- `SEED_REQUEST` has `mode` 1. A `mode` of 0 asks for a seed from the file.
- The seeder sends its full state as one `UPDATE` (a seed of no content sends none), then `SEEDED`. All its local updates are part of this state, so it clears its list of updates that have no `ACK`. The seed has the same timers and the same limits as a seed from the file.
- At `SEEDED` the room is live. It is `edited` only when `JOIN.unsaved` was 1. So a push stores a file only in that case: no edit, no write. The application takes the verified version as the base version of the epoch, so the check before the first save compares the host with it.
- The room sends `host-version` with `version` = the verified version, `coverPos` = the head at `SEEDED`, and `saved` = (`JOIN.unsaved` was 0).
- A page of the same epoch that joins the live room has another instance, so it gets `resume` 0 and the replay from the base. It merges with the `diff` rule.

When the seeder leaves, or times out, before `SEEDED`, the room keeps the epoch, drops the log, and waits with no seeder. It asks the restore check again, outside its lock, for each other writer of the room whose `JOIN` had this epoch, in join order. The first writer that passes becomes the new restore seeder, with a new gen. A writer that joins during the wait is asked at its `JOIN`. A room in this wait sends `RESET` with the state `waiting` and the new gen to its connections, and a page that becomes the seeder gets `SEED_REQUEST` after it.

These rules bound the wait, so that one writer cannot hold a room:

- A restore seed has its own timeout, `RestoreSeedTimeout` (10 s, never above `SeedTimeout`). It counts from `SEED_REQUEST` and restarts at each `UPDATE` of the seeder. The seed is one update from the memory of the page, with no file load. `SeedDeadline` still bounds the whole seed.
- A session whose restore seed failed two times in one wait is not a restore seeder again in this wait.
- A session with one failed restore seed can seed again as the second restore seed. It cannot seed as the third.
- A wait has at most three restore seeds. The room starts a seed from the file with a new epoch at once after the third failed seed. It starts it after the second failed seed when one session lost both.
- The third restore seed needs two failed seeds of two different sessions and a session with no failed seed that passes the check.
- After a failed restore seed, the room asks the check again for each other writer of the epoch that can still seed. When no writer can pass, the room starts a seed from the file after the return wait: `RestoreWindow` or `RestoreRefusedWait`, the larger one (5 s). This time is above the largest reconnect delay of a page (3 s), so a page that lost its socket can come back and restore. The wait for the checks is `RestoreSeedTimeout` at most, and the end of the checks sets it to the return wait. A candidate that the check could not decide gets one more check: the wait is then at least `RestoreRetryDelay` plus `RestoreCheckTimeout` from the first answer.

The longest time that a room waits for a restore, from the first `SEED_REQUEST` of a restore seed to the `SEED_REQUEST` of the seed from the file (defaults, a seeder that sends no `UPDATE`):

- One writer with one session: two restore seeds of 10 s and one return wait of 5 s, so 25 s at most. A writer that comes back at once makes it 20 s.
- One writer with three sessions, or two writers together: three restore seeds of 10 s and two waits of 10 s at most, so 50 s at most. Writers that come back at once make it 30 s.

A seeder that sends an `UPDATE` before each timeout holds its seed until `SeedDeadline` (5 min). The bound then is two or three times 5 min.

These numbers do not count the retry for a claim that the check could not decide. Such a claim moves the end of a wait to 7 s after its `JOIN`, one time for each session, and a recheck can wait for one more check. A host error can add a few seconds to a wait, and many sessions that each have such an error add more: this extension has no fixed total.

A seed from the file has no such loop: a seeder that never ends is kicked at `SeedTimeout` (or `SeedDeadline` for a seeder that sends updates for ever), and the next writer in join order seeds. One writer alone in a room can hold it by this loop, but no other writer is then in the room, and a writer can already replace the whole content of a file by an edit.

### Restore window

The first writer that reaches a room must not decide the history for all pages. A stale page, a page with no epoch (a reload), or a new user can reach a new process before a page that holds the right document. So a room with no epoch does not start a seed from the file at once in these two cases:

- The first request that reached the HTTP server of the process came less than `BLOCKNOTE_WOPI_RESTORE_WINDOW` ago (default 5 s. It must be above the largest reconnect delay of a page with a document, 3 s) when the first writer joined. Any request starts the window: a process can be reachable some seconds after its start (a readiness probe, a load balancer), and the pages cannot reach it before.
- A writer `JOIN` with a non-empty epoch reached the room and the restore check refused it, or it had no host version. The wait is then `RestoreRefusedWait` (3 s) from that `JOIN`.
- A writer `JOIN` with a claim that the check could not decide (a host error or a timeout). The wait is then `RestoreRetryDelay` (2 s) plus `RestoreCheckTimeout` (5 s) from that `JOIN`, and not `RestoreRefusedWait`. The relay asks the check again one time, `RestoreRetryDelay` after the `JOIN`, only while the wait lasts and the room has no seeder. A pass starts the restore seed. When the `JOIN` joins a wait that another writer started, the relay moves the end of that wait to `RestoreRetryDelay` plus `RestoreCheckTimeout` from the `JOIN`, if that is later. A session moves the end one time in one wait. After a lost restore seed, the relay does the same for a candidate that the check could not decide, and asks it one more time. A second error, a refusal, or no pass in the wait ends as a refusal: at the end of the wait the room starts a seed from the file. The second call counts for the limit of 6 calls.

The room waits in the state `waiting`, with an empty epoch and no seeder. Each `WELCOME` goes out at once, so the join timer of the page does not fire. A running wait keeps its end: a later refused `JOIN` does not extend it. A claim that is not decided extends it one time for each session, as the third case above states. During the wait, the first writer whose check passes becomes the restore seeder. At the end of the wait with no pass, the writer that joined first becomes the seeder of a seed from the file with a new epoch. If no writer is connected then, the room is solo. A reader never seeds. A `JOIN` after the window starts a seed from the file at once, except in the second and third cases. A window of 0 turns the wait off, also these cases.

A replica that becomes the owner of files while it runs has the same need. So the window starts again each time the peer set changes: when a poll gives a set that differs from the confirmed set, and when a second poll confirms it (section "Handoff at a change of the owner"). The window applies to rooms with no epoch only.

### What a client must do for the restore

- Send `hostVersion` and `unsaved` as section 5 says. Record a `host-version` event only when its epoch and instance are those of the page and `next >= coverPos`. The page has unsaved content when it holds no record, or `saved` is false, or `next > coverPos`, or a local update has no `ACK`.
- Treat a `WELCOME` or a `RESET` with the state `waiting` and an empty epoch as "no decision yet". Do not drop the document. No `SEED_REQUEST` comes before the room decides.
- At `SEED_REQUEST` with `mode` 1, do not replace the document. Send `Y.encodeStateAsUpdate` of the document as one `UPDATE`, then `SEEDED`. Credit the local updates at the `ACK` of this update, and clear the list of updates that have no `ACK`. A page whose `JOIN` had `unsaved` 0 and that made a local update after that `JOIN` (for example, an upload answer that sets the address of a block) keeps these updates (a copy) in its queue at `SEEDED` and sends them again at `SYNCED`. The `ACK` of the last of them credits the local updates. The seed holds them, but the room takes the seed as saved, and only an `UPDATE` in the live room makes it `edited`. The page keeps the copy until an `ACK` empties its queue. A page that gets a live `ENTRY` that adds nothing to its document (for example the copy of another page) counts it as a change, so the syncer stores the room that this entry made `edited`. When the connection closes before `SYNCED`, the diff mode at the next `JOIN` can add nothing, because the room holds the seed. The page then sends the copy again as a normal update, and does not credit the local updates before its `ACK`. A page with no copy credits them at `SYNCED`, as for each diff that adds nothing. A diff that adds something is an `UPDATE` and makes the room `edited`. A copy holds only updates that the page did not send.
- At a new instance with the same epoch, reset the positions (section 5).
- When a connection closes after a restore request and before `SYNCED`, send an empty `instance` at the next `JOIN`. A restore seeder that leaves makes the room drop its log and keep the epoch and the instance, so a position of the old log must not give a resume. The diff mode then sends what the room lacks.
- Count content as lost for the notice when the host file does not cover it, also when the server holds it in memory (a push stored it): a crash or a reload drops that memory. A writer that never held a record in the epoch, and made an edit or got an entry after its first sync, reports its content as lost at a new epoch: it cannot know that the host file holds it. A reader, a page with no edit, and a page with a record that covers its document do not report.
- Make the wait before a file push (the upload again of images) before the step that reads `pos`, the `ACK` state, and the document.
- The `RESET` frames of a room that waits for a restore can come once or twice for one change of the seeder, with two gens. Take each as a new gen.

### Rooms with readers only

A reader cannot seed. While a room has no history and no writer, each reader gets the state `solo` and shows the file from `GET /api/file`. When a writer joins, the seed starts, and the readers get `RESET`.

### A new seed on request

The application can ask the relay for a new seed of a room that is live or in a seed. An example is a reload after a change of the file on the host. The server discards the log and starts at step 1 with a new gen. A seeder that already loads the file gets a new `SEED_REQUEST` and must start again.

## 9. Snapshot

The server asks for a snapshot when the log has more than `CompactEntries` entries or more than `CompactBytes` bytes above the base.

1. The server sets `k` to the head and sends `SNAPSHOT_REQUEST` to the syncer. The frame is in order with the entries: the syncer gets it after all entries below `k`.
2. The syncer answers with `SNAPSHOT`. The state is the full document as one Yjs update. It must hold all entries below `k`. It can also hold newer changes.
3. The server sets the base to that state, sets `floor` to `k`, and removes the entries below `k`.

Rules:

- One request is open at a time.
- The server accepts `SNAPSHOT` only from the syncer, for the current gen, and for the `k` of the open request.
- A state larger than `MaxRoomBytes` is refused.
- If no answer arrives in `SnapshotTimeout`, the server selects another writer as the syncer and tries again at the next `UPDATE`.
- The syncer sends the `UPDATE` frames that the relay does not hold yet before it sends `SNAPSHOT`. The state holds the local edits of the syncer. Without this, a client that joins from the snapshot could see an edit that the connected clients never get, if the syncer dies before it sends the edit.
- `SNAPSHOT` is one frame, so its state must not exceed `MaxFrameBytes`. The relay closes a connection with 1009 for a larger frame. A client does not send a state above its limit (the client default is 15 MiB). The log of such a document is then never compacted, and the syncer role moves to another writer at each `SnapshotTimeout`. The log stops at `MaxRoomBytes` or `MaxEntries`.

## 10. Syncer

The syncer is the writer that joined first among the writers that reached `SYNCED`. The server sends `ROLE` with the value 1 to the new syncer and `ROLE` with the value 0 to the old one.

The syncer has two jobs:

- It answers `SNAPSHOT_REQUEST`.
- It pushes the file bytes over HTTP when the file format needs a browser to build the file.

### File push

- The request is `PUT /api/file?room=<fileId>&epoch=<epoch>&pos=<position>&n=<counter>`, with the session token as bearer token and the file bytes as body. `pos` is a decimal integer: the position that the document of the client holds when the client starts the push (the `next` of the client, section 6). A local update with no `ACK` is not counted, because the client does not know its index. The document can hold more than `pos`.
- `n` is the push counter of the page: a decimal integer that the client raises by 1 for each push request that it sends. It starts at 1 and lives as long as the `RelayClient`. The server uses it to order two pushes at one position (section "Stored position").
- The push at page close (`pagehide`, the reason "unload") has the extra parameter `exit=1`. The server uses it when the room has no edit yet (section "Push at page close"). No other value of `exit` is valid.
- The optional parameter `full=1` tells that no local update of the page waited for an `ACK` at the start of the push. Then the document holds all entries below `pos`, and the file holds no entry above `pos`: the page reads `pos`, the `ACK` state, and the document in one step, and a wait (the upload again of images) comes before that step. The page encodes `epoch` in the address. The server uses it for the event `host-version` (section "Host version event"). An absent `full` means false. No other value of `full` is valid.
- The syncer sends it 2 s after the last change, and at the latest 10 s after the first change that no push covers. It also sends it when it gets the role, and when the page becomes hidden or unloads. Both delays are options of the client.
- When the page becomes hidden, the client sends the pending batch of local updates on the socket at once, without the batch delay, and then pushes at once. It does not wait for the `ACK`.
- At `pagehide`, the client does the same. This push is always its own request, also when another push runs and also when an update has no `ACK` yet.
- A push at "hidden" or at `pagehide` uses `keepalive` when the body is at most 60 000 bytes. A larger body goes as a normal request, which the browser can cancel when the page closes. This is a known rest risk.
- The browser asks the user for a confirmation at `beforeunload` only while the page holds a local update that the server did not store: an update that waits for a send or an `ACK`, or one that no stored file covers yet. A reader, a page with no such update, and a clean document get no dialog.
- `epoch` is 32 lower-case hexadecimal characters. `pos` and `n` are decimal integers below 2^53. The server answers 400 when one of them is absent or malformed, or when `exit` or `full` has a value other than 1.
- A client that is not a writer gets 403.
- The server answers 409 when the room is not live or `epoch` is not the epoch of the room. It also answers 409 while a reload from the host is in progress.
- The push at "hidden" or "unload" can run beside a push in flight, and the two requests can arrive in any order. The server keeps the file with the higher position (section "Stored position" below).
- A 409 means that the history of the client is old. The client stops the pushes and waits for `RESET`.
- A 5xx answer or a network error is retried with a growing delay: the first delay is the debounce delay, it doubles each time, and it stops at 60 s. A success resets it.
- A 401 stops the pushes. The status of the client says "reopen from the host". A change of the document does not restart them.
- A 413 stops the pushes. The status says "file too large". A change of the document, or a new history, restarts them.
- An epoch is unique for all rooms and all replicas. A gen is not: each instance counts from 1. This is why the request carries the epoch.

#### No edit, no write

A file that a user only opens and reads must keep its bytes on the host. The codec of an editor can change the syntax style of a foreign file, and a client that joins later cannot know if anyone edited the document. So the server decides.

- The room records if its history holds at least one accepted `UPDATE` that is not part of the seed. The seed is every `UPDATE` that the seeder sends before `SEEDED`. A new seed (section 8) clears the record.
- The server stores the pushed bytes only when the room is live, `epoch` matches, the record is set, and `pos` is not below the stored position. It then answers 204.
- When the room is live and `epoch` matches but the record is not set, the server stores nothing and answers 202 (accepted, not stored). The client does not retry, and it pushes again at the next change. The server checks the record before `pos`, so an unedited room never stores a push, whatever `pos` is.
- The client takes a 202 or a 204 as "saved" only for a push that started after the last `ACK`. A push that started while an update had no `ACK` can have passed that update on the way. The client then keeps the document as unsaved and pushes again at the `ACK`.
- A client must push after the relay holds its edits: it waits for the `ACK` of all its updates before it sends the request. Without this, a push can arrive before the update, and the relay answers 202 for a real edit.
- The room manager calls `PutFile` only for a document that a push stored. This holds for the save loop, for the last save when the last client leaves, and for the flush at shutdown. A conflict that a user resolves with `overwrite=true` writes only when a pushed document exists. A conflict can start before any push, and `PutFile` would then write an empty file.
- A pushed document of 0 bytes is a document. The relay stores it, and the host gets an empty file.

#### Stored position

The room keeps the stored position of its epoch: the `pos` of the last push that it stored. A new epoch (a seed, a reseed, a reload) sets it to 0.

- A push with a `pos` below the stored position stores nothing and gets 200. The client reads this as "a newer file is stored already": it does nothing, it does not count its changes as saved, and it pushes again after the normal delay. 200 is not 409, which means that the epoch is old.
- The server keeps, with the stored file, the stored position, the session identifier (`jti`) of the push, and its `n`.
- A push with a `pos` equal to the stored position replaces the file, with one exception: when the push is from the same session as the stored push and its `n` is below the stored `n`, the server stores nothing and answers 200. The push in flight and the push at page close of one page name the same position, and the request with the higher `n` is the newer document, in whatever order the requests arrive. A push from another session, or a push with an equal or higher `n`, replaces the file. A token with no `jti` never matches a session.
- The server cuts a `pos` above the head of the log to the head. A client cannot lock the room against all later pushes.
- The room tells the store the clamped `pos` and its instance. The room manager keeps them, and `full`, with the document.
- A push that the room manager refuses (the room reloads) does not change the stored position.
- After each stored push, the server sends `STORED` with the gen of the room and the new stored position to all connections of the room, readers included. `STORED` goes outside the ordered queue. A connection keeps only the newest `STORED` that waits for a send, so a slow connection is not closed by many stored pushes. A client ignores a `STORED` with another gen. A client that joins later reads the stored position in `WELCOME.stored`.
- A client marks a local update as stored when the position of its `ACK` (`ACK.next` of the `ACK` that confirmed the update) is not above the stored position: the stored file covers all entries below the stored position, and the entry of that update is one of them. A local update with no `ACK` is never stored.
- A syncer that gets 204 for its push knows the stored position without the frame: it is the `pos` of the push.

#### Push at page close

The push at page close does not wait for the `ACK`. It can reach the server before the first `UPDATE` of the room, and the room then has no edit. The page is gone, and nobody pushes again.

- When a push with `exit=1` gets the result "no edit in the room" (the room is live, `epoch` matches, no edit), the server answers 202 as before. It also keeps the body as the exit candidate of the room, with the session identifier and `n` of the push.
- A room has one exit candidate. A later push with `exit=1` replaces it. It counts against the same size limit as a stored file (`MaxDocumentBytes`, checked before the candidate exists). A token with no `jti` leaves no candidate.
- The server drops the candidate at a new epoch (a seed, a reseed, a reload), when any push is stored, and when an accepted `UPDATE` of another session sets the edit record.
- When the next accepted `UPDATE` that sets the edit record comes from the session of the candidate, the server stores the candidate as if the page pushed it then. The stored position is the head of the log after that update. The document goes to the room manager with the `pos` of the push of the candidate, not with the head. The server sends `STORED` to all connections and gives the file to the room manager through the same path as a normal push, so the manager saves it, also after the last client leaves.
- A candidate is never stored for a room that has no edit.

#### Host version before each save

The seeder loads the file with `GET /api/file`, and the server reads the item version (`X-WOPI-ItemVersion`) of the host answer. When the relay room is in the seed and the loading session is the seeder, the room manager records this version as the base version of the epoch of the seed. A load by a reader, by a writer that does not seed, or by another session of the same user does not change the base. The room manager compares the session identifier (`jti`) of the loading session with the session identifier of the seeder, not the user identifier. A new epoch takes its own base.

When the seeder loads the retained document of the room (the room manager holds a document, so `GET /api/file` does not read the host), the host version of the base does not change, because the document still rests on it. The base moves to the new epoch (`NoteRetainedLoad`), so that the first save of the new epoch still compares the host version. Without this move, the base would name an old epoch, and the first save would not check.

Before each `PutFile`, the manager calls `CheckFileInfo` and compares the host version with the version that the room must still find. This holds for each editor, for the timed save, for the save at close, and for the flush at shutdown. The room takes the version in this order:

1. The base version, when the room has one for the epoch of the pushed document. A first save in an epoch compares it.
2. Else the version that the last `PutFile` of the room returned (`X-WOPI-ItemVersion`).
3. Else the room has no version. The save runs with no check, and the server logs a warning.

The rules:

- A different version means that the host file changed after the room read or wrote it. The room enters the conflict state with the reason `host-changed` (section 13) and writes nothing.
- A `CheckFileInfo` that fails with 5xx, a timeout, or a network error is a failed save, not a conflict. The room writes nothing and tries again after the back-off of a failed save (1 s, doubled each time, at most 5 min). Each call of `CheckFileInfo` before a save has its own limit of 10 s, so that a slow host leaves time to `Lock` and `PutFile` inside the 30 s of one pass.
- The same answer holds `UserCanWrite`. When it is false for a token, the room does not use the token. When it is false for each token, the save fails with the reason `no-write-access`, and the room sends no `Lock` and no `PutFile` in this save.
- When the room enters a conflict from a version comparison (the check before a save, the periodic check, or the comparison after the load of a `.docs` archive), it records the host version that it saw. It also reads the lock of the host file (`GET_LOCK`). When another value than the lock of the room holds the file, the room records this foreign lock, and the reason is `foreign-lock`. A failed read of the lock is not fatal: the conflict then has no recorded lock.
- `overwrite=true` ("keep") accepts what the user saw, and nothing else. The decision binds to the recorded host version and to the recorded foreign lock. The check before each save still runs. It passes only when the host version is the recorded version. For a conflict that came with no version (a foreign lock that a lock call found), the first successful check takes the host version, and each later try needs the same version. The `.docs` comparison after the archive load follows the same rule. A lock call that finds a foreign lock takes it over (`UnlockAndRelock`) only when its value is the recorded one. Another version is a new conflict with the reason `host-changed`. Another lock value, or a foreign lock when none was recorded, is a new conflict with the reason `foreign-lock`. A new conflict ends the decision, and the user chooses again. The decision lasts until a save succeeds, also when the first save after "keep" fails. The periodic checks (lock refresh, new user) are skipped while it lasts: the check before the save covers them.
- `overwrite=false` ("reload") drops the document and the version, and the new seeder sets a new base.
- A host that sends no version sets no base, and the first save does not check.
- The lock refresh and a user who joins a room that already saved start the same comparison on their own (the next pass of the save loop runs it).
- One check costs one `CheckFileInfo` for each save. A room saves at most once in 60 s, so this is about two more calls a minute for each room.

Drive compares no version at `PutFile`. A window stays between the check and the `PutFile`: another program that writes the file inside this window is overwritten, and no conflict shows. The WOPI lock of the room does not close the window for a program that ignores the lock.

#### Host version event

The server tells each page which host version covers which log position, with the `EVENT` named `host-version` (section 13.1). The payload is `{"version": string, "epoch": string, "instance": string, "coverPos": number, "saved": bool}`.

- `coverPos`: a page of this epoch and this instance with `next >= coverPos` holds all the content of the host file at `version`.
- `saved`: the host file also holds each log entry below `coverPos`. It is false at the end of a restore seed whose `JOIN.unsaved` was 1, and at the end of a seed from the retained document. A page with `saved` false has unsaved content: the claim of that page says `unsaved` 1.

The server sends the event in these cases:

- After a successful `PutFile`, when the saved document came from a push with `full=1`. `version` is the `X-WOPI-ItemVersion` of the answer. `epoch`, `instance`, and `coverPos` are the values of the saved push: its epoch, the room instance, and its clamped `pos` (not the head). The room manager copies them with the document when the save starts, so a newer push that arrives during `PutFile` does not change the event of the older save.
- At the end of a file seed (`SEEDED`), when the seeder loaded the host file for this seed. `version` is the base version of the seeder load, and `coverPos` is the head at `SEEDED`. An empty file gives `coverPos` 0.
- At the end of a restore seed (`SEEDED`). `version` is the verified version, `coverPos` is the head at `SEEDED`, and `saved` is true when `JOIN.unsaved` was 0.
- At the end of a seed from the retained document (`SEEDED`), when the room manager knows the host version that the file has: the base version, or the version of its last save. The retained document holds all content of that version and can hold more, so `saved` is false. `coverPos` is the head at `SEEDED`. The pages of this epoch then claim that version, and a crash before the first save keeps their edits.

The server sends no event in these cases:

- After a save of a document whose push had no `full=1`. A push at page close with updates that have no `ACK` is such a push.
- After a seed from the retained document of the room manager, when the manager knows no host version for the file (no base and no save). The first save of the new epoch then gives the first event.
- After a save when the room has another epoch or instance now (a reseed ran during the save).
- For a room that has no edit. The room has the event of the seed only, and the manager makes no `PutFile` (see "No edit, no write").

The order rule: the event is an item of the ordered queue of each connection. A connection gets it only after each log entry below `coverPos`. A newer event replaces an older event that still waits in the queue of a connection. The room keeps the last event of its present epoch and instance. A connection that joins or resumes gets it after its replay reaches `coverPos`. A new epoch (a reseed) drops the event of the room and the waiting events of the connections.

## 11. Awareness

Awareness carries cursors and user presence. It is not in the log.

`AWARENESS.data` is a `y-protocols` awareness update: a `uint` count, then for each entry a `uint` client id, a `uint` clock, and a `string` with the JSON state.

The server decodes each frame and applies these rules to each entry:

- A client id belongs to the first connection of the room that uses it, while that connection lives. An entry for a client id that belongs to another user is dropped.
- One connection can hold at most `MaxClientIDs` client ids.
- A state of `null` removes the entry.
- For another state, the server replaces the field `user` with `{"id": <user id>, "name": <user name>}` from the session. The other fields stay.
- A state larger than `MaxAwarenessBytes` is dropped.
- An entry with a clock at or above 2^53 - 1 is dropped.
- After a disconnect, a client id stays reserved for the same user id for `ClientIDReserve`. Another user cannot use it in that time.
- One user has at most 8 reservations in a room. The oldest reservation of that user makes room for a new one. A room has at most 1024 reservations. A full room makes no new reservation.
- When a newer connection of the same user sends a state that is not `null` for a client id that an older connection of that user holds, the id moves to the newer connection. The newer connection must be below `MaxClientIDs`.

A frame with more than `MaxClientIDs` entries, or larger than `MaxClientIDs` times `MaxAwarenessBytes`, closes the connection with 4400. The server reads the frame before this check, so `MaxFrameBytes` is the read limit.

Rule for the client: after a reconnect, the client sends its state with a clock of at least its last clock plus 2. The removal of the server used the last clock plus 1, and the peers ignore a clock at or below that value.

The client id of the awareness is not the client id of the `Y.Doc`. A client keeps one awareness client id for its whole life, also when an epoch change gives it a new `Y.Doc`. A new awareness id at each epoch would use the `MaxClientIDs` limit and reserve ids. The browser client gives each `Y.Doc` that it makes the awareness client id as `clientID`: `y-prosemirror` draws a cursor for each awareness state whose id differs from `doc.clientID`, so any other choice draws the cursor of the user in the editor of the user. A history never holds two documents of one client, so the repeated id is safe.

The server drops the field `color` of `user`. A client that needs a colour derives it from the user id.

The server then sends the result to all other connections of the room, and keeps the last state of each client id.

- After `SYNCED`, a connection gets one `AWARENESS` frame with all kept states.
- At a disconnect, the server sends a removal for each client id of the connection, with the last clock plus 1.
- Readers can send awareness, so that their cursor is visible.
- A connection in the state `solo` or `waiting` gets no awareness.

## 12. Version gate

An old client deletes document nodes that it does not know. The gate prevents this.

- The server holds the list of the accepted editors, with a maximum schema for each (`Editors`). A client cannot add to this list.
- A `JOIN` with an editor that is not in the list is closed with 4409.
- A `JOIN` with a schema of 0, or above the maximum of its editor, is closed with 4426.
- The room records `editor` and `schema` from the `JOIN` of the seeder.
- A `JOIN` with another `editor` than the editor of the room is closed with 4409.
- A `JOIN` with a `schema` below the schema of the room is closed with 4426.
- A writer with a higher `schema` raises the schema of the room. The server then closes each connection with a lower `schema` with 4426.
- A `JOIN` with a `version` other than 1 is closed with 4426. The server checks this first, before the token.

The application sets the list to `md`, `docs`, and `txt` with the maximum schema 1. These names are the file extensions of the discovery document.

The file extension names the editor of the file (`internal/editors`):

- `/launch` takes the extension of `BaseFileName` from `CheckFileInfo`, in lower case, and looks up the editor. Today `md`, `txt`, and `docs` map to the editor of the same name. More than one extension can map to one editor later.
- A file whose extension has no editor fails at `/launch` with HTTP 415 and a text message. No session token exists then.
- The editor name is a claim of the session token. The relay reads it from the token and closes a `JOIN` with another `editor` with 4409. The first writer of a room cannot choose the editor.
- `/launch` also puts the editor name in the page configuration, with the key `editor`. The frontend selects its profile from this value.
- For the editor `docs`, the page configuration also has the keys `maxImageBytes`, `maxImagePixels`, `maxMediaBytes`, and `assetBudget`. They hold `BLOCKNOTE_WOPI_MAX_IMAGE_BYTES`, `BLOCKNOTE_WOPI_MAX_IMAGE_PIXELS`, `BLOCKNOTE_WOPI_MAX_MEDIA_BYTES`, and the budget of the asset store (see "Asset store"). The keys are absent for the other editors. The page reads the keys from its configuration. A value that is absent, or not a number above 0, makes the page use its own default.
- The page configuration has the key `testHooks`, with the value `true` only in the fake host mode (`BLOCKNOTE_WOPI_FAKE_HOST=1`). The key is absent in all other modes. The browser page exposes its test hooks only when it is `true`.
- Each answer that serves the page or its assets (`POST /launch` and the static routes, also `GET /launch` with no session) sends `Content-Security-Policy` (`default-src 'none'`, `script-src 'self'`, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data: blob:`, `media-src blob:`, `font-src 'self' data:`, `connect-src 'self'`, `worker-src 'self'`, `base-uri 'none'`, `form-action 'none'`, `object-src 'none'`, and `frame-ancestors` with the allowed WOPI origins), `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.
- A token with no editor claim sets no limit. The room then keeps the editor of its first writer, as above.
- The configuration of the server refuses a discovery extension that has no editor.

A rename of the file in the host (WOPI `RenameFile`) does not change the session. The server does not handle `RenameFile`: the editor name stays fixed in the token and in the room. If a host changes the extension to one with another editor, the open sessions keep their editor. A later launch gets the new editor, and its `JOIN` gets 4409 while the old room exists. Drive keeps the extension, so this does not occur there.

## 13. Events

`EVENT` carries a notification from the application to all connections of a room. `name` is a short identifier and `payload` is JSON text. The relay does not read the payload.

### 13.1 Application events

The application (`internal/app`) sends these events.

| Name | Payload | When the server sends it |
|---|---|---|
| `conflict-state` | `{"inConflict": bool, "saveStalled": bool, "reason": string}` | The conflict state, the save-stalled state, or the reason of the file changes. The server does not repeat an unchanged state. |
| `reload-required` | `{}` | A user resolved a conflict with `overwrite=false`. The server dropped its copy of the document. The server then makes a new seed (section 8) from the file on the host. |
| `token-expiring` | `{"userId": string}` | The token of the user with this id expires in less than 10 minutes. The event goes to all connections of the room. The client compares `userId` with its own user id. |
| `host-version` | `{"version": string, "epoch": string, "instance": string, "coverPos": number, "saved": bool}` | A save or a file seed gives a new host version (section 10, "Host version event"). The relay sends this event in the ordered queue, after each log entry below `coverPos`. A joining connection gets the last one. |

`reload-required` always arrives before the `RESET` of its new seed.

`reason` is empty when the room is neither in conflict nor stalled. Else it has one of these values:

| `reason` | Meaning |
|---|---|
| `host-changed` | The host file changed after the room read or wrote it (section 10, "Host version before each save"), or the host file cannot be read. No foreign lock holds the file. The room is in conflict. |
| `foreign-lock` | Another editor holds the WOPI lock. A lock call found it, or the room read it when it found a changed host file. The room is in conflict. |
| `no-write-access` | Each token of the room answers 401, or `CheckFileInfo` answers `UserCanWrite` false. The file is in the trash, or the permission is gone. The room skips the token for 2 minutes, and then tries again with the back-off of a failed save. No new request of the user is needed. The reason stays until a save succeeds. |
| `access-lost` | Each token of the room answers 403, or the room has no usable token (for example the sessions ended). Drive also answers 403 for a trashed file to an editor who is not the owner. |
| `too-large` | The host answers 413. |
| `host-error` | Any other failure: 404, 5xx, a timeout, or a network error. |

A conflict has the reason `host-changed` or `foreign-lock`. The other reasons come with `saveStalled`. The server sets `saveStalled` after 60 s of failed saves, and at once for `no-write-access`, `access-lost`, and `too-large`. A failed lock refresh has the same back-off as a failed save: 1 s, doubled each time, at most 5 min. The event also goes out when only the reason changes during a stall.

A file that comes back (for example from the trash) saves with no action of the user. The worst case from "access back" to "saved" is the back-off after the last failed try, at most 5 min, plus one pass of the save loop (2 s) and the time of the host calls. The room tries each time that its back-off ends, and a token that got 401 or 403 is skipped for 2 minutes only.

The server reads `inConflict`, `saveStalled`, and `reason` of one room under one lock, for the event and for `GET /api/file/conflict`. The three values always belong to one state.

The relay sends `conflict-state` when the state changes, not at a join. A client that joins during a conflict, or that was offline when the state changed, reads the state with `GET /api/file/conflict?room=<fileId>` after each `SYNCED`. The answer has the same shape as the payload, with the same `reason`. The browser client does this and gives the application an `EVENT` of the same form when the state differs from the last known one.

## 14. Heartbeat

- The client sends `PING` at an interval. The server answers `PONG` with the same nonce.
- The server also sends WebSocket ping frames. It closes a connection that does not answer. It does not close a connection for a missing answer while it writes a large frame, or in the time after it (the ping cannot pass a frame in progress). The time limit of the write closes a dead peer.
- `PONG` and `EVENT` are not in order with the entries. A long replay does not delay them. The event `host-version` is the exception: it is in order, after each log entry below its `coverPos` (section 10, "Host version event"). Each other `EVENT` stays out of order.
- The server keeps at most 8 `PONG` frames that it did not send yet. A client must not expect one `PONG` for each `PING`. A `PONG` with the newest nonce proves that the connection lives.

## 15. Close codes

| Code | Meaning | Action of the client |
|---|---|---|
| 1009 | A frame or the room is too large | Show an error |
| 1013 | The server is overloaded, the room is full, or the connection is too slow | Connect again with a delay |
| 4400 | Protocol error | Show an error |
| 4401 | The token is not valid or it expired | Open the document again from the host |
| 4403 | The connection has no permission, or the `WOPISrc` of its session is not the `WOPISrc` of the room | Show an error |
| 4408 | Timeout of the `JOIN` or of the seed | Connect again |
| 4409 | Editor mismatch | Load the page again |
| 4410 | The server stops. A stop closes the connection after the items that wait in its ordered queue (section "Shutdown order"). | Connect again |
| 4411 | A newer connection with the same session token replaced this one, or the connection is a late one that the server refused because a newer connection of the session exists (section 5) | Stop. Do not connect again. Show a notice. A client ignores a 4411 on a socket that is not its current socket. |
| 4421 | This replica does not own the file. After a change of the peer set, the old owner sends it to each connection of a room that it hands off (section "Handoff at a change of the owner"). | Connect at once. Use the restore of section 8. |
| 4426 | The client is too old | Load the page again |
| 4429 | Rate limit | Connect again with a delay |
| other | No close frame, a network fault, or a code that this table does not list | Connect again |

The client closes a socket with 4000 when its seed function fails. The relay then discards the seed and selects the next writer. This code is not a server code. The close happens first, so that another writer can seed. Then the HTTP status of the file load decides what the client does:

| Status of the file load | Action of the client |
|---|---|
| 401 | State `closed`, open the document again from the host |
| 403, 404, 415 | State `closed`, show an error (no retry can help) |
| Network error, timeout, 5xx, any other error | Connect again with the normal back-off (section 19). The delay does not restart before a `SYNCED`, so it grows at each failed seed. |

## 16. Limits

Each limit is a setting of the relay.

| Setting | Default |
|---|---|
| `AuthTimeout` | 5 s |
| `SeedTimeout` | 90 s |
| `SeedDeadline` | 5 min |
| `SnapshotTimeout` | 10 s |
| `MaxJoinBytes` | 16 KiB |
| `MaxFrameBytes` | 16 MiB |
| `MaxRoomBytes` | 64 MiB |
| `MaxEntries` | 100 000 |
| `CompactEntries` | 500 |
| `CompactBytes` | 1 MiB |
| `MaxConnsPerRoom` | 100 |
| `MaxConnsPerUser` | 10 |
| `MaxConns` | 4096 |
| `MaxClientIDs` | 4 |
| `MaxAwarenessBytes` | 16 KiB |
| `ClientIDReserve` | 10 min |
| `Editors` | Set by the application |
| `MaxViolations` | 16 |
| `EmptyRoomTTL` | 30 s |
| `RestoreWindow` | 5 s (`BLOCKNOTE_WOPI_RESTORE_WINDOW`, 0 turns it off) |
| `RestoreRefusedWait` | 3 s |
| `RestoreCheckTimeout` | 5 s |
| `RestoreSeedTimeout` | 10 s (`BLOCKNOTE_WOPI_RESTORE_SEED_TIMEOUT`), never above `SeedTimeout` |
| `RestoreRetryDelay` | 2 s |
| Restore check calls | 6 for one session and one file in 60 s |
| `WriteTimeout` | 30 s, for one frame of 960 KiB or less. A larger frame gets 1 s for each 32 KiB, at most 10 min. |
| `CloseGrace` | 3 s |
| `PingInterval`, `PingTimeout` | 20 s, 10 s |
| Frame rate for each connection | 200 frames each second, burst 400 |

### Shutdown order

The process stops in this order:

1. The HTTP server stops. It first cancels each asset upload in progress and each wait for an upload slot (the read of the body ends, and the answer is 503 `shutting-down`), so that the stop does not wait for a large upload. The 503 is a complete answer with a `Content-Length`, and the server reads and drops the body that still comes for 2 s at most, so that the browser shows the 503 and does not report a network error. A page that uploads a `media` or `file` body waits 2 s and sends it again after a 503 or a network error (up to 60 times), so the next server can take it. When the last try fails with 503, or with a network error while the connection of the page to the server is down or the browser is offline, the page keeps the `File` and the block, and the second upload sends it after the page reconnects. The stop accepts no new request and waits for the other requests in progress.
2. The room manager stops the save loop, so that no new pass starts. At once it flushes each dirty room to the host, with up to 4 saves in parallel (`BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT`). It does not wait for a pass that runs. A room whose pass or save is in flight waits for it, inside the same bound, and saves again when it is still dirty after it. A handoff in progress runs in parallel with the flush and does not use its time. Each successful save of a push with `full=1` sends its `host-version` event.
3. The relay closes each connection with 4410, after the ordered items that wait in its queue (the log entries, the `host-version` event, and the other ordered frames). The relay refuses a new `JOIN` from this step on. A connection that does not drain within `CloseGrace` (3 s) is closed anyway, and it loses the items that wait. The same close, with another code, is available for one room.
4. The relay stops, and the cluster stops.

### Handoff at a change of the owner

Several replicas find each other by DNS. A rendezvous hash gives each file one owner. The owner of a file changes when a replica joins or leaves the peer set.

A replica acts on a change only when two polls in sequence (5 s apart) give the same new set. A set that one poll gives and the next poll takes back (a DNS answer that misses a peer for a short time) causes no handoff. The ownership of a new request follows the last poll at once, with no wait. So for at most one poll interval the old owner can still hold a room and already forward or refuse the requests for its file.

After a confirmed change, the old owner moves each room that it holds and no longer owns. The steps for one room, in this order:

1. The room manager marks the room "handed off". The save loop, the flush at shutdown, and the close of the room never touch it again, and nothing sends `Unlock`: the new owner sends the same lock value.
2. The room manager saves the document once, with no close grace, when it holds a pushed document that the host does not have and the room is not in conflict. The save is limited to the transfer time of the room: 30 s plus 1 s for each started MiB of the document and the assets. A save of a push with `full=1` queues the `host-version` event on each connection.
3. The relay closes each connection with 4421 (`room moved`), after the ordered items of its queue. The event of step 2 reaches the page before the close. A connection that does not drain within `CloseGrace` (3 s) closes anyway.
4. The room manager and the relay delete their rooms. Up to 8 rooms move at the same time.

A replica also moves a room that it holds and does not own when no change of the set causes it. A DNS answer that misses a replica for one poll gives this replica the ownership of some files for that time, and a page that opens such a file makes a room here. At each poll that gives the confirmed set again, the replica moves each such room with the steps above (no `Unlock`). A replica with no such room makes no call to the host and no work for it.

A room in conflict is closed with 4421 and no save. The conflict state is lost: the pages restore on the new owner, and the notice for an unsaved copy replaces the choice "keep or reload". A save that fails does not stop the close. The pages keep their documents and restore on the new owner, which finds a host version that they know, or refuses the restore and shows the unsaved copy.

What the page must do:

- A close with 4421 means "connect again at once, with no back-off delay". The page sends `JOIN` version 1 with its epoch, instance, position, host version, and unsaved flag, as after a crash. The restore of section 8 decides. The new owner holds no room, so the first writer whose claim passes is the restore seeder. A page that the check refuses gets a seed from the file with a new epoch. Its unsaved content then follows the rule for a refused restore.
- The new owner restarts its restore window at each poll that gives a new set and at each confirmed change of the peer set, so a page with no epoch or a stale page does not start a seed from the file before the pages with claims arrive.
- The socket URL has `?room=<fileId>`. A replica that does not own the room forwards the upgrade to the owner, so the page reaches the new owner through any replica and gets a normal `WELCOME`. The close code 4421 from `JOIN` itself comes only when the token names a file that this replica does not own and the `room` hint names a file that it owns. A correct page does not cause it.
- A `JOIN` or a request that two replicas see differently (the second hop of a forward) gets HTTP 421 with the text `misdirected request: peer ownership disagreement`, before the upgrade. The page reads it as a failed connection and connects again with the normal back-off. A forward that fails gets 502.
- A push (`PUT /api/file?room=<fileId>...`) of a page that still holds a socket on the old owner is forwarded to the new owner. The new owner has no relay room for the file, so it answers 409 with the text `the room has another epoch or is not live`. The page reads this as "stale": it stops the pushes and waits for `RESET`. No `RESET` comes, because the old owner closes the socket of the page in the same moment. The page leaves the state with the close 4421 and with its new `WELCOME`. A push that gets 409 and sees no `RESET` and no close in 10 s makes the page close its own socket with the code 4000. The page then connects again with the normal delay. Within one request the answers are: 409 when the owner has no room or another epoch, 421 `wrong replica` when the replica that authenticates the session does not own the file, 502 when the forward fails.
- After the restore, the pushes of the new room start again with the new epoch. A page that restored the same epoch (the restore seed keeps the epoch) pushes at its position.

The limits of the handoff are in `docs/DEPLOYMENT.md`, section "Several replicas".

## 17. Life of a room

- The server creates a room at the first `JOIN` for a file.
- When the last connection leaves, the room and its log stay in memory for `EmptyRoomTTL`. A browser that connects again in that time finds the same epoch.
- The application can remove an empty room earlier.
- A room can start with a given epoch and the state of a page, in place of a seed from the file. This is the restore seed (section 8).

## 18. Known limits

- The server cannot validate an update. A damaged update from a writer stays in the log until the next snapshot.
- The server cannot check a snapshot, and the connected clients do not receive it. A wrong snapshot from the syncer gives new clients a document that differs from the document of the connected clients, with no error message. A writer can also delete all content with normal edits, so this adds no new permission. But this difference is silent.
- The log is in memory. A server crash loses the edits since the last save when no page can restore them: a page restores only when the proof of section 8, "Restore seed", holds. The restore needs a session that stays valid over a restart, so `BLOCKNOTE_WOPI_SESSION_SECRET` must be a fixed secret. With the random secret of a default start, each page gets 4401 after a restart and cannot restore.
- A tab that closes less than about 2 s after the last key can lose that last edit, when the body of the file is above 60 000 bytes and no other page has the file open. The push at close of such a file is a normal request, and the browser can cancel it (section 10, "File push"). The syncer sends its normal push 2 s after the last change, so a later close is safe. No staying room is built: a room with content that no push stored ends 30 s after its last connection.
- A hidden page that the browser destroys before its push request starts can lose its last edit in the same way. The page serialises and checks the document before the request, and this step can still run when the browser ends the page. The page sends the pending updates on the socket first, but the server stores no file for them (see the limit above).
- A handoff that no replica follows (nobody opens the file again) leaves the lock at the host for up to 30 minutes, because the old owner sends no `Unlock`. Other WOPI editors open the file read-only for that time.
- A rolling update between two releases with another relay protocol version gives a page that reaches a replica of the other version the close 4426 and the notice "Reload the page". A reload drops the edits that no push stored. Such a release needs the `Recreate` strategy or a maintenance window.
- The window between the check and the write of a save holds the `Lock` call and the full upload. It is a few hundred milliseconds for a small file and several seconds for a large `.docs` file.
- The conflict state is lost at a crash and at a handoff to another replica (section "Handoff at a change of the owner"). The pages then show the notice for an unsaved copy, not the choice "keep or reload".
- Two owners can race between a check and a write. For some seconds, two replicas can both hold a room for one file. A save that runs between the check and the write of the other replica overwrites it: the host compares no version at `PutFile`. The same window exists for a program of the host that writes the file in this time.
- A kill of the server between a `PutFile` and the delivery of its `host-version` event makes the pages show their unsaved copy. The pages know the older version, and the new process has no last save record, so the version rule of the restore (item 4 of the list in section 8) refuses them. This failure is safe: no content is lost.
- A page that comes back after other pages saved and closed can show the notice "changes lost" with a copy, although the host file holds all content. The record of the last save names a position above the position of the page, so the restore is refused and the page seeds again from the file (section 8, item 4 of the list).
- A restore with `unsaved` 1 whose content the host file already holds (a lost `ACK`, or a final save that no page saw) writes nothing: the room manager keeps the SHA-256 of the bytes of its last successful save, and a save of equal bytes, when the check before the save found the host version of that save, makes no `LOCK` and no `PutFile`. It sends the event of a save. The `.docs` archive is deterministic (a fixed time, sorted names), so equal content gives equal bytes.
- A handoff does not move the assets that no save wrote. The pages upload them again.
- The room manager keeps the last save records in memory. A crash or a restart loses them, and the version rule of the restore (item 4 of the list in section 8) then decides alone.
- The write timeout of a socket grows with the size of the frame, up to 10 minutes (section 16). A page on a link slower than 32 KiB each second cannot receive a frame of more than about 19 MiB. The page also closes the socket when no `PONG` arrives in 10 s after its `PING`. The `PONG` waits behind a frame that the server still sends. A frame that is still in transit 10 s after a `PING` of the page can therefore end in a reconnect. The server cannot send the `PONG` earlier, because another message cannot cut a data message. The browser gives a message to the page only when it is complete, so the page cannot see a frame in transit.

## 19. Browser client

The client in `web/src/relay` follows these rules. They are not part of the wire format.

- It has one `Y.Doc` for each epoch. An epoch change gives a new `Y.Doc` and a `doc` event. A client with no history yet keeps its first empty document.
- The `doc` event has `previous` and `discardedChanges`. `discardedChanges` is true when the old document held a local update that no stored file covered (section 10, "Stored position"), acknowledged or not. A writer that is not the syncer gets `false` when the syncer saved its edits. Then `previous` stays alive and readable, and the application destroys it after it saved a copy. In the other case the client destroys `previous` after the handlers return.
- The states are `idle`, `connecting`, `solo`, `waiting`, `seeding`, `replay`, `synced`, `reconnecting`, and `closed`. The editor is editable in `synced` only, and only for a writer.
- The local updates of a reader are not sent.
- `status.unsaved` is true for a writer while it holds a local update that no stored file covers. A syncer is also unsaved while a change of its document waits for a push that got 204 (or 202 with nothing to save). A reader is never unsaved.
- The result of a push is `stored` (204), `not-stored` (202), `superseded` (200), `stale` (409), `skipped`, or `error`.
- After a 5xx answer or a network error, the next push waits for the growing delay (section 10), also when the document changes meanwhile.
- The function that returns the file bytes for a push can return `null`. The client then pushes nothing and counts the document as saved. The editor uses this for a file that its profile refused.
- A seed function that fails or that does not finish is a failure of the seeder (section 8). The relay discards a seed that has no `UPDATE` for `SeedTimeout`, so the function must not run longer than that without sending.
- Rule "an edit is one frame". An `UPDATE` frame of a local edit holds whole Yjs transactions: the update of one edit, or the merge of the updates of several edits. The client never cuts the update of a transaction into pieces. A receiver that has an editor bound to the document then sees only states that an editor made. The binding of y-prosemirror cannot build a node from a Yjs element that is not complete yet, and it deletes that element from the shared document, so a piece that a receiver applies alone can destroy content in all pages and in the host file.
- The frame limit of the client is 15 MiB (`maxUpdateBytes`). The relay accepts an update up to `MaxFrameBytes` (16 MiB) and reads a frame up to 1024 bytes more. The relay does not send its limit in `WELCOME`, so a test that lowers `MaxFrameBytes` must lower `maxUpdateBytes` too. A test in the web tests checks that the client constant plus the 1024 bytes of overhead is not above the Go default. The earlier limit of 1 MiB had no recorded reason: the frame rate limit counts frames, not bytes, and a browser has no small limit for a WebSocket message.
- Merge in the queue. The client merges the unsent edits of a short time (6 ms or more) into groups. A group is the longest run of whole edits whose sizes add up to the limit or less. When the merge of a group is above the limit, the edits go out one by one. A resume with more than 64 unsent updates packs them in the same way. A merge is never cut.
- An edit above the limit. When the update of one local edit is above the limit, the client sends nothing of it. In the state `synced` it first sends the earlier edits of the queue. In the states `replay` and `reconnecting` it cannot send them, and they stay local. Then the client closes the socket with the code 1000, goes to the state `closed` with the action `update-too-large`, and does not reconnect. It keeps the document, so the page can show a notice and offer the text to the user. The `diff` after a join without resume (the changes that only the local copy holds) is checked in the same way. The limits of the profile keep the seed of an accepted file below the limit: the largest seed that the tests measured is 11.53 MB (10.99 MiB, 73 % of the limit) for `md`, with the file limit of 1 MiB (the earlier limit of 256 KiB gave the same value, because the block, node and `maxInlineBytes` limits bound the seed) (16 996 headings with one image reference each, and 2 links that hold 2998 image references each, at the byte budget `maxInlineBytes`) and 2.56 MB (2.44 MiB, 16 %) for `txt` (17 000 lines of 14 characters). A file with 17 000 headings with images, inside the node limits and with no long link, seeds 11.30 MB (72 %). The profile limits are the main guard. The page checks the seed size as a safety net, and it refuses a seed above the limit. A large paste or a large edit can still reach the limit, and the client then stops as above.
- Seed. The seeder sends the full state as one `UPDATE` frame. A seed above the limit is not sent. The page writes the refusal `too-complex` into the shared document instead of the content, as for a file that the parse refuses. Each user then sees the file as read-only text with a notice, and nobody writes the file. No writer tries the seed again. The relay client keeps its own check as a last net: it closes the socket with 4000 and the action `fatal`, and the relay selects the next writer. A receiver sees the whole seed in one step. A receiver that is bound to a document while a seed arrives sees the same.
- Replay and resume. A client mounts its editor in the state `synced` only, on the document of the epoch. After a new epoch the client makes a new document, and its editor binds again after `SYNCED`, when the replay is complete. A client that keeps its document (`resume` and `diff`) applies the entries that it missed while its editor is bound. Each entry is the seed, a snapshot state, or the frame of an edit, so each one is whole. No path of the client sends or applies a part of a transaction.
- Snapshot. `SNAPSHOT` holds the full state in one frame (section 9). `STATE` is one frame too.
- The state `closed` has an action (section 15). The client adds `document-damaged` (section 6) and `update-too-large` (section 19). Both have the close code 1000.
- The reconnect delay starts at 250 ms and doubles, with a random factor from 0.5 to 1. The delay stops at 10 s. A page that can write and holds a document with an epoch (not an empty first document) stops at 3 s, so that it reaches a new process inside the restore window. A delayed close (1013, 4429) waits at least 3 s. After the close code 4421 the first try has no delay. The delay restarts after a `SYNCED`.
- The client sends `PING` every 15 s and closes the socket when no `PONG` with a nonce that is not older than the last `PING` arrives in 10 s. When the timer fires, the client waits one turn of the event loop, so that a `PONG` that arrived during a long task is read first.

## 20. The `.docs` file and its assets

This section is not part of the relay wire format. The relay protocol is at version 1. The section describes the file API for a session whose editor is `docs`. A session with another editor does not change.

### File layout

A `.docs` file is a ZIP archive with these entries:

| Entry | Content |
| --- | --- |
| `info.json` | `{"format":1,"schema":<n>,"generator":"blocknote-wopi"}` |
| `document.json` | The document of the page: `{"format":1,"schema":<n>,"blocks":[...]}`. The server does not read it. |
| `assets/<id>.<ext>` | The bytes of one raster image, one video or audio file, or one file. |

- `<id>` is the first 32 lower-case hexadecimal characters of the SHA-256 of the bytes. Equal images have one entry.
- `<ext>` gives the class of the asset, and the class sets the type:

  | Class | `<ext>` and type |
  | --- | --- |
  | image | `png` (`image/png`), `jpg` (`image/jpeg`), `gif` (`image/gif`), `webp` (`image/webp`) |
  | media | `mp4` (`video/mp4`), `m4a` (`audio/mp4`), `webm` (`video/webm`), `ogg` (`audio/ogg`), `mp3` (`audio/mpeg`), `wav` (`audio/wav`), `flac` (`audio/flac`) |
  | file | `bin` (`application/octet-stream`) |

  The format has no SVG asset: an SVG is a program for the browser of each user, and its cost has no bound. The page refuses an SVG image with a notice, or the user adds it as a file. A `file` asset never gets the type of its bytes.
- `info.json` has `format` 1, and `document.json` has `format` 1. The reader refuses a higher `format` with `docs-newer`.
- A block of `document.json` names an asset with the text `asset:<id>`.
- A host file of zero bytes is a new document.
- The server writes the entries in sorted order, with a fixed modification time and no extra fields. It uses `Store` for the assets and `Deflate` for the two JSON entries. Two packs of the same content give the same bytes.
- The server writes only the assets whose `asset:<id>` text occurs in `document.json`. It writes no other entry.

### Rules of the reader

- The reader checks the size of the central directory before it parses it. A directory above about 256 bytes for each allowed entry, plus 80 KiB, gives `docs-too-large`.
- The reader matches the names exactly. It ignores each other name, each directory, and each entry that is not a regular file. It never uses a name as a path.
- A name that occurs twice, or two assets with the same identifier, make the archive not valid.
- The reader checks the declared size and the real size of each entry it reads. A difference makes the archive not valid.
- `info.json` is required, and its `format` must be an integer of 1 or more. A format above 1 (`ArchiveFormat`) gives `docs-newer`. `document.json` is required and must be JSON, and its `format` must be 1 (`DocumentFormat`).
- The limits are 10 000 entries, the unpacked size of `document.json` (`MAX_DOCUMENT_BYTES`), 64 KiB for `info.json`, and the unpacked sum of `info.json`, `document.json`, and the assets (`MAX_DOCS_BYTES`). A larger value gives `docs-too-large`. The size of the archive itself is limited to `MAX_DOCS_BYTES` too.
- The writer uses the same rule through one shared function, so a file that the server writes is never above the limits that the reader applies. A `document.json` that compresses well does not change this: the unpacked sum counts, not the archive size.
- An asset whose bytes do not match its identifier is dropped, and one log line gives the count. The block that names it shows a missing image. The next save does not write it.
- The extension of the entry is the class of the asset. For an image entry, the reader finds the type from the bytes and never from the name, and it reads the size in pixels from its header (see "Image limits"). For a media entry, the bytes must match the media sniff of the extension (see "Media types"). A `.bin` entry takes any bytes and needs no check. An asset that has a valid name and a matching identifier, and that is not an image of its class, does not match its media extension, or is above the pixel limits, is a kept asset. This includes an SVG of an older version, also when its name ends in `.svg` (the reader still looks at such a name), and an image above a pixel limit that the operator lowered. A crafted archive cannot bring a pixel bomb into the room, because the server never serves and never decodes a kept asset.
- A kept asset stays in the asset store. The routes of the assets never serve it: they answer as for an unknown asset. An upload of the same bytes is refused as before. The save writes the kept asset back with the same name and the same bytes while `document.json` names its identifier, as for each other asset. A block that names a kept asset shows a missing image. The rest of the document loads. A lowered limit hides an image, and the file keeps it: an operator who raises the limit again gets the image back. One log line for each kept asset (at most 20 for each load) gives the identifier and the reason, `image type`, `media type`, or `pixel limits`.
- A kept asset counts for the limits of the archive and of the store in the same way as each other asset. When the entries of a host file are above `MAX_DOCS_BYTES` in sum, kept entries included, the reader gives `docs-too-large`, as for each archive above the limit. A document that grows so that the save would pass the limit is a failed save, as with each other asset.
- An asset above `MAX_IMAGE_BYTES` or `MAX_MEDIA_BYTES` is loaded. Only an upload uses these limits. `Read` and `Write` apply no limit to one asset, only to the sum.
- `Write` never classes an asset again. It refuses a normal image asset that is not an accepted image, is above the pixel limits, or has an extension that is not its type, and a normal media asset whose bytes do not match the media sniff of its extension. A `.bin` asset takes any bytes. It writes a kept asset only when its name is one that the reader reads as an asset and its identifier is the hash of its bytes. The room stores only assets that came from these two sources, so this refusal does not occur in a normal save. A file that the server writes is always a file that the reader accepts, also after many loads and saves.

### Media types

The server finds the type of a media upload from the first bytes only. The request `Content-Type` and the name of the file never count. The page uses the same table.

| Type | `<ext>` | Bytes |
| --- | --- | --- |
| `video/mp4` | `mp4` | `ftyp` at offset 4, and a major brand in `isom`, `iso2` to `iso6`, `mp41`, `mp42`, `avc1`, `M4V `, `dash`, `mmp4`, `f4v ` |
| `audio/mp4` | `m4a` | `ftyp` at offset 4, and the brand `M4A ` or `M4B ` |
| `video/webm` | `webm` | `1A 45 DF A3` and the text `webm` in the first 64 bytes |
| `audio/ogg` | `ogg` | `OggS` |
| `audio/mpeg` | `mp3` | `ID3`, or a valid header of an MPEG audio frame of layer III (11 bits of sync, a version that is not reserved, a bitrate index that is not 0 or 15, a rate index that is not 3) |
| `audio/wav` | `wav` | `RIFF` at 0 and `WAVE` at 8 |
| `audio/flac` | `flac` | `fLaC` |

Each other `ftyp` brand (HEIC, AVIF, QuickTime, 3GP) is not a media type: it is a `file`. QuickTime, Matroska, AVI, and ADTS files have no media type either. The server reads no codec, no duration, and no frame size, so a file that matches the table can still fail to play in a browser. The page then shows the download button.

### Image limits

The server reads the type and the size from the header of an image. It never decodes the image data. A browser needs four bytes of memory for each pixel of a decoded image, in each page that shows it, so a small file with a large size is a memory attack.

- The longest side is at most 16 384 pixels (a fixed value).
- The count of pixels (width times height) is at most `MAX_IMAGE_PIXELS`. The default is 50 000 000.
- An image whose header gives no size, or a size of zero, is not readable. The upload gives 415 `image-type`.
- PNG: the `IHDR` chunk must be the first chunk. The size comes from it.
- JPEG: the size comes from the first start-of-frame marker. Between two segments the scan skips each byte that is not `0xFF`, each pair `0xFF 0x00`, and each fill byte `0xFF`, as libjpeg and the Go decoder do. The scan skips each segment by its length, so the work grows with the file size only (for 8 MiB of hostile markers, 13 ms at most), and it allocates no memory. A thumbnail inside an `APP` segment does not count.
- GIF: the size is the smallest rectangle that holds the logical screen and each frame, because a browser makes its canvas as large as its largest frame. The scan skips the data of the frames and does not decode them. A cut or an unknown block ends the scan.
- WebP: the server reads the RIFF container itself. The first chunk must be `VP8 ` (a key frame), `VP8L`, or `VP8X`. The RIFF size only cuts the data, and each chunk must fit in the data. For `VP8X` the size is the largest of the canvas, of each `VP8 ` or `VP8L` chunk, and of the right and bottom edge of each `ANMF` frame. A `VP8X` file with the animation flag is accepted with the same limits.
- An animated GIF or WebP is accepted when its size is inside the limits. The header does not give the count of frames, and the server does not decode frames. The count of frames and the time to decode them stay open (see "Known limits").

### Load: `GET /api/file`

For a session with the editor `docs`:

1. When the room holds a document (a pushed `document.json`), the server answers it.
2. Otherwise the server gets the host file (`GetFile`, with `X-WOPI-MaxExpectedSize` set to `MAX_DOCS_BYTES`), unpacks it, adds its assets to the asset store of the room, and answers the bytes of `document.json`. For a host file of zero bytes the answer is 200 with an empty body.
3. A host file that is not acceptable gives 422 with the body `{"code":"<code>","message":"<text>"}`. The code is `docs-invalid`, `docs-newer`, or `docs-too-large`. The server stores nothing. The page must show a message and must not seed. The server remembers the refusal of one host version for 30 s, so a loop of requests does not read and parse the same file again.

A bad host file is safe in two steps. An honest client does not seed after a 422, so no edit reaches the room and "no edit, no write" keeps the file. A client with a valid token that ignores the 422 can seed, edit, and push a valid `document.json`. The save loads the host file first (see "Save"), and a host file that the reader refuses puts the room in the conflict state. The users then choose "keep my version" (the save writes the document with the assets that the store holds, over the bad file) or "load the host version" (the room drops its document, and the page gets the 422 at its next load). So the bad file is changed only after a choice of a user. That client can already change the file through the host. The server never writes a body that is not a valid `document.json`.

The version logic of the save (section 10, "Host version before each save") is the same as for the other editors. The status codes 401, 403, 404, 421, and 502 of the host call are the same as for the other editors.

### Save

- A browser pushes `document.json` with `PUT /api/file`. The rules, the positions, and "no edit, no write" do not change. The pushed body has the limit `MAX_DOCUMENT_BYTES`.
- The server checks the body before the guard of the relay and before the store. The body must be JSON (nesting up to 10 000 levels) whose top level is an object with `format` 1 and, when present, a `schema` that is a non-negative integer. The server reads the keys with exact case, as `JSON.parse` does (`FORMAT` is another key). It refuses a top level that repeats a key, and a top level with more than 64 keys. Else the answer is 422 with `{"code":"docs-invalid"}`, or `{"code":"docs-newer"}` for a `format` above 1. An empty body is not valid. A reader, a bad query, and a body above the limit keep their answers (403, 400, 413) because those checks come first.
- Then the server checks the size of the file. When the body plus the bytes of the whole asset store (the assets that no block names count too) are above `MAX_DOCS_BYTES`, the answer is 413 with `{"code":"file-too-large"}`. The page must show that the file is too large. The 422 check comes before this check. A body that passes both meets the guard: 409, 202, 200, or 204, in the same order as for the other editors.
- The pack refuses the same bodies. A save never writes a file that the reader of the server refuses.
- The room keeps `document.json` as its document. When the room saves to the host, it packs the archive and sends it with `PutFile`. This holds for the timed save, the save at close, the flush at shutdown, and the first save with no lock. `info.json` takes `schema` from the envelope of `document.json`. Its `format` is 1 (`ArchiveFormat`), not the value of the envelope. When the envelope cannot be read, the server writes no `schema`, and it still saves.
- Before the pack, the save makes sure that the asset store is loaded. When it is not, the room gets the host file with `GetFile` (the token ladder and the deadline of the save), unpacks it, and merges its assets into the store. A host file of zero bytes gives a loaded, empty store. A load that fails with a network error, a 5xx, or a token error is a failed save: the room writes nothing, logs the reason, and tries again with the normal delay. When every token gets "no write access", the room reports the lost write access. A host file that the reader refuses (`docs-invalid`, `docs-newer`, `docs-too-large`) is a foreign change: the room enters the conflict state, and the pages get the same signal and the same two choices as for a changed host version. "Keep my version" writes the document with the assets that the store holds. "Load the host version" drops the document and the store. In both ends, the room closes and unlocks after its last user leaves. A load that follows a save of the room, and that shows a host version other than the version that the room wrote, is a foreign change too: the same conflict state. The room protects the images of the host file at these points only: the load before the pack when the store is not loaded, the conflict state for a host file that the reader refuses at that load, and the comparison of the host version before each save, at each lock refresh, and when a new user joins a room that already saved (the next pass of the save loop runs the comparison; a pass that closes the room skips it). Between these points the room does not read the host file. When another program replaces the host file inside the window between the check and the `PutFile` (section 10), the room writes its own archive over the foreign archive. The images that only the foreign archive held are then lost.
- When a reload clears the store during the save, the save writes nothing.
- An identifier that `document.json` names and that neither the store nor the host file holds (for example an upload lost with a server restart) does not stop the save. The room writes the text, and it logs one warning for each such identifier with the name of the file.
- The load and the pack run outside the lock of the relay room and outside the mutex of the room manager. The pack applies the size rule of the reader (the unpacked sum and the size of the archive). A pack above it is a failed save. The room logs it, keeps its document, and tries again with the normal delay. The check at the push (413) makes this rare.
- An upload is no edit. It does not make the room dirty and it causes no `PutFile`.
- The call timeout of `GetFile` and `PutFile` for the editor `docs` is 30 s plus 1 s for each MiB. For `GetFile` the size is `MAX_DOCS_BYTES`. For `PutFile` the size is the sum of the document and the assets of the room. This is the deadline of the whole save pass, not of `PutFile` only. When the asset store is not loaded, the size includes `MAX_DOCS_BYTES`. The timeout for the other editors does not change. The flush at shutdown has the limit `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` (default 150 s). A flush of 100 MiB needs about 130 s with this rule. Each save sends the whole archive, so a text edit in a file with 100 MiB of media sends 100 MiB to the host (once for each save interval, and only after a change).

### Asset store

- The asset store belongs to the room. It ends when the room ends (close, idle collection), and when the room drops its document for a reload from the host (the conflict choice "load the host version"). The next load fills it again.
- An asset that no block names stays in the store until the room ends, so that an undo in the page can bring the block back. The save does not write it.
- The store holds the assets of the host file and the uploads. The sum of the sizes of the uploads is limited to `MAX_DOCS_BYTES` minus a reserve for `document.json` (4 MiB, or a quarter of the limit when that is smaller). This is the asset budget: 96 MiB with the defaults, so two files of 50 MiB do not fit. The launch configuration gives it as `assetBudget`, and each upload answer gives the bytes of the store (`used`) and the budget (`budget`). The assets of the host file, kept assets included, are loaded without this check, but their bytes count in the sum.
- A server restart loses the uploads that no save has written yet (section 18).

### One editor for each room

The room fixes its editor at its first session, and it keeps it until the room is deleted (the end of the close, or the idle collection). A token with no editor (a token that an older version made) never fixes the editor of a room. A room with no assets (`md`, `txt`, or no editor yet) admits it, and a room with the editor `docs` refuses it with 409. The relay accepts such a token in `JOIN` and takes the editor from the `JOIN` frame, so the two gates differ for this case: the file API is the stricter one. A session whose editor is another one gets 409 with `{"code":"editor-mismatch"}` on each file route (`GET` and `PUT /api/file`, the conflict routes, and the asset routes), after the authentication and before it can change the room: the room does not register its token, attach a store, or serve it a document. A rename of the file in Drive to another extension while a page is open gives this answer to the next session that opens the file with the new editor. The page must tell the user to close and open the file again. The room takes the new editor after it is deleted.

### Routes of the assets

Both routes use the bearer session token and the same middleware as `/api/file`. The client must add `?room=<fileId>`, so that a replica that does not own the room forwards the request. A request on a replica that does not own the room, after the authentication, gets 421. A session of another editor than the room gets 409 `editor-mismatch` (see above). A session whose room has the editor `docs` is the only one that reaches the routes. A session with an editor that has no assets gets 404 with `{"code":"not-docs"}`.

`POST /api/assets?room=<fileId>&kind=<image|media|file>` (writers only). The body is the file. A request with no `kind` is `image`, as for older pages. Another value gives 400 `bad-kind`.

The class comes from the bytes only. A `kind=image` request needs an image (an image type that passes the image checks and `MAX_IMAGE_BYTES`). A `kind=media` request needs a media type of the table in "Media types". A `kind=file` request takes each class: an image that passes the image checks and the image limit is stored as an image, a media type as media, and all other bytes (also an image that fails the pixel check or the image limit) as a `file` asset of type `application/octet-stream`. When the store holds the identifier already, the answer gives the stored `ext` and `type`, and a request whose `kind` does not fit the stored class gets 415 (`image-type` for `kind=image`, `media-type` for `kind=media`).

| Status | Body | Case |
| --- | --- | --- |
| 201 | `{"id":"<32 hex>","ext":"png","type":"image/png","size":<n>,"used":<n>,"budget":<n>}` | The store holds a new asset. `used` is the sum of the sizes of the assets of the store, and `budget` is the largest sum. A `kind=file` upload of the bytes of a kept asset (an asset that the archive holds but the store does not serve) replaces the kept asset with the new class and also answers 201 (`Store.ReplaceKept`). |
| 200 | The same JSON | The store held these bytes already. |
| 400 | `{"code":"bad-request"}` | The body cannot be read. |
| 400 | `{"code":"bad-kind"}` | The value of `kind` is not `image`, `media`, or `file`. |
| 411 | `{"code":"length-required"}` | A `media` or `file` body above `MAX_IMAGE_BYTES` has no `Content-Length`. |
| 503 | `{"code":"shutting-down"}` | The server stops. A `media` or `file` upload waits 2 s and tries again, up to 60 times. After that the page keeps the file for the second upload (see "Known limits"). The answer has a `Content-Length`, and the server reads and drops the body that still comes for 2 s at most. |
| 401, 421 | text | Authentication, or a replica that does not own the room. |
| 403 | `{"code":"read-only"}` | The session is a reader. |
| 413 | `{"code":"image-too-large"}` | A `kind=image` body is above `MAX_IMAGE_BYTES`. |
| 413 | `{"code":"media-too-large"}` | A `kind=media` or `kind=file` body is above `MAX_MEDIA_BYTES`. |
| 413 | `{"code":"file-too-large"}` | The sum of the assets would pass the budget of the store. |
| 413 | `{"code":"image-dimensions"}` | The image is above the pixel limits (see "Image limits"). |
| 429 | `{"code":"too-many-uploads"}` | The room has 4 uploads in progress, or the process has 64: the answer comes at once. For a body above `MAX_IMAGE_BYTES` the caps are 1 for each room and 8 for the process, and the request first waits for a free slot (see below): the 429 comes when the wait ends (`BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT`, 45 s), or at once when 2 uploads of the room or 16 of the process already wait. The client can try again later (see "What a client must do"). |
| 415 | `{"code":"image-type"}` | A `kind=image` body is no PNG, JPEG, GIF, or WebP image (an SVG gives this code), or the header gives no size. |
| 415 | `{"code":"media-type"}` | A `kind=media` body is no media type of the table. |
| 422 | `{"code":"docs-invalid"}` and the others | The store was not loaded and the host file is not acceptable. |
| 409 | `{"code":"editor-mismatch"}` | The room has another editor. |
| 502 | text | The load of the host file failed. |
| 403, 404 | text | The host refused the token, or has no such file (the load of the host file). |

- The server ignores the `Content-Type` of the request. It finds the type from the first bytes and checks the size from the header. The server does not accept SVG bytes from any client.
- The deadline for the body of this route is not the read timeout of the server. A body up to `MAX_IMAGE_BYTES` has 5 minutes. A larger body has 60 s at the start and 60 s more after each 4 MiB that it sends (at least 68 KiB/s), up to 5 minutes plus 6 s for each MiB. A stalled body loses its slot after 60 s. The route sets the deadline before the middleware that forwards the request to the owner, so the replica that receives the body has the long deadline too.
- The server takes a slot before it reads the body. The caps are 4 uploads in progress for one room and 64 for the process. A body above `MAX_IMAGE_BYTES` needs a `Content-Length` (411 else), gets one buffer of that size at once, and has its own slots: 1 for each room and 8 for the process. A slot is free again when the answer is sent or the connection fails.
- A large upload that finds no free slot waits for one and reads no part of its body in that time: TCP flow control (or the buffer of a proxy) holds the sender. The wait ends when a slot is free, the request ends, the server stops (503), or `BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT` (45 s) is over (429). At most 2 uploads of one room and 16 of the process wait; the next ones get 429 at once. A waiting upload holds no buffer. The server cannot see that a client left during the wait, because it reads no byte: the waiting request ends at the end of the wait at the latest. The deadline of the route (above) adds the wait limit for a large body, so the replica that forwards the body still has a deadline at the end of the wait. The wait makes no response: a proxy in front must have a read timeout above it.
- Each answer of a refused upload request (a status of 400 or more that comes before the end of the body: 401, 403, 413, 429, 503, and the others) is complete at once, with a `Content-Length`. The server then reads and drops the rest of the body, so that Firefox and Chromium give the answer to the page and not a network error. The drain reads at most `MAX_MEDIA_BYTES` plus 1 MiB, with a hard end of 5 minutes plus 6 s for each remaining MiB. A request whose `Content-Length` is above that bound gets the answer with `Connection: close`, and no drain. At most 4 drains run for one room and 16 for the process. The room is the file id of the verified session token, never the `room` parameter, which the client sets. A request with no valid token has no room: at most 2 such drains run. A refused request above the caps gets the answer with `Connection: close`, and no drain. A drain that reads less than 256 KiB in 5 s ends. A replica that forwards the request verifies the token itself and drains the body that the owner does not read, with the same bounds. It does not close the body of the request when the proxy does, so the drain continues for a body that comes over time. A drain slot goes back also when the handler panics. A failed read of the body (a stalled or reset body) starts no drain. `CancelUploads` ends the drains at once, except the one of a 503 `shutting-down`, which has 2 s.
- The server checks the type and the size before the load of the host file, so a refused upload causes no host call.
- The errors with a `code` use `Content-Type: application/json` and the fields `code` and `message`. The answers 401, 405, 421, 502, and the 403 and 404 of the host are plain text.

`GET /api/assets/<id>?room=<fileId>` and `HEAD` (each user of the file, readers too).

| Status | Case |
| --- | --- |
| 200 | The bytes, with the headers below. `HEAD` has the same headers and no body. |
| 400 | `{"code":"bad-id"}`: the identifier is not 32 lower-case hexadecimal characters. |
| 404 | `{"code":"not-found"}`: no asset has this identifier, or the asset is a kept asset (see "Rules of the reader"). |
| 401, 421 | As above. |
| 409 | `{"code":"editor-mismatch"}`: the room has another editor. |
| 422, 502, 403, 404 | As for the upload: the store was not loaded and the load failed. The 403 and 404 of the host have a text body. |

Headers of the 200 answer:

- `Content-Type` is the stored type: an image type, a media type of the table, or `application/octet-stream` for a `file` asset.
- `Content-Length` is the size.
- `X-Content-Type-Options: nosniff`.
- `Content-Security-Policy: default-src 'none'; sandbox`.
- `Cache-Control: private, max-age=31536000, immutable`. The identifier is the hash of the content.
- `Content-Disposition: attachment`.

When the store is not loaded (a reader came first, or the room is new on this replica), the handler gets the host file with the token of the caller and fills the store. It does not move the base version of the room. A browser cannot send the bearer header from an `<img>`, `<video>`, or `<audio>`, so the page must use `fetch` and a `blob:` address. The route has no `Range` support: a request with `Range` gets the whole body with 200, and the page plays from a `blob:`. The page must never navigate to, open, or frame a `blob:` of an asset, and it saves a `file` asset with a `Blob` of type `application/octet-stream`.

### What a client must do

- Upload a file with `POST /api/assets` and the right `kind`, wait for the 201 or 200, and only then put `asset:<id>` into a block.
- On `docs-invalid`, `docs-newer`, or `docs-too-large` from `GET /api/file`, show a message and do not seed.
- Push only `document.json`. Never push an archive.
- Show a block with an unknown identifier (404 with `"code":"not-found"`) as a missing image. Branch on `code`, not on the status only: a 404 can also come from `not-docs` or from the host.
- On 409 `editor-mismatch`, show a message and stop: the file is open with another editor.
- On 422 from `PUT /api/file`, the document is not valid: show an error and do not push it again.
- Do not send an SVG as an image: refuse it, and tell the user to export a PNG. On 413 `image-dimensions`, show a message that names the limits. On 415 `image-type`, show a message that the file is not a readable image. On 415 `media-type`, tell the user to add the file as a file. On 413 `media-too-large`, show the limit from `maxMediaBytes`. A 429, a 503, or a network error is not a failure at once for a `media` or `file` upload: wait 2 s and try again, and send the large bodies one at a time. After a 429 (the server waited 45 s for a slot) try again at most 3 times: a slot has about 3 minutes to free. Each try of a 429 sends the whole file, because Chromium and Firefox give the answer to the page only when the body is nearly or fully sent (measured over HTTP/1.1 with an answer that has a `Content-Length` and a server that reads the body: the status comes after 85 to 100% of the body). The page ends its request when it has an answer with a status of 400 or more, which saves the rest of the body in a browser that reports the status early. So the worst case of a refused large upload is 4 tries: 4 x 45 s of wait, 3 x 2 s of pause, and 4 times the time to send the file and 4 times its size (200 MiB for a file of 50 MiB). The wait of the server in front of each try holds the sender with no cost in bytes. After a 503 or a network error try again at most 60 times (2 minutes). When the connection of the page to the server comes back after a loss, end each upload request that still waits for its answer and count it as a network error: a browser can keep the request pending for ever after a server answered early and closed the connection under the body. An image upload (`kind=image`) never tries again. The upload answer gives `used` and `budget`, and the page uses them as a hint for the next upload (before the first answer it uses `assetBudget`). The 413 of the server stays the rule.

### Known limits

- The reader refuses a valid archive whose central directory is above about 256 bytes for each allowed entry plus 80 KiB (for example 10 000 entries that each carry a large extra field).
- The server remembers the refusal of a host version for 30 s, so a file that another program repaired without a new version gets the old 422 for that time.
- A close can drop an upload that no save has written: a room closes 10 s after its last user left when it is not dirty, and an upload alone does not make it dirty. The next save logs the image as missing.
- The flush at shutdown is limited to `BLOCKNOTE_WOPI_SHUTDOWN_TIMEOUT` (default 150 s). A flush of a file with 100 MiB of assets needs about 130 s, so a slow link to the host can still make it fail, and the edits since the last save are lost.
- A server restart loses the uploads that no save has written yet. A page that stays open keeps the bytes of its own uploads (at most 100 MiB, kept as `File` objects with no copy). The page sends the files above `MAX_IMAGE_BYTES` one at a time after the small ones, and it waits 2 s and tries again after a 429 (3 tries after the first, with the server wait of 45 s before each 429), a 503, or a network error (5 tries after the first). A user upload that still fails after the 60 tries of a 503 or a network error (the server stopped for 2 minutes) keeps its block, with the identifier of the bytes (the first 32 hexadecimal characters of their SHA-256), and the `File`, so the same second upload sends it later. This holds for a last 503, and for a last network error only while the connection of the page to the server is down or the browser is offline: with the connection up, a network error is more likely a proxy that refuses the body, and the page removes the block and shows the notice that the connection failed. The user sees no notice for a kept file: the block shows as usual (a video or an audio file plays from the local copy), and a file block cannot download until the second upload ran. A page that is offline for a long time keeps the block and the file for as long as the page stays open. When the connection of the page is up at that time, the page starts the second upload about 1 s later; else it starts at the next reconnect. A last 429 removes the block and shows the notice that the server has too many uploads for the file. Any other failure after the tries removes the block. The push of the page waits for this upload again, so with 100 MiB of kept files and a slow link no push goes for the time of the upload. After each reconnect it asks `HEAD /api/assets/<id>` for each kept id that its document names, and it sends the bytes again after a 404. A failed upload changes nothing, and the page tries again after the next reconnect. The image of a page that closed, and the uploads of other pages that closed, stay lost. A page that drops its document at a new epoch has no block that names the image, so it sends nothing.
- A GIF or an animated WebP with many frames is accepted when its size is inside the limits. A file of 10 MiB can hold thousands of frames, and each frame costs time to decode when the page animates it. The server does not bound the count of frames or the sum of their pixels. The pixel limit bounds the memory of one decoded frame only.
- A header can differ from the data: a file whose header is inside the limits and whose data is not valid is not decoded by the server, and a browser can show it as a broken image. The limits bound the declared size, which a browser also uses to allocate.
- The room checks the host version before each save, but Drive compares no version at `PutFile`. A program that writes the host file after the check and before the `PutFile` is overwritten, and no conflict shows.
