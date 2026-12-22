# Tessera — Canonical Data Contracts & Domain Interface Specifications

**Status:** Initial canonical contract baseline  
**Version:** 0.1  
**Decision state:** Contract semantics and authority boundaries are proposed architecture specifications derived from accepted strategy and existing architecture baselines. They are not finalized wire formats, API schemas, database schemas, protocol messages, or implementation decisions.

**Companion documents:**
- `docs/architecture/architecture-baseline.md`
- `docs/architecture/requirements-taxonomy-and-traceability.md`
- `docs/architecture/system-context-and-trust-boundary-model.md`
- `docs/architecture/domain-responsibility-and-interface-map.md`
- `docs/architecture/threat-model-and-failure-analysis.md`
- `docs/architecture/logical-data-model-and-lifecycle-state-machines.md`

## 1. Purpose and scope

This document defines the canonical meaning and exchange rules for records crossing Tessera's logical domain boundaries.

It turns the logical entities and domain responsibilities into contracts that independent implementations can interpret consistently. The contracts specify:

- what a record represents and what it does not represent;
- which domain owns its authoritative assertions;
- which domains may submit, consume, verify, or derive information from it;
- required semantic fields and relationships;
- authority and preconditions for material changes;
- how partial, unknown, conflicting, stale, invalid, and failed outcomes are represented;
- how corrections and history are retained;
- invariants that implementations must preserve.

The first three contracts specified here are **Artifact Identity & Manifest**, **Evidence & Provenance**, and **Archive Admission**. The remaining contract families are ordered for subsequent specification.

This document deliberately does not select identifier syntax, serialization, schema language, database, event store, API style, transport, storage network, digest algorithm, signature format, consensus mechanism, or deployment architecture.

## 2. Contract classification

Statements in this document use the following labels:

- **Accepted strategic constraint:** a direction already accepted in Tessera's strategy.
- **Architectural requirement:** a property required to preserve one or more accepted constraints.
- **Proposed contract rule:** a recommended normative rule for consistent domain behavior. It becomes a stable architecture baseline when accepted through the project's decision process.
- **Open design/technical decision:** a choice intentionally deferred until requirements and trade-offs can be evaluated.

Normative language:

- **MUST / MUST NOT:** required for conformance to the contract.
- **SHOULD / SHOULD NOT:** expected default; deviations require a documented reason.
- **MAY:** permitted behavior that does not weaken a MUST requirement.

These terms define semantic conformance, not a particular implementation mechanism.

## 3. Cross-contract principles

Every canonical domain contract must follow these principles.

### 3.1 Authority is record-specific

1. Each authoritative record family has one logical owning domain.
2. Ownership means authority to create or revise that domain's canonical assertions under its rules; it does not mean that the owner is infallible or that other participants cannot publish competing evidence.
3. A consuming domain may cache, index, validate, or derive a view, but MUST retain a reference to the source record and its version or observation context.
4. No domain gains authority over another domain's records merely by calling its interface or hosting a copy.

### 3.2 Assertions, observations, and findings remain distinct

A contract MUST distinguish, where applicable:

- a declaration made by a publisher or submitter;
- an observation made by an operator or system;
- a verification finding made by a verifier;
- a policy or admission decision made by an authorized decision-maker;
- a derived status calculated from other records.

The fact that a record is stored or signed does not establish that its assertions are true.

### 3.3 History is preserved

1. Material identity relationships, claims, findings, decisions, and observations MUST NOT be silently overwritten.
2. A correction MUST identify the record it corrects and provide a reason and source.
3. Supersession changes which record is preferred for a stated purpose; it does not erase the earlier record.
4. Conflicting assertions MAY coexist. A contract MUST NOT force a single winner where evidence is insufficient.
5. Local deletion, withdrawal, or unavailability of a source MUST NOT silently erase retained historical evidence, subject to explicit disclosure and retention constraints.

### 3.4 Partial knowledge is valid data

Contracts MUST be able to represent at least:

- known;
- unknown or not supplied;
- not assessed;
- incomplete;
- conflicting;
- disputed;
- stale;
- restricted;
- unavailable;
- invalid;
- unverifiable;
- failed.

Absence of a value MUST NOT be interpreted as a positive assertion, permission, successful validation, or proof that something does not exist.

### 3.5 Portable and independently interpretable

Canonical records SHOULD be understandable without the official Hub, a Tessera-operated server, or one proprietary implementation. Contract semantics MUST be documented independently of any one client or storage provider.

## 4. Common interface envelope

The following is a semantic envelope, not a wire-format schema. A concrete interface may encode these concepts differently if it preserves their meaning.

### 4.1 Request context

A state-changing request SHOULD carry, where applicable:

| Concept | Meaning |
|---|---|
| Operation reference | Stable reference for this request or attempted operation, supporting idempotent retry where feasible. |
| Operation type | The requested action, not merely the target record type. |
| Actor/source | The party, process, client, or external source making the request. |
| Authority evidence | Evidence of authentication and the authorization scope applicable to this operation. |
| Subject references | Exact canonical records or objects affected. |
| Preconditions | Expected record version, prior state, or other conditions the requester believes to hold. |
| Context | Purpose, source, relevant policy/specification version, and optional correlation references. |
| Time context | Source-asserted event time and request/observation time where relevant; neither is assumed to be a universal clock. |

A request is not itself proof that the actor has authority. The receiving domain MUST evaluate authorization within its own responsibility boundary.

### 4.2 Response semantics

A response MUST communicate the actual outcome without collapsing materially different conditions.

| Outcome class | Meaning |
|---|---|
| Accepted | The requested record or operation was accepted by the owning domain; this does not imply downstream completion. |
| Completed | The operation reached its defined completion condition and the response identifies its evidence. |
| Partial | Some explicitly identified parts succeeded; remaining parts and their states are reported. |
| Pending | The request is valid but requires later work, evidence, or external completion. |
| Conflict | Preconditions or canonical state conflict with the request; relevant current references are returned where disclosure permits. |
| Unknown / Insufficient evidence | The domain cannot establish the requested fact from available information. |
| Invalid | The request violates structural or semantic contract rules. |
| Denied | The actor lacks the required authority or disclosure permission. |
| Unavailable | The domain or a required dependency cannot currently provide the result. |
| Failed | The operation was attempted but did not complete; known side effects and recovery guidance are reported. |

A transport-level success MUST NOT be confused with semantic operation success. A timeout MUST NOT be treated as proof that the operation did not happen; clients SHOULD resolve ambiguous outcomes using the operation reference or an authoritative query before submitting a potentially duplicative action.

### 4.3 Record provenance

Canonical records SHOULD carry or reference:

- record identity and record type;
- owning domain;
- source/actor attribution;
- creation or assertion context;
- applicable contract/schema/specification version;
- links to supporting evidence;
- correction, dispute, or supersession relationships;
- disclosure classification;
- event, observation, ingestion, and publication time contexts where applicable.

Not every field must be duplicated in every record. Shared context may be referenced, provided it remains independently resolvable and exportable.

## 5. Contract 1 — Artifact Identity & Manifest

### 5.1 Purpose

This contract establishes how Tessera identifies exact digital artifacts, relates them to models and releases, describes package contents, records completeness, and preserves derivative lineage.

It is foundational to intake, verification, archive admission, preservation, retrieval, discovery, and execution.

### 5.2 Accepted strategic constraints

The contract must preserve these established directions:

1. A model, model version/release, artifact, and derivative are distinct concepts.
2. Every model has a stable logical identity; each version/release is independently distinguishable.
3. Every derivative is a distinct artifact, including quantized, converted, repackaged, reconstructed, or otherwise transformed outputs.
4. Derivatives do not automatically inherit authenticity, licensing, preservation status, evaluation, or publisher attribution from their sources.
5. Artifact identity is independent of filename, URL, storage key, provider, and location.
6. Original artifacts must remain distinguishable from derivatives.
7. Model completeness includes relevant associated components and dependencies, not only weight files.
8. Missing, external, unavailable, restricted, optional, and unknown components must be represented honestly.
9. Integrity, provenance, publisher authenticity, rights, safety, and archive admission are separate assertions.
10. Records and corrections must retain historical context.

### 5.3 Logical record types and ownership

The following ownership is the proposed canonical allocation.

| Record type | Logical owner | Meaning |
|---|---|---|
| Model Identity | D-03 Identity, Provenance & Release Verification | Continuing model lineage or project. |
| Model Version Identity | D-03 | A distinct version/release identity associated with a model. |
| Release Assertion | D-03, with source claims retained as supplied | A publisher/source claim that a particular release was published or made available. |
| Artifact Record | D-03 for identity and relationships; D-02 for intake capture facts | A distinct logical record for an exact artifact object and its known context. |
| Content Fingerprint Assertion | D-03 | A claim that specified bytes correspond to a fingerprint produced by a stated method. |
| Artifact Occurrence / Acquisition | D-02 | An observed or submitted occurrence of artifact bytes from a particular source, intake, or acquisition context. |
| Artifact Relationship | D-03 | A typed relationship between identities, including version membership, component relation, alias, or derivation lineage. |
| Manifest Record | D-02 | A versioned description of a package/release and its declared or inspected components. |
| Completeness Assessment | D-02 | A scoped finding about whether a defined package scope contains the components required or declared for that assessment. |
| Transformation Record | D-02, with identity relation registered by D-03 | An operation that produced a new artifact from one or more source artifacts. |

The division between D-02 and D-03 is intentional:

- D-02 owns what was received, inspected, packaged, and assessed during intake.
- D-03 owns the canonical identity graph and the identity relationships between model, version, artifact, publisher, and derivative.
- A source occurrence or manifest entry submitted by D-02 does not silently create or overwrite an identity relationship owned by D-03.
- D-09 may preserve additional historical or interpretive evidence, but does not become the owner of artifact identity.

### 5.4 Identity model: separate identity from byte equivalence and occurrence

A key contract rule is to distinguish three concepts.

**A. Artifact Record Identity**

A stable reference to a logical artifact record. It identifies the artifact as a subject in Tessera's identity graph and remains stable across relocation, mirroring, filename changes, and storage-provider changes.

**B. Content Fingerprint**

Evidence that a particular byte sequence produces a particular digest/fingerprint under a named method and parameters. A fingerprint is not, by itself, a publisher identity, release identity, rights statement, or proof that the bytes are the intended artifact.

**C. Artifact Occurrence / Acquisition**

A particular observation or receipt of bytes from a source, release, upload, mirror, or transfer. It retains source and chain-of-custody context.

Consequences:

1. Two occurrences with matching verified fingerprints MAY be treated as byte-equivalent for integrity and deduplication purposes, within the limits of the fingerprint method.
2. Matching bytes MUST NOT cause distinct publisher claims, release assertions, acquisition histories, or rights assertions to be merged.
3. A filename or URL change MUST NOT create a new artifact identity by itself.
4. A byte change MUST produce a distinct content fingerprint assertion and, where it represents a distinct artifact object, a distinct artifact identity or explicitly versioned artifact record. It MUST NOT silently mutate the byte subject of an existing immutable artifact record.
5. A fingerprint mismatch is a conflict or mismatch finding, not permission to replace the reference fingerprint by majority vote.
6. If the same byte object appears in multiple releases or from multiple publishers, the release/occurrence relationships remain separately attributable.
7. Physical deduplication, if later used, is an implementation optimization and MUST NOT erase logical occurrence, provenance, or rights distinctions.

