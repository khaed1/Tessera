# Inspecting a package with Tessera

Use intake to record what a scanner observed. **Never infer safety, admission,
custody or archive class from a receipt.** Even a rejected package can have a
successful write. Intake stores records, not weights. It never imports Python
modules, unpickles objects, instantiates tensors or extracts members to disk.

## Run a complete example

On the assembled checkout use Node 24.21.0 and npm 11.19.0 on Linux. Run
`npm run install:offline` and `npm run build`. Save this block as
`example.mjs` beside `dist/` and run `node example.mjs`. It creates a private
directory with one protocol-0 GLOBAL reference. A controlled clock makes the
due boundary reproducible. In production omit the clock override, keep the
host clock trusted and use a persistent store across restarts.

```js
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAuthorizer, createMemoryStore } from "./dist/persistence/index.js";
import {
  createIntakeService, DEFAULT_INTAKE_LIMITS, intakePolicyDigest
} from "./dist/intake/index.js";

const actor = { id: "operator" };
const run = { id: "scan", actorId: actor.id, recordTypes: "*", actions: ["intake.run"] };
const publish = { id: "publish", actorId: actor.id, recordTypes: "*", actions: ["intake.release"] };
const authorizer = createAuthorizer([run, publish]);
const store = createMemoryStore();
const scannerVersion = "example-1";
const limits = { ...DEFAULT_INTAKE_LIMITS, maxConcurrency: 2 };
let now = "2028-01-01T00:00:00.000Z";
const api = createIntakeService({
  store, authorizer, owner: "worker-1", scannerVersion, limits, clock: () => now
});
const path = await mkdtemp(join(await realpath("."), "package-"));
try {
  await writeFile(join(path, "sample.pkl"), "cmath\nsqrt\n.");
  const embargo = { sealId: "batch-1", releaseAt: "2028-01-02T00:00:00.000Z" };
  const descriptor = { operationRef: "scan-1", path, embargo };
  const request = { ...descriptor, kind: "directory" };
  const status = () => api.status(actor, run, {
    ...descriptor, scannerVersion, policyDigest: intakePolicyDigest(limits)
  });
  const pending = api.start(actor, run, request);
  const snapshot = await status();
  if (snapshot.status === "active") console.table(snapshot.files);
  let result = await pending;
  if (result.status === "running-failed" && result.code === "cancelled") {
    // The same retry works on a replacement worker sharing durable state.
    result = await api.start(actor, run, {
      ...request, reuse: { absolutePath: path, path: "sample.pkl" }
    });
  }
  assert.equal(result.status, "succeeded");
  assert.equal(result.profile, "process");
  assert.equal((await status()).status, "settled");
  const replay = await api.start(actor, run, request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, result.receipt);

  const due = { operationRef: "publish-1" };
  assert.equal((await api.release(actor, publish, due)).status, "nothing-due");
  now = embargo.releaseAt;
  const released = await api.release(actor, publish, due);
  assert.equal(released.status, "succeeded");
  assert.equal((await api.release(actor, publish, due)).replayed, true);
} finally {
  await store.close();
  await rm(path, { recursive: true, force: true });
}
```

### Running and recovering work

- Register each grant explicitly. Pass the original object to the authorizer's
  service on each call. A copy, an expired grant or a records grant alone
  cannot authorize intake. Protect these host capabilities and constrain input
  selection in the host. A run grant does not itself restrict filesystem paths.
- Use an absolute canonical path. For a tar.gz use `kind: "file"` and
  `encoding: "compressed"`. Encoding is a planning hint, defaulting to
  `"stored"`. Optional `totalBytes` is a bigint. Include it in status too.
  Omit embargo for ordinary public Findings. Use unique owner tokens per
  worker and change scannerVersion whenever inspection semantics change.
- Keep the start promise. Sample status while it runs. Before claim or on a
  descriptor mismatch expect `unknown`. An unsettled claim gives `active`
  with path, state, bytesDone, bytesTotal and at per file, even after an
  interruption. Settlement gives `settled` and settledAt. A competing start
  can return `active` with expiresAt. Leases last 60 s and renew every 20 s.
  A takeover fences stale writers. Use `await api.cancel(request.operationRef,
  actor, run)` on the same instance for local cancellation.
