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
| maxEntries | 10000 | 100000 | entries | Counts directories too, bounding traversal and allowing one progress row and one checkpoint per file |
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

The default policy has room to report 10000 measurements even with
4096-byte paths. Before increasing multiple limits together, check
[the reporting budget](#when-a-refusal-happens).

Equality passes each upper-bound check. One extra byte, entry or segment
fails that check. Declared and observed totals are checked separately.
Inflation must stay within compressed bytes consumed times the ratio, even
during streaming. Zero compressed bytes allow no output. Independent checks
can still reject the input. Projection re-validates paths against the same
depth and path-length limits the inspection ran under. Reader windows may be smaller
than the chunk setting. A positive safe integer service option `workLimit`
defaults to 10000000 validation work units for canonical record processing.
Before starting a new inspection the service reserves
`N + 3 * min(N, 3800) + 4 * 256 + 8` units for N = maxEntries. This covers
component references, pages, one batch of Findings and fixed validation
work. A smaller allowance gives `limit-exceeded` with
`intake/validation-budget` before launch. The reserve is conservative
even for a small input. Existing settlements can still replay.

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
  containers generally fail. Opaque files may receive only a hash.

**PyTorch ZIP checkpoints.** Put a ZIP-based `.pt`, `.pth`, `.ckpt` or
`.bin` in a directory input so the reader can seek within it. The extension
and ZIP signature select this scan. The manifest lists the outer file once
with its full hash. Look for Findings against that file. For example, the
JSON detail of an import Finding has a `member` such as `net/data.pkl`
and a `detail` describing the observation.

The ZIP reader applies entry count, path, depth, metadata, small-file,
size and compression ratio limits inside the checkpoint. It drains stored
and deflated members, including tensor data, to check lengths and CRCs.
A pickle extension or any first byte in the scanner's opcode table selects
the opcode scanner. This includes headerless protocols 0 and 1 even when
the member has no extension. Non-pickle data with a matching first byte
can consume scan budget and cause an incomplete result.
It never unpickles. All pickles in one checkpoint share maxPickleScanBytes
(default 256 MiB), so splitting a pickle across members cannot multiply
the scan allowance.

Complete coverage requires at least one pickle scanned and every detected
pickle scanned completely. A skipped or truncated scan, lost observations,
a deeper archive or a ZIP error such as traversal, duplicate names, a
bomb or truncation leaves coverage incomplete. Check for
`nested-container-unscanned` and scanner summaries. A ZIP error can stop
the walk before a member name is available. Cancellation and changes to
the input can interrupt the inspection itself.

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

**Pickle** uses opcode analysis through protocol 5. Outside checkpoints, protocols 0 and 1 rely on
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
for kind and 8192 for detail, 48 KiB per file event and 512 MiB retained.
Progress intervals are 64 MiB and 250 ms with session writes throttled
at 1000 ms and a 4000000-event limit. The wire caps frames at 1 MiB.
Output bounds may reduce coverage or stop inspection.

### Reading a complete manifest

A single manifest still uses a version 1 disposition. Follow its
`manifest` ID and revision. Existing version 1 records remain valid.
For multiple parts only the intake disposition changes to schema version
2. Each part is a separate version 1 `package-manifest` with basis
`intake-observed`. The source and Findings also stay at version 1.

The original `parseIntakeDispositionRecord` and its validator remain v1
only. Use `parseVersionedIntakeDispositionRecord` or
`validateVersionedIntakeDispositionRecord` for both versions. Narrow
on schemaVersion before using the required v2 pins and digest.

Start with the disposition. Discovery supplies `manifestParts` on version
2 results. To check a listing independently against a trusted disposition:

1. Fetch exactly the revisions in `partRevisionIds` in array order.
   The first must match both IDs in `manifest`. Ignore newer heads.
2. Check each revision and subject against its record. Require distinct
   manifest IDs, one common source, the observed basis and nonempty parts.
   Concatenate components in order and check uninterrupted entry keys
   from `file-1` across every boundary.
3. Compute the SHA-256 hex digest of each JCS canonical part record and
   compare it with the stored revision hash. Canonicalize the **ordered JSON
   array of those hex strings**, hash it the same way and compare with
   `partsDigest`. Treat any missing part or mismatch as `incomplete`.

Use `inspect` to verify the operation and its part operations. Export,
archive and restore preserve the parts and their pins. Keep the whole set
when moving a result.

A small v1 result fits one create. A split publication writes the source
with the first part, then one operation per
remaining part, then Findings and the disposition last. All operations
share one fenced transaction. A failed part or final write rolls back the
prefix. Parts alone never establish an intake result. Retry the same
request with the same operationRef. After a lost commit reply the service
can recover the settled receipt without rehashing. Reusing the reference
with a different request gives a conflict.

### How many files fit

Parts fill by canonical bytes, keeping each file on one part. Job 3 still
allows 256 KiB per record, 1 MiB per request, depth 64 and 256 records per
operation. A version 2 disposition pins 2 to 3800 parts. The ceiling keeps
the pins within one disposition and reserves space for the source,
disposition and Findings in the 4096-record validation set.

For example, 10000 opaque files of 4097 bytes each avoid the default
small-file threshold and can span many parts. For 10000 empty files,
raise maxSmallFiles to 10000 as well. The 100000-entry ceiling matches
the separate per-claim limits of 100000 progress rows and 100000
checkpoints. Directories consume entries too.

Public Findings can span multiple creates. Each group fits the record
count and the canonical byte budget including null heads and the actual
operation reference. Each file Finding pins the part containing its
entry, including after release from embargo. Seals stay private and are
validated individually. The last record is the disposition. For split
writes, its history evidence reference binds the count and ordered
digest of preceding Finding requests (plus the first create for split
v1). Replay and archive checks verify those operations. Read all published
Findings through discovery. The receipt covers the last operation only.

### When a refusal happens

Before launching the runner or hashing files, Tessera checks the policy
even for a small input. Calculate the following in bytes.

```text
names = min(maxEntries * maxPathBytes, maxMetadataBytes)
required = 6 * names + 512 * maxEntries
```

The factor six allows for JSON escapes and 512 bytes per entry cover
fixed measurement fields. The retained inspection output and process
result budgets are each 512 MiB (536870912 bytes), separate from the
1 MiB frame limit. Equality passes. Defaults require 250880000 bytes.
Raising only maxEntries to 100000 requires 453853184 bytes and passes.
Also raising maxMetadataBytes to 512 MiB requires 2508800000 bytes and
fails. Reduce the entry, path or metadata bound to fit.

All 10000 default file events fit at 48 KiB each. Where the configured
count times 48 KiB exceeds 512 MiB, scanner output may spend only the
surplus after reserving measurements. Unused space carries forward.
If observations are shortened or omitted the file remains incomplete.
Check scanner summaries even on an accepted result.

Look for `intake/result-too-large` (service error `limit-exceeded` with
that marker in its message). A preflight refusal produces no inspection
result. Actual Finding volume and malformed input can only be assessed
during or after inspection. An outer ZIP can exceed maxEntries in its
directory before member hashing begins. Directory and tar walks can hit
`intake/too-many-entries` after earlier files have been hashed. Check the
package Finding and partial listing on a rejected inspection.

### Embargoed Findings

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

## Design limitations

- Inspection needs random access to read a checkpoint ZIP. A checkpoint
  streamed from an enclosing tar or ZIP is hashed with incomplete coverage.
  There is no recursive archive scan inside checkpoints.
- Outside checkpoints, disguised pickles may escape detection. Opcode analysis cannot determine runtime behavior.
  `accepted-for-review` can include incomplete coverage and grants no admission.
- More manifest parts do not increase scanner, Finding, memory or time
  budgets. The reporting estimate covers measurements. It cannot guarantee
  every scanner observation will fit or a large transaction will finish.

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
