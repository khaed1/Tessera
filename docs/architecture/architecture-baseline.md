# Tessera Architecture Baseline

**Status:** Initial architecture baseline  
**Decision state:** Derived from accepted strategic direction; logical boundaries are proposed baseline, not finalized implementation decisions.  
**Source of truth:** The accepted decisions in `docs/strategy/core-archive-and-preservation-strategy.md` and `docs/strategy/PRODUCT_DIRECTION_AND_PRESERVATION_ECONOMICS.md`.

## 1. Purpose

This document begins the translation of Tessera's accepted strategy into an architecture that can be reviewed, decomposed into requirements, and eventually tested. It establishes the system's intended logical boundaries and the responsibilities that must remain distinct.

It does not select implementation technologies, network protocols, storage systems, consensus mechanisms, cryptographic schemes, deployment topology, token economics, or final governance mechanisms. Those choices require later evaluation against explicit requirements.

## 2. Evidence boundary and current repository state

At the time this baseline was created, the accessible repository tree contained the strategy documents under `docs/strategy/`; no application source, protocol implementation, contract source, deployment configuration, or test suite was present in the inspected repository tree.

Accordingly:

- This baseline is derived from documented strategic decisions, not from code inspection or reverse engineering.
- It does not claim that any proposed logical component already exists or is implemented.
- It does not verify deployed contracts, network behavior, storage integrations, or current product functionality.
- Existing implementation details must be reconciled against this baseline when their source repositories and artifacts are available.
- Conflicts between this baseline and verified implementation evidence must be recorded and resolved explicitly; neither should silently overwrite the other.

## 3. Product and system context

Tessera has two complementary horizons:

### 3.1 Near-term product

A usable Model Hub and CLI experience for publishing, discovering, downloading, and verifying model artifacts. The product should hide unnecessary infrastructure complexity without hiding material security, provenance, permission, licensing, or resource facts.

### 3.2 Long-term system

Open, decentralized model infrastructure that can operate through independently run nodes, services, indexes, storage providers, and compatible implementations without requiring a Tessera-operated central service.

The Hub is an important interface, not the system's mandatory control plane. First-party services may improve convenience, but must not become protocol or preservation dependencies.

## 4. System actors and external boundaries

The architecture must account for at least the following actor classes:

- **Model publishers and contributors:** publish model artifacts, versions, metadata, release evidence, and licensing information.
- **End users:** discover, retrieve, verify, and use models through accessible interfaces or independent tools.
- **Researchers and evaluators:** inspect provenance, reproduce evaluations where feasible, compare evidence, and publish independent findings.
- **Archive operators:** preserve selected artifacts and associated archival context.
- **Storage and retrieval providers:** store and serve artifact data under independently verifiable conditions.
- **Index and discovery operators:** maintain independently operated catalogs and discovery services.
- **Execution providers and operators:** offer optional compute and runtime services without controlling archival preservation.
- **Independent verifiers and tool builders:** verify identity, integrity, provenance, release evidence, and protocol behavior using independent implementations.
- **Governance and institutional participants:** maintain protocol and organizational processes within explicitly separated authority domains.
- **Rights holders, data contributors, and affected communities:** hold relevant rights, interests, restrictions, and contextual knowledge that must be represented and respected.

These are logical roles. One organization may perform multiple roles, but the architecture must not assume that different roles are independent merely because they have different names or interfaces.

## 5. Logical architecture domains

The following domains form the initial architecture map. They are responsibility boundaries, not a commitment to separate services, processes, repositories, or deployable units.

### 5.1 Core Archive and Preservation

**Primary responsibility:** preserve selected model artifacts and the archival context needed to identify, verify, interpret, and retrieve them over time.

Responsibilities include:

- Core Model Collection and Historical Registry distinction.
- Model and version identity, artifact manifests, metadata, and provenance.
- Preservation admission records and historical status.
- Artifact integrity evidence and verification history.
- Replication, preservation health, migration, recovery, and continuity records.
- Preservation of original artifacts alongside documented derivatives where possible.
- Honest representation of missing, restricted, unavailable, or non-executable artifacts.

**Boundary:** Core Archive preservation must not depend on commercial execution services, one storage provider, one index, or the continued operation of the official Hub.

### 5.2 Protocol and Decentralized Coordination

**Primary responsibility:** define the interoperable rules by which independent participants identify, announce, exchange, verify, and coordinate access to Tessera resources.

Responsibilities include:

- Open protocol specifications and versioning.
- Participant and resource references needed by protocol operations.
- Peer/service discovery and communication paths.
- Replication and coordination semantics.
- Shared-state and conflict handling appropriate to each data class.
- Compatibility, conformance, and independent implementation support.
- Protocol-level authorization and capability boundaries where required.

**Boundary:** Protocol rules must remain distinct from application policies, institutional administration, and individual operator policies. No single first-party implementation should be the only valid implementation.

### 5.3 Storage, Replication, and Retrieval

**Primary responsibility:** provide multiple independently operable ways to retain and retrieve artifact data.

Responsibilities include:

- Adapters or integration boundaries for different storage and transport systems.
- Copy location and operator relationship records.
- Retrieval attempts, availability observations, and integrity checks.
- Replication diversity and independence assessment.
- Transfer, resumption, repair, and migration support.
- Separation of durable-storage claims from current retrievability.

**Boundary:** No storage network, gateway, provider, or transport is the universal source of truth. A storage identifier or proof alone must not be presented as proof of current complete retrieval.

### 5.4 Discovery and Indexing

**Primary responsibility:** make models, versions, archival records, evidence, and available retrieval paths discoverable through multiple independent indexes and interfaces.

Responsibilities include:

- Searchable model and version catalogs.
- Index synchronization and export.
- Publisher and artifact history.
- Filters and discovery metadata.
- Freshness, source, verification, and availability indicators.
- Independent index construction and operation.

**Boundary:** Discovery is separate from preservation, availability, and permission. An index listing does not guarantee that an artifact is preserved, retrievable, verified, or redistributable.

### 5.5 Model Hub and User Experience

**Primary responsibility:** provide an approachable user-facing workflow over the underlying open system.

Responsibilities include:

- Publishing and intake workflows.
- Model discovery and detail presentation.
- Download, integrity verification, and practical-use guidance.
- Accessible, multilingual, graduated interfaces.
- Clear presentation of provenance, licensing, restrictions, uncertainty, and resource requirements.
- Transparent indication of local versus external operations.

**Boundary:** The Hub is replaceable and optional. It must not become the exclusive route to the archive, protocol, or user data.

### 5.6 CLI and Independent Developer Interfaces

**Primary responsibility:** provide scriptable, automatable, and composable access to the same underlying capabilities and integrity rules exposed by other clients.

Responsibilities include:

- Publishing, discovery, retrieval, and verification commands.
- Stable machine-readable outputs and documented interfaces.
- Automation and agent integration.
- Access to advanced diagnostics and reproducible workflows.
- Compatibility with independent tools.

**Boundary:** CLI is an important interface, not a prerequisite for ordinary users or the sole definition of the product API.

### 5.7 Model Execution and Compute Ecosystem

**Primary responsibility:** support optional execution and deployment pathways across multiple runtimes, hardware environments, and providers.

Responsibilities include:

- Execution environment and dependency descriptions.
- Provider and runtime interoperability.
- Workload execution and resource measurement.
- Deployment portability and transformation records.
- Execution history and behavior observations.
- Separation of original artifacts from optimized or converted execution forms.

**Boundary:** Execution is a long-term ecosystem capability, architecturally and economically separate from Core Archive preservation. The archive must remain useful even if execution services are unavailable.

### 5.8 Identity, Security, and Trust

**Primary responsibility:** provide reusable security and evidence capabilities without creating a universal identity authority or an all-powerful trusted service.

Responsibilities include:

- Model, version, artifact, publisher, participant, and software-component identity distinctions.
- Authentication and authorization separation.
- Key and credential lifecycle boundaries.
- Integrity, signatures, attestations, and release authenticity evidence.
- Capability scope, delegation, expiry, and revocation semantics.
- Privacy-preserving participation and data minimization.
- Threat modeling, abuse resistance, and security incident evidence.

**Boundary:** A signature, identity claim, integrity check, or successful authentication proves only the claim within its scope. None alone establishes content truth, licensing permission, safety, or behavioral quality.

### 5.9 Evidence, Knowledge, and Evaluation

**Primary responsibility:** preserve the context and history required to interpret claims about models, data, experiments, evaluations, and system events.

Responsibilities include:

- Provenance and lineage records.
- Training-data and contributor-rights evidence.
- Release and publisher claims.
- Evaluation methods, results, and limitations.
- Model behavior drift and service evolution.
- Research disagreement, corrections, negative results, and historical reassessment.
- Evidence disclosure constraints and uncertainty representation.