- A committed reference replays the verified receipt without reading input,
  even if bytes changed. Use a fresh reference to measure again. Identity
  binds action, actor and capability IDs, path, scanner version, policy digest,
  totalBytes and embargo (including sealId). Changing the request under a
  used reference can return `conflict`. Kind, encoding and reuse are outside
  the digest. Handle denied, conflict and failure results before using receipts.
- For an interrupted claim retry after relinquishment or expiry. The optional
  single reuse hint names the package root or archive itself and one relative
  member. The child still inspects the full package. Only matching request,
  member, fresh SHA-256, size, scanner version, policy and canonical observations
  permit reuse. Look for `reused` on fresh success. Checkpoints above 65536
  canonical bytes are skipped. The deprecated hashFile hook is ignored.

## Sizing an inspection

Supply a complete `limits` object at construction. Spread the defaults,
including any nested budget you edit. Invalid types or ranges fail before
launch. Counts and numeric settings are positive safe integers unless noted.
S means 9007199254740991. Byte settings marked bigint take JavaScript bigint
values. KiB, MiB, GiB and TiB are powers of 1024. The table uses decimal
integers so operators can compare settings directly.

| Setting | Default | Policy ceiling | Unit | Boundary and reason |
| --- | ---: | ---: | --- | --- |
| maxFileBytes | 1099511627776 | 17592186044416 | bytes bigint | One 1 TiB shard fits |
| maxPackageBytes | 4398046511104 | 17592186044416 | bytes bigint | Four such shards fit, must cover maxFileBytes |
| maxEntries | 10000 | 10000 | entries | Includes directories to bound traversal and progress rows |
| smallFileBytes | 4096 | 17592186044416 | bytes bigint | At or below one typical page counts as small |
| maxSmallFiles | 5000 | 10000 | files | Limits per-open overhead, zero forbids even empty files |
| maxMetadataBytes | 67108864 | 17592186044416 | bytes bigint | Bounds aggregate names and archive bookkeeping |
| maxParsedHeaderBytes | 67108864 | 17592186044416 | bytes bigint | Allows large tensor indexes while bounding parsing |
| maxPickleScanBytes | 268435456 | 17592186044416 | bytes bigint | Limits opcode work independently of hashing |
| maxCompressionRatio | 100 | S | expanded/input | Stops disproportionate inflation per stream |
| maxNestingDepth | 16 | S | segments | Includes filename, limits deep walks |
| maxPathBytes | 4096 | 4096 | UTF-8 bytes | Fits private progress keys before and after NFC |
| maxReadChunkBytes | 1048576 | 16777216 | bytes | Amortizes reads while bounding buffers |
| maxConcurrency | 4 | 16 | children | Bounds simultaneous inspectors in one parent |

Equality passes each upper-bound check. One extra byte, entry or segment
fails that check. Declared and observed totals are checked separately.
Inflation must stay within compressed bytes consumed times the ratio, even
during streaming. Zero compressed bytes allow no output. Independent checks
can still reject the input. Projection re-validates paths against the same
depth and path-length limits the inspection ran under. Reader windows may be smaller
than the chunk setting. A positive safe integer service option `workLimit`
defaults to 10000000 validation work units for canonical record processing.
It is separate from the inspection policy.

### Launch and progress budgets

Each row specifies `min(maxMs, baseMs + ceil(B / bytesPerMs))`. The divisor
is a positive bigint up to 16 TiB. Base and maximum are positive numbers
(integers, base no greater than maximum). Timer settings validate through
2147483647 ms and heap settings through S. Process caps apply independently.

| Budget | baseMs | bytesPerMs | maxMs | Process ceiling | Output unit and rationale |
| --- | ---: | ---: | ---: | ---: | --- |
| time | 300000 | 50000 | 129600000 | 129600000 | ms, five minutes startup plus 50 MB/s end to end under 36 hours |
| inactivity | 60000 | 67108864 | 900000 | 3600000 | ms, one minute stall allowance plus 1 ms per 64 MiB proven |
| heap | 268435456 | 256 | 2147483648 | 4294967296 | bytes, 256 MiB baseline plus one byte per 256 input bytes until 2 GiB |