**Open design decision:** whether the final identity scheme uses content-addressed identifiers, independently assigned opaque identifiers, or a combination. The contract requires stable artifact record identity and independently verifiable byte fingerprints, but does not choose their syntax or generation authority.

### 5.5 Model, version, and release semantics

1. A Model Identity represents a continuing model lineage; names and aliases are descriptive claims, not identity keys.
2. A Model Version Identity MUST resolve to one Model Identity or be explicitly unresolved.
3. A publisher's version label is not globally unique and MUST NOT be used as the sole version identifier.
4. A Release Assertion records that a source claims a release event or publication. It is distinct from the version identity and from the artifact bytes.
5. Multiple release assertions MAY refer to the same version or artifact, including conflicting assertions.
6. A model rename, hosting migration, or publisher account change does not by itself create a new model identity.
7. A materially distinct model lineage MUST NOT be merged solely because it shares a name, architecture, publisher, or weights.
8. A version may contain multiple artifacts, and an artifact may be referenced by more than one release or package where the evidence supports that relationship.
9. Relationships such as fork, continuation, fine-tune, adapter-of, merge-of, or reimplementation MUST be typed and attributed; they MUST NOT be inferred solely from similar names.

### 5.6 Artifact record minimum semantics

An Artifact Record MUST be capable of expressing, directly or by reference:

- stable artifact record identity;
- the artifact subject and its defined byte scope;
- one or more content fingerprint assertions, each with method and parameters;
- known media/format classification and its source or assessment status;
- known size or an explicit unknown state;
- source occurrence/acquisition references;
- relationships to model versions, releases, packages, or other artifacts;
- whether it is original, derived, reconstructed, or of unknown derivation status;
- relevant limitations, conflicts, or unresolved identity questions;
- applicable disclosure classification.

A record MUST NOT imply that a filename, format label, or digest alone fully describes the artifact's semantic role or usability.

### 5.7 Manifest semantics

A Manifest Record describes a package or release scope. It is not necessarily a list of every file that exists in every source, nor proof that all listed files are available.

Each manifest component entry SHOULD be capable of representing:

| Concept | Meaning |
|---|---|
| Component reference | Artifact identity if resolved; otherwise an explicitly unresolved reference. |
| Role | Declared or assessed role, such as weights, tokenizer, configuration, adapter, code, documentation, dataset, or other component. |
| Requirement status | Required, optional, conditional, external dependency, or unknown. |
| Presence status | Present, missing, unavailable, restricted, not inspected, or unknown. |
| Source context | Where the component was declared or observed, attributed to its source. |
| Integrity reference | Fingerprint assertion or verification reference when available. |
| Relationship | How this component relates to the package, version, or other components. |
| Notes and limitations | Ambiguity, version constraints, compatibility conditions, or known omissions. |

Manifest rules:

1. A manifest MUST have its own stable record identity and revision/history.
2. A material change to its component declarations or scope MUST produce a new manifest revision or record linked to the prior one; it MUST NOT silently rewrite a published historical manifest.
3. A manifest MUST state whether its content is publisher-declared, intake-observed, independently inspected, or assembled from multiple sources.
4. Conflicting component declarations MUST be retained with source attribution; a derived preferred view may be offered only with its selection basis.
5. External dependencies MUST be represented as external; they MUST NOT be presented as included bytes.
6. An unknown dependency state MUST NOT be represented as “none.”
7. A manifest MUST distinguish component presence from integrity verification and semantic compatibility.
8. A manifest MUST identify the scope of the package it describes; a partial mirror or partial upload MUST NOT be described as a complete release without an explicit qualification.
9. A manifest may refer to artifacts not yet acquired or preserved, provided their status is explicit.
10. Manifest content and its completeness assessment are distinct records: the former describes components; the latter evaluates a defined scope against a stated method or requirement set.

### 5.8 Completeness assessment contract

A Completeness Assessment MUST identify:

- the exact manifest revision and package scope assessed;
- the criteria or declared requirements used;
- which components were assessed and which were not;
- missing, unavailable, restricted, external, optional, conditional, and unknown components;
- the assessor/source and method/tool context;
- the assessment time context;
- outcome and limitations.

Permitted semantic outcomes include:

- complete within the stated scope and criteria;
- incomplete;
- complete only with external dependencies;
- partially assessed;
- not assessed;
- conflicting declarations;
- unknown / insufficient evidence.

“Complete” MUST always be qualified by its scope and criteria. It MUST NOT imply that the model executes successfully, is safe, is reproducible, or has all dependencies for every possible environment.

### 5.9 Derivative and transformation contract

A transformation creates a new artifact subject whenever it changes the artifact bytes or produces a separately meaningful artifact.

A Transformation Record MUST identify, where known:

- source artifact identities and exact source fingerprints;
- output artifact identity and output fingerprint when available;
- transformation type and purpose;
- tool, implementation, and version;
- parameters and relevant configuration;
- actor or process responsible;
- time context;
- whether the operation was lossless, lossy, reconstructive, or unknown;
- validation and verification evidence;
- known limitations and unresolved claims.

Rules:

1. The source artifact MUST remain addressable and historically distinguishable.
2. The output MUST have its own artifact identity.
3. A derivative MUST NOT automatically inherit the source's publisher authenticity, license, rights, preservation state, completeness, evaluation results, or safety status.
4. A derivative MAY reference source evidence and assessments, but any applicability to the derivative must be explicitly assessed and scoped.
5. If transformation details are unavailable, the output remains a derivative with unknown transformation provenance; the missing context MUST be visible.
6. Repackaging that changes only a container still creates a distinct output artifact if the bytes differ, while the relationship may state that component bytes were preserved unchanged.
7. A reconstructed artifact MUST be labeled as reconstructed; it MUST NOT be represented as the original release merely because it is functionally similar.

### 5.10 Canonical operations and interface responsibilities

The operations below describe semantic interfaces. They do not prescribe REST, RPC, CLI syntax, events, or message transport.

| Operation | Owning domain | Purpose | Important result |
|---|---|---|---|
| RegisterModelIdentity | D-03 | Register or resolve a model lineage with source attribution. | Model identity or explicit ambiguity/conflict. |
| RegisterVersionIdentity | D-03 | Register a distinct version identity and its model relationship. | Version identity and relationship evidence. |
| RegisterArtifactIdentity | D-03 | Register an artifact record with defined byte scope and available fingerprint evidence. | Artifact identity; unresolved/conflicting cases remain explicit. |
| RecordArtifactOccurrence | D-02 | Record receipt/observation of bytes and source acquisition context. | Occurrence record and captured evidence. |
| SubmitFingerprintAssertion | D-03 | Attach a fingerprint claim to an artifact/occurrence. | Attributed assertion; not automatically verified. |
| VerifyArtifactIntegrity | D-03, consuming D-02/D-04 evidence | Evaluate bytes against a stated fingerprint reference and method. | Scoped finding: match, mismatch, incomplete, insufficient reference, conflicting, unsupported, or unverifiable. |
| RegisterArtifactRelationship | D-03 | Record a typed relationship between model/version/artifact identities. | Attributed relationship or conflict. |
| CreateManifest | D-02 | Capture a publisher-declared or intake-observed package manifest. | Versioned manifest with source and scope. |
| ReviseManifest | D-02 | Append a new manifest revision or correction. | New revision linked to prior history. |
| AssessCompleteness | D-02 | Assess a manifest revision against explicit criteria. | Scoped completeness assessment, including partial/unknown outcomes. |
| RecordTransformation | D-02, with D-03 identity registration | Record transformation inputs, process, and output. | Transformation lineage and distinct output identity. |
| ResolveArtifactReferences | D-03 | Resolve supplied identifiers, aliases, or references. | Resolved, ambiguous, unknown, or conflicting result. |

A consumer MUST NOT call a read or registration operation in a way that silently grants it authority to mutate another domain's canonical records. Cross-domain commands MUST preserve the source domain's authorization and validation boundary.

### 5.11 State changes and authority

The contract separates identity registration, evidence submission, and assessment.

| Transition/action | Trigger | Authority | Preconditions | Side effects and evidence |
|---|---|---|---|---|
| Model identity registered | New attributed model lineage claim | D-03 identity rules | Sufficient distinguishing context or explicit unresolved state | Append identity record and source evidence. |
| Version identity registered | New release/version candidate | D-03 | Model relation resolved or marked unresolved; source attribution retained | Append version identity and relationship. |
| Artifact identity registered | Artifact occurrence or independently supported artifact reference | D-03 | Byte scope defined sufficiently; unknown fingerprint allowed if explicitly stated | Append artifact identity and available fingerprint assertions. |
| Fingerprint verified | Bytes and reference supplied for checking | Authorized verifier under D-03 rules | Exact byte scope, method, and reference identified | Append scoped verification finding and tool/method context. |
| Manifest created | Publisher declaration or intake inspection | D-02 | Scope and source attribution recorded | Append manifest record; no completeness conclusion implied. |
| Manifest revised | New declaration, observation, or correction | D-02 | Prior revision referenced where one exists; reason/source recorded | Append revision; prior revision retained. |
| Completeness assessed | Review or validation request | D-02 | Exact manifest revision and criteria identified | Append scoped assessment; no execution or rights conclusion implied. |
| Transformation recorded | Conversion, quantization, repackaging, reconstruction, or other output production | D-02; identity relation by D-03 | Source and output references identified as far as known | Append transformation lineage and output identity. |

**Reversibility and rollback:** identity records and historical assertions are append-preserving. A mistaken registration is corrected through a linked correction, dispute, or supersession record; it is not erased. An uncommitted local processing operation may be abandoned, but any externally visible assertion or side effect already recorded must be addressed through a new historical record.

### 5.12 Conflict handling

The contract must distinguish at least these conflict classes:

1. **Name/alias collision:** two distinct entities share a name or label. Preserve distinct identities and source-attributed aliases; do not merge by name.
2. **Version-label collision:** different releases use the same publisher version string. Preserve separate version/release records.
3. **Fingerprint conflict:** two fingerprints are asserted for the same defined byte subject, or received bytes do not match the expected reference. Record method, scope, and findings; do not replace the reference by majority vote.
4. **Provenance conflict:** sources disagree about publisher, release origin, or acquisition history. Retain claims independently and defer assessment to the relevant verification/evidence contract.
5. **Manifest conflict:** publisher declarations and observed contents disagree, or two sources describe different package scopes. Retain each source/version and expose the discrepancy.
6. **Completeness conflict:** criteria differ or evidence is incomplete. Return scoped assessments rather than one universal completeness flag.
7. **Derivative ambiguity:** the relationship between an output and alleged source is uncertain. Preserve the output identity and mark lineage as claimed, unresolved, or disputed.

