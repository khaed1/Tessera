# Canonical records v1

Thirteen record kinds and their relationships, for later Tessera jobs to build on.
The first four are described field by field below:

| Record | Identifies | Schema |
| --- | --- | --- |
| Model | a continuing model lineage | [model-record](../../schemas/model-record.v1.schema.json) |
| Model Version | one version, possibly awaiting model resolution | [model-version-record](../../schemas/model-version-record.v1.schema.json) |
| Artifact | one specific digital object | [artifact-record](../../schemas/artifact-record.v1.schema.json) |
| Source | an origin or channel of a claim | [source-record](../../schemas/source-record.v1.schema.json) |

The other nine are under [Further records](#further-records).

Types, validators and parsers are in `src/contracts/canonical/`. They follow the
[canonical data contracts](../architecture/canonical-data-contracts-and-domain-interface-specifications.md)
(§5.3–5.6, §12.3–12.4) and the
[logical data model](../architecture/logical-data-model-and-lifecycle-state-machines.md)
(§3.1–3.3, §4). Nothing here depends on a database, API, storage provider or network.

A valid record is well formed. It is not thereby true, authorized, verified or
admitted to an archive.

## Fields

Every record and nested reference is closed. Unknown fields are errors. Omit optional
fields when absent. Only `byteLength` accepts `null`. Omission asserts nothing. Text must
contain a non-whitespace character and is otherwise kept exactly.

### Shared fields

| Field | Required | Meaning |
| --- | --- | --- |
| `schemaVersion` | yes | `"1"`, the wire format. |
| `recordType` | yes | `model`, `model-version`, `artifact`, `source` or a kind under [Further records](#further-records). |
| `revisionId` | yes | This exact record content. |
| `previousRevisionId` | no | The revision of the same subject that this one follows. Omitted on the first. |
| `description` | no | Free text. |
| `sources` | no | Not on Source Records. Unique `{ relation, sourceId }` pairs, omitted rather than empty. `relation` is `asserted-by`, `published-at`, `captured-from`, `copied-from` or `observed-by`. |

### ModelRecord

| Field | Required | Meaning |
| --- | --- | --- |
| `modelId` | yes | Stable subject identity. |
| `name` | yes | Descriptive name. Not unique. |
| `alternativeNames` | no | Unique other names, omitted rather than empty. |

### ModelVersionRecord

| Field | Required | Meaning |
| --- | --- | --- |
| `modelVersionId` | yes | Stable subject identity. |
| `modelId` | yes | A Model ID or the exact string `unresolved`. No second field, list, omission or null is allowed. |
| `versionLabel` | no | The publisher's label. Not unique, even within one model. |

### ArtifactRecord

| Field | Required | Meaning |
| --- | --- | --- |
| `artifactId` | yes | Stable subject identity, in Job 1's opaque form. |
| `scope` | yes | Job 1 scope shared by all fingerprints and the length. `whole-file` covers every original byte. Other nonblank scopes may lack verifier support. |
| `fingerprints` | yes | One or more `{ algorithm, digest }` assertions under Job 1's rules, at most one per exact algorithm name, or [`unknown`](#unknown-fingerprint). |
| `byteLength` | yes | Nonnegative safe integer, or `null` when unknown. Zero is a known empty file. |
| `memberships` | yes | Array of `{ modelVersionId, sourceId, status }` assertions. Empty when none are supplied. |
| `derivation` | yes | `original`, `derived`, `reconstructed` or `unknown`. |
| `derivedFrom` | yes | Array of `{ artifactId, sourceId, status }` assertions identifying parent artifacts. |
| `disclosureClassification` | yes | Descriptive label for this record. One of `public`, `restricted`, `confidential`, `personal-sensitive`, `mixed` or `unknown`. No label grants access. |
| `acquisitions` | no | Nonempty array of unique `{ sourceId, acquisitionId }` pairs. The acquisition ID is opaque nonblank text scoped to that source. |
| `limitations` | no | Nonempty array of unique text notes, including unresolved identity questions. |
| `conflicts` | no | Nonempty array of unique text notes describing competing evidence. |
| `name` | no | Descriptive, such as a filename. |
| `mediaType` | no | Lowercase `type/subtype` without parameters. |
| `format` | no | Asserted file format, such as `safetensors`. |
| `role` | no | `weights`, `tokenizer`, `configuration`, `adapter`, `code`, `documentation`, `dataset` or `other`. |

Each array names its relationship type. For membership and derivation, each
edge carries its own Source ID and a status of `asserted`, `observed`, `verified`,
`disputed` or `inferred`. The status describes the claim. Even `verified`
supplies no integrity finding. A source may give only one status per target in
each array per revision. Separate sources may disagree about the same target.

A derived artifact needs at least one distinct parent. A reconstruction may
name zero or more known inputs. Original and unknown records require an empty
parent list. A parent supplies no inherited metadata. Equal bytes and labels
never create links. Use record-level `sources` for metadata such as a format
assessment. Acquisition references preserve separate observations without
implementing an occurrence workflow.

### SourceRecord

| Field | Required | Meaning |
| --- | --- | --- |
| `sourceId` | yes | Stable subject identity. |
| `sourceType` | yes | `person`, `organization`, `publisher-account`, `repository`, `website`, `device`, `operator`, `software-tool`, `dataset`, `external-service`, `evidence-record` or `unknown`. |
| `name` | no | Asserted name or pseudonym, not a verified identity. |
| `location` | no | Opaque location or channel. Validation never resolves it. |
| `assertedIdentity` | no | `{ value, assertedBy }` identifies an identity claim and its source. |
| `verifiedIdentity` | no | `{ value, verifiedBy, evidence }` records a claim of independent verification. |
| `controlEvidence` | no | Entries `{ kind, assertedBy, evidence }` concern `control` or `ownership` of the channel. |
| `captureContext` | no | Text describing how or where the observation was captured. |
| `affiliations` | no | Entries `{ relation, sourceId, assertedBy }` link this source to another source as `affiliated-with`, `depends-on`, `controlled-by` or `funded-by`. |
| `validityPeriod` | no | Claimed period of validity of this attribution. |
| `observationPeriod` | no | Period over which the source was observed. |
| `confidence` | no | Reported confidence in attribution, one of `low`, `medium`, `high` or `unknown`. |
| `limitations` | no | Text entries describing gaps or constraints on attribution. |
| `disclosureRestrictions` | no | Text entries describing limits on disclosure. |

Under §12.3 a source may be anonymous or use a pseudonym. Omission implies
nothing about identity, independence, access or confidence. All arrays above
are nonempty with unique entries. Neither `trusted` nor `sources` is allowed.
Each `assertedBy` and `verifiedBy` is a Source ID. A verifier must differ from
the subject. Distinct IDs alone cannot prove independence. Identity claims can
differ and neither requires the other. Control evidence makes no identity
claim. Validation grants no authority and checks no evidence.

For §5.14, supply only a safe reference in `evidence`. Its required
`evidenceId` is a lowercase `urn:tessera:evidence:<uuidv4>`. Where policy
permits, include a nonblank `withheldReason` to explain why the material is
withheld. Its absence gives no permission to disclose. Keep credentials,
private URLs and protected contents out of public fields, even for public
artifacts. Validators cannot detect secrets or enforce disclosure policy.

Each period is `"unknown"` or `{ start, end }`. Both inclusive bounds are
required and each can be `"unknown"` or a Gregorian date in `YYYY-MM-DD`
(years 0001–9999). The schema checks shape. `validateSourceRecord` checks
calendar validity, start ≤ end when both are known, and verifier identity
inequality. No clock or relationship between the two periods is assumed.
The set validator resolves these nested Source IDs.
Evidence IDs are external references and are never fetched.

The original complete example remains unchanged as
[`legacy-full.json`](../../fixtures/canonical/source/valid/legacy-full.json).
[`full.json`](../../fixtures/canonical/source/valid/full.json) is a new revision
covering every optional field so the fixture coverage check still applies.
Both and the original minimal example remain valid v1 records.

## Identity rules

- Model, version, source and revision identifiers are exactly
  `urn:tessera:<kind>:<lowercase UUIDv4>`, where kind is `model`,
  `model-version`, `source` or `revision`. Case variants, surrounding
  whitespace, a final newline and other UUID versions are rejected. Nothing is
  trimmed or case-folded.
- `artifactId` is any nonblank string, compared exactly. It is never derived
  from a fingerprint.
- A subject identifier stays the same when names, locations or metadata change.
  A changed record is a new revision with a new `revisionId`; published revisions
  are never edited. Keeping them unedited is the publisher's duty: a validator
  sees only the records it is given.
- A different byte sequence is normally a different artifact. A later revision
  may still correct a wrong fingerprint or length.
- Equal names, labels or fingerprints never merge identities.
- Identity, fingerprint assertion and verification finding are separate. An
  Artifact Record holds the first two and never a finding.

## Further records

All are closed and carry a `revisionId`. Only multipart intake dispositions use
version `"2"`. The rest use version `"1"`. Each schema is the
field list. All IDs are `urn:tessera:<kind>:<lowercase UUIDv4>`, except the
opaque `artifactId`.

| `recordType` | Subject ID | Schema | Validator | C |
| --- | --- | --- | --- | --- |
| `release-assertion` | `releaseAssertionId` | [release-assertion-record](../../schemas/release-assertion-record.v1.schema.json) | `validateReleaseAssertionRecord` | §5.5 |
| `lineage-assertion` | `lineageAssertionId` | [lineage-assertion-record](../../schemas/lineage-assertion-record.v1.schema.json) | `validateLineageAssertionRecord` | §5.5, §12.4 |
| `package-manifest` | `manifestId` | [package-manifest-record](../../schemas/package-manifest-record.v1.schema.json) | `validatePackageManifestRecord`, `parsePackageManifestRecord` | §5.7 |
| `completeness-assessment` | `assessmentId` | [completeness-assessment-record](../../schemas/completeness-assessment-record.v1.schema.json) | `validateCompletenessAssessmentRecord`, `parseCompletenessAssessmentRecord` | §5.8 |
| `occurrence` | `occurrenceId` | [occurrence-record](../../schemas/occurrence-record.v1.schema.json) | `validateOccurrenceRecord`, `parseOccurrenceRecord` | §5.4 |
| `transformation` | `transformationId` | [transformation-record](../../schemas/transformation-record.v1.schema.json) | `validateTransformationRecord`, `parseTransformationRecord` | §5.9 |
| `change` | `changeId` | [change-record](../../schemas/change-record.v1.schema.json) | `validateChangeRecord` | §5.11, §12.7 |
| `intake-disposition` | `intakeId` | [intake-disposition-record](../../schemas/intake-disposition-record.v1.schema.json), [multipart v2](../../schemas/intake-disposition-record.v2.schema.json) | `validateIntakeDispositionRecord` (v1), `validateVersionedIntakeDispositionRecord` (both) | Job 5 |
| `finding` | `findingId` | [finding-record](../../schemas/finding-record.v1.schema.json) | `validateFindingRecord` | §12.6, Job 5 |

- A release assertion names a model version, artifacts or both, with an
  attributed event time. It is a claim, not proof of publication.
- Lineage `relation` is `fork`, `continuation`, `fine-tune`, `adapter-of`,
  `merge-of` (two or more parents) or `reimplementation`. Child and parents are
  all models or all model versions.
- A manifest is an attributed package description. `assessmentCoverageIssues`
  checks an assessment against the exact manifest revision it pins.
- Occurrences and transformations pin exact artifact revisions. Repeated
  receipts stay distinct. `ArtifactEventValidationError` and
  `PackageRecordValidationError` are thrown by their parsers.
- A Change Record (`CHANGE_SCHEMA_VERSION`) has an action, source, asserted
  time and, except for a dispute, a reason. It has no predecessor field. It
  never removes or prefers the record it targets. `hasChangePointer` checks a
  `scope` pointer against the target.

`ARTIFACT_EVENTS_SCHEMA_VERSION` is the version of the two event records.

### Intake records

The canonical index exports the v1 union `IntakeRecord` and both v1 envelope types.
Each validator above accepts decoded JSON. `parseIntakeDispositionRecord` and
`parseFindingRecord` return the validated input or throw
`IntakeRecordValidationError` with `contract` and `errors`. Both envelopes use
`INTAKE_RECORD_SCHEMA_VERSION` ("1"). Every field is required. Neither accepts
`previousRevisionId`. A reassessment needs a new subject ID and revision ID.

For mixed data use `parseVersionedIntakeDispositionRecord` or
`validateVersionedIntakeDispositionRecord`. Their result type
`VersionedIntakeDispositionRecord` narrows on `schemaVersion`. Version
`"2"` selects `MultipartIntakeDispositionRecord`. Its ordered
`partRevisionIds` start with the primary revision and its `partsDigest`
covers all manifest parts. See [verification steps](../intake.md#reading-a-complete-manifest).
Each file Finding pins its own part, even after a sealed release.

- `IntakeDispositionRecord` records one inspection. Its `status` contains only
  `schemaVersion` and `intakeDisposition`. Acceptance permits further review.
  No archive class or custody state is assigned. `profile` must be `process`,
  the sole member of `INTAKE_PROFILES`. `SCANNER_VERSION_PATTERN` requires
  1–128 ASCII letters, digits or `._:-` with an alphanumeric first character.
  `POLICY_DIGEST_PATTERN` requires the policy SHA-256 as 64 lowercase hex digits.
- `FindingRecord` wraps a standalone `finding`. Register the
  [Finding schema](../../schemas/finding.v1.schema.json) by its ID locally
  with date-time validation. The schema requires a manifest record subject
  and distinct, nonempty evidence URNs. The validator also rejects self-links
  and checks that the inner and outer `findingId` agree and that
  `finding.scope.subject.recordId` equals `manifest.manifestId`.
  History links are opaque. Validation never looks up sealed findings.

Use `validateRecordSet` for both envelopes to resolve `manifest.manifestRevisionId`
to the exact package manifest belonging to `manifest.manifestId`. That revision
must have basis `INTAKE_MANIFEST_BASIS` (`intake-observed`), even if a newer
revision exists. A source assessor must resolve in the set. Evidence IDs are
external. The intake projector uses the revision UUID in the evidence namespace,
while the manifest pin supplies the checked reference.

### Unknown fingerprint

`fingerprints` may be the exact string `unknown` (§5.6, §5.11) in place of the
array. Such an artifact cannot be projected: `projectArtifactReference` throws,
and `validateVerificationResultFor` reports `record-mismatch`.

### Shared vocabulary

Neither of these is a record of a set.

- `validateStatus` (`STATUS_SCHEMA_VERSION`) keeps three independent
  dimensions: `INTAKE_DISPOSITIONS`, `ARCHIVE_CLASSES` (`core` or
  `historical-registry`) and `CUSTODY_STATES` (`declared`, `observed`,
  `integrity-checked`, `recently-retrievable`). No dimension implies another.
- `validateFinding` checks the §12.6 and §19 Finding envelope.
  `toPreservationIntegrityStatus` and `toIntegrityFindingResult` map between the
  two integrity vocabularies and label each mapping `exact`, `lossy` or
  `unmapped`.

No workflow is implemented for any of these.

## Record sets

`validateRecordSet` takes an array of any kinds in any order. It first validates
each record, and checks relationships only if all of them pass. Every revision is
checked:

- Every Source ID (`sourceId`, `originSourceId`, `assertedBy`, `verifiedBy`)
  resolves to a Source in the set.
- Membership, derivation, release, lineage and manifest references resolve to a
  record of the stated kind. The `unresolved` markers make no reference.
- Exact pins (artifact, manifest, occurrence) resolve to a revision of that
  subject. A change target, replacement and `evidenceRevisionIds` resolve to a
  revision in the set. Each `scope` pointer exists in the target.
- Every Change replacement has the target's record kind. For correction,
  clarification and reassessment it also has the target's canonical subject ID.
  Supersession may name a different subject of the same kind, for example when
  a duplicate identity is superseded by the intended identity (C §5.11).
- Each occurrence revision referenced by a transformation pins the artifact ID
  and revision ID of one exact input or the output of that transformation.
  Unresolved inputs supply no match. Occurrences can accompany unresolved
  inputs when they match an exact input or the output, leaving the unresolved
  inputs as declared.
- An assessment covers its pinned manifest revision as
  `assessmentCoverageIssues` requires.
- Acquisition keys and evidence URNs are external and never resolved.

Competing and disputed claims remain separately addressable.

| Finding | Cause |
| --- | --- |
| `duplicate-id` | A repeated `revisionId`; one identifier used for two kinds; two first revisions of one subject; or a repeated `changeId`, `intakeId` or `findingId`. |
| `dangling-reference` | A referenced subject or revision is not in the set. |
| `wrong-kind` | The identifier belongs to another kind of record. |
| `wrong-subject` | A predecessor, exact pin or same-subject replacement names another subject. |
| `consistency` | An intake pin has the wrong basis, or a change pointer, assessment coverage or transformation occurrence does not match its target. |
| `predecessor-cycle` | Predecessors lead back to the same revision. |
| `ambiguous-model` | Resolved revisions of a single version identify different models. A pending version may later resolve. |
| `derivation-cycle` | A current affirmative artifact head cannot fit an acyclic reading of one source's derivation claims. |
| `lineage-cycle` | A current affirmative lineage head cannot fit an acyclic reading of one source's claims for the endpoint kind. |
| `validation-budget-exceeded` | The cycle checks need more work than the limit allows. The set is undecided and not accepted. |

Artifact `derivedFrom` claims form the artifact graph. Typed lineage assertions
form separate model and model-version graphs, with an edge for every parent of
the child, including every merge parent. Transformations supply no cycle edges.
Cycles are checked per source over current heads, using same-subject
`previousRevisionId` links to identify superseded revisions and skipping
`disputed` edges. Every affirmative head must fit some acyclic reading with
one whole head per artifact or per `lineageAssertionId`, respectively. Heads
without edges in the scope provide empty choices. Distinct lineage assertions
about one child participate independently. All history, disputes and competing
heads remain in an accepted set. Search cost is polynomial except where
changing-child lineage forks (heads of one assertion naming different children)
conflict through shared cycles: it can then grow exponentially with the number
of such interlocked forks, but is never multiplied by unrelated forks. Naming
the edges of a set without any reading can grow the same way.

Each call to `validateRecordSet` or `parseRecordSet` shares one work limit
between the derivation and lineage cycle checks. Work is counted in steps,
independent of elapsed time. The same array and limit give the same result on
every machine. Schema checks, ordering and other preparation are not counted.
The budget covers graph traversal, choices and
conflicts, and the search for issue paths. Lineage grouping also spends from
this budget when projecting edges onto strongly connected components, walking
links to find group roots and joining groups.

For both functions, passing `{ workLimit: undefined }` is equivalent to passing
`{}` or omitting the options argument. All three select `DEFAULT_WORK_LIMIT`
(10,000,000 steps). Trusted callers may pass `{ workLimit }` to set a different
limit. Any defined value that is not a positive safe integer throws a
`RangeError`. The limit cannot be disabled and must not come from the input.
A set decided within the limit gets the same result under any higher one.

A set that needs more is never accepted. It receives one
`validation-budget-exceeded` issue at the root path, with the limit in `params.limit`,
in place of any `derivation-cycle` and `lineage-cycle` findings. Other findings
remain. It means "too costly to decide": it is no proof of a cycle, nor of its
absence. Reject untrusted input that receives it. For trusted input, retry with
a higher limit, and record no cycle finding.

If any record fails individual validation, both functions report only individual
issues. Each record's issues stay together in validator order. Records are
sorted by their issue keywords joined with a newline, comparing UTF-16 code
units. Equal sequences retain the caller's order.

Otherwise, relationship and cycle checks use a canonical record order.
In either case, at the same limit,
reordering the input records leaves the verdict, issue codes and step count
unchanged. Issue paths use indexes in the caller's array. On success, both
functions return the original array in its original order (`validateRecordSet`
returns it in `value`).

References by subject ID name no particular revision. Two revisions may follow
the same predecessor: such disagreement is kept, and no revision is chosen as
current. Several artifacts may share a version, and one artifact several versions.

## Integrity

- `projectArtifactReference(record, algorithm)` returns Job 1's Artifact
  Reference for one exact algorithm. It throws if the record does not assert that
  algorithm or its `byteLength` is `null`.
- `validateVerificationResultFor(record, result)` runs Job 1's validator first.
  It then requires the same `artifactId`, `scope`, asserted algorithm and digest,
  and known length, else reports `record-mismatch`. Acceptance means the finding
  is about this record, not that the bytes match: read its `outcome`.

## Validation and serialization

`validateModelRecord`, `validateModelVersionRecord`, `validateArtifactRecord`,
`validateSourceRecord`, `validateCanonicalRecord` (any kind, by `recordType`),
`validateRecordSet` and `validateVerificationResultFor` return Job 1's
`ValidationResult`. The corresponding parsers are `parseModelRecord`,
`parseModelVersionRecord`, `parseArtifactRecord`, `parseSourceRecord`,
`parseCanonicalRecord`, `parseRecordSet` and `parseVerificationResultFor`.
Each returns the value or throws `RecordValidationError`. Accepted values are returned as is, never copied
or changed.

Records are JSON. Decode text with `decodeRecordJson`, which rejects repeated
property names at any depth and inexact `byteLength` numbers with a
`SyntaxError`; plain `JSON.parse` hides both. Encode with `JSON.stringify`.
Property order has no meaning, and v1 defines no canonical byte form, so do not
compare or hash serialized records. Callers must bound the size of untrusted
input themselves.

Other JSON Schema validators must register `record-common.v1` and Job 1's
`artifact-reference.v1` by `$id`. Each schema's `$comment` lists the record rules
a schema cannot express.

## Compatibility policy

Job 2 v1 is an **unreleased review candidate**. This revision replaces the
draft's bare `modelVersionIds` with attributed memberships and adds required
artifact metadata. Rebuild draft records from evidence before publication.
Readers never invent attribution or silently upgrade the draft. The following
rules apply to published versions.

- `schemaVersion` (exported as `RECORD_SCHEMA_VERSION`) is the format of a record.
  It is independent of its revision, of the model version it describes, and of
  other contracts' versions.
- Published schemas are fixed. Adding, removing or redefining a field, an enum value
  or a rule needs a new `schemaVersion` and new schema files. Text and
  documentation fixes do not.
- Readers reject versions, record types and fields they do not know. They never
  drop them or fall back.
- A later version keeps v1 validation available and never reinterprets v1
  records. Conversion is explicit and creates a new revision.
- Job 1's contracts are unchanged. An Artifact Reference or Verification Result
  is not a canonical record, and v1 records reuse Job 1's v1 definitions.

Persistence, workflows and deciding between conflicting records remain outside this contract.

## Example

```json
[
  {
    "schemaVersion": "1",
    "recordType": "source",
    "sourceId": "urn:tessera:source:5c0e6a0e-1f0b-4c55-9a3e-0d6a2f1b7c11",
    "revisionId": "urn:tessera:revision:0b9d3c52-6a87-4f0e-8d15-7e2c94a1f301",
    "sourceType": "repository",
    "name": "Example repository"
  },
  {
    "schemaVersion": "1",
    "recordType": "model",
    "modelId": "urn:tessera:model:8f14e45f-ceea-467f-a8d1-91b3c0d7e522",
    "revisionId": "urn:tessera:revision:1c8e4d63-7b98-4a1f-9e26-8f3da5b2e402",
    "name": "Example Model"
  },
  {
    "schemaVersion": "1",
    "recordType": "model-version",
    "modelVersionId": "urn:tessera:model-version:c9f0f895-fb98-4b91-99f5-1fd0297e2333",
    "revisionId": "urn:tessera:revision:2d7f5e74-8ca9-4b2a-af37-9a4eb6c3d503",
    "modelId": "urn:tessera:model:8f14e45f-ceea-467f-a8d1-91b3c0d7e522",
    "versionLabel": "v1.0"
  },
  {
    "schemaVersion": "1",
    "recordType": "artifact",
    "artifactId": "example:config",
    "revisionId": "urn:tessera:revision:3e606f85-9dba-4c3b-b048-ab5fc7d4c604",
    "scope": "whole-file",
    "fingerprints": [
      {
        "algorithm": "sha-256",
        "digest": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
      }
    ],
    "byteLength": 3,
    "memberships": [
      {
        "modelVersionId": "urn:tessera:model-version:c9f0f895-fb98-4b91-99f5-1fd0297e2333",
        "sourceId": "urn:tessera:source:5c0e6a0e-1f0b-4c55-9a3e-0d6a2f1b7c11",
        "status": "asserted"
      }
    ],
    "derivation": "unknown",
    "derivedFrom": [],
    "disclosureClassification": "restricted",
    "role": "configuration",
    "sources": [
      { "relation": "captured-from", "sourceId": "urn:tessera:source:5c0e6a0e-1f0b-4c55-9a3e-0d6a2f1b7c11" }
    ]
  }
]
```