For launch, B is the package cap if unknown, otherwise the smaller of the
cap and the planned total (multiply by the ratio for compressed input).
A file grant supplies at least the actual archive size before expansion.
The wall allowance grows if proven bytes exceed the plan. Inactivity starts
at zero proven bytes and tracks actual progress. Heap stays fixed at launch.
The process requires at least 64 MiB heap allowance (a smaller `heap.maxMs`
is refused when the service is created), rounds down to MiB and
reserves 24 MiB for young generation. V8 heap limits exclude native buffers
and other RSS. Size host capacity for concurrent children and the parent.

| B in bytes | Wall ms | Inactivity ms | Heap before cap in bytes | Heap bytes |
| ---: | ---: | ---: | ---: | ---: |
| 1099511627776 | 22290233 | 76384 | 4563402752 | 2147483648 |
| 4398046511104 | 88260931 | 125536 | 17448304640 | 2147483648 |

At 1 TiB the wall increment is ceil(1099511627776 / 50000) = 21990233 ms.
At 4 TiB it is 87960931 ms. Adding startup gives about 6.19 and 24.52
hours. The inactivity increments are 16384 and 65536 ms. Both heap sums
exceed the default ceiling. These are policy calculations at specified B,
not measured throughput or a promise that slower media will finish.

## What gets inspected

The root must be a directory or a recognized archive. Put standalone
weights inside a directory. Detection probes bytes. No external unpacker
or full package copy is needed. Each completed member gets an incremental
Job 1 SHA-256 over uncompressed bytes, including payload beyond scan limits.

- Directory traversal rejects symlinks, multiply linked files and special
  nodes. Names must be valid UTF-8. Both slash styles separate components.
  Absolute, drive, dot, parent and empty segments, NFC collisions and
  file/directory prefix clashes fail. Keep the tree stable throughout.
- Legacy and ustar regular files and directories are supported, including
  gzip-wrapped tar with bounded probing and per-member integrity checks.
  Local PAX supports path and size within 64 KiB. Global or stacked PAX,
  GNU long names, sparse extensions, links and devices are rejected.
  Plain gzip of a model is outside this interface.
- ZIP supports stored and deflated entries and checked ZIP64 structures.
  Encryption, multi-disk layouts, unsupported flags or methods, contradictory
  local and central records and bad checksums fail.
- Classification uses names and up to 16 prefix bytes. Recognized nested
  containers generally fail. ZIP-based .pt, .pth, .ckpt and .bin members
  are hashed with an incomplete Finding for unscanned internal content.
  This is the default `torch.save` format, so most current PyTorch files
  are only partly inspected: the pickle inside them is not scanned. Such a
  package can still be `accepted-for-review`; that disposition is not a
  safety pass, and admission must treat incomplete coverage explicitly.
  Opaque members can be hashed without a format scan. Disguised formats
  may evade detection.

### Scanner boundaries

**Safetensors** uses a little-endian 64-bit JSON byte length checked against
member size, policy and a fixed 64 MiB ceiling. Structural checks include
dtype, shape and byte ranges. Limits include 64 KiB strings, 4194304 decoded
units, 10000 properties, rank 32 and 262144 dimensions.

**GGUF** accepts little-endian v2 and v3. It charges counted fields and
declared lengths incrementally because there is no single header-length
field. It checks known ggml layouts, offsets and alignment. Limits include
4096-byte names, 100000 metadata and 100000 tensor entries, 1000000 array
values, rank four and alignment up to 1 MiB. Unsupported layouts and
malformed headers can reject the package. Neither reader validates numerical
weights.

**Pickle** uses opcode analysis through protocol 5. Protocols 0 and 1 rely on
extensions such as .pkl and .pickle. A PROTO prefix can identify 2–5 under
other names. GLOBAL and resolvable STACK_GLOBAL references become Findings.
Dynamic behavior, unknown instructions, truncation or exhaustion can leave
coverage incomplete. Fixed bounds include 1000000 opcodes, 4000000 work
units, 65536 lines and frames each, 4096 bytes per line, 1024 bytes of
symbolic text, 256 MiB per frame or operand, 4096 stack and memo entries
each and 128 Findings within 32 KiB. Absence of reported imports proves
nothing about behavior.

## Records, overflow and private state