**Boundary:** Tessera preserves and organizes evidence; it is not an exclusive authority on scientific truth, model capability, or the validity of every claim it records.

### 5.10 Governance and Institutional Continuity

**Primary responsibility:** maintain the distinct governance and institutional processes required for a decentralized ecosystem and a durable preservation mission.

Responsibilities include:

- Protocol governance and evolution.
- Institutional administration and financial stewardship.
- Core Archive admission and preservation prioritization.
- Independent operator participation.
- Transparency, conflict management, accountability, and continuity.
- Protection against concentration and capture.

**Boundary:** Protocol governance, institutional management, archive admission, and independent operation are distinct authority domains. No governance body receives a general power to delete independently held preserved copies.

## 6. Cross-cutting architectural qualities

The following qualities apply across the relevant domains rather than belonging to a single component:

1. **Decentralization and replaceability:** avoid mandatory single points of control, service, storage, indexing, or execution.
2. **Verifiability:** make important claims independently checkable and expose the scope and limits of evidence.
3. **Identity separation:** distinguish model identity, version identity, artifact identity, location, publisher, and derivative relationships.
4. **Integrity and provenance separation:** integrity of bytes does not prove origin, authorization, legality, or truth.
5. **Privacy and data minimization:** disclose only what is needed; preserve useful evidence without assuming public exposure of sensitive information.
6. **Interoperability and portability:** use documented interfaces and portable records; avoid unnecessary lock-in.
7. **Historical continuity:** corrections and updates must not silently erase prior states or evidence.
8. **Failure tolerance:** support partial operation, delayed synchronization, recovery, and independent alternatives.
9. **Accessibility and user autonomy:** provide graduated access paths without sacrificing meaningful transparency or security.
10. **Resource and economic sustainability:** make operational dependencies and costs visible; do not make Core Archive survival contingent on speculative or execution-market revenue.
11. **Legal and rights-aware operation:** distinguish preservation, access, download, redistribution, and execution permissions.
12. **Evolvability:** support protocol and format change without silent loss of identity, evidence, or historical interpretability.

## 7. Critical separation rules

The architecture must preserve these distinctions:

| Distinction | Required architectural consequence |
|---|---|
| Preservation vs. discovery | An index is not the archive; index failure must not destroy preserved artifacts. |
| Preservation vs. distribution | Retaining an artifact and making it publicly downloadable are separate decisions. |
| Distribution vs. execution | Downloading a model does not require Tessera to execute it. |
| Core Archive vs. execution economy | Archive preservation must not depend on execution revenue or providers. |
| Identity vs. location | Moving an artifact must not change its logical identity. |
| Integrity vs. provenance | A matching digest does not prove who published the artifact. |
| Publisher claim vs. independent verification | Claims must retain their source and verification status. |
| Model vs. version vs. derivative | Each must retain distinct identity and explicit relationships. |
| Protocol vs. application policy | A client or service policy must not silently become a network-wide protocol rule. |
| Authentication vs. authorization | Proving control of an identity does not grant unrestricted capabilities. |
| Evidence preservation vs. public disclosure | Retaining evidence does not imply that all evidence is public. |
| Technical operability vs. practical usability | A model may run technically yet remain inaccessible to many users. |
| Execution vs. reproducibility | Successful execution does not prove historical behavioral equivalence. |
| Decentralized participation vs. effective independence | Multiple visible participants may still share common control or dependencies. |

## 8. Initial end-to-end conceptual flows

These flows describe responsibilities and evidence boundaries, not finalized protocols.

### 8.1 Publish and preserve a model

1. A publisher or contributor submits an artifact and available release information.
2. Intake captures the artifact, claimed identity, version, source, license and restriction information, and provenance evidence.
3. Validation checks artifact structure and integrity without treating those checks as proof of publisher authenticity or legal permission.
4. Admission decisions are recorded separately from technical validation.
5. Accepted Core Archive artifacts enter preservation planning and replication.
6. Independent verification and retrieval evidence are recorded over time.
7. Discovery indexes expose the record and its status without becoming the authoritative preservation dependency.

### 8.2 Discover, retrieve, and verify

1. A user discovers a model through the Hub, CLI, or an independent index.
2. The client obtains model identity, version information, metadata, permission context, and candidate retrieval paths.
3. The client retrieves artifact data from one or more available sources.
4. The client verifies the received bytes against the relevant integrity evidence.
5. The client separately inspects provenance, release authenticity, licensing, and verification limitations.
6. The client presents the result and practical-use requirements without implying that successful retrieval guarantees safe or suitable use.