A conflict is a first-class result. It MUST NOT be silently resolved by whichever participant responds first, whichever index is freshest, or the largest number of unverified copies.

### 5.13 Partial and failure semantics

Examples of required behavior:

- A package upload containing only some components may produce an Artifact Occurrence and partial Manifest; it MUST NOT be reported as a complete intake.
- A manifest may be created even when some artifact references cannot yet be resolved; unresolved entries must remain explicit.
- Fingerprint calculation may succeed while publisher authenticity remains unknown.
- A parser may inspect some components and fail on others; the result is partial, with per-component outcomes and failure context.
- An interrupted transfer may leave partial bytes, but those bytes MUST NOT be reported as a complete verified artifact.
- A timeout after a registration request creates an ambiguous operation outcome; the client must resolve by operation reference or query before retrying blindly.
- A malformed or resource-exhausting manifest must be rejected or safely quarantined under intake policy; parsing must not execute artifact content.
- A failed completeness assessment does not invalidate the manifest itself; it records that the requested assessment did not complete or lacked evidence.

### 5.14 Security, privacy, and disclosure constraints

1. Artifact bytes and metadata are untrusted input at ingress.
2. Parsing and inspection MUST be bounded by resource limits and separated from execution.
3. A manifest or metadata document MUST NOT be allowed to redefine authority or bypass authorization through embedded claims.
4. Sensitive source details, personal data, private URLs, credentials, and restricted evidence MUST be subject to disclosure policy independently of artifact identity.
5. A public artifact identity does not require every acquisition detail or source credential to be public.
6. A hash/fingerprint is not a secrecy mechanism; it may enable correlation of known content.
7. The contract MUST allow a public record to reference restricted evidence without disclosing its protected contents, while exposing the existence and limitations of the restriction where policy permits.
8. Any external dependency resolution must be treated as an explicit external interaction, not an implicit parser side effect.

### 5.15 Required conformance cases

An implementation conforming to this contract must demonstrate at least the following cases:

| Case | Expected behavior |
|---|---|
| Same model name, different lineages | Distinct Model Identities; name collision retained. |
| Same version label, different releases | Distinct version/release records. |
| Same bytes from two sources | Byte-equivalence may be established; source occurrences and provenance remain distinct. |
| Same filename, different bytes | Distinct artifact subjects/fingerprints; no identity overwrite. |
| Same bytes, different filenames or locations | Identity continuity; location/name changes do not create a new byte subject. |
| Quantized or converted derivative | New artifact identity and explicit source transformation lineage. |
| Derivative with unknown license | Rights remain unknown; no inheritance from source. |
| Manifest declares absent required component | Completeness is incomplete or otherwise qualified; absence is explicit. |
| Manifest omits a dependency whose existence is unknown | Unknown, not “no dependency.” |
| External dependency listed | Clearly external; not counted as included bytes. |
| Publisher declaration conflicts with observed package | Both retained; conflict visible. |
| Fingerprint mismatch | Mismatch finding; reference is not changed by majority vote. |
| Partial package transfer | Partial outcome; no complete/verified claim. |
| Parser cannot inspect one component | Per-component partial result and method limitation. |
| Correction to a manifest | New linked revision; earlier record retained. |
| Source disappears after acquisition | Historical acquisition evidence remains, subject to disclosure/retention rules. |
| Index shows stale manifest | Index freshness is visible; index does not alter canonical manifest. |
| Unauthorized actor attempts identity mutation | Denied; no canonical state change. |

### 5.16 Traceability

This contract primarily supports:

- **ARCH-002:** stable model identity independent of name, publisher, host, and location.
- **ARCH-003:** distinct versions and derivative identities.
- **ARCH-004:** separate preservation, availability, integrity, provenance, redistribution, and execution properties.
- **ARCH-005:** historical records and corrections.
- **ART-001:** capture artifacts and available metadata/provenance/version/source/licensing context separately.
- **ART-002:** distinguish weights from associated components and dependencies.
- **ART-003:** distinguish originals from transformed/derived artifacts.
- **ART-004:** do not infer redistribution permission.
- **ART-005:** represent incomplete, unavailable, restricted, or external components.
- **IDV-001:** separate model, version, artifact, publisher, and storage location.
- **IDV-002:** separate integrity from authenticity, authorization, rights, and safety.
- **IDV-003:** preserve source, scope, time, and status of claims and findings.
- **IDV-004:** preserve conflicting, missing, expired, unverifiable, and historical evidence.
- **IDV-005:** enable independent verification and inspection.
- **SEC-001 / SEC-006:** assume untrusted participants and surface verification failures without silent downgrade.
- **PRT-002 / PRT-006:** make semantics independently implementable and testable.

No new requirement identifiers are introduced by this document. Any proposed additions must first be reconciled against the existing traceability matrix.

## 6. Domain interface dependency rules

For this contract, the principal interaction path is:

1. D-02 captures an intake occurrence and a source-attributed manifest.
2. D-03 registers or resolves model, version, and artifact identities and typed relationships.
3. D-03 records fingerprint assertions and scoped integrity findings using evidence from D-02 or D-04.
4. D-02 produces completeness assessments against an exact manifest revision.
5. D-01 may consume these records when evaluating archive admission, but does not rewrite them.
6. D-04 may consume stable artifact identities and integrity references for storage, transfer, and retrieval.
7. D-06 may build searchable projections but cannot modify canonical identity or manifest records.
8. D-09 may retain contextual evidence and disputes while preserving the ownership of identity and intake records.
9. D-10 may reference exact artifacts for optional execution; execution outcomes do not mutate artifact identity or archive status.

A downstream domain MUST receive explicit references to canonical records and relevant versions. It MUST NOT rely on an unversioned copied field where a change in that field could affect security, rights, integrity, or identity interpretation.

## 7. Contract roadmap

The next contract families should be specified in this order:

1. **Evidence & Provenance Contract:** claims, evidence records, source lineage, verification findings, time context, disputes, corrections, disclosure, and the separation of publisher assertions from independent findings.
2. **Archive Admission Contract:** Core Model Collection versus Historical Registry, admission authority, decision scope, rationale, public-download consequence for Core admission, and reassessment history.
3. **Preservation & Retrieval Contract:** declared/observed/integrity-checked/recently retrievable copy states, retrieval outcomes, independence, freshness, recovery, and migration.
4. **Rights & Disclosure Contract:** retention, access, download, redistribution, execution, privacy, and jurisdictional restrictions as separate permission dimensions.
5. **Protocol Record Exchange Contract:** portable references, versioning, conformance, synchronization, delayed messages, and conflict semantics.
6. **Discovery Projection Contract:** source references, freshness, index rebuildability, ranking provenance, and non-authoritative result semantics.
7. **Execution Record Contract:** exact artifact references, runtime and provider context, disclosure, result attribution, and reproducibility limits.

Each subsequent contract must reuse the common envelope and preserve the ownership boundaries established in the domain map.

## 8. Open design and technical decisions

The following remain open and are not decided by this contract:

- identifier syntax, generation, namespace, and collision-resolution mechanism;
- whether artifact record identifiers are opaque, content-derived, or hybrid;
- digest algorithms, parameters, and cryptographic agility policy;
- manifest serialization and schema language;
- schema versioning and compatibility mechanics;
- representation of nested packages and cyclic/conditional dependencies;
- signature and attestation formats;
- exact trust and verification policy for external publisher sources;
- storage, transfer, and content-addressing technologies;
- API, event, query, and transport styles;
- policy details for retaining sensitive acquisition evidence.

These choices must be evaluated against the semantic requirements, threat model, interoperability needs, and operational costs. No database, protocol, storage technology, or cryptographic primitive is selected here.

## 9. Status and limitations

This document establishes an initial semantic contract baseline and a detailed first contract for Artifact Identity & Manifest. It does not claim that the contract has been implemented, tested against a running network, or validated against every existing deployment or smart contract.

The rules are intentionally technology-neutral. The next review should focus on semantic gaps, edge cases, and cross-contract consistency before any physical schema or wire format is designed.


# Contract 2 — Evidence & Provenance

## 10. Purpose and scope

This contract defines how Tessera represents claims, evidence, sources, provenance relationships, verification activities, findings, uncertainty, disputes, corrections, and disclosure constraints.

Its central purpose is to prevent a common category error: **the existence of evidence is not the same as the truth of a claim, and the existence of a signed or preserved record is not the same as independent verification.**

The contract applies across artifact intake, publisher/release verification, archive admission, preservation observations, discovery, evaluation, execution, governance, and long-term historical interpretation.

It defines shared semantics. It does not select a signature format, trust framework, timestamp authority, evidence graph implementation, cryptographic primitive, database, or protocol.

## 11. Accepted strategic constraints

The contract preserves the following established directions:

1. Claims, observed facts, source assertions, inferences, evaluations, opinions, and unresolved disputes remain distinguishable.
2. Evidence retains its source, context, time information, processing history, and known limitations.
3. Corrections and reassessments add traceable history; they do not silently replace earlier evidence or interpretations.
4. Conflicting, negative, inconclusive, minority, and historically superseded findings may remain preserved without implying endorsement.
5. Provenance is distinct from byte integrity, publisher authenticity, rights, safety, and archive admission.
6. Multiple copies of the same claim do not automatically constitute independent corroboration.
7. Evidence and personal data may be restricted; preservation does not imply public disclosure.
8. Source disappearance, key compromise, tool obsolescence, and uncertainty must not silently erase the historical record.
9. No single evaluator has exclusive authority over scientific, historical, or behavioral truth.
10. Independent implementations must be able to inspect relevant evidence and its limitations without depending exclusively on the official Hub.

## 12. Canonical concepts and record types

### 12.1 Claim

A **Claim** is an attributable proposition about a subject, event, relationship, property, or interpretation.

Examples include:
- a publisher claims that a release was published by a particular organization;
- a manifest declares that a package includes a tokenizer;
- an operator claims to retain a complete copy;
- a verifier reports that retrieved bytes match a stated fingerprint;
- a researcher reports a benchmark result under specified conditions;
- a participant alleges that a publisher key was compromised.

A Claim MUST be represented as an assertion by a source, not silently converted into a verified fact.

A Claim SHOULD identify:
- stable claim identity;
- proposition or structured assertion;
- subject and scope;
- claimant/source reference;
- claim type and epistemic category;
- supporting evidence references, if any;
- asserted time context;
- creation/recording context;
- applicable limitations and disclosure classification.

### 12.2 Evidence Record

An **Evidence Record** represents material or information offered to support, challenge, contextualize, or interpret a claim.

Evidence may include:
- original publisher statements or release pages;
- signed statements, attestations, or key records;
- captured documents, metadata, manifests, or repository records;
- artifact bytes and fingerprint results;
- logs, measurements, observations, and retrieval receipts;
- independent reports, research, or expert assessments;
- archived snapshots or historical references;
- testimony or participant reports;
- tool outputs and reproducibility packages.

An Evidence Record MUST describe what the evidence actually is and how it was obtained. It MUST NOT assert that its associated claim is true merely because the evidence was retained.

### 12.3 Source Record

