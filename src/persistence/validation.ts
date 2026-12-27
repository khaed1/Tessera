import {
  validateCanonicalRecord, validateRecordSet, type LineageEndpoint,
} from "../contracts/canonical/index.js";
import {
  PersistenceError, SUBJECT_FIELDS, subjectIdOf,
  type CanonicalRecord, type RevisionId, type StoreReader,
} from "./contracts.js";
import { checkRecordSize, checkValidationRecords, type PersistenceLimits } from "./limits.js";

// Job 2 schemas are closed. Only these fields link records. In particular,
// evidence URNs, acquisition keys, entry keys and free text are external.
// So are findingId, intakeId and a Finding's scope recordId: an intake record
// is expanded only through its manifest pin and its assessor source, and a
// Finding's links to other findings are never looked up in any store.
const subjects = new Set([
  "sourceId", "originSourceId", "assertedBy", "verifiedBy", "modelId", "modelVersionId",
  "artifactId", "artifactIds", "manifestId", "occurrenceId",
]);
const pins = new Set([
  "partRevisionIds", "previousRevisionId", "manifestRevisionId", "artifactRevisionId", "occurrenceRevisionId",
  "targetRevisionId", "replacementRevisionId", "evidenceRevisionIds",
]);

function* references(record: CanonicalRecord) {
  function* visit(field: string, value: unknown): Generator<{ id: string; pin: boolean }> {
    if (Array.isArray(value)) {
      for (const item of value) yield* visit(field, item);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) yield* visit(key, child);
    } else if (typeof value === "string") {
      if (field === "modelId" && value === "unresolved") return;
      if (subjects.has(field) || pins.has(field)) yield { id: value, pin: pins.has(field) };
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== SUBJECT_FIELDS[record.recordType]) yield* visit(key, value);
  }
}

function endpointKey(source: string, end: LineageEndpoint): string {
  return source + "/" + (end.kind === "model" ? end.modelId : end.modelVersionId);
}

// Lineage edges live on assertions, not on their endpoint records. The port
// has no reverse index. Scan once in bounded pages, retaining only IDs for
// current claims in affected scopes. Every collected assertion already comes
// with its effective head, so the scan leaves all its revisions out.
async function lineageIndex(reader: StoreReader, collected: readonly CanonicalRecord[], superseded: ReadonlySet<string>,
  spend: (steps: number) => void): Promise<Map<string, RevisionId[]>> {
  const index = new Map<string, RevisionId[]>();
  const scopes = new Set<string>();
  const known = new Set<string>();
  for (const record of collected) {
    if (record.recordType !== "lineage-assertion") continue;
    known.add(record.lineageAssertionId);
    if (record.status !== "disputed" && !superseded.has(record.revisionId)) scopes.add(record.sourceId + "/" + record.child.kind);
  }
  if (!scopes.size) return index;
  const { revisions } = await reader.counts();
  spend(revisions);
  for (let after = 0; after < revisions;) {
    const page = await reader.listRevisions(after, Math.min(64, revisions - after));
    if (!page.length) throw new PersistenceError("integrity", "Missing revision page");
    after += page.length;
    const candidates = page.filter(({ record: r }) => r.recordType === "lineage-assertion"
      && !known.has(r.lineageAssertionId) && r.status !== "disputed" && scopes.has(r.sourceId + "/" + r.child.kind));
    if (!candidates.length) continue;
    const heads = await reader.heads(candidates.map(row => row.subjectId));
    for (const { record, subjectId, revisionId } of candidates) {
      if (record.recordType !== "lineage-assertion" || heads.get(subjectId)?.revisionId !== revisionId) continue;
      const key = endpointKey(record.sourceId, record.child);
      const outgoing = index.get(key) ?? [];
      outgoing.push(revisionId);
      index.set(key, outgoing);
    }
  }
  return index;
}

