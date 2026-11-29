Client of docs/PROTOCOL.md. No React in this folder.

| File | Purpose |
|---|---|
| `frames.ts` | Encode and decode each frame (`lib0`) |
| `pack.ts` | Merge whole Yjs updates into frames below the size limit. It never cuts an update |
| `client.ts` | `RelayClient`: socket, states, seed, replay, push, awareness |
| `browser.ts` | `attachBrowserHooks`: `visibilitychange`, `pagehide`, `beforeunload`, `online` |
| `testkit.ts` | Scripted socket and client factory for the unit tests |
| `index.ts` | Public API |

Use:

```ts
const client = new RelayClient({
  url: relayUrl(location.origin, cfg.wsPath, cfg.fileId),
  token: cfg.sessionToken,
  editor: "md",
  schema: 1,
  userId: cfg.userId,
  fileId: cfg.fileId,
  fileUrl: fileUrl(location.origin, cfg.apiBase),
  onSeed: async (doc) => fillFromFile(doc, await loadFile()),
  serialise: () => documentToFileBytes(client.doc),
});
client.on("doc", ({ doc }) => rebindEditor(doc));
client.on("state", (s) => setEditable(s.editable));
const detach = attachBrowserHooks(client);
client.connect();
// At the end: detach(); client.destroy();
```

Notes for the editor layer:

- `serialise` must read the document at the moment of the call. The client reads the log position, the `ACK` state, and calls `serialise` in one synchronous step, so the file holds no entry above `pos`. A wait before a push (for example the upload again of images) goes in the option `beforePush`: the client waits for its promise before that step. A push at "unload" does not wait. A push with `full=1` that the server accepts says that the file is the document at `pos`.
- `serialise` can return `null`. The client then pushes nothing and counts the document as saved.
- `client.status.localUpdates` counts the changes that this client made itself, not counting the seed. A user who only reads must keep it at 0.
- `client.status.unsaved` is true while a writer holds a local update that no stored file covers. The relay tells each client the position of the stored file (`STORED`), so this also holds for a writer that is not the syncer. A syncer is also unsaved while a change waits for a push. A reader is never unsaved.
- Each `Y.Doc` that the client makes has the awareness client id as `clientID`. `y-prosemirror` needs this to skip the cursor of the user in the editor of the user.
- The file push starts 2 s after the last change, and at the latest 10 s after the first change that no push covers. The options are `pushDebounceMs` and `pushMaxWaitMs`. `pushIntervalMs` sets both to one value.
- `attachBrowserHooks` sends the last edits at "hidden" and at `pagehide`. It adds a `beforeunload` handler only while `client.holdsUnstoredEdits()` is true, and it removes the handler when the value becomes false. The handler asks the browser for a confirmation. The `edits` event of the client tells each change of the value.

## For the application

The application must handle these items. Each one is new.

