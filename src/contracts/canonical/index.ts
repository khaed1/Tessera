/** Canonical records v1. See docs/contracts/records.md. */
export {
  RECORD_SCHEMA_VERSION, RecordValidationError,
  parseArtifactRecord, parseCanonicalRecord, parseModelRecord, parseModelVersionRecord, parseSourceRecord,
  validateArtifactRecord, validateCanonicalRecord, validateModelRecord, validateModelVersionRecord, validateSourceRecord,
} from "./records.js";
export type {
  AcquisitionReference, AssertionStatus, Derivation, DerivationEdge, DisclosureClassification, Membership,
  ArtifactRecord, ArtifactRole, CanonicalRecord, ModelId, ModelRecord, ModelVersionId, ModelVersionRecord,
  RecordContractName, RecordType, RevisionId, SourceId, SourceRecord, SourceReference, SourceRelation, SourceType,
  SourceAffiliation, SourceControlEvidence, SourceEvidence, SourcePeriod,
} from "./records.js";
export { parseRecordSet, validateRecordSet } from "./record-set.js";
export type { RecordSetOptions } from "./record-set.js";
export { DEFAULT_WORK_LIMIT } from "./budget.js";
export { decodeRecordJson } from "./json.js";
export { parseVerificationResultFor, projectArtifactReference, validateVerificationResultFor } from "./integrity.js";

export { validateLineageAssertionRecord, validateReleaseAssertionRecord } from "./release-lineage.js";
export type {
  LineageAssertionId, LineageAssertionRecord, LineageEndpoint, LineageRelation, ReleaseAssertionId,
  ReleaseAssertionRecord,
  // The package records export their own TimeContext.
  TimeContext as AssertionTimeContext,
} from "./release-lineage.js";

export {
  PackageRecordValidationError, assessmentCoverageIssues,
  parseCompletenessAssessmentRecord, parsePackageManifestRecord,
  validateCompletenessAssessmentRecord, validatePackageManifestRecord,
} from "./packages.js";
export type {
  AssessmentRevisionKind, CompletenessAssessmentId, CompletenessAssessmentRecord, CompletenessAssessor,
  CompletenessEntry, CompletenessOutcome, ComponentPresence, ComponentReference, ComponentRequirement,
  DependencyState, EntryResult, EvidenceId, ManifestBasis, ManifestComponent, ManifestCoverage, ManifestId,
  ManifestRevisionKind, PackageContractName, PackageManifestRecord, PackageRecord, RevisionContext, TimeContext,
} from "./packages.js";

export { CHANGE_SCHEMA_VERSION, hasChangePointer, validateChangeRecord } from "./changes.js";
export type {
  AssertedAt, AssertedAtQualifier, ChangeAction, ChangeId, ChangeRecord, ChangeScope, Disclosure,
} from "./changes.js";

export {
  ARTIFACT_EVENTS_SCHEMA_VERSION, ArtifactEventValidationError,
  parseOccurrenceRecord, parseTransformationRecord, validateOccurrenceRecord, validateTransformationRecord,
} from "./artifact-events.js";
export type {
  ArtifactEventContractName, ArtifactId, ArtifactPin, ContextValue, EventAssertionStatus, EventAttribution,
  EventTime, ExtentState, OccurrenceId, OccurrencePin, OccurrenceRecord, TimeQualifier, TransformationEffect,
  TransformationId, TransformationInput, TransformationLineage, TransformationRecord,
} from "./artifact-events.js";

export { toIntegrityFindingResult, toPreservationIntegrityStatus, validateFinding } from "./finding.js";
export type {
  ClaimId, DisputeId, Finding, FindingAssessor, FindingHistoryLink, FindingId, FindingResult, FindingScope,
  FindingTarget, IntegrityFindingResult, IntegrityMapping, PreservationIntegrityStatus, VerificationActivityId,
} from "./finding.js";

export {
  INTAKE_MANIFEST_BASIS, INTAKE_PROFILES, INTAKE_RECORD_SCHEMA_VERSION, IntakeRecordValidationError,
  POLICY_DIGEST_PATTERN, SCANNER_VERSION_PATTERN,
  parseVersionedIntakeDispositionRecord, validateVersionedIntakeDispositionRecord,
  parseFindingRecord, parseIntakeDispositionRecord, validateFindingRecord, validateIntakeDispositionRecord,
} from "./intake.js";
export type {
  MultipartIntakeDispositionRecord, VersionedIntakeDispositionRecord,
  FindingRecord, IntakeContractName, IntakeDispositionRecord, IntakeId, IntakeManifestPin, IntakeProfile,
  IntakeRecord, IntakeStatus,
} from "./intake.js";

export { ARCHIVE_CLASSES, CUSTODY_STATES, INTAKE_DISPOSITIONS, STATUS_SCHEMA_VERSION, validateStatus } from "./status.js";
export type { ArchiveClass, CustodyState, IntakeDisposition, Status } from "./status.js";