A **Source Record** identifies the origin or channel from which a claim or evidence item was obtained. A source may be a person, organization, publisher account, repository, website, device, operator, software tool, dataset, external service, or another evidence record.

Source identity and real-world identity are not synonymous. Anonymous or pseudonymous sources MAY be represented where policy permits, with uncertainty and attribution limits explicit.

A Source Record SHOULD distinguish:
- source identifier or pseudonymous reference;
- source type;
- asserted identity versus independently verified identity;
- control or ownership evidence, if relevant;
- source location/channel and capture context;
- known dependencies or affiliations relevant to independence;
- validity period or observation period;
- confidence and limitations of source attribution;
- disclosure restrictions.

### 12.4 Provenance Relationship

A **Provenance Relationship** records how a claim, evidence item, artifact, or finding relates to another record.

Examples include:
- asserted-by;
- published-at;
- captured-from;
- derived-from;
- copied-from;
- observed-by;
- measured-by;
- verified-against;
- supports;
- contradicts;
- contextualizes;
- corrects;
- supersedes;
- disputes;
- reinterprets.

Relationships MUST be typed and attributable. The existence of a relationship is itself a recordable assertion and may be disputed.

### 12.5 Verification Activity

A **Verification Activity** records an attempt to assess a claim or evidence item using a stated procedure, source set, method, tool, and scope.

It SHOULD identify:
- activity identity;
- target claim/evidence and exact subject scope;
- verifier or responsible process;
- method and version;
- tools and relevant versions;
- inputs and references;
- preconditions and limitations;
- start/completion time context, if known;
- result and supporting output evidence;
- whether the activity was complete, partial, interrupted, or inconclusive.

A verification activity is a historical event. A later tool or method may produce a different finding without erasing the earlier activity.

### 12.6 Finding

A **Finding** is the conclusion reported by an identified assessor or verification process about a defined claim and scope, based on stated evidence and method.

A Finding MUST:
- identify the claim or question assessed;
- state its exact scope;
- identify the evidence and method used;
- identify the assessor or process;
- state the result and limitations;
- preserve relevant time context;
- distinguish the assessor's conclusion from the underlying source assertions.

A Finding is not universal truth. Its authority is bounded by its method, evidence, competence, scope, and disclosure constraints.

### 12.7 Dispute and Correction Records

A **Dispute Record** records a challenge to a claim, evidence item, source attribution, finding, or relationship. It MUST identify what is challenged, who or what raised the challenge, the grounds where available, and the scope of the challenge.

A **Correction Record** records a correction, clarification, withdrawal, or reassessment of an earlier record. It MUST reference the affected record and preserve the prior content or a stable reference to it, subject to applicable lawful disclosure restrictions.

A dispute is not proof that the disputed claim is false. A correction does not automatically erase the earlier record.

## 13. Evidence classification and epistemic status

### 13.1 Claim categories

Implementations SHOULD distinguish at least:

| Category | Meaning |
|---|---|
| Source assertion | A proposition stated by its source, without independent confirmation implied. |
| Direct observation | A recorded observation by an identified observer or process, within a stated context. |
| Measurement | A result produced by a specified measurement procedure. |
| Inference | A conclusion derived from other claims or evidence; inference steps must be inspectable where feasible. |
| Evaluation | A judgment under an identified method or criteria. |
| Opinion / interpretation | An explicitly interpretive or subjective position. |
| Testimony / report | A statement by a person or participant, with attribution and corroboration limits. |
| Disputed claim | A claim for which a material challenge has been recorded. |
| Historical claim | A claim about a past state or event, including one no longer current. |

These categories are not a simple ranking from weak to strong. A direct observation may be inaccurate; a well-supported inference may be stronger than an isolated observation. Assessment must account for source, method, scope, and corroboration.

### 13.2 Evidence quality is multidimensional

Tessera MUST NOT compress evidence quality into one universal confidence number or a binary trusted/untrusted flag.

Where relevant, an assessment SHOULD consider separate dimensions:

- source attribution and identity assurance;
- directness and proximity to the claimed event;
- integrity and completeness of the retained evidence;
- method validity and reproducibility;
- temporal relevance and freshness;
- independence from other evidence;
- consistency with other observations;
- known conflicts, incentives, or limitations;
- scope match between evidence and claim;
- chain-of-custody continuity.

A domain MAY provide a summary assessment, but it MUST preserve the underlying dimensions and explain the summary basis. Numerical confidence scores are optional and require a documented methodology; they MUST NOT imply precision unsupported by evidence.

### 13.3 Evidence status vocabulary

At minimum, implementations must be able to express:

- submitted;
- captured;
- preserved;
- structurally validated;
- integrity checked;
- assessed;
- supports;
- contradicts;
- partially supports;
- inconclusive;
- disputed;
- superseded;
- corrected;
- withdrawn by source;
- expired or stale for a stated purpose;
- restricted;
- unavailable;
- unverifiable;
- invalid;
- not assessed.

These states are not interchangeable. For example, “preserved” describes retention, not truth; “integrity checked” describes byte consistency under a method, not authenticity; and “withdrawn by source” does not mean that the historical event never occurred.

## 14. Source identity, independence, and corroboration

### 14.1 Source attribution

A claim MUST retain the source that made it, as far as known. If the source is unknown, the record must say so.

A source's asserted identity, verified identity, control of an account/key, and authority to make a particular claim MUST be separate properties.

A valid signature or authenticated account may support attribution to a key/account or demonstrate control under defined conditions. It does not by itself prove:
- the truth of the signed statement;
- that the key holder is the real-world person or organization claimed;
- that the signer had authority over the subject;
- that the statement was authorized under the publisher's internal process;
- that the artifact is safe, lawful, or suitable.

### 14.2 Independence assessment

Two evidence items MUST NOT be counted as independent corroboration solely because they appear at different URLs, are stored by different providers, or are submitted by different accounts.

Where corroboration matters, the system SHOULD record relevant common dependencies, including:
- shared original source or upstream announcement;
- copied or syndicated text;
- common ownership, control, funding, or editorial authority;
- shared infrastructure, tooling, or data feed;
- common signing keys or identity administration;
- coordinated submission or operational control;
- shared measurement environment or dataset.

Independence is purpose-specific and may be unknown. The system MUST allow “independence not established” rather than assuming independence or assuming collusion.

### 14.3 Evidence duplication

Exact duplicate evidence may be physically deduplicated as an implementation optimization, but its distinct acquisition events, source references, timestamps, and custody paths MUST remain representable.

Multiple copies of one original claim do not become multiple independent sources. Reposting or mirroring may improve availability while adding no new corroboration.

## 15. Time, ordering, and historical context

Evidence may contain multiple distinct time concepts:

| Time concept | Meaning |
|---|---|
| Event time | When the source claims the underlying event occurred. |
| Assertion time | When a source says or publishes the claim. |
| Capture time | When evidence was acquired or observed by a participant. |
| Processing time | When a tool or process analyzed or transformed it. |
| Recording time | When the record was committed to a local or shared record system. |
| Publication time | When the record became available to a stated audience. |
| Validity interval | The period during which a claim is asserted to apply. |

Rules:

1. A timestamp MUST identify its meaning and source where known.
2. A source-asserted time MUST NOT be presented as independently verified time.
3. If time is unknown, approximate, disputed, or inferred, that status MUST be explicit.
4. Clock synchronization or timestamp service use does not create an infallible global ordering.
5. Causal ordering and record references SHOULD be preserved where available; timestamps alone MUST NOT be used to resolve every conflict.
6. Later discovery of earlier evidence may change an interpretation without changing the actual historical event time.
7. Expiry or staleness is purpose-specific. Old evidence may remain historically valuable even when it is no longer sufficient for a current operational decision.

**Open design decision:** the mechanism for trusted timestamping, ordering proofs, and cross-node causal history remains deferred.

## 16. Chain of custody and evidence processing

Where custody matters, each acquisition or transfer SHOULD record:
- prior evidence reference or source;
- receiving actor/process;
- transfer or capture method;
- time context;
- integrity check performed and result;
- transformations, normalization, extraction, redaction, or format conversion;
- tool and version used;
- custody gaps, failures, or uncertainty.

Original evidence SHOULD be retained separately from derived or processed representations when lawful and technically feasible.

A processed representation MUST reference its source and transformation history. It MUST NOT be presented as the untouched original.

If original evidence cannot be retained, the record MUST explain why, what was retained instead, and which verification capabilities were lost.

Chain of custody is evidence about handling history, not a guarantee that the original source was truthful.

## 17. Ownership and domain authority

The proposed ownership allocation is:

| Record / operation | Logical owner | Authority boundary |
|---|---|---|
| Generic Claim Record | D-09 Evidence, Knowledge & Evaluation | Registers attributed claims and their epistemic category; does not certify truth. |
| Evidence Record and evidence lineage | D-09 | Preserves evidence, source references, context, processing history, and limitations. |
| Source attribution assessment | D-09 for evidence context; D-03 for publisher identity/release context | Each finding is scoped to its domain; neither silently rewrites the other's record. |
| Publisher identity and key evidence | D-03 Identity, Provenance & Release Verification | Owns canonical publisher/release identity relationships and related verification findings. |
| Artifact integrity finding | D-03, consuming artifact bytes/observations from D-02/D-04 | Finding is bound to exact bytes, reference, method, and scope. |
| Generic research/evaluation finding | D-09 | Owns evaluation context, result record, limitations, and reassessment history. |
| Preservation/copy/retrieval observation | D-04 Storage, Replication & Retrieval | Owns operational observation; does not claim permanent availability. |
| Archive admission decision | D-01 Core Archive & Preservation | Owns admission decision and rationale; consumes evidence but does not rewrite source evidence. |
| Disclosure classification and authorization | D-08 Security, Privacy & Authorization | Owns handling policy/authorization decisions; does not alter the epistemic content of evidence. |
| Index projection of evidence | D-06 Discovery & Indexing | Owns its projection only; it is not canonical evidence or a verification authority. |

D-09 may organize and expose evidence about records owned elsewhere. It MUST NOT take over the canonical identity, admission, preservation, or authorization decisions of those domains.

An owner may reject malformed or unauthorized submissions under published rules. It MUST NOT suppress a materially relevant disagreement merely because the disagreement is inconvenient or challenges a prior finding. Any moderation or disclosure restriction must be separately attributable and reviewable under applicable policy.

## 18. Canonical operations and interface responsibilities