### 8.3 Independently operate archive or network services

1. An independent operator adopts the open specifications and publishes its service capabilities.
2. Other participants discover the operator through available independent paths.
3. Data and records are exchanged under protocol-defined semantics.
4. Receivers verify data and evidence independently rather than trusting the operator's assertions.
5. Failures, conflicts, and service observations are recorded without allowing one operator to rewrite the historical record.

### 8.4 Execute a model through an optional provider

1. A user selects an execution environment or provider independently of archival preservation.
2. The client identifies the exact model artifact and required components.
3. The execution path records relevant conversions, runtime dependencies, configuration, and resource context.
4. The provider executes the workload under its own service and security boundaries.
5. Results and execution conditions may be recorded for comparison or reproducibility.
6. Provider unavailability must not affect the continued preservation or independent retrieval of the model artifact.

## 9. Architecture decisions intentionally left open

This baseline does not decide:

- Storage networks, transport protocols, peer discovery, or replication algorithms.
- Consensus, shared-state, or conflict-resolution mechanisms.
- Model and metadata identifier formats.
- Metadata schemas, manifest formats, or index federation protocols.
- Cryptographic algorithms, signature formats, key custody, or recovery mechanisms.
- Smart-contract responsibilities or on-chain/off-chain boundaries.
- Node roles, deployment topology, or service decomposition.
- Runtime, container, virtualization, accelerator, or execution provider choices.
- Token issuance, incentive design, pricing, or governance voting mechanisms.
- Legal entity structure, jurisdiction, or final rights-review process.
- Exact Core Archive admission thresholds, service levels, or funding commitments.
- Dataset preservation scope for the first release.

These decisions must be made only after requirements, threat models, operational constraints, and trade-offs are documented.

## 10. Current architecture review stage

The initial architecture baseline artifacts have been produced: requirements taxonomy and traceability, system context and trust boundaries, domain responsibility and interfaces, threat and failure analysis, logical data model and lifecycle states, and six domain contracts.

The next work is **cross-document consistency and gap resolution**, not another document-generation sequence. It should:
1. reconcile requirement wording, threat traceability, and domain ownership;
2. resolve material authority, rights, disclosure, and non-deletion ambiguities;
3. separate first-product requirements from long-term network and execution capabilities;
4. identify which open technical decisions are sufficiently constrained for comparative evaluation;
5. reconcile the architecture with implementation repositories, deployed contracts, and operational evidence when those sources are available.

No technology or deployment choice should be made merely to fill a document section.

## 11. Baseline status

This document is an initial logical architecture baseline. It is ready for structured requirements extraction, but it is not yet a complete system architecture, implementation specification, security assessment, or confirmation of existing implementation behavior. Its domain boundaries and conceptual flows must be validated and refined through traceability, trust-boundary analysis, and later technical evidence.


## 12. First Product Architecture — Model Hub + CLI

**Status:** Recommended first-release architecture boundary. This section translates accepted product direction and existing requirements into a practical first-product scope. It does not select implementation technologies or claim that the described capabilities already exist.

### 12.1 Product objective and release boundary

The first usable product is a **Model Hub + CLI** that makes model publishing, discovery, retrieval, and integrity verification straightforward. It is the first usable interface to Tessera's preservation infrastructure, not the infrastructure's sole authority or mandatory access point.

The first release should focus on model artifacts and their associated release information. The artifact model should remain extensible to other artifact classes, but full dataset ingestion, preservation, preview, and distribution are deferred until model workflows are reliable and dataset-specific rights, privacy, scale, and cost requirements have been designed.

The first release is not required to deliver a complete peer-to-peer network, global consensus, token economy, execution marketplace, or DAO. It must, however, preserve the architectural conditions that allow independent clients, indexes, storage operators, and archive participants to work without requiring permission from or continuous availability of a Tessera-operated service.

### 12.2 Primary users and essential jobs

| User role | Essential job in the first product |
|---|---|
| Model user / researcher | Find a model, understand its version and status, retrieve the intended artifact, and verify the received bytes. |
| Publisher / contributor | Submit a model release with its files, metadata, source, and available rights/provenance information; inspect validation results and submission status. |
| Archive curator / operator | Review candidates, make scoped Core or Historical Registry decisions, and monitor preservation evidence and known gaps. |
| CLI user / developer | Automate publishing, discovery, retrieval, verification, and record export using the same semantics as the Hub. |
| Independent operator / integrator | Consume portable records and operate a compatible client, index, or storage/retrieval service without depending on the official Hub. |