The memory store lasts for its instance. For durable operation use Job 3
`openPostgresStore` from the persistence entry with the application's
configured client and migrations. Keep the database and backups private.
Inspection occurs outside write transactions. Fenced publication commits
the scanner source, `intake-observed` manifest, pinned Job 2 disposition,
Findings or private seals, receipt and settlement together. Components
carry a path description, SHA-256 fingerprint and decimal byteLength
relationship. The disposition records process profile, scanner version and
policy digest. A completed nonempty inspection can be `accepted-for-review`
even with incomplete coverage. Empty completion yields `needs-information`.
Inspection rejection yields `rejected-at-intake` with partial coverage.
A runner or transaction failure can leave no disposition. Check the result
before interpreting any records.

Scanner output has separate defaults of 160 Findings per file, 64 characters
for kind and 8192 for detail, 48 KiB per file event and 64 MiB retained.
Progress intervals are 64 MiB and 250 ms with session writes throttled
at 1000 ms and a 4000000-event limit. The wire caps frames at 1 MiB.
Output bounds may reduce coverage or stop inspection.

Job 3 allows 256 records per operation, 256 KiB per record including the
entire manifest, 1 MiB per request and depth 64. Projection charges sealed
Findings too. Even well below 10000 entries these limits can overflow.
**Each file takes about 400 bytes of the single manifest record**, so a
package of about 630 files with ordinary names (for example
`model-00001-of-00163.safetensors` or `data/train/part-000001.parquet`)
already fills it; longer paths lower that number. This is found only when
the whole package has been inspected, not early. Many sharded models fit;
many datasets do not.
Projection then tries a compact rejection with an empty partial manifest
and a Finding explaining omitted observations. No oversized record is
silently split. Validation or write failure can still prevent publication.

An embargo seals Findings in private state, **leaving manifest paths,
sizes and hashes public**. Avoid secrets in filenames. There is no public
queue reader. Discovery, inspect, exports and archives exclude unreleased
payloads, so restoring a public archive cannot restore pending releases.
The host must call release with a separate grant. Each fresh successful
operation consumes one oldest due Finding when trusted time is at or after
releaseAt. The normal public history records the original seal instant in
`urn:tessera:intake-sealed-at:` evidence. Repeat with fresh references until
`nothing-due`. That empty result leaves the reference available. A committed
release replays without consuming another item. Database administrators
remain trusted. Separation provides no encryption guarantee.

## Process boundary and residual races

The default isolation runner starts a fresh Node child per inspection.
Keep the runner override for tests only. Windows and Node below 24 are
refused. The parent checks path metadata and pins device and inode.
Use a dedicated narrow input directory. Root, top-level directories,
overbroad grants containing protected runtime locations and ambiguous
permission patterns are refused.

The child receives fixed compiled modules, validated input descriptors and
limits over pipes. It inherits no application environment or credentials.
Node runs with `--permission`, input-only `--allow-fs-read`, disabled addons
and string code generation, without write, worker or subprocess grants.
Node 24 permissions alone do not restrict sockets. The bootstrap restricts
builtins and removes network clients and internal bindings. This depends on
trusted scanner and runtime code. It offers no OS-level containment against
native compromise. Cancellation, deadlines and protocol failure trigger
cleanup. Exit grace is 5 s and reap grace 10 s. A slot stays occupied until
exit is observed.

Readers check path components, opened descriptors and snapshots including
device, inode, size, mode, link count, mtime and ctime, and revisit directory
entries. After the walk every directory is listed again and must hold exactly
the raw name bytes it was enumerated with, so an addition, removal or rename
is caught even within one timestamp tick. Detected mutation fails intake.
The re-listing is not an atomic snapshot: a directory can still change after
its own re-list while later ones are re-listed, or after intake ends. An
atomic tree needs staging or a filesystem snapshot, which this runner does
not take. Separate checks cannot create an
atomic snapshot or exclude every transient rename, mount swap or change
after the last check. Use immutable, access-controlled input and trusted
ancestors. The binding guarantee is the manifest itself: it pins the SHA-256
of every byte inspected. Later stages must consume only files listed in the
manifest and verify each file's SHA-256 before use. No later stage exists in
this release; that rule is a requirement on them. No new dependency is required. Node filesystem, process and zlib
primitives handle streaming and isolation, with existing hashing, canonical
validation and persistence code retaining the offline lock set.