| Operation | Owner | Purpose | Required semantic result |
|---|---|---|---|
| RegisterClaim | D-09 | Register an attributed proposition. | Claim reference and source/epistemic category, or explicit validation/authorization outcome. |
| RegisterSource | D-09; D-03 for publisher identity | Register a source reference and known attribution context. | Source record with verified/claimed/unknown identity distinctions. |
| CaptureEvidence | D-09, with acquisition by responsible domain | Register evidence and its acquisition context. | Evidence reference, source, scope, and custody context. |
| LinkEvidence | D-09 | Link evidence to claims or records using typed relationships. | Attributed relationship; supports/contradicts is not inferred from mere attachment. |
| RecordProcessing | D-09 | Record extraction, redaction, conversion, or analysis of evidence. | New derived evidence reference and transformation lineage. |
| AssessClaim | Relevant domain assessor; D-09 for generic evidence assessment | Evaluate a claim within a defined scope. | Finding with evidence, method, assessor, limitations, and time context. |
| VerifyPublisherRelease | D-03 | Assess publisher/release authenticity evidence. | Scoped finding; source assertion remains unchanged. |
| VerifyArtifactIntegrity | D-03 | Assess exact artifact bytes against a reference. | Match/mismatch/partial/unknown/unverifiable result with method and scope. |
| RecordDispute | D-09, or owning domain for its decision records | Record a challenge and its grounds. | Dispute linked to the challenged record; no automatic invalidation. |
| RecordCorrection | Owning domain of corrected record; D-09 for generic evidence/claim records | Append correction or clarification. | New linked record; prior record remains historically accessible subject to disclosure. |
| ReassessFinding | Original or otherwise authorized assessor within relevant domain | Reassess using new evidence/method. | New finding linked to earlier finding, with reason for changed result. |
| EvaluateDisclosure | D-08 | Decide whether evidence or metadata may be disclosed for a purpose/audience. | Allowed, denied, redacted, or restricted outcome with policy basis and scope. |
| RetrieveEvidenceLineage | D-09, with source-domain references | Retrieve evidence, claim, source, and processing relationships. | Lineage view with gaps, restrictions, and unavailable references explicit. |

A generic evidence submission MUST NOT automatically trigger public disclosure, publisher verification, archive admission, or a positive finding.

## 19. Finding lifecycle and transitions

Findings are append-preserving records. Their operational relevance may change over time, but history remains available.

| Transition/action | Trigger | Authority | Preconditions | Side effects and evidence |
|---|---|---|---|---|
| Claim registered | Source submits a proposition | D-09 or relevant owning domain | Claim scope and source known or explicitly unknown | Append claim; no truth determination implied. |
| Evidence captured | Evidence acquired or submitted | Responsible acquisition domain; D-09 records evidence | Source and acquisition context captured as far as possible | Append evidence and custody context. |
| Evidence assessed | Review or verification requested | Competent assessor under relevant domain rules | Claim/question, scope, method, and inputs defined | Append verification activity and finding. |
| Dispute opened | Material challenge submitted | D-09 or relevant record owner | Target record and challenge context identified | Append dispute; prior status not silently erased. |
| Correction issued | Error, omission, or new context established | Owner of corrected record | Affected record and reason identified | Append correction and relationship to prior record. |
| Finding superseded | New assessment replaces an earlier operational conclusion | Authorized assessor/domain | New finding references prior finding and explains changed basis | Mark relationship as superseding; retain both findings. |
| Source withdraws claim | Source requests withdrawal or retracts statement | Source may issue withdrawal; record owner records it | Source attribution and target claim identified | Append withdrawal assertion; do not erase captured historical claim. |
| Evidence becomes stale for purpose | Relevant time/conditions change | Consuming policy/assessor | Purpose and freshness criteria specified | Derived stale status; original evidence remains intact. |
| Disclosure restricted or changed | Policy, consent, legal constraint, or security review | D-08 under applicable governance | Scope, basis, affected audience, review/expiry conditions identified where possible | Update disclosure decision, not underlying truth claim. |

No transition from “disputed” to “false” or “verified” may occur merely because a timer expires or a participant count changes. The relevant evidence and assessment basis must be recorded.

## 20. Conflict and disagreement handling

The system MUST support concurrent, materially different claims and findings.

Examples:

1. **Publisher vs. independent verifier:** retain the publisher assertion and verifier finding separately. A verification finding may challenge the assertion but does not rewrite it.
2. **Conflicting publisher sources:** preserve both source claims, their acquisition context, and the unresolved conflict.
3. **Compromised key discovered later:** retain earlier signatures and verification history; append the compromise disclosure and reassess affected claims with the relevant time uncertainty.
4. **Different methods, different findings:** preserve each method, scope, inputs, and limitations. Do not average incompatible findings into a universal answer.
5. **Copied reports:** record shared origin where known; do not count copies as independent corroboration.
6. **Disputed source identity:** retain the source's claimed identity separately from the assessed identity and the basis for that assessment.
7. **Conflicting timestamps:** preserve each time assertion and source. Do not choose the earliest/latest timestamp without a defined evidentiary rule.
8. **Correction disputed:** preserve the original record, correction, and challenge to the correction; expose the unresolved state.
9. **Evidence unavailable:** retain the reference and historical acquisition/availability facts; mark current retrieval as unavailable rather than treating the evidence as nonexistent.
10. **Confidential evidence:** disclose only what policy permits; do not manufacture a public verification claim that overstates what independent readers can inspect.

A summary view MAY identify a currently preferred finding for a specified purpose, but MUST state who selected it, under which policy/method, when, and which material disagreements remain.

## 21. Privacy, confidentiality, and disclosure

1. Evidence retention and evidence disclosure are separate decisions.
2. Public artifact identity or public claim existence does not make all supporting evidence public.
3. Personal data, confidential sources, credentials, private URLs, and legally restricted materials MUST be protected by scoped disclosure controls.
4. A restricted evidence record SHOULD expose a non-sensitive reference, restriction status, and reason category where policy permits, without exposing protected content.
5. Redaction MUST be recorded as a transformation that produces a derived representation; the redacted copy MUST NOT be mistaken for the original.
6. Disclosure decisions MUST identify the audience, purpose, scope, policy basis, and review/expiry conditions where applicable.
7. A disclosure restriction MUST NOT silently rewrite the underlying historical assertion or imply that the evidence never existed.
8. The system must not promise recall of evidence already copied to independent participants. Retention, access, and distribution controls must be described honestly.
9. Access to evidence must be authorized independently of the ability to discover that a claim or record exists.
10. Exported evidence packages MUST preserve disclosure labels and limitations so that export does not silently widen access.

## 22. Partial, unavailable, and failure semantics

Required examples include:

- A source page disappears after capture: the retained capture and acquisition context remain; current source availability is marked unavailable.
- A signature is valid for a key but the key's real-world owner is unknown: key-level verification may succeed while publisher identity remains unknown.
- A source cannot be authenticated: the claim may still be recorded with unverified attribution.
- A tool crashes after processing some evidence: completed outputs and unprocessed items are reported separately; no complete assessment is implied.
- A verifier lacks the original bytes: the result is inconclusive or not assessed, not a successful integrity verification.
- A chain-of-custody link is missing: the gap is explicit; downstream readers can decide whether the evidence remains useful.
- Two reports derive from one upstream source: both may be retained, but their shared dependency is recorded where known.
- A correction references unavailable evidence: correction status remains pending or insufficiently supported as appropriate.
- A restricted source cannot be shown to a public reader: the public view must not imply that the reader independently inspected it.
- A request to disclose evidence is denied: denial does not delete the evidence or alter the underlying claim.
- A timeout occurs during evidence registration: clients resolve the operation outcome by operation reference before retrying.
- A processing tool is later found defective: affected findings are marked for reassessment; prior findings remain part of the historical record.

## 23. Required conformance cases

An implementation conforming to this contract must demonstrate at least:

| Case | Expected behavior |
|---|---|
| Publisher asserts a release | Record as source assertion; do not label independently verified by default. |
| Valid signature from unknown key owner | Key-level result separated from real-world publisher identity. |
| Matching digest | Integrity finding only; no automatic authenticity or rights conclusion. |
| Multiple sites repeat one announcement | Shared origin retained; not counted as independent corroboration. |
| Independent sources disagree | Both claims retained with source attribution and conflict visible. |
| Evidence is copied or transformed | Original/source lineage and processing steps retained. |
| Source disappears | Historical evidence remains; current source availability is separate. |
| Evidence is stale for a current decision | Mark stale for that purpose without deleting historical value. |
| Verifier changes method | New verification activity/finding; old result retained. |
| Finding is challenged | Dispute record created; challenge does not automatically invalidate finding. |
| Claim is corrected or withdrawn | Append correction/withdrawal; original assertion remains historically represented. |
| Evidence is confidential | Disclosure restricted independently of evidence retention and claim existence. |
| Redacted evidence is exported | Redaction recorded as a derived representation, not the original. |
| Timestamp source is untrusted | Time remains source-asserted or uncertain, not promoted to verified time. |
| Custody gap exists | Gap is explicit; no false complete chain claim. |
| Tool later found defective | Affected findings can be identified and reassessed without erasing history. |
| Index republishes a finding | Index references the canonical finding and its freshness; it does not become its owner. |
| Compromised source/key reported | Historical signatures/claims retained and affected scope reassessed. |

## 24. Traceability

This contract primarily supports:

- **EVD-001:** distinguish observations, source assertions, inferences, evaluations, opinions, and disputes.
- **EVD-002:** preserve source, context, time, processing history, and limitations.
- **EVD-003:** append corrections and reassessments without silent replacement.
- **EVD-004:** link evaluation results to exact model/version, method, data, environment, configuration, and conditions.
- **EVD-005:** preserve conflicting, negative, inconclusive, and minority findings without implying endorsement.
- **EVD-006:** distinguish confirmed, declared, inferred, possible, unknown, and disputed training-data provenance and contributor-rights relationships.
- **EVD-007:** preserve model behavior and service evolution history.
- **IDV-002 / IDV-003 / IDV-004 / IDV-006:** separate integrity from authenticity and rights; retain source, scope, time, status, conflicts, and key-transition evidence.
- **SEC-004 / SEC-005 / SEC-006 / SEC-007:** privacy-preserving participation, restricted evidence, honest failure reporting, and historical cryptographic evidence.
- **ARCH-005 / ARCH-006:** retain historical records, corrections, evidence, rationale, and uncertainty.
- **GOV-004 / GOV-006:** reviewable material decisions and versioned historical policy context.
- **EXE-002 / EXE-003 / EXE-005:** preserve execution context, reproducibility distinctions, and provider-claim limitations.

No new requirement identifiers are introduced here. Any new requirement proposal must be reconciled against the existing matrix and the threat-model additions before IDs are assigned.

## 25. Cross-domain interaction flow

A representative publisher-release verification flow is:

1. D-02 captures the submitted release page, manifest, artifact occurrences, and acquisition context.
2. D-03 resolves publisher, model, version, and artifact identities without treating supplied names as proof.
3. D-09 registers source claims and evidence records, preserving their origin and processing history.
4. D-03 performs the scoped publisher/release and artifact-integrity assessments within its responsibility.
5. D-09 links the evidence, verification activities, findings, and any independent corroboration or dispute.
6. D-08 evaluates which evidence and metadata may be disclosed to each audience.
7. D-06 may publish an index projection that references the canonical claims/findings and their freshness.
8. D-01 may consume the relevant evidence and findings in an admission decision, without rewriting them.
9. Later corrections, key-compromise disclosures, or new evidence append new records and trigger scoped reassessment where warranted.

The generic evidence layer MUST NOT become a hidden global trust oracle. Each finding remains attributable to its assessor and domain.