### 12.3 First-release capabilities

**P0 — Foundational behavior that must shape the first release**

- Stable model, version, and artifact identities, with explicit derivative relationships.
- Clear separation of Core Model Collection records from Historical Registry records.
- Distinct and visible states for record existence, admission, rights/access, integrity, preservation, and current retrievability.
- Portable canonical records and artifact references; the Hub is a replaceable client.
- Local integrity verification that does not require the Hub or a Tessera-operated verification server.
- No single storage provider, gateway, or retrieval path as an architectural dependency for Core preservation.
- Safe intake boundaries: bounded parsing, no execution of submitted artifact code during security-sensitive inspection, and explicit treatment of incomplete or externally dependent packages.
- Separation of authentication from authorization and of policy definition from local enforcement.

**P1 — Minimum credible user-facing product**

- Hub discovery and model/version detail pages with source, provenance, rights, completeness, preservation, and verification limitations presented distinctly.
- Contributor publishing flow with upload/intake validation and a clear pending/rejected/accepted outcome; upload must not imply Core admission or public redistribution.
- A scoped curation workflow for Core Model Collection and Historical Registry decisions, with recorded rationale and evidence.
- Download and retrieval from supported, replaceable sources, with interruption-safe transfer where practical and local post-retrieval integrity verification.
- CLI commands and machine-readable output for the same publish, discover, retrieve, verify, and export semantics exposed by the Hub.
- User-visible disclosure when an operation contacts an external provider or transfers user-controlled data.
- Accessible Hub workflows; the CLI is an additional interface, not a prerequisite for ordinary users.

**P2 — Progressive network expansion**

- Broader independent archive-node participation and coordination.
- More complete peer discovery, synchronization, replication coordination, and partition reconciliation.
- Multiple independently operated indexes and richer federated discovery.
- More advanced provider health, redundancy-independence, and continuity reporting.

P0 constraints must not be weakened merely because a complete P2 network is deferred. The first release can be operationally simple, but its records, interfaces, and failure behavior must not assume that the official Hub or one provider is permanently available.

### 12.4 Essential end-to-end product workflows

**A. Publish and submit**

1. The contributor selects a model release and submits its files and available metadata.
2. Intake creates or resolves model/version/artifact references without silently merging uncertain identities.
3. The system records source, acquisition, manifest, completeness, rights assertions, and available provenance separately.
4. Files and metadata pass bounded structural and integrity checks; submitted code is not executed as part of security-sensitive inspection.
5. The contributor receives a result that distinguishes validation, missing components, rights uncertainty, and submission status.
6. Submission enters the applicable review path. It does not automatically become a Core record or a public download.

**B. Curate and admit**

1. The curator reviews the candidate, its evidence, portfolio fit, completeness, and known risks.
2. A scoped decision records whether the candidate belongs in the Core Model Collection, the Historical Registry, or neither.
3. Core admission is permitted only for the exact scope eligible under the published rights, legal, privacy, and security policy.
4. For an eligible Core scope, public-download availability follows the published policy without a second discretionary approval gate. Admission itself does not create redistribution rights.
5. Where files cannot appropriately be redistributed, metadata and historical evidence may still be considered for the Historical Registry without implying possession of or access to the files.

**C. Discover and inspect**

1. The user searches through the Hub, CLI, or another compatible index.
2. Results identify the record and exact version/artifact scope, with source and index freshness context.
3. The client distinguishes Core admission from Historical Registry presence, and current retrievability from integrity or authenticity.
4. The user can inspect available provenance, rights/access restrictions, completeness, and known uncertainty before retrieval.

**D. Retrieve and verify**

1. The client resolves one or more eligible retrieval references for the exact artifact.
2. The user or client selects an available source; the source and any external service interaction are visible.
3. Retrieved bytes are checked locally against the applicable integrity reference and exact scope.
4. The result distinguishes complete, partial, failed, mismatched, and unverifiable retrieval.
5. Integrity success is not presented as proof of publisher authenticity, license permission, behavioral safety, or runtime compatibility.

**E. Preserve and monitor**

