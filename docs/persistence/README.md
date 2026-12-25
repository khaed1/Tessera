# Persistence

Use `src/persistence/index.ts` from TypeScript or `dist/persistence/index.js`
after building. The host owns the store, authenticates the actor outside this
module and issues capability handles. Give callers access to the operations
they need. Keep raw SQL, `Store.transact`, snapshot reads and status lookups
inside the trusted host. The storage port enforces structural integrity and
has no caller identity.

## Write and replay

Run this as an ES module from the Tessera root after building. It uses the
existing minimal artifact fixture and an ephemeral store.

```js
import { readFile } from "node:fs/promises";
import {
  createAuthorizer, createMemoryStore, createOperations, subjectIdOf,
} from "./dist/persistence/index.js";

const record = JSON.parse(await readFile("fixtures/canonical/artifact/valid/minimal.json", "utf8"));
const subject = subjectIdOf(record);
const actor = { id: "catalog-editor" };
const grant = {
  id: "edit-artifact", actorId: actor.id, actions: ["records.create", "records.revise"],
  recordTypes: ["artifact"], subjects: [subject],
};
const authorizer = createAuthorizer([grant]);
const store = createMemoryStore();
try {
  const ops = createOperations({ store, authorizer });
  const request = {
    operationRef: "catalog-add-1", type: "records.create",
    records: [record], expectedHeads: { [subject]: null },
  };
  const result = await ops.write(actor, grant, request);
  if (result.status !== "succeeded") throw new Error(result.error.code);
  const retry = await ops.write(actor, grant, request);
  console.log(retry.replayed, await ops.status(request.operationRef));
  console.log(await store.read(reader => reader.listEvents(0, 100)));
} finally {
  await store.close();
}
```

Pass the original, unchanged grant object. A copied object or a grant sent as
JSON is denied. Grants default to no access when absent. Scope each grant by
actor, actions, record types, optional subject list and optional UTC instants
`notBefore` (inclusive) and `expiresAt` (exclusive). Reconfigure grants on
restart. Every target must be authorized, including on replay. Writes and restores
check grants again when the serialized transaction starts, including on retries.
For writes this second check supplies the event timestamp. Use plain JSON data
for requests. Dynamic proxies are rejected during size checks.

### History limits

History records only successful state changes, one event per committed
revision with `outcome: "succeeded"`. Denied, invalid, conflicting and failed
attempts leave no audit trail in history. A timeout adds no event of its
own. If the write later commits, only its success events appear. Replay
adds no events, and import restores existing history without a restore event.

Events include actor and grant IDs, target identifiers, operation reference,
type, time and optional evidence URI. Keep identifiers and evidence
references free of secrets, signed links and personal data.

### Revisions and retries

Use one record per subject. To revise, supply a new operation reference,
`type: "records.revise"`, a fresh revision ID and the same prior revision ID
in both `previousRevisionId` and `expectedHeads[subject]`. The entire batch
commits together. Only a successful write reserves its reference in the
ledger. Reuse the same reference and request for retries. The digest covers
actor ID and JCS request with missing evidence normalized to null. Record
order matters.
Changed requests, duplicate revisions and stale heads return `conflict`, with
one exception: limits and the validation budget are checked first, so a request
over a limit returns `invalid` (`limit-exceeded`) even when its head is also
stale. Fix the request size or limit first; refresh the head on `conflict`.

### Status limits

Neither `pending` nor `timeout` is durable. Each operations service tracks
in-flight requests in memory. An identical retry on that instance returns
`pending`. Another instance, or a fresh one after restart, can return
`unknown` from `status(ref)` while the write is still in flight. This means
only that the instance sees neither local work nor a stored receipt.

A `timeout` (default 30 seconds, also returned on abort) ends the caller's
wait. The write can still commit. Check `status(ref)` and retry with the
same reference and request.

