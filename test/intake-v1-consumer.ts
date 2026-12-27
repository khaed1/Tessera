import {
  INTAKE_RECORD_SCHEMA_VERSION, parseIntakeDispositionRecord, parseVersionedIntakeDispositionRecord,
} from "../dist/contracts/canonical/index.js";

export function v1(data: unknown): typeof INTAKE_RECORD_SCHEMA_VERSION {
  return parseIntakeDispositionRecord(data).schemaVersion;
}

export function versioned(data: unknown): string {
  const parsed = parseVersionedIntakeDispositionRecord(data);
  return parsed.schemaVersion === "2" ? parsed.partsDigest + parsed.partRevisionIds.join(",") : parsed.manifest.manifestId;
}