## 26. Open design and technical decisions

The following remain open:

- canonical evidence and claim identifier formats;
- evidence graph representation and query semantics;
- signature, attestation, and key-transparency formats;
- timestamping and causal-ordering mechanisms;
- source reputation and trust assessment methodology;
- quantitative confidence models, if any;
- evidence retention periods and jurisdiction-specific policy;
- privacy-preserving proofs and selective disclosure mechanisms;
- evidence packaging and portable export format;
- independent-verifier accreditation, if any, and how conflicts of interest are represented;
- exact policy for disputed publisher identity and compromised keys;
- rules for when an evidence item may be replicated publicly versus retained in restricted form.

These decisions require dedicated trade-off analysis. No particular trust framework, identity provider, timestamp authority, consensus mechanism, or cryptographic technology is selected.

## 27. Status and limitations

This contract defines an initial technology-neutral semantic baseline for claims, evidence, provenance, verification, disputes, corrections, and disclosure. It is not a legal evidentiary standard, a guarantee that a claim is true, or proof that any verifier or evidence-processing implementation is trustworthy.

The next contract is **Archive Admission**, which will define how the Core Model Collection and Historical Registry consume these records while keeping curation authority separate from source claims, verification findings, preservation observations, and rights decisions.


# Contract 3 — Archive Admission

## 28. Purpose and scope

This contract defines how Tessera decides whether a candidate belongs in either of its two complementary archival collections:

- **Core Model Collection:** the collection of model artifacts Tessera has accepted for preservation, with an explicitly recorded preservation scope.
- **Historical Registry:** the collection of historically significant model/version records for which the relevant files are not preserved by Tessera, cannot be acquired, or cannot be redistributed by Tessera under the applicable conditions.

The contract specifies candidate submission, eligibility assessment, review, decision authority, decision outcomes, rationale, reassessment, public-download consequences, and the relationship between admission and other independent status dimensions.

Archive admission is a curation decision. It is not a cryptographic verification result, a storage receipt, a rights grant, a safety certification, a quality ranking, or proof of current availability.

This is a technology-neutral semantic contract. It does not select a governance implementation, review platform, voting mechanism, database, protocol, or storage provider.

## 29. Accepted strategic constraints

The contract preserves the following accepted directions:

1. Core Model Collection and Historical Registry are distinct but complementary archival outcomes.
2. The Core Model Collection contains artifacts Tessera actually preserves; a registry record must not imply possession of files that are not retained.
3. The archive should represent historically significant and ecosystem-representative models, not only recent, popular, commercially prominent, or trending models.
4. Active & Trending discovery and Historical & Representative curation are complementary, not competing definitions of archival value.
5. Candidate discovery may be broad and multi-source, but admission requires a documented assessment.
6. In the initial operating phase, the designated Tessera archive-curation authority leads and owns the final admission decision. Community participants may submit candidates, evidence, corrections, and recommendations, but do not automatically acquire final admission authority.
7. Admission criteria should be published and consistently applied, while human judgment and portfolio-level stewardship remain necessary.
8. Admission to the Core Model Collection automatically carries the policy consequence of public download availability, subject to separately represented rights, legal, privacy, and security constraints. It does not require a second discretionary administrative approval merely to enable download.
9. This automatic consequence applies to Core admission only; it does not apply to every upload, intake submission, or arbitrary platform artifact.
10. Historical Registry inclusion does not imply that model files are retained or redistributable.
11. Publisher disappearance, end of support, inactivity, successor release, or model age may inform risk or historical significance, but does not automatically trigger admission or transfer rights.
12. No automatic deletion or removal occurs merely because a model is old, inactive, superseded, unpopular, or no longer supported.
13. Admission decisions and their evidence, rationale, uncertainty, conflicts, and later reassessments remain historically traceable.
14. Archive admission is separate from preservation continuity, current retrievability, artifact integrity, publisher authenticity, rights, execution, and discovery ranking.
15. The Core Archive must not depend on revenue or success from the optional execution ecosystem.

## 30. Admission concepts and record types

### 30.1 Archive Candidate

An **Archive Candidate** is a model, version, release, or historically relevant model record submitted or identified for possible inclusion in one of the archival collections.

A candidate is not an admitted archive record. Candidate existence does not imply eligibility, completeness, authenticity, rights, or preservation.

A Candidate SHOULD reference:
- model and version identities, where resolved;
- relevant release and artifact references;
- source and discovery context;
- submitter or discovering process, if known;
- candidate collection(s) under consideration;
- known historical or ecosystem significance;
- known preservation-loss risk or urgency evidence;
- available manifests and completeness assessments;
- evidence, provenance, rights, privacy, and security references;
- unresolved identity, source, or scope questions.

### 30.2 Eligibility Assessment

An **Eligibility Assessment** records whether a candidate satisfies the published baseline conditions for consideration in a specific collection.

Eligibility is a gate to review, not a decision to admit. A candidate may be:
- eligible for Core Model Collection consideration;
- eligible for Historical Registry consideration;
- eligible for both, with separate scopes;
- ineligible under the current published criteria;
- pending further evidence;
- not assessable due to insufficient information.

The assessment MUST identify the criteria and policy version applied. It MUST NOT convert an unknown or missing fact into a positive assumption.

### 30.3 Portfolio Assessment

A **Portfolio Assessment** evaluates the candidate's contribution to the archive as a whole, including historical coverage, ecosystem representation, diversity, significance, redundancy, and opportunity cost.

It is distinct from individual technical eligibility and from popularity metrics.

A Portfolio Assessment MAY consider:
- historical significance and role in model evolution;
- representative coverage of architectures, methods, communities, and use cases;
- geographic, linguistic, and cultural representation;
- underrepresented research or developer communities;
- contribution to understanding failures, negative results, or abandoned approaches;
- current ecosystem relevance and likely future research value;
- availability of equivalent historical records;
- expected preservation cost and sustainability;
- risk of permanent loss and feasibility of preservation;
- whether a candidate fills a meaningful gap or creates unjustified duplication.

No single score is required. If a scoring or ranking method is used, its dimensions, weights, limitations, and policy version MUST be recorded. A portfolio score MUST NOT silently replace the curator's documented reasoning.

### 30.4 Admission Review

An **Admission Review** is a scoped review of a candidate, its evidence, assessments, conflicts, and collection fit.

It SHOULD record:
- candidate and target collection;
- reviewer or review process;
- applicable criteria/policy versions;
- evidence and assessments considered;
- conflicts, missing information, and dissent;
- review outcome and rationale;
- any conditions, limitations, or follow-up requirements;
- time context.

### 30.5 Admission Decision

An **Admission Decision** is the authoritative, attributable decision to admit, decline, defer, or otherwise dispose of a candidate for a stated collection and scope.

The decision MUST identify:
- decision identity;
- exact candidate and target collection;
- decision-maker or authorized process;
- authority/policy basis;
- criteria and policy versions;
- evidence and assessment references;
- decision outcome;
- rationale and material uncertainty;
- conditions and scope;
- decision time context;
- public disclosure classification;
- correction, appeal/review, or supersession relationships where applicable.

### 30.6 Archive Record

An **Archive Record** is the persistent record of the candidate's relationship to one collection and its decision/history.

A single model may have:
- a Core Model Collection record for artifacts actually accepted for preservation; and
- a Historical Registry record for historical metadata or evidence beyond the preserved artifact scope.

These records MUST NOT be collapsed into one ambiguous status.

The record SHOULD identify:
- archive record identity;
- collection type;
- referenced model/version/artifact identities;
- exact included and excluded scope;
- admission decision reference;
- preservation-intent and preservation-observation references, where relevant;
- registry-only limitations, if applicable;
- rights and disclosure references;
- status history and reassessments.

### 30.7 Admission Policy Version

An **Admission Policy Version** records the published criteria and procedural rules applied to a decision.

Historical decisions MUST retain the policy version that governed them. A later policy revision does not silently change the basis or validity history of prior decisions.

## 31. Two collections, distinct promises

### 31.1 Core Model Collection

Admission to the Core Model Collection means:

1. Tessera has accepted a defined preservation scope for the identified model/version/artifacts.
2. The accepted artifacts are intended to be preserved under the archive's stated preservation policy.
3. The archive record identifies what is included and what is not included.
4. The collection's public-download policy is triggered by admission, subject to separately identified rights, legal, privacy, and security constraints.
5. The admission decision does not prove that all copies are currently retrievable or that preservation will succeed indefinitely.
6. The admission decision does not certify model safety, scientific quality, publisher authenticity, or execution behavior.
7. The admission decision does not automatically admit every derivative, later version, associated dataset, or future release.

The Core Model Collection is not a generic upload destination. An uploaded artifact remains an intake submission until a separate admission decision is made.

### 31.2 Historical Registry

Historical Registry inclusion means:

1. Tessera considers the model/version historically significant enough to retain a structured historical record.
2. The registry may retain metadata, provenance, publication history, release references, available fingerprints, contextual evidence, and known relationships.
3. The registry record MUST clearly state whether files are not retained, unavailable, not acquired, restricted, or otherwise outside Tessera's preservation scope.
4. Registry inclusion does not imply that Tessera possesses, verifies, preserves, hosts, or can redistribute model files.
5. A reference URL or external copy does not become a Tessera-preserved copy merely because it is listed.
6. If a file later becomes eligible and is actually admitted to Core, the historical record remains and is linked to the new Core admission record.

Historical Registry inclusion is not a lesser or failed version of Core admission. It serves a different preservation purpose: preserving the historical record when preserving or redistributing the files is not possible or appropriate.

### 31.3 Dual representation

A model may be represented in both collections where the scopes differ. For example, Tessera may preserve one release in Core while retaining a Historical Registry record about an earlier release whose files are unavailable.

The relationship MUST be explicit. A Core record must not retroactively imply that all historical releases are preserved.

## 32. Eligibility and review dimensions

The following are proposed assessment dimensions. They are not a rigid universal scorecard, and not every dimension applies equally to both collections.

### 32.1 Identity and scope

- Is the model/version/release identity sufficiently resolved?
- Are aliases, forks, derivatives, and publisher relationships represented without unjustified merging?
- Is the intended preservation or registry scope explicit?
- Are artifacts and components distinguishable from external dependencies?

Unresolved identity does not always require rejection. It may justify a pending decision or a carefully scoped Historical Registry entry that explicitly records uncertainty.

### 32.2 Historical and ecosystem significance

- Does the candidate represent an important stage, technique, architecture, event, or contribution?
- Does it help document the evolution of the ecosystem?
- Does it preserve a historically important failure, abandoned direction, negative result, or technical limitation?
- Does it contribute to geographic, linguistic, cultural, or community representation?
- Does it fill a gap in the archive's current coverage?

Popularity, download counts, social attention, or commercial prominence may be contextual evidence, but MUST NOT be the sole or dominant proxy for historical significance.

### 32.3 Preservation value and loss risk

- Are original files or primary records at risk of disappearing?
- Is the source still available and independently corroborated?
- Are there independent copies or archival records?
- Is the candidate technically preservable within a defined scope?
- Would preserving it materially reduce a documented historical or ecosystem gap?