`partial` signals missing or inconsistent stored effects and warrants investigation.
Status and replay read the operation's records and events to verify the receipt
and recompute the request digest. Their cost scales with the original batch.
`invalid`, `denied`, `unavailable` and `failed` distinguish input, permission,
storage availability and execution errors. Inspect `error.code` on a
non-successful write. Snapshot reads and `status(ref)` can reject with a
`PersistenceError` (for example `unavailable` when the database connection is
lost); `status` has no `unavailable` lookup value, so catch and retry it.

## Durable store

Replace the memory store with `await openPostgresStore({ client, ownsClient: true })`.
Supply a `SqlClient` whose transaction callback uses one connection and rolls
back on throw. `createPgSqlClient(connectionString)` is that client on
node-postgres; `TESSERA_PG_URL=<url> npm run test:postgres` runs the store's
suite against a real server. The offline tests use vendored PGlite, PostgreSQL compiled
to WebAssembly. See `test/support/persistence/pglite.mjs` for the wrapper.
Use a directory for persistence, close before reopening it and share one
client for overlapping operations. The default `ownsClient: false` leaves
client shutdown to the host.

`createPgSqlClient(connectionString, options)` bounds every connection in time:

- `leaseTimeoutMs` (default 60000): longest a transaction may hold its
  connection, lock waits included. On expiry the socket is destroyed, no COMMIT
  is sent afterwards and the transaction is `unavailable`. A write whose COMMIT
  was already sent is read back by the operations service.
- `idleInTransactionTimeoutMs` (default 30000): sent to the server as
  `idle_in_transaction_session_timeout`. If the client's network goes silent
  while a transaction is open, the server ends that session and releases the
  writer lock, so other writers continue. A value in the connection string wins.
- `connectionTimeoutMs` (default 30000): longest wait to connect or to obtain a
  connection from a full pool.

Keep `idleInTransactionTimeoutMs` below `leaseTimeoutMs`, and both above the
longest validation of one write. Each `query` call must hold one SQL statement;
a multi-statement string returns no rows.

Remaining limits. A COMMIT sent just before the network went silent may still
have committed: the result is then read back from the ledger, or reported as
`unavailable` with an unknown outcome; retry with the same reference. The
server-side bound applies while the session waits for the client. A statement
the server is still running is bounded by `statement_timeout` and `lock_timeout`,
which this client does not set. `npm run test:postgres` covers silent drops with
a TCP relay that stops forwarding both ways without closing either socket.

Opening applies ordered migrations under a transaction advisory lock, recording
each version, name and SQL digest in the same transaction. Use `migrate: false`
to require an up-to-date database. Writers acquire the exclusive lock on
`tessera_lock` before reading under read committed isolation. Readers use one
read-only repeatable read snapshot per callback. Keep callbacks free of
external effects because serialization failures and deadlocks may retry
(default three retries). History pages use an exclusive sequence cursor.

## Backup and restore

Issue a separate grant with `recordTypes: "*"`, no subject restriction and
the required `archive.export` or `archive.import` action. A restore grant
allows restoring all recorded identities and history. Only accept archives
from trusted sources. SHA-256 detects changes relative to the manifest and
does not authenticate its origin.

1. Create a service with `createArchiveService({ store, authorizer, limits })`.
   Call `await service.exportArchive(actor, grant)` and check for `succeeded`.
2. Call `await writeArchiveDir(emptyDirectory, result.archive)`. The default
   files are `manifest.json`, `revisions.jsonl`, `operations.jsonl` and
   `events.jsonl`. Preserve the exact UTF-8 bytes, including final newlines.
3. Without a database, use `const archive = await readArchiveDir(directory)`
   and `readArchive(archive, limits)` to verify and inspect the contents.
4. On an empty destination call `await service.importArchive(actor, grant, archive)`.
   Check the returned status. Import verifies the archive and restores all rows
   in one transaction without adding events. A nonempty store returns a conflict.

Use compatible [limits](limits.md) for writes, export and restore. Check raw
input with `checkJsonText` before parsing. A write validates each record, then the
record set together with the stored records it references (see
[validated writes](limits.md#validated-writes)). Use `checkValidationRecords`
before invoking Job 2's record-set validator yourself. Archives are materialized in memory, so bound
total backup size at the host before loading files.
