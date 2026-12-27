import { PersistenceError, type CanonicalRecord, type StoredRevision, type StoreReader } from "./contracts.js";
import { canonicalDigest } from "./jcs.js";

type Disposition = Extract<CanonicalRecord, { recordType: "intake-disposition"; schemaVersion: "2" }>;

export function verifyParts(record: Disposition, parts: readonly (StoredRevision | null | undefined)[]) {
  const subjects = new Set<string>();
  const hashes: string[] = [];
  let ordinal = 0;
  const first = parts[0]?.record;
  if (first?.recordType !== "package-manifest" || !record.partRevisionIds || parts.length < 2 || parts.length !== record.partRevisionIds.length ||
      record.partRevisionIds[0] !== record.manifest.manifestRevisionId) {
    throw new PersistenceError("incomplete", "Invalid manifest pins");
  }
  for (const [i, row] of parts.entries()) {
    const part = row?.record;
    if (!row || part?.recordType !== "package-manifest" || part.basis !== "intake-observed" ||
        row.revisionId !== record.partRevisionIds[i] || part.revisionId !== row.revisionId ||
        part.sourceId !== first.sourceId || row.subjectId !== part.manifestId || subjects.has(part.manifestId) ||
        (!i && part.manifestId !== record.manifest.manifestId) ||
        !part.components.length || part.components.some(c => c.entryKey !== `file-${++ordinal}`) ||
        canonicalDigest(part) !== row.sha256) {
      throw new PersistenceError("incomplete", "Missing or invalid manifest part");
    }
    subjects.add(part.manifestId);
    hashes.push(row.sha256);
  }
  if (canonicalDigest(hashes) !== record.partsDigest) throw new PersistenceError("incomplete", "Manifest digest mismatch");
}

export async function readParts(reader: StoreReader, disposition: Disposition): Promise<StoredRevision[]> {
  const parts: StoredRevision[] = [];
  for (const id of disposition.partRevisionIds ?? []) {
    const row = await reader.revision(id);
    if (!row) throw new PersistenceError("incomplete", "Missing manifest part");
    parts.push(row);
  }
  verifyParts(disposition, parts);
  return parts;
}

// The final operation digest authenticates this evidence reference. Earlier
// creates are contiguous in a serialized transaction, including across replay.
const BATCH_PREFIX = "urn:tessera:intake-batches:";
export function batchEvidence(digests: readonly string[]): string {
  return BATCH_PREFIX + digests.length + ":" + canonicalDigest(digests);
}

export function batchCount(evidence: string | null, sequence: number): number {
  if (!evidence?.startsWith(BATCH_PREFIX)) return 0;
  const count = Number(evidence.slice(BATCH_PREFIX.length).split(":")[0]);
  if (!Number.isSafeInteger(count) || count < 1 || count >= sequence) {
    throw new PersistenceError("incomplete", "Invalid intake batch count");
  }
  return count;
}