1. A Core admission decision creates a scoped preservation obligation and plan.
2. Storage operations produce attributable copy declarations and observations.
3. Integrity checks and retrieval observations are recorded with source and freshness.
4. The system reports declared, observed, integrity-checked, and recently retrievable states separately.
5. Degradation, provider loss, and recovery update current preservation health without erasing historical observations or overstating continuity.

### 12.5 Logical product building blocks

The first release should be designed around the following logical building blocks. These are responsibility boundaries, not a mandate to deploy separate microservices.

| Building block | Responsibility | Must not become |
|---|---|---|
| Hub client | Accessible visual workflows for discovery, submission, inspection, retrieval, and verification. | The canonical authority or exclusive route into Tessera. |
| CLI and machine interface | Automation, scripting, direct record access, retrieval, verification, and export. | A weaker implementation with different integrity or provenance rules. |
| Canonical record and evidence layer | Model/version/artifact identity, manifests, provenance, rights assertions, admission history, and preservation evidence. | A projection owned by the search index or a provider. |
| Intake and validation | Submission capture, bounded parsing, completeness assessment, and initial checks. | An automatic admission or rights-approval mechanism. |
| Admission and curation workflow | Scoped Core/Historical Registry decisions and recorded rationale. | A general authority to erase independent copies or rewrite evidence. |
| Preservation and retrieval coordination | Copy planning, provider adapters, retrieval references, integrity observations, and recovery status. | A dependency on one storage network, gateway, or operator. |
| Discovery index | Searchable projections, filtering, ranking context, and freshness. | The source of truth for identity, admission, rights, or preservation. |
| Protocol and interoperability boundary | Portable references, version/capability semantics, and exchange with compatible participants. | A requirement that all participants use the official Hub or a central Tessera server. |
| Security and policy enforcement | Scoped authorization, disclosure decisions, safe processing, and explicit local/external action boundaries. | A single central runtime gate required for every independent operation. |

A small number of deployable units may host these responsibilities initially. Keep the logical boundaries explicit and the contracts testable; do not introduce microservices, distributed consensus, or a bespoke orchestration layer without a demonstrated need.

### 12.6 Minimum independence and launch acceptance checks

The first release should not be called decentralization-ready merely because it stores data on a decentralized network. At minimum, demonstrate:

1. A user can verify a previously retrieved artifact locally while the official Hub and its backend are unavailable.
2. The CLI can consume portable record references and use a compatible index endpoint other than the default Tessera index.
3. A compatible independent client can inspect and verify records without using the official Hub.
4. Index data can be exported and rebuilt without changing canonical model or artifact identities.
5. Core artifact retrieval can use replaceable sources; the first-party gateway is not the only valid path.
6. Loss of one provider or index does not rewrite canonical records or falsely mark an artifact as permanently unavailable or preserved.
7. A submitted artifact cannot become publicly downloadable merely because upload or structural validation succeeded.
8. Integrity, provenance, rights, completeness, and preservation states remain distinct in both Hub and CLI output.
9. Malformed or oversized input is bounded before expensive processing, and inspection does not execute submitted code.
10. User-visible and machine-readable results disclose material external transfers and verification limitations.

These checks establish a credible first-product independence baseline. They do not claim that the full decentralized network, long-term redundancy, or permanent availability has been delivered.

### 12.7 Explicitly deferred from the first release

Unless a later evidence-based decision changes the scope, defer:
- model execution hosting, inference marketplace, and compute-provider economics;
- token issuance, token-based incentives, and DAO voting;
- full dataset binary preservation, dataset previews, and dataset-specific processing;
- universal peer-to-peer synchronization and global consensus;
- advanced governance automation and broad community admission voting;
- a custom browser, model runtime, or execution sandbox;
- guarantees of permanent availability, universal censorship resistance, or recall/deletion of independently held copies.

The data model and open interfaces should avoid foreclosing these capabilities, but the first product must not carry their implementation or operational complexity prematurely.

### 12.8 Product architecture status and unresolved implementation choices

This is a recommended product boundary and logical architecture, not an implementation plan. The repository inspected for this baseline contains strategy and architecture documentation; it does not provide application source or deployment evidence from which to map these responsibilities to existing code.

The following remain open for a later comparative decision: concrete record and manifest formats; API and transport choices; index implementation; storage/retrieval adapters; identity and key model; deployment topology; observability; and the exact first-release preservation service level. These decisions should be compared against the workflows and acceptance checks above rather than chosen in isolation.
