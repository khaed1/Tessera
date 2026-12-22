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

The first contract specified here is **Artifact Identity & Manifest**. The remaining contract families are ordered for subsequent specification.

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