- `CloseAction` value `"document-damaged"`. The client left the room because it failed to apply an update. The state is `closed`, `reason.code` is 1000. Show "the document is damaged in this page, reload the page" with a reload button.
- `CloseAction` value `"update-too-large"`. A local edit made an update above `maxUpdateBytes` (default 15 MiB). The client sends nothing of it, leaves the room, and keeps the document. The state is `closed`, `reason.code` is 1000. Show a notice, and offer the text of the document to the user (`session.currentText()`), with a reload button.
- `status.pushStopped`: `"reopen-from-host"` (the push got 401) or `"file-too-large"` (the push got 413), else `null`. The state is not `closed`. Show a notice: "reopen the document from the host" or "the file is too large to save".
- Event `doc`: `discardedChanges` is true when the old document held a local update that no stored file covered (also for a writer that is not the syncer: it gets `false` when the syncer saved its edits). Then the client does not destroy `previous`. Serialise `previous` (it stays readable), offer the copy to the user, and call `previous.destroy()`.
- Class `SeedLoadError(status, message?)`, exported from `relay`. Throw it from `onSeed` when `GET /api/file` fails. Any error with a numeric `status` works the same way. 401 closes the client with the action `"reopen-from-host"`, 403, 404, and 415 close it with `"fatal"`. Other errors reconnect with a growing back-off.
- Option `pushIntervalMs` still works. It sets the debounce delay and the maximum wait to one value.
- `status.unsaved` is false when `serialise`, `fileUrl`, or `fileId` is missing.
- Push result `"superseded"` (HTTP 200): the server stores a newer file already. The client does nothing and pushes again after the normal delay.
- The push URL has the parameters `pos` and `n` (the push counter of the client, 1, 2, 3, ...). The push at `pagehide` also has `exit=1` (docs/PROTOCOL.md section 10). The protocol version is 1. `JOIN` has a field `counter`: the client sends the number of the socket (1, 2, 3, ...), so that the server refuses a late `JOIN` of an abandoned socket.
- Record of the host version. The relay sends the event `host-version` with `{version, epoch, instance, coverPos, saved}` after the log entries below `coverPos`. The client records `{version, coverPos, saved}` only when `epoch` and `instance` are its own, `next >= coverPos`, and the document has a replay or a seed. A later valid event replaces the record. A payload with a wrong shape is ignored. The page encodes the epoch in the address of a push. A poll of `GET /api/file/conflict` that started before a `conflict-state` event does not replace that event. The client forgets the record at an epoch change, at a new document (`replaceDoc`), and at a `WELCOME` with a new instance.
- At a `WELCOME` with a new instance (also with the same epoch) the client sets `next` and `storedPos` to 0 and clears the acknowledged updates that wait for a stored file. It keeps the document and the updates with no `ACK`.
- `client.hasUnsavedContent()` is true when the client has no record, or `saved` is false, or `next > coverPos`, or a local update has no `ACK`. `client.hostVersion()` is the recorded version, or `""`. Neither is part of `status`.
- The `doc` event has `discardedChanges` true also when the client holds a record that does not cover its document: the record says `saved` false, or `next` is above `coverPos`, or a local update has no `ACK`. The stored position does not help here: a server that dies, or a reload that drops its memory, loses content that a push stored but no save wrote. A client with no record keeps the rule of the local updates that a stored push covered, and it also reports a document that it touched: a writer that never held a record in this epoch, and made an edit or got an entry after its first sync (`touched`), cannot know that the host file holds the content. The first replay, a reader, and a page with no edit do not count. At a new instance the client keeps the fact that its dropped record did not cover the document (`staleUnsaved`), so that a later new epoch still reports it.
- A `WELCOME` or a `RESET` with an empty epoch (the restore window, or no writer yet) does not change the epoch of a writer: the writer keeps its document and decides when the room gets an epoch (`keepsEpoch`). A reader takes the empty room. The client also keeps `coveredVersion`, the last host version that its document covers in this epoch. It outlives the record, so a page that left a waiting room, or a restore seed that did not end, still claims it (as unsaved) at the next `JOIN`.
- A close before `SYNCED` after a restore request makes the client send an empty `instance` at the next `JOIN`. The room can drop its log and keep the epoch when a restore seeder leaves, so a position of the old log must not decide a resume: the diff mode runs and sends what the room lacks.
- The push URL has `full=1` when no local update waited for an `ACK` at the start of the push (also at "hidden" and "unload"). Else the field is absent.
- The restore after a crash, a restart, or a room that ended. `JOIN` ends with `hostVersion string` and `unsaved uint`. `WELCOME` ends with `restore uint`. `SEED_REQUEST` has `mode uint` after `gen`: 0 seeds from the file, 1 is a restore seed.
- The claim. The client sends `hostVersion = client.hostVersion()` and `unsaved = 1` when `hasUnsavedContent()` is true, only when all of these hold: the session can write, the epoch is not empty, the document is not pristine, the client holds a record for its epoch and instance, and `Y.encodeStateAsUpdate` of the document is at most `maxUpdateBytes`. Else it sends `""` and 0. The client computes the size only at a `JOIN` that passes the first four tests, never while the user types. The encode takes about 80 ms for each MiB of state (Node, measured), so a document near the limit adds about 1 s to a reconnect.
- The restore seed. A `SEED_REQUEST` with `mode` 1 does not call `onSeed` and does not call `replaceDoc`. The client sends `Y.encodeStateAsUpdate(doc)` as one `UPDATE`, then `SEEDED`. It clears the other updates with no `ACK` (the full state holds them). The seed update stays in the queue until its `ACK`, so a resume sends it again and the `ACK` credits the local changes. A page whose `JOIN` had `unsaved` 0 and that made a local update after it keeps a copy of the updates that it never sent: they go again after `SYNCED`, because only an `UPDATE` in the live room makes the room `edited`. The client keeps the copy until the `ACK` that empties its queue. A diff join that adds nothing, after a close between `SEEDED` and `SYNCED`, sends the copy again and does not credit before its `ACK`. The client sets `next` to 0 and forgets the record and the acknowledged list, as for a new room. A page that cannot do it (pristine document, no claim at this socket, no epoch, state above the limit) closes the socket with 4000, so that the server asks another page. The `join` event has `mode: "restore"` when `WELCOME.restore` is 1 for a page that keeps its document.
- A live `ENTRY` that adds nothing to the document counts as a change (`onEntry`). Such an entry made the room edited, so the syncer must push, also when its document already holds the content. A replay entry counts nothing.
- The merge. Same epoch with `resume` 0 and `restore` 0 (another page restored the history): the client keeps its document. It merges the replay in a scratch document and sends ONE update with what the replay lacks, and only when that update changes the state vector or the delete set of the scratch document (`addsToDoc` in `pack.ts`). A diff with only known deletes has some bytes and sends nothing. The room can be in the state `waiting` at `WELCOME`: the client keeps its document, waits, and merges after `RESET` live with the same epoch. A page that made a claim can also get a restore `SEED_REQUEST` after a first seeder left.
- Another epoch: the client drops its document (`doc` event, the unsaved copy).
- The restore window. The server can keep a page in the state `waiting` for up to the restore window (default 5 s) with no `SEED_REQUEST`. The client has no timer for this state: `WELCOME` clears the join timer, the heartbeat runs, and the state shows as "connecting". The `doc` event does not fire after a restore or a merge, and the editor stays read-only until the state is `synced`.
- A restore seed failure reports the error source `restore`, not `seed`, so that the application shows no "could not load the file" notice.
- `client.holdsUnstoredEdits()` is true when the page can write and holds a local update with no `ACK` (the server memory lacks it), or, with a file push configured, a local update that no stored file covers yet. It is false for a reader, for a page that is only offline with no local edit, and for a syncer that got the edits of other pages only. The `edits` event `{unstored}` fires at each change of this value.
- The close 4421 (the replica no longer owns the file): the first reconnect after it has no delay, and the `JOIN` is the normal `JOIN` with the claim. A second close in sequence, with no `SYNCED` between, uses the back-off. An HTTP 421 before the upgrade gives the close code 1006, so it uses the back-off.
- A push that gets 409 (not `editor-mismatch`) blocks the pushes until `RESET`. When neither a `RESET` nor a close comes in 10 s, the client closes its socket with the code 4000 and connects again with the back-off. The socket close also clears the block.
- The reconnect delay. The delay doubles from 250 ms (with a random factor between 0.5 and 1) up to 10 s. A page that can write, holds a document that is not pristine, and has an epoch uses 3 s as the upper limit. The server keeps the seed of a new room for the restore window, so a page with a claim must come back before the window ends. Each other page (a reader, a page with no document, a page in a room with no epoch) keeps 10 s. The option `backoff.maxMs` applies when it is lower. The delay of the codes 1013 and 4429 stays at 3 s or more.