Publisher inactivity or disappearance may increase concern about loss, but does not automatically establish urgency, eligibility, or rights.

Urgency SHOULD be based on credible evidence of a time-sensitive loss risk, not inactivity alone.

### 32.4 Artifact completeness and technical feasibility

For Core admission, assess:
- artifact identity and fingerprint evidence available;
- manifest and component completeness;
- missing, external, unavailable, restricted, or unknown dependencies;
- whether the scope can be preserved and independently checked;
- security inspection status and parser limitations;
- whether required transformations are necessary and, if so, whether originals can also be retained.

A technically incomplete package may still be historically significant. It may be declined for Core admission in its current scope, admitted with an explicit partial scope if policy allows, or represented in the Historical Registry. The decision and its rationale must make the distinction clear.

### 32.5 Rights, legal, privacy, and disclosure review

The review must consider available rights and restriction evidence without pretending to make unknown rights known.

It MUST distinguish at least:
- permission to retain a copy;
- permission to make a copy available for public download;
- permission to redistribute or mirror;
- permission to transform or create derivatives;
- permission to execute or provide hosted inference;
- restrictions on metadata or supporting evidence disclosure;
- privacy and personal-data constraints;
- jurisdictional or legal restrictions.

These are separate dimensions. A license claim is evidence, not an automatic legal conclusion. Public availability at the source is not redistribution permission.

A candidate with unresolved redistribution rights MUST NOT be treated as freely redistributable. If it cannot meet the Core public-download consequence, the archive may consider a Historical Registry record or a separately scoped restricted record under policy; it must not mislabel that outcome as ordinary Core admission.

### 32.6 Security and integrity review

Review may consider:
- malicious or malformed package risks;
- integrity reference and verification findings;
- publisher/release authenticity evidence;
- supply-chain concerns;
- known malicious content or deceptive packaging;
- sensitive embedded data or secrets;
- limits of static inspection.

Admission is not a safety certification. A risk may be disclosed and managed under published policy; the decision must not imply that all future use is safe.

### 32.7 Portfolio and sustainability

The decision may consider:
- current collection coverage and redundancy;
- expected storage, bandwidth, and verification cost;
- long-term funding and operational feasibility;
- independent replication opportunities;
- whether preservation can be scoped sustainably without undermining the Core Archive.

Cost is a legitimate constraint but MUST NOT become a hidden popularity filter or grant funders control over admission. Funding or sponsorship may provide evidence or resources, but MUST NOT purchase a guaranteed admission decision or privileged deletion authority.

## 33. Admission authority and separation of powers

### 33.1 Initial decision authority

For the initial operating phase:

- D-01 owns the canonical archive admission decision and archive record.
- The designated Tessera archive-curation authority makes the final decision under published criteria and documented process.
- D-02 supplies intake, package, and completeness records.
- D-03 supplies identity, publisher, release, and integrity-related verification records within its domain.
- D-04 supplies storage, copy, and retrieval observations; these do not decide admission.
- D-09 supplies historical, research, contextual, and evidence records.
- D-08 supplies scoped authorization and disclosure determinations.
- D-11 owns institutional/governance policy records and may establish or revise the governance framework, but must not silently rewrite an individual archive decision or gain an unrestricted content-erasure power.
- D-06 may expose an admission projection but is never the admission authority.

Community members, independent researchers, publishers, and operators MAY submit candidates, evidence, corrections, and review requests. Such participation does not automatically grant decision authority.

### 33.2 Authority is scoped

A decision-maker's authority must be scoped by:
- collection;
- candidate and version/artifact scope;
- applicable policy version;
- decision type;
- time/authorization validity;
- conflict-of-interest constraints.

Authentication alone does not authorize admission. A storage operator, index maintainer, funder, publisher, or Hub administrator cannot admit or remove an archive record merely through control of infrastructure or presentation.

### 33.3 Conflicts of interest

Where a material conflict of interest is disclosed or established under applicable governance policy:
- the conflict and its scope SHOULD be recorded;
- the affected decision-maker SHOULD recuse from that decision;
- any replacement authority must be designated through the established process;
- the decision record should disclose the recusal and replacement process to the extent permitted.

This contract does not define the full investigation or governance procedure; it consumes the applicable governance records.

### 33.4 No hidden emergency override

No interface or operational role may silently bypass the admission authority and history requirements through an undocumented emergency flag or unrestricted administrator override.

A security or legal restriction may affect disclosure or distribution under a separately defined authority. It does not silently rewrite the historical fact that an admission decision was made.

## 34. Admission decision outcomes

A decision MUST use an explicit outcome and scope. Suggested outcomes include:

| Outcome | Meaning |
|---|---|
| Admitted to Core | The identified scope is accepted into the Core Model Collection, triggering the public-download policy subject to separately recorded constraints. |
| Included in Historical Registry | The historical record is accepted; no implication of retained or redistributable files. |
| Admitted to both (scoped) | Separate Core and Historical Registry records/scopes are created with explicit relationships. |
| Deferred / Pending | A decision is not yet made because specified evidence, rights clarification, review, or operational conditions remain unresolved. |
| Declined | The candidate is not admitted to the specified collection under the stated policy and rationale. |
| Partially admitted | Only explicitly identified artifacts, components, or version scope are admitted; exclusions are recorded. |
| Withdrawn by submitter | The submitter withdraws their request; this does not erase evidence or prevent independent historical consideration where policy permits. |
| Superseded decision | A later decision changes the current disposition for a stated scope; the earlier decision remains in history. |

A decision outcome MUST NOT use ambiguous labels such as “approved” without naming the collection and consequence.

Declined or deferred candidates may be reconsidered when material new evidence, rights information, artifact availability, or policy changes arise.

## 35. Canonical operations and interface responsibilities

| Operation | Owner | Purpose | Required semantic result |
|---|---|---|---|
| SubmitArchiveCandidate | D-01, accepting submissions from authorized clients/sources | Create a candidate for a stated collection/scope. | Candidate reference and intake/review state; no admission implied. |
| RegisterCandidateEvidence | D-09 or relevant evidence-owning domain | Attach source-attributed evidence and context. | Evidence references; no automatic eligibility or decision. |
| AssessEligibility | D-01 using D-02/D-03/D-08/D-09 inputs | Evaluate published baseline criteria. | Eligible, ineligible, pending, or not assessable with criteria/version. |
| AssessPortfolioFit | D-01 | Evaluate contribution and opportunity cost relative to the archive portfolio. | Scoped assessment with rationale and uncertainty. |
| RequestAdmissionReview | D-01 | Initiate formal review for a candidate. | Review record and responsible authority. |
| RecordAdmissionDecision | D-01 | Commit an authorized disposition. | Immutable-in-history decision reference, outcome, scope, policy, rationale, evidence. |
| CreateArchiveRecord | D-01 | Create Core and/or Historical Registry record from a decision. | Explicit collection record and included/excluded scope. |
| RequestReassessment | D-01 | Request review based on new evidence, correction, changed conditions, or policy. | Reassessment case linked to prior decision. |
| RecordAdmissionReassessment | D-01 | Append a new decision or reaffirmation. | New decision linked to prior history; no silent overwrite. |
| GetArchiveRecord | D-01 | Retrieve canonical archive record and decision history. | Authoritative record with separate status dimensions and freshness. |
| PublishAdmissionProjection | D-06 | Expose a searchable view of canonical admission records. | Derived projection referencing decision and archive record versions. |

A client MAY submit a candidate without being able to decide it. A successful submission response MUST NOT be displayed as admission.

## 36. Admission lifecycle and transitions

The lifecycle below is proposed semantic behavior. A concrete implementation may use different internal workflow states if it preserves the same distinctions.

| Transition/action | Trigger | Authority | Preconditions | Side effects and evidence |
|---|---|---|---|---|
| Candidate identified | Monitoring, community submission, publisher submission, or curator discovery | D-01 records candidate; source remains attributed | Sufficient reference to identify what is proposed, or explicitly unresolved state | Append candidate and discovery/source context. |
| Eligibility assessed | Initial screening | D-01 under published criteria | Target collection and policy version identified | Append assessment and missing-evidence list. |
| Review opened | Candidate passes screening or requires judgment | D-01 | Review scope, reviewer authority, and conflicts considered | Append review record and evidence set references. |
| Additional evidence requested | Material uncertainty or missing records | D-01/reviewer within authority | Specific question and evidence need stated | Append request; candidate remains pending. |
| Portfolio assessment completed | Candidate's collection contribution evaluated | D-01 | Relevant portfolio snapshot/context and criteria identified | Append assessment; no decision implied. |
| Decision recorded | Review reaches disposition | Authorized archive-curation authority | Authority, scope, policy, rationale, evidence, rights/disclosure conditions recorded | Append Admission Decision. |
| Core archive record created | Core admission decision | D-01 | Exact artifact/version scope and public-download consequence evaluated | Create Core record; trigger download-policy state subject to separately recorded constraints. |
| Historical registry record created | Historical Registry decision | D-01 | Historical scope and file-retention limitations explicit | Create Registry record with no false file availability implication. |
| Decision deferred | Evidence/rights/review incomplete | Authorized archive-curation authority | Reason and required next conditions identified | Append pending disposition; no admission implied. |
| Decision declined | Criteria not met or risk/feasibility/portfolio rationale | Authorized archive-curation authority | Reason, scope, policy version, and material uncertainty recorded | Append decline; reconsideration remains possible. |
| Reassessment opened | New evidence, correction, key compromise, rights change, artifact recovery, or policy revision | D-01 or authorized requestor | Prior decision and reassessment trigger identified | Append reassessment case. |
| Decision reaffirmed or changed | Reassessment completed | Authorized archive-curation authority | New evidence and effects on prior scope considered | Append new decision; prior decision remains. |
| Registry record linked to Core | Files later acquired and admitted | D-01 | New Core decision exists; exact scope linked | Retain registry history and link new Core record. |

A state transition MUST be recorded only after its preconditions and authority are checked. A failed review or unavailable dependency must not create an admission decision by implication.

## 37. Public download consequence and rights separation

### 37.1 Core admission triggers public-download policy

The accepted strategic rule is that Core admission automatically triggers public download availability under the archive's published policy, without a second discretionary administrative approval.

The contract interprets this as follows:

1. The admission decision includes an explicit Core scope and records the public-download consequence.
2. The system MUST NOT create a hidden second curator approval gate after Core admission merely to decide whether the admitted artifacts may be downloaded.
3. The policy consequence applies only to the admitted Core scope, not to every artifact associated with the model or to every upload.
4. The consequence is subject to separately represented rights, legal, privacy, and security restrictions established under the applicable policy.
5. If a required restriction makes public download impermissible or unresolved, the candidate cannot be represented as ordinarily public-download-enabled Core admission. The decision must be deferred, declined, or explicitly scoped under a published restricted-case policy.
6. A public-download state is not proof that every independent mirror or provider currently serves the artifact.
7. The Hub is one access interface, not the exclusive authority or sole distribution path.

### 37.2 Rights dimensions remain independent