export async function validateWriteSet(reader: StoreReader, proposed: readonly CanonicalRecord[],
  limits: PersistenceLimits, workLimit: number): Promise<void> {
  checkValidationRecords(proposed, limits);
  let remaining = workLimit;
  // Charge each expansion, reference (even a repeated one) and scanned row.
  // Job 2 requires a positive remaining allowance to start validation.
  function spend(steps: number) {
    remaining -= steps;
    if (remaining < 1) throw new PersistenceError("limit-exceeded", "Validation work limit exhausted",
      { limit: "workLimit", max: workLimit, actual: workLimit + 1 });
  }

  // Keep the original records and edges intact for Job 2. Only deduplicate
  // lookups, separately for exact revisions and current subject heads.
  const records = [...proposed];
  const revisions = new Set(records.map(r => r.revisionId));
  const resolved = new Set(records.map(subjectIdOf));
  // Both caches remember attempts. Charge only a new row or a final miss.
  let count = records.length;
  function charge() {
    count++;
    if (count > limits.maxValidationRecords) {
      throw new PersistenceError("limit-exceeded", "Too many validation records",
        { limit: "maxValidationRecords", max: limits.maxValidationRecords, actual: count });
    }
  }
  spend(records.length);
  async function include(id: RevisionId, exactPin = false): Promise<void> {
    if (revisions.has(id)) return;
    spend(1);
    revisions.add(id);
    const row = await reader.revision(id);
    if (!row) {
      // A missing pin can still name an opaque artifact subject. Include it
      // so Job 2 can distinguish wrong-kind from dangling-reference.
      if (!exactPin) {
        charge(); // Subject lookup already missed.
      } else if (!resolved.has(id)) {
        resolved.add(id);
        const head = await reader.head(id);
        if (head) await include(head.revisionId);
        else charge();
      }
      return;
    }
    charge();
    checkRecordSize(row.record, limits);
    if (!validateCanonicalRecord(row.record).valid) {
      throw new PersistenceError("invalid-record", "Invalid referenced record");
    }
    records.push(row.record);
    // No record refers to a lineage assertion by subject. Job 2 would take a
    // pinned old claim for a current one unless its head is present too. The
    // head's predecessor pins then supply the revisions between them.
    if (row.record.recordType === "lineage-assertion" && !resolved.has(row.subjectId)) {
      resolved.add(row.subjectId);
      if (exactPin) {
        spend(1);
        const head = await reader.head(row.subjectId);
        if (head) await include(head.revisionId);
      }
    }
  }

  // An opaque artifact ID can collide with a revision in either direction.
  const collisions = await reader.heads(proposed.map(r => r.revisionId));
  for (const head of collisions.values()) await include(head.revisionId);
  const artifacts = proposed.flatMap(r => r.recordType === "artifact" && r.artifactId.startsWith("urn:tessera:revision:")
    ? [r.artifactId as RevisionId] : []);
  if (artifacts.length) {
    for (const id of await reader.existingRevisions(artifacts)) await include(id);
  }

  let next = 0;
  async function resolveReferences(): Promise<void> {
    for (; next < records.length; next++) {
      for (const { id, pin } of references(records[next])) {
        spend(1);
        if (pin) {
          await include(id as RevisionId, true);
        } else if (!resolved.has(id)) {
          resolved.add(id);
          const head = await reader.head(id);
          if (head) await include(head.revisionId);
          else if (id.startsWith("urn:tessera:revision:")) await include(id as RevisionId);
          else charge();
        }
      }
    }
  }

  // Pins can reach stored lineage, so resolve them before choosing the scopes
  // to scan. Expansion stays in those scopes and adds only current heads. Their
  // own references lead to endpoints, sources and predecessors, never to
  // another current claim. Deleting an index bucket only avoids repeated
  // expansion: Job 2 still sees every parent edge, including a closing one.
  await resolveReferences();
  const superseded = new Set(records.flatMap(r => r.recordType === "lineage-assertion" && r.previousRevisionId
    ? [r.previousRevisionId] : []));
  const lineage = await lineageIndex(reader, records, superseded, spend);
  for (const record of records) {
    if (!lineage.size) break;
    if (record.recordType !== "lineage-assertion" || record.status === "disputed"
      || superseded.has(record.revisionId)) continue;
    for (const parent of record.parents) {
      const key = endpointKey(record.sourceId, parent);
      const outgoing = lineage.get(key);
      if (!outgoing) continue;
      lineage.delete(key);
      for (const id of outgoing) {
        spend(1);
        await include(id);
      }
    }
  }
  await resolveReferences();

  checkValidationRecords(records, limits);
  const result = validateRecordSet(records, { workLimit: remaining });
  if (!result.valid) {
    throw new PersistenceError("invalid-record", "Invalid record set", {
      issues: result.errors.map(({ path, keyword }) => ({ path, keyword })),
    });
  }
}