The archive decision MUST NOT infer any of the following from admission alone:
- legal ownership;
- license validity;
- permission to modify;
- permission to redistribute outside the stated archive policy;
- permission to use for commercial purposes;
- permission to execute or host inference;
- permission to publish supporting private evidence.

Rights assertions are separately owned/evidenced and may be unknown, conflicting, scoped, or jurisdiction-dependent.

### 37.3 Later rights or legal changes

If new evidence indicates that public download may be restricted:
- D-08 evaluates and records the applicable access/disclosure restriction under its authority;
- D-01 records the impact on the archive record and any reassessment;
- the historical admission decision remains visible as a historical decision;
- the current access state is represented separately from the historical decision;
- independent copies cannot be promised to be recalled or deleted.

The contract does not define a universal legal takedown mechanism or guarantee that every independent node can enforce the same restriction. That limitation must be disclosed honestly.

## 38. Separation from preservation, integrity, provenance, discovery, and execution

Admission is one axis among several independent axes.

| Dimension | Owning domain | What it answers | What admission does not prove |
|---|---|---|---|
| Archive admission | D-01 | Was this scope accepted into Core or Historical Registry? | File integrity, current availability, legality, safety, or execution success. |
| Artifact identity | D-03 | Which model/version/artifact is referenced? | Authenticity or preservation. |
| Publisher/release authenticity | D-03 | What evidence supports the claimed origin? | Truth of every publisher statement or safety. |
| Artifact integrity | D-03, using D-02/D-04 evidence | Do these exact bytes match a stated reference under a method? | Publisher identity, rights, or completeness. |
| Package completeness | D-02 | Which components are present/missing relative to a scope/criteria? | Runtime compatibility or all possible dependencies. |
| Rights and disclosure | D-08, with evidence from D-09 | What may be retained, accessed, downloaded, redistributed, transformed, or executed? | Archive admission or integrity. |
| Preservation copies | D-04 | What copies have been declared, observed, checked, or retrieved? | Permanent survival. |
| Discovery projection | D-06 | How can users find and compare records? | Canonical admission or preservation authority. |
| Execution | D-10 | What happened when exact artifacts were run under a stated environment? | Archive admission, reproducibility, or general safety. |

A Core record may therefore be admitted while current retrieval is degraded, provided the admission decision's scope and preservation intent remain accurately represented. Conversely, a fully retrievable public artifact may remain outside Core because it has not been admitted.

## 39. Conflict, reassessment, and correction

### 39.1 Conflicting evidence

Conflicting evidence MUST be retained with source attribution and scope. The admission authority may decide under published criteria despite unresolved uncertainty, but MUST document:
- which conflict remains unresolved;
- why it does or does not prevent the decision;
- what assumptions or limitations affect the outcome;
- whether reassessment is warranted if new evidence appears.

### 39.2 Policy changes

A new admission policy version applies according to its stated effective scope. It does not silently rewrite old decisions. Reassessment may be initiated where policy explicitly requires or where a material change justifies it.

### 39.3 Decision correction

An erroneous decision is corrected through a new linked decision/correction record. The prior decision remains historically represented, including its policy basis and known rationale, subject to disclosure constraints.

### 39.4 Appeal and review

A request for review or appeal is a request to reconsider under the applicable governance process. It does not automatically suspend, reverse, or erase the original decision. The result and authority of the review must be recorded separately.

### 39.5 No automatic deletion

No admission lifecycle operation may be interpreted as a global delete command for independently held copies. A Core record may have its current access or preservation state changed under applicable policy, but the historical admission record and independent-copy limitations remain explicit.

## 40. Partial, unknown, and failure semantics

Required behavior includes:

- Candidate identity is ambiguous: register an unresolved candidate or request clarification; do not merge it with a similarly named model.
- Candidate evidence is incomplete: record pending or not-assessable status; do not infer eligibility.
- Rights are unknown: do not infer public redistribution permission from source availability.
- Some artifacts are complete and others missing: allow a scoped partial decision only if published policy permits and exact inclusions/exclusions are recorded.
- A model is historically important but files cannot be preserved: consider Historical Registry without implying file possession.
- A candidate is popular but has no demonstrated historical/portfolio value: popularity alone does not compel admission.
- Publisher disappears: record source availability and potential loss risk; do not infer rights or auto-admit.
- Storage provider reports a copy: treat as a storage observation, not admission or proof of retrievability.
- Integrity check fails: preserve the finding and determine whether it blocks or qualifies the proposed Core scope; do not silently replace the reference bytes.
- Admission review service is unavailable: retain pending state; do not treat timeout as approval.
- Decision commit times out: resolve outcome by operation reference before retrying to avoid duplicate or contradictory decisions.
- Index is stale: expose stale projection; canonical archive decision remains authoritative.
- New rights restriction appears after admission: record a scoped current access restriction and reassessment; do not rewrite the historical decision.
- Curator conflict of interest is identified: record recusal/reassignment under governance policy; do not allow an unauthorized replacement to decide.
- Community recommendations conflict: preserve material evidence and dissent; decision authority remains as defined for the phase.
- A prior decline is reconsidered after new files become available: create a new review and decision linked to the prior outcome.

## 41. Required conformance cases

An implementation conforming to this contract must demonstrate at least:

| Case | Expected behavior |
|---|---|
| New upload submitted | Intake/candidate only; not automatically Core admission. |
| Core admission decision recorded | Core archive record created for explicit scope; public-download policy consequence recorded without a second discretionary gate. |
| Historical Registry inclusion | Registry record clearly states no implication of retained or downloadable files. |
| Model in both collections | Separate linked records with distinct scopes. |
| Public model not admitted | Remains outside Core despite source availability and download popularity. |
| Publisher disappeared | Loss-risk evidence may be recorded; no automatic rights transfer or admission. |
| Popularity high, significance unclear | Popularity alone does not force admission. |
| Historically significant model files unavailable | Registry inclusion may be decided without claiming file preservation. |
| Partial artifact package | Exact partial scope and omissions disclosed; no blanket completeness claim. |
| Unknown redistribution rights | No ordinary public-download-enabled Core admission is inferred. |
| Conflicting authenticity evidence | Decision references both sides and documents unresolved uncertainty. |
| Integrity mismatch | Mismatch finding remains separate; no majority-vote replacement of reference fingerprint. |
| Storage receipt only | Does not prove Core admission or current retrievability. |
| Admission policy changes | Prior decision retains original policy version; new review is explicit. |
| Candidate declined then new evidence appears | New review/decision linked to earlier decline. |
| Curator conflict of interest | Recusal and authorized replacement are recorded. |
| Index reports stale status | Index does not alter canonical archive record. |
| Legal/privacy restriction after admission | Current restriction and reassessment are recorded separately from historical decision. |
| Deletion request affecting one operator | Cannot imply deletion of independent copies or erase historical admission evidence. |
| Decision operation times out | Client resolves operation outcome before retrying. |

## 42. Traceability

This contract primarily supports:

- **ARCH-001:** distinguish Core Model Collection from Historical Registry and never imply file availability for registry-only records.
- **ARCH-004:** keep admission, preservation, retrieval, integrity, provenance, redistribution, and execution distinct.
- **ARCH-005:** preserve historical decisions and corrections.
- **ARCH-006:** retain rationale, evidence, and uncertainty behind selection and preservation decisions.
- **ARCH-007:** represent historical significance and ecosystem diversity beyond popularity.
- **ART-004:** do not infer redistribution permission from public availability, publisher disappearance, or successful download.
- **ART-005:** represent incomplete, unavailable, restricted, or external components explicitly.
- **IDV-002 / IDV-003 / IDV-004:** separate identity/integrity/authenticity and preserve scoped source evidence and uncertainty.
- **STR-001–STR-007:** distinguish declared, observed, integrity-checked, and recently retrievable copies; admission does not imply permanent availability.
- **IDX-001–IDX-004:** discovery projections reference canonical archive records and disclose freshness without acquiring authority.
- **SEC-004 / SEC-005 / SEC-006:** scoped privacy, restricted evidence, and honest failure semantics.
- **GOV-001–GOV-006:** separation of institutional, governance, operational, and decision authority; traceable review and conflicts.
- **ECO-001–ECO-004:** sustainable preservation and funding independence; no purchased admission or deletion authority.

No new requirement identifiers are introduced. Requirements potentially suggested by the threat model must be reconciled against the existing matrix before any IDs are assigned.

## 43. Cross-domain interaction flow

A representative Core admission flow is:

1. D-01 creates or receives an Archive Candidate and identifies the proposed collection and scope.
2. D-02 supplies intake records, manifest revisions, completeness assessments, and parser/security limitations.
3. D-03 supplies model/version/artifact identity resolution, publisher/release claims, and scoped integrity/authenticity findings.
4. D-09 supplies historical context, source evidence, research significance, conflicts, and independent assessments.
5. D-08 evaluates rights, disclosure, privacy, and authorization conditions relevant to retention and public download.
6. D-04 supplies feasibility and existing copy/retrieval observations; these inform planning but do not establish admission.
7. D-01 evaluates eligibility and portfolio fit, conducts review, and records the authorized decision with rationale and exact scope.
8. If Core admission is granted, D-01 creates the Core Archive Record and triggers the public-download policy consequence for the admitted scope, subject to separately recorded restrictions.
9. If Historical Registry inclusion is granted, D-01 creates a registry record that explicitly describes file-retention and redistribution limitations.
10. D-06 publishes a derived discovery projection referencing the canonical record and its freshness.
11. D-04 may then coordinate preservation copies and later report observations; actual preservation and retrieval status remain independently measured.
12. New evidence, rights changes, artifact recovery, or policy revisions may trigger reassessment without erasing the original decision.

## 44. Open design and technical decisions

The following remain open:

- exact published admission criteria and how often they are reviewed;
- portfolio assessment methodology and any optional quantitative scoring;
- formal review stages, quorum, and reviewer assignment rules;
- appeal/reconsideration process details under governance;
- exact treatment of restricted Core records and whether a separate restricted collection class is needed;
- rights assessment policy and jurisdiction-specific legal review;
- public-download enforcement and independent distribution policy mechanics;
- whether a partial artifact package can qualify for Core admission and under what minimum scope;
- preservation-tier requirements attached to admission classes;
- cost thresholds and portfolio capacity rules;
- criteria for urgency and preservation-loss risk;
- community participation and evidence-submission interfaces;
- governance transition from initial institutional curation to future distributed authority.

These are open design/policy decisions, not permission to invent defaults in implementation. The accepted strategic constraint remains: Core admission carries the public-download policy consequence, while rights and other restrictions are represented separately and honestly.

## 45. Status and limitations

This contract defines the semantic boundary for archive admission and the two archival collections. It does not claim that admission criteria, governance mechanisms, legal interpretations, storage arrangements, or public distribution systems have been implemented or independently validated.

The next contract is **Preservation & Retrieval**, which will define copy lifecycle states, observation freshness, integrity checks, retrieval evidence, operator and infrastructure independence, recovery, and migration—without allowing an admission decision or provider receipt to overstate actual preservation.
