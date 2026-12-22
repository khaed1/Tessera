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


## 13. First-Release Workflow & Component Mapping

**Status:** Recommended logical mapping for the first Model Hub + CLI release. This section maps the five essential workflows to existing domain responsibilities and canonical contracts. It does not define deployable service boundaries, API schemas, wire formats, database structures, or technology selections.

### 13.1 Mapping rules

1. A component is a logical responsibility. Multiple components MAY run in one application or deployment unit, provided authority boundaries remain explicit and testable.
2. Each authoritative record is written by its owning domain. A caller may request a change but cannot gain ownership by hosting, indexing, or displaying the record.
3. Hub and CLI are clients of the same domain semantics. They MUST NOT implement different rules for identity, rights, admission, integrity, or preservation.
4. Canonical records and portable references are distinct from derived index projections, cached views, and provider-specific locations.
5. Each workflow reports accepted, completed, partial, pending, conflict, denied, unavailable, invalid, and failed outcomes as applicable. A successful transport request is not proof of successful domain operation.
6. Every external dependency is replaceable where the underlying function permits it. The first release may use a limited set of hosted operators, but must not encode their URLs, identities, or continued availability as canonical truth.
7. No workflow may infer rights, authenticity, completeness, preservation, or availability from a different status dimension.

### 13.2 Shared logical components

| Component | Primary responsibility | Authoritative owner / boundary |
|---|---|---|
| Hub client | Accessible discovery, inspection, submission, curation, retrieval, and result presentation | D-07; no canonical archive authority |
| CLI client | Scriptable equivalents of Hub operations, portable references, verification, and export | D-07; same domain semantics as Hub |
| Client/interface adapter | Maps client actions to domain operations and exposes consistent machine/human outcomes | D-07; must not bypass domain authorization |
| Intake and package inspector | Captures submissions, bounds parsing, inventories components, assesses completeness | D-02 |
| Identity and release verifier | Resolves model/version/artifact relations and records scoped integrity/authenticity findings | D-03 |
| Evidence and rights context | Stores attributed claims, source lineage, rights assertions, disputes, and disclosure context | D-09 for claims/evidence; D-08 for disclosure/authorization |
| Archive curation | Records scoped Core or Historical Registry decisions and rationale | D-01, under applicable D-11 policy |
| Preservation/retrieval coordinator | Plans and observes copies, transfers, retrieval, recovery, and migration | D-04 |
| Storage/retrieval adapters | Interact with selected external or independently operated sources | Adapter implementation; observations and operation records owned by D-04 |
| Discovery index | Search projections, filtering, ranking context, freshness, and coverage | D-06; never canonical authority |
| Protocol/portability boundary | Portable record references, capability/version semantics, exchange conventions | D-05; no authority over exchanged records |
| Security and policy enforcement | Authentication, scoped authorization, safe processing, disclosure checks, and security evidence | D-08; enforcement occurs at the operation boundary |
| Policy and institutional context | Supplies applicable policy versions and authority records | D-11; does not directly mutate other domains' records |

D-05 is deliberately limited in the first release to portable reference and interface semantics, documented version/capability declarations, and conformance expectations. Full peer discovery, global synchronization, and network-wide coordination remain P2.

### 13.3 Workflow 1 — Discover and inspect a model release

**User outcome:** Find a model or version and understand what the record actually establishes before deciding to retrieve it.

**Logical path:**
1. Hub or CLI submits a query to D-06.
2. D-06 returns index projections with canonical references, source attribution, coverage, and freshness context.
3. The client resolves relevant canonical records through their owning domains: D-03 for identity/release, D-01 for archive class/admission, D-04 for preservation and retrieval observations, D-09 for claims/evidence, and D-08 for disclosure/access constraints.
4. The client presents distinct status dimensions and links to evidence or source records where disclosure permits.
5. If a field is unavailable or stale, the client labels it accordingly instead of filling it from an unrelated signal.

**Data read:** query and filters; model/version/artifact references; index projection and snapshot; identity relations; release claims and verification findings; archive record and admission history; manifest/completeness assessment; rights/disclosure assertions; preservation/copy/retrieval observations; source and freshness metadata.

**Interfaces required:** SearchRecords; ExplainSearchResult; GetIndexFreshness/GetIndexCoverage; ResolveIdentity; GetVerificationHistory; GetArchiveRecord; GetPreservationState; retrieve scoped claims/evidence; EvaluateDisclosure or equivalent authorization-aware read.

**Authority and dependencies:** D-06 owns only the index view. Canonical facts remain with D-01/D-03/D-04/D-08/D-09. The workflow depends on one available index for the initial convenience experience, not for record existence. Portable references and exportable records allow another index/client to replace it.

**Failure behavior:** stale index, unavailable source domain, partial federation, conflicting identities, restricted evidence, and unsupported query features must be distinguishable from “no results.” Cached data must retain its source and observation time. A missing index result is not proof that a model does not exist.

**Priority:** P0 portable identities, honest status separation, disclosure enforcement, and source/freshness attribution; P1 usable search, filters, detail pages, and evidence inspection; P2 richer federation and independent index discovery.

### 13.4 Workflow 2 — Retrieve and locally verify an exact artifact

**User outcome:** Retrieve the intended artifact from an eligible source and verify the received bytes without trusting the Hub or retrieval provider.

**Logical path:**
1. Hub or CLI selects an exact model/version/artifact scope and obtains its manifest and eligible retrieval references.
2. D-08 evaluates the actor's authorization and applicable disclosure/access constraints; the client must not infer redistribution permission from record visibility or archive admission alone.
3. D-04 or a selected adapter attempts retrieval from one or more declared sources, preserving source and operation context.
4. The client receives the bytes and independently checks them against the applicable integrity reference using a local verification capability.
5. The client reports complete, partial, failed, mismatch, or unverifiable outcomes, with the exact scope checked.
6. Provenance/authenticity and rights context are displayed separately from byte-integrity success.

**Data read/written:** exact artifact and manifest references; component scope; integrity reference and method context; rights/access assertion and authorization result; retrieval source; operation reference; transfer progress; partial/final outcome; local verification result and limitations.

**Interfaces required:** GetManifest/GetArtifactReference; ResolveEligibleRetrievalSources; AuthorizeRetrieval; RetrieveArtifact or scoped transfer operation; RecordRetrievalObservation; VerifyArtifactIntegrity; GetVerificationHistory.

**Authority and dependencies:** D-03 owns artifact identity and integrity findings; D-04 owns retrieval operation and copy observations; D-08 owns authorization/disclosure rules. A provider supplies bytes and its own claims, not canonical integrity or authenticity. The local verification path must not require a live Hub or central verification server.

**Failure behavior:** interrupted or partial transfer is not success; timeout is an ambiguous operation outcome and must be resolved by operation reference/status query where possible; digest mismatch is reported, not silently retried against a different expected identity; unavailable source does not mean the artifact is absent; external provider contact and data transfer are disclosed.

**Priority:** P0 local verification, exact artifact scope, replaceable retrieval references, bounded transfer handling, and honest partial/failure results; P1 practical download/resume and supported source adapters; P2 multi-source optimization and decentralized retrieval coordination.

### 13.5 Workflow 3 — Submit and validate a model release

**User outcome:** A contributor can submit a release and receive a clear validation and review status without the act of upload granting archive admission or public redistribution.

**Logical path:**
1. Hub or CLI creates an intake case through D-02 after D-08 authorizes the requested intake operation.
2. The contributor supplies files, declared model/version/source information, manifest context, rights assertions, and available provenance evidence.
3. D-02 captures the submission, inspects package structure under resource limits, records missing/external components, and produces a scoped completeness assessment.
4. D-03 resolves or proposes identity relations and records integrity/release verification findings within their respective scopes; D-09 preserves source claims and supporting evidence.
5. The intake case records validation outcomes and routes the candidate for curation; it remains pending until a separate D-01 decision.
6. The contributor receives accepted-for-review, needs-information, rejected-at-intake, or other explicit outcome, with reasons and unresolved issues.

**Data read/written:** intake case; submitter and authorization scope; source/acquisition context; model/version/artifact references; manifest and component inventory; integrity references; completeness assessment; release and rights claims; evidence references; parser/security findings; operation history and disposition.

**Interfaces required:** CreateIntake; AttachArtifact; InspectPackage; AssessCompleteness; ResolveIdentity/RegisterIdentityRelation; SubmitReleaseEvidence; VerifyIntegrityEvidence; RegisterClaim/CaptureEvidence; EvaluateDisclosure; GetIntakeEvidence.

**Authority and dependencies:** D-02 owns intake and completeness records; D-03 owns canonical identity relationships and verification findings; D-09 owns claims/evidence; D-08 controls authorization and disclosure. D-01 is not invoked as an automatic consequence of upload or successful validation.

**Failure behavior:** malformed or oversized inputs are bounded before expensive work; submitted code is not executed during security-sensitive inspection; incomplete packages and external dependencies are explicit; duplicate or ambiguous identities create a review/conflict path rather than destructive merging; partial upload is not a completed submission; rights unknown or disputed remains unknown/disputed.

**Priority:** P0 safe bounded intake, explicit identity/manifest/completeness semantics, and strict separation from admission; P1 usable upload/submission and validation feedback; P2 richer automated source monitoring and broad external ingestion.

### 13.6 Workflow 4 — Curate and record archive admission

**User outcome:** An authorized curator makes a scoped, evidence-backed decision between Core Model Collection, Historical Registry, deferment, or rejection.

**Logical path:**
1. D-01 obtains the intake package and evidence references from D-02/D-03/D-09, rights and disclosure assessments from D-08, and relevant preservation/cost context from D-04/D-12 where available.
2. The curation interface presents the exact model/version/artifact scope, completeness, identity conflicts, rights status, known risks, portfolio context, and missing evidence.
3. An authorized curator records a decision with rationale, scope, evidence, applicable policy version, and actor/authority context.
4. Core admission is recorded only for a scope eligible under the published rights, legal, privacy, and security policy. Public-download consequences follow the accepted archive policy for that eligible Core scope; admission does not create rights.
5. A Historical Registry decision records historical significance without implying that files are retained or redistributable.
6. A deferred or rejected decision preserves the rationale and any permitted historical evidence; later reassessment is a new record/event, not a silent overwrite.
7. D-06 updates its projection from the canonical decision; it does not make the decision.

**Data read/written:** candidate and intake references; identity and release findings; manifest/completeness; rights/disclosure assertions; evidence and disputes; portfolio and preservation context; policy version; curator authority; admission decision, scope, rationale, and reassessment history.

**Interfaces required:** GetIntakeEvidence; GetVerificationHistory; RetrieveClaimsAndEvidence; EvaluateDisclosure; GetPreservationFeasibility/CostContext; RecordAdmissionDecision; GetArchiveRecord; RecordReassessment; publish canonical change/reference for D-06 projection refresh.

**Authority and dependencies:** D-01 owns archive admission; D-11 supplies institutional policy/authority context; D-08 evaluates disclosure/authorization; D-09 preserves supporting claims/evidence. Storage, index, publisher, or Hub operators cannot unilaterally change admission. Curator workflow may initially be human-operated and hosted, but the resulting decision record and policy context must be portable.

**Failure behavior:** missing or conflicting rights evidence blocks ordinary Core public-download admission until resolved under policy; unavailable evidence is not treated as permission; a failed index update does not undo the decision; a timeout after submission is resolved by decision/operation reference before retry; later restrictions append a scoped access reassessment without erasing the original decision or implying that independent copies can be recalled.

**Priority:** P0 explicit authority, scope, rights/disclosure separation, append-preserving decisions, and no upload-to-admission shortcut; P1 curation interface and review queue; P2 broader community nomination and distributed curation tooling.

### 13.7 Workflow 5 — Preserve, monitor, and recover admitted artifacts

**User outcome:** Archive operators can establish and report preservation activity honestly, detect degradation, and coordinate recovery without making a provider receipt or a single successful check look like permanent preservation.

**Logical path:**
1. A Core admission decision from D-01 defines the preservation scope and obligation.
2. D-04 creates a preservation plan and coordinates storage/replication operations through replaceable adapters.
3. Operators/providers return attributable copy declarations and observations; D-04 records the source, time, scope, and limitations.
4. Integrity checks compare retrieved bytes with the canonical integrity reference; retrieval checks establish only the tested retrieval scope and time.
5. D-04 derives preservation health from distinct evidence dimensions and records degradation, recovery, migration, and retirement events.
6. D-01 exposes the archive-level preservation status and history; D-06 may project it for discovery with freshness context.
7. Loss of one provider triggers reassessment/recovery where possible; it does not rewrite the artifact identity or historical copy observations.

**Data read/written:** Core admission and preservation scope; preservation obligation/plan; provider/operator references; copy assertions and observations; replication and independence context; integrity and retrieval findings; operation progress and failure records; migration lineage; preservation health; cost/continuity context where available.

**Interfaces required:** GetArchiveRecord/GetPreservationScope; CreatePreservationPlan; DeclareCopy/RecordCopyObservation; StartTransfer/Replicate/Retrieve; VerifyArtifactIntegrity; RecordIntegrityFinding; RecordRetrievalFinding; AssessPreservationHealth; RecordDegradation/Recovery/Migration; GetPreservationState.

**Authority and dependencies:** D-01 owns admission and archive-level preservation status; D-04 owns operational copy, transfer, retrieval, recovery, and migration records; D-03 owns artifact identity/integrity reference semantics; D-08 governs access and authorization. Providers are replaceable operators, not authorities on archive admission or permanent availability. D-12 cost reporting informs sustainability but does not grant archive or protocol authority.

**Failure behavior:** distinguish Declared, Observed, Integrity-Checked, and Recently Retrievable; preserve stale observations as historical; partial replication does not imply full completion; a provider's disappearance or deletion of its local copy triggers a new observation/recovery attempt; migration creates lineage and does not silently change artifact identity; no majority vote silently replaces an integrity reference; no successful spot-check guarantees future availability.

**Priority:** P0 distinct preservation evidence states, replaceable provider boundary, integrity/retrieval separation, and append-preserving operation history; P1 basic copy coordination, health reporting, and operator recovery workflow; P2 independent multi-operator replication coordination, richer independence analysis, and network-wide recovery.

### 13.8 Cross-workflow contracts and failure rules

The five workflows share the following mandatory interface behavior:

- **Identity references:** all commands and results identify the exact model, version, artifact, and scope involved. Names and URLs are not identity.
- **Authorization:** each state-changing operation is authorized by the owning domain at the point of action. Authentication alone is insufficient.
- **Idempotency and ambiguity:** state-changing requests carry stable operation references where feasible. A timeout is not proof of non-execution; clients query the authoritative owner before repeating a potentially duplicative action.
- **Partial results:** responses identify completed and incomplete sub-operations, affected components, and recovery/retry guidance where known.
- **Concurrency/conflict:** expected record versions or preconditions are checked where relevant. Conflicts are surfaced; no client silently overwrites a newer canonical record.
- **History and correction:** material updates append claims, findings, decisions, observations, or corrections with lineage. Current views may be derived without erasing history.
- **Disclosure:** public index projections, search snippets, exports, logs, and diagnostics apply D-08 disclosure constraints; evidence retention does not imply public exposure.
- **External dependencies:** clients disclose external provider interactions and data transfers. Failure of an optional provider, index, or Hub does not invalidate canonical records.
- **Machine and human parity:** Hub and CLI expose equivalent semantic outcomes. Human-friendly presentation may differ, but machine-readable output must preserve uncertainty and scope.
- **Observability:** record operation identity, source, scope, outcome, and relevant timing without leaking restricted artifact contents, credentials, or sensitive user data.

### 13.9 Initial deployment grouping — proposal, not a service decomposition decision

For the first release, the recommended operational shape is deliberately small:

1. **Client layer:** Hub and CLI, sharing documented domain-interface semantics and verification behavior.
2. **First-party application layer:** a limited hosted implementation may initially host intake, curation, canonical record management, and the default discovery index. These are operational conveniences, not permanent central authorities; canonical records must be exportable and independently interpretable.
3. **Preservation integration layer:** D-04 coordination with one or more initially supported storage/retrieval adapters. Adapter selection and replication service levels remain open; no single adapter may be embedded as the only valid future path.
4. **Local verification capability:** available to CLI and suitable Hub/client workflows without a required call to the official backend.
5. **External/independent boundary:** compatible indexes, storage/retrieval sources, verifiers, and future archive operators can be integrated through portable references and documented contracts. Full P2P coordination is not a launch dependency.

This grouping is a deployment simplification only. It does not collapse D-01 through D-09 into one authority, nor does it approve permanent centralized hosting. Microservices, message brokers, global consensus, or full peer-to-peer synchronization are not justified by the first-release workflows alone.

### 13.10 Readiness for technical comparison

The workflow map now constrains the following comparative decision areas without selecting an option:

| Decision area | Required comparison criteria | Primary workflows |
|---|---|---|
| Client/API interaction model | Hub/CLI parity, local verification, portability, authorization, offline/partial behavior | All five |
| Canonical record and metadata representation | Stable identity, append-preserving history, exportability, versioning, partial knowledge | All five |
| Index/search approach | Rebuildability, freshness, independent operation, multilingual discovery, disclosure-safe projections | 1 |
| Artifact storage and retrieval | Replaceability, resumable/partial transfer, multiple sources, integrity verification, operator independence | 2, 5 |
| Identity, signature, and integrity evidence | Exact scope, independent verification, key transitions, long-term interpretability | 1–5 |
| Authentication and authorization | Scoped capabilities, local/hosted operation, policy enforcement, revocation and privacy boundaries | 2–4 |
| Intake inspection and package handling | Resource limits, hostile-input safety, completeness, no submitted-code execution | 3 |
| Admission workflow | Human authority, auditable rationale, policy version, rights and disclosure constraints | 4 |
| Preservation operations | Copy observations, recovery, migration, health reporting, cost visibility | 5 |
| Protocol compatibility | Portable references, version negotiation, independent clients and operators, conformance | 1, 2, 5 |

The next technical-design step should compare options against these criteria and the existing OTD register. It should not begin with a preferred stack or assume that every logical component needs a separate service.

### 13.11 Scope and evidence limitation

This mapping is a proposed first-release design derived from the architecture baseline, requirements taxonomy, domain responsibility map, logical data model, and six canonical contracts. It is not evidence that these components or workflows have been implemented. Mapping to existing contracts, deployed systems, repositories, or operational services requires inspection of those implementation sources separately.


## 14. Technical Decision Preparation

**Status:** Decision sequencing and comparison framework. No technology, vendor, protocol, database, cryptographic algorithm, or deployment topology is selected by this section.

### 14.1 Decision principles

1. Compare options against the five first-release workflows and their failure cases, not against feature lists or popularity.
2. Resolve foundational data and trust semantics before selecting infrastructure that would encode them.
3. Prefer portable, inspectable, replaceable standards and components where they satisfy the requirements; avoid bespoke mechanisms without a demonstrated gap.
4. Keep the first deployment operationally small while preserving logical ownership and independent operation boundaries.
5. Treat security, privacy, resource bounds, exportability, and failure recovery as pass/fail constraints where applicable, not optional scoring bonuses.
6. Do not select a technology solely because it is already familiar, available on one chain, or convenient for the first hosted deployment.
7. A decision may be deferred when the first release can preserve a clean interface and the evidence needed to choose is not yet available.

### 14.2 Recommended decision sequence

| Sequence | Decision group | Existing OTD links | Why this order | First-release disposition |
|---|---|---|---|---|
| 0 | Product boundary and acceptance constraints | Architecture Baseline §12–13; requirements priorities | Establishes what the first release must prove and what it explicitly does not promise | Baseline established; refine measurable acceptance tests during design |
| 1 | Canonical identity, record, metadata, and manifest representation | OTD-001, OTD-002, OTD-010 | Every workflow depends on stable references, exact scopes, portable records, and preserved history | Foundational; compare first |
| 2 | Integrity, signatures, publisher evidence, and key lifecycle | OTD-005, with OTD-006 dependencies | Retrieval, release verification, and long-term evidence depend on clear trust and verification boundaries | Foundational semantics; compare interoperable formats and lifecycle approaches |
| 3 | Domain interface and client/API interaction model | OTD-008 in part; Architecture Baseline §13.10 | Hub and CLI need equivalent semantics, explicit outcomes, and portable operations before infrastructure is bound to clients | First-release decision; keep transport and protocol versioning distinct |
| 4 | Authentication, authorization, capabilities, and disclosure enforcement | OTD-006 | Must protect intake, retrieval, curation, and restricted evidence without creating one mandatory central gate | First-release decision; compare after operation and authority boundaries are fixed |
| 5 | Intake inspection, package handling, and admission workflow | OTD-009 | Depends on canonical manifests, identity, safe parsing, rights representation, and authority boundaries | First-release behavior required; implementation may remain human-operated and bounded |
| 6 | Canonical record persistence and index/search implementation | OTD-002, OTD-007 | Persistence must preserve canonical semantics; index must remain a replaceable projection | First-release decision; compare separately rather than selecting one database for both by default |
| 7 | Artifact storage, retrieval adapters, and preservation operations | OTD-003 | Depends on artifact identity, manifests, integrity references, and operation semantics | Basic first-release capability; advanced replication strategy may be staged |
| 8 | Portable protocol references and compatibility/conformance | OTD-004, OTD-008 | Depends on stable records and interfaces; full network coordination is not required to launch | Minimal first-release portability; full peer coordination is P2 |
| 9 | Deployment topology, observability, and operational service levels | OTD-003 and operational requirements; not a single existing OTD | Requires workflow, security, and provider boundaries to be understood | Decide only to the level needed for a credible first release; validate with operational evidence |

This sequence is a dependency order, not a requirement to complete every decision in a strictly serial process. Some comparisons can proceed in parallel once their input contracts are stable.

### 14.3 First-release decision scope

**Must be resolved before implementation choices are committed:**
- Stable and portable model, version, artifact, and derivative references.
- Canonical record, manifest, evidence, and history representation requirements.
- Exact integrity scope and the distinction between integrity, authenticity, provenance, rights, and preservation.
- Shared operation semantics for Hub and CLI, including partial, pending, conflict, denied, and ambiguous outcomes.
- Authentication and authorization boundaries for state-changing and restricted operations.
- Safe intake and package inspection requirements.
- Separation of canonical records from replaceable index projections.
- Retrieval references and local verification independent of the official Hub.
- Export, recovery, and migration expectations sufficient to avoid irreversible lock-in.

**May be implemented simply at first, without weakening the contract:**
- A hosted default index and a limited set of first-party application components.
- Human-operated archive curation.
- A small number of storage/retrieval adapters.
- Basic preservation coordination and transparent status reporting.
- A documented portable interface before broad independent peer discovery exists.

**Must not become first-release prerequisites:**
- Global peer discovery, universal P2P synchronization, or network-wide consensus.
- A DAO, token issuance, token voting, or a proprietary economic coordination mechanism.
- Model execution hosting or an execution marketplace.
- A custom cryptographic scheme, custom identity network, or custom storage network.
- Full federation across every possible index and provider.

### 14.4 Comparison criteria and hard gates

Each candidate option should be assessed against the following common criteria:

| Criterion | Required question | Gate |
|---|---|---|
| Correctness and scope | Can it represent exact model/version/artifact scope and avoid conflating status dimensions? | Hard gate |
| Portability and interoperability | Can independent clients and operators consume/export the records without the official Hub? | Hard gate for canonical formats and critical interfaces |
| Security and privacy | Does it support scoped authorization, safe handling of hostile inputs, and disclosure boundaries? | Hard gate |
| Integrity and provenance | Can verification be performed independently, with attributable evidence and explicit limitations? | Hard gate |
| Failure behavior | Are partial operations, timeouts, conflicts, stale observations, and recovery represented honestly? | Hard gate |
| Replaceability | Can an index, provider, or hosted component be replaced without changing canonical identity? | Hard gate for replaceable infrastructure |
| Operational burden | Can a small team deploy, monitor, update, and recover it reliably? | Weighted comparison |
| Maturity and maintenance | Is it maintained, documented, auditable, and supported by a credible ecosystem? | Weighted comparison |
| Performance and scale | Does it meet demonstrated first-release workloads without premature complexity? | Weighted comparison |
| Cost and sustainability | Are direct, indirect, migration, and long-term operating costs understandable? | Weighted comparison |
| Licensing and governance | Are licenses, dependencies, control surfaces, and exit paths acceptable? | Hard gate where incompatible; otherwise weighted |
| Long-term preservation | Can records and verification evidence remain interpretable through upgrades and provider changes? | Hard gate for canonical evidence; weighted for infrastructure |

An option that fails a relevant hard gate should not be rescued by a high aggregate score. Weighted scoring is useful only among candidates that satisfy the non-negotiable requirements. Unknowns must be recorded as unknowns, not assigned optimistic scores.

### 14.5 Evidence required before final selection

For each decision, prepare a short decision record containing:

1. The precise decision question and scope.
2. Requirements, workflows, threat scenarios, and failure cases that constrain it.
3. A small candidate set, including a standards-based or simpler alternative where credible.
4. Evidence from official specifications, maintenance history, security advisories/audits, compatibility tests, and independent implementations where relevant.
5. A small proof-of-concept or conformance test only where documentation cannot settle a material question.
6. Migration, export, replacement, and rollback implications.
7. Operational and economic costs, including ongoing maintenance.
8. Decision, rejected alternatives, assumptions, unresolved risks, and conditions that would trigger reconsideration.

A proof of concept demonstrates a bounded property; it does not establish production security, long-term availability, or full protocol interoperability.

### 14.6 OTD register disposition for the first release

| OTD | Recommended treatment now |
|---|---|
| OTD-001 — Identity formats | Bring into the first foundational comparison |
| OTD-002 — Metadata, manifest, portable record formats | Bring into the first foundational comparison |
| OTD-003 — Storage, replication, retrieval | Compare basic adapter and retrieval requirements now; defer advanced replication economics and topology until workload/continuity evidence exists |
| OTD-004 — Peer discovery and coordination | Define the minimum portable boundary only; defer full peer coordination |
| OTD-005 — Integrity, signature, attestation, long-term evidence | Bring verification semantics and interoperable evidence formats into foundational comparison |
| OTD-006 — Authentication, authorization, capability, key lifecycle | Resolve first-release operation boundaries and compare suitable mechanisms |
| OTD-007 — Index federation, synchronization, export | Decide replaceable index and export requirements; defer broad federation |
| OTD-008 — Protocol versioning and conformance | Define interface/version compatibility needed by first clients; defer full network protocol governance |
| OTD-009 — Intake validation and admission workflow | Resolve first-release workflow and safe inspection requirements; do not treat as a database/technology choice |
| OTD-010 — Evidence schema and temporal/conflict semantics | Resolve the canonical evidence requirements before implementation-specific schema selection |
| OTD-011 — Execution integration | Defer; outside first-release core |
| OTD-012 — Governance mechanisms and institutional/legal structure | Keep policy and authority records representable; defer governance machinery |
| OTD-013 — Preservation funding and incentives | Capture cost/continuity evidence when available; defer incentive mechanism selection |
| OTD-014 — Dataset scope and preservation | Keep out of first-release binary-preservation scope unless a separately justified narrow requirement emerges |

### 14.7 Immediate next work

The next useful technical comparison should begin with a compact **Canonical Data & Identity Decision Pack** covering OTD-001, OTD-002, and the relevant parts of OTD-010. It should define evaluation questions and compare plausible standards/formats without prematurely designing a database.

In parallel, prepare the **Integrity & Trust Decision Pack** for OTD-005 and the security-relevant dependencies of OTD-006. Do not select a cryptographic algorithm or identity provider until exact verification and key-lifecycle requirements are mapped.

Only after these foundations are sufficiently clear should the work move to API/client architecture, persistence/indexing, and storage/retrieval options.

### 14.8 Decision status and evidence limitation

This section establishes sequencing, scope, comparison criteria, and evidence expectations. It does not select technologies or establish implementation status. Existing OTD entries remain open until an explicit, evidence-backed decision is recorded. The current architecture repository does not by itself establish which application components, deployed contracts, or operational services already exist; those must be inspected separately before a decision depends on them.


## 15. Canonical Data & Identity Decision Pack — Comparative Assessment

**Status:** Comparative architecture assessment and recommended direction. The recommendations below are proposed design defaults, not final technology selections or implementation approval. They refine OTD-001, OTD-002, and relevant parts of OTD-010.

### 15.1 Decision questions

This pack addresses four related but separate questions:

1. How should Tessera identify logical records such as models, versions, artifacts, manifests, and evidence?
2. How should Tessera identify and verify exact file bytes independently of storage location?
3. How should a record refer to content that may be retrieved from different providers or networks?
4. How should canonical metadata and manifests be represented, validated, versioned, and made reproducibly hashable or signable?

These questions must not be collapsed into one identifier or one serialization format.

### 15.2 Identifier classes that must remain distinct

| Identifier/reference class | What it identifies | Required stability |
|---|---|---|
| Model Record ID | A continuing model lineage | Stable across renames, hosting changes, and releases |
| Model Version / Release ID | A distinct version or release subject | Stable for that release identity; different releases remain distinct even if labels match |
| Artifact Record ID | A logical artifact subject in Tessera's identity graph | Stable across relocation, mirroring, and provider changes |
| Manifest Revision ID | One immutable description of a package/release scope | New revision for material content or scope changes |
| Evidence / Claim / Decision ID | An attributable assertion, observation, finding, or decision | Stable for its recorded historical subject |
| Content Fingerprint | Exact bytes under a named digest method and scope | Recomputed from bytes; method and scope are explicit |
| Content Address / Retrieval Reference | A way to locate or request content through a specific addressing ecosystem | Replaceable and potentially provider/network-specific |
| Acquisition / Occurrence ID | A particular receipt or observation of bytes from a source | Distinct for each materially distinct acquisition context |

An identifier for a logical record MUST NOT be substituted for a byte fingerprint, and a content address MUST NOT silently become the only identity of the record it locates.

### 15.3 Logical record identifier options

| Option | Strengths | Limitations for Tessera | Assessment |
|---|---|---|---|
| Content-derived identifier for every record | Naturally binds identifier to a particular representation; useful for immutable content objects and deduplication | A model identity is not a fixed byte object; metadata corrections or new evidence change representation; identity becomes coupled to canonicalization and hash choices; does not naturally represent mutable lineage | Reject as the universal record-ID model; retain for immutable content representations where useful |
| Opaque random identifier (UUIDv4-class) | Can be generated independently without a central allocator; does not intentionally disclose creation time; widely understood and supported | Does not encode type or meaning; uniqueness is probabilistic; sorting by creation time requires separate time fields | Strong candidate for logical record identities |
| Time-ordered opaque identifier (UUIDv7-class) | Independently generated; sortable by embedded time; standardized; can help index locality | Exposes approximate creation time; clocks and generation behavior affect ordering; ordering is not proof of causal order or authority | Useful operational candidate, but its time disclosure must be justified |
| Human-readable names or publisher labels | Convenient for display and search | Mutable, ambiguous, duplicated, localized, and controlled by external parties | Descriptive aliases only; never canonical identity |
| Sequential database IDs | Simple within one authority and compact | Central allocator/deployment coupling; poor fit for independent creation and export/import across operators | Not suitable as the portable canonical identity |

**Recommended direction:** use opaque, independently generated record identifiers for logical records, with record type and schema/contract context represented separately. Keep publisher labels, names, aliases, and external platform identifiers as attributed references rather than primary identity.

UUIDv4-class and UUIDv7-class identifiers remain candidates for comparison. UUIDv7 is standardized as a time-ordered UUID in RFC 9562, but its timestamp characteristic creates a privacy trade-off; UUIDv4-class random identifiers avoid intentionally embedding creation time. Neither is selected in this pack. The decision should consider language/runtime support, collision handling, indexing behavior, privacy, and offline generation.

### 15.4 Artifact identity and content addressing options

| Option | Strengths | Limitations | Assessment |
|---|---|---|---|
| Raw digest as the sole Artifact Record ID | Directly tied to bytes; simple verification and deduplication | Cannot represent distinct acquisition/provenance contexts; couples record identity to digest algorithm; does not identify model/version role; a digest alone is not authenticity or rights evidence | Reject as the sole artifact-record identity |
| Opaque Artifact Record ID plus one or more fingerprint assertions | Separates logical identity from byte verification; supports multiple algorithms and later cryptographic migration; retains provenance and occurrence history | Requires explicit linking and conflict rules; duplicate byte objects may have multiple logical records | Recommended canonical model |
| Content-addressed identifier such as CID as the sole Artifact Record ID | Useful for content-addressed retrieval and self-describing content references; avoids location-specific addressing | Ecosystem-specific representation and processing choices; chunking/DAG layout can affect identifiers; couples canonical identity to addressing/content representation; does not replace source/acquisition records | Support as an optional content-address/retrieval reference, not as universal canonical identity |
| Provider URL or storage key | Directly usable for retrieval from a known service | Mutable, provider-specific, may expire or disappear, and can point to substituted bytes | Retrieval location only; never canonical identity |

**Recommended direction:** an Artifact Record has an opaque stable record ID and one or more attributed Content Fingerprint Assertions. Each fingerprint assertion states the exact byte scope, digest method/parameters, source or verifier, time context, and finding status. A particular IPFS CID, OCI digest reference, URL, object key, or other provider/network address is stored separately as a content-address or retrieval reference.

This preserves Tessera's provider independence and allows the same bytes to be referenced by multiple addressing systems without merging their acquisition histories or publisher claims.

### 15.5 Content fingerprint and addressing considerations

The architecture should support algorithm agility and multiple fingerprint assertions over time. It should not assume that one digest remains the only acceptable method for the entire preservation lifetime.

A fingerprint record must distinguish:
- the exact byte subject and whether it refers to a whole file, a package, a block, or another explicitly defined scope;
- the digest method and parameters;
- the digest value;
- who produced or verified the assertion;
- when and under what tool/context it was produced;
- whether the assertion is publisher-declared, independently recomputed, disputed, stale, or otherwise qualified.

A CID is a structured content address containing information such as a multihash and codec. It is not necessarily interchangeable with a plain digest of the original whole file. IPFS documentation also describes how chunking and DAG processing choices can affect the resulting CID. Therefore, Tessera must not compare a CID string to a raw file digest as if they were the same representation.

**Candidate use:** study CIDv1 and OCI-style content descriptors as interoperability patterns. Do not make either IPFS or OCI a mandatory Tessera dependency. OCI descriptors are useful precedent for carrying media type, digest, and byte size together; their container-image manifest model should not be adopted wholesale without proving that it fits model-release packages.

### 15.6 Metadata and manifest representation options

| Option | Strengths | Limitations for Tessera | Assessment |
|---|---|---|---|
| JSON with a published schema | Human-readable, broad tooling, straightforward HTTP/CLI integration, accessible to independent implementations | Requires explicit schema/version rules; ordinary JSON serialization is not automatically byte-deterministic; numbers and Unicode handling need defined constraints | Strong first-release candidate |
| JSON + JSON Schema | Adds a standard validation vocabulary and reusable schema tooling while preserving JSON accessibility | Schema validation cannot prove truth, rights, authenticity, completeness, or semantic consistency by itself | Recommended validation approach if JSON is selected |
| JSON + JCS canonicalization | Defines a repeatable canonical JSON representation suitable for hashing/signing; keeps ordinary JSON as the exchange representation | Constrained I-JSON/ECMAScript number model; does not normalize Unicode; requires strict implementation conformance and explicit rules for unsupported values | Strong candidate for deterministic metadata representation |
| Deterministic CBOR | Compact binary representation; RFC 8949 defines deterministic encoding requirements suitable for reproducible encoding when profile rules are fixed | Less directly inspectable by humans; tooling and debugging can be less familiar; a Tessera-specific profile and interoperability tests would still be required | Credible alternative if size, binary transport, or constrained environments justify it |
| Bespoke binary format | Can be optimized for a narrow workload | Creates specification, tooling, migration, and interoperability burden; difficult to justify before evidence of a standards gap | Do not pursue for the first release |
| Adopt an ecosystem-specific manifest unchanged | Can improve compatibility with a particular ecosystem | May encode assumptions about containers, model hosting, storage, or execution that do not cover Tessera's archive, evidence, rights, and historical registry semantics | Reuse proven patterns and adapters; do not outsource Tessera's canonical semantics to one ecosystem |

**Recommended direction for comparative testing:** start with JSON as the candidate exchange representation, a versioned JSON Schema for structural validation, and JCS as a candidate deterministic representation for cryptographic operations. Keep deterministic CBOR as the principal alternative to test, not as an automatic rejection.

This is not yet a final selection. Before adoption, test representative Tessera records, including multilingual metadata, large manifests, unknown/partial fields, exact number handling, schema evolution, canonicalization across independent implementations, and signature/hash reproducibility.

Important limitation: JCS provides deterministic representation under its defined JSON constraints; it does not establish that two semantically equivalent records are identical if they differ in application-level meaning, nor does it normalize Unicode strings. Tessera must define semantic normalization and validation rules separately, without silently changing source text.

### 15.7 Manifest structure: recommended semantic pattern

Tessera's manifest should remain a Tessera-owned semantic contract, even if it borrows proven descriptor patterns from OCI or content-addressed ecosystems.

At minimum, each immutable manifest revision should identify:
- manifest record ID and revision;
- exact model/version/release scope;
- author/source and whether the manifest is declared, captured, inspected, or assembled;
- component descriptors with role, requirement status, presence status, and source context;
- artifact record references where resolved;
- optional fingerprint assertions and retrieval/content-address references;
- explicit external dependencies, missing components, restricted components, and unknowns;
- parent/superseding manifest revision where applicable;
- schema/contract version and relevant processing/inspection context.

Each component descriptor should keep separate:
1. the logical Artifact Record reference;
2. one or more byte fingerprint assertions;
3. optional content-address and retrieval references;
4. the component's role and relationship to the release;
5. its declared/observed presence and verification state.

A manifest describes a package scope. A Completeness Assessment is a separate finding against a particular manifest revision, scope, and assessment method. Structural validity of a manifest does not prove completeness or usability.

### 15.8 Record immutability, revision, and signatures

Recommended baseline rules:

1. Logical record IDs remain stable for the lifetime of the record.
2. Material changes to a manifest, claim, or policy-bearing record create a new immutable revision or linked record; they do not silently alter previously published bytes.
3. A current view may point to the preferred revision, but historical revisions remain addressable and attributable.
4. Corrections and supersession are explicit relationships with source, reason, and time context.
5. Cryptographic signatures, where used, bind to a defined immutable representation and identify the exact schema/canonicalization/signature context.
6. A signature proves control of the relevant signing key over the signed representation within its cryptographic scope; it does not alone prove real-world identity, legal authority, truth, rights, or safety.
7. Key rotation, compromise, revocation, and algorithm migration add new evidence and findings; they do not rewrite the historical signature event.
8. Unknown fields and extension handling must be explicit. Implementations must not silently discard security-relevant fields and then report successful verification of the original record.

### 15.9 Candidate standards and patterns for evaluation

The following are candidates or reference patterns, not approved dependencies:

- **RFC 9562 UUIDs:** standardized opaque identifier family, including random and time-ordered variants.
- **RFC 8785 JCS:** deterministic JSON representation for cryptographic hashing/signing under its defined constraints.
- **RFC 8949 CBOR:** binary data representation with deterministic encoding rules.
- **JSON Schema 2020-12:** structural validation of JSON record shapes.
- **IPFS CIDv1 / Multiformats:** self-describing content-address references; optional interoperability target.
- **OCI content descriptors:** useful precedent for associating media type, digest, and byte size; not a complete Tessera model manifest.

These standards solve different problems. No one of them supplies the complete Tessera identity, provenance, rights, archive, or completeness model.

### 15.10 Recommended direction and remaining open choices

**Recommended architecture direction:**
- Opaque stable IDs for logical records.
- Separate, attributable fingerprint assertions for exact bytes.
- Separate content-address and provider retrieval references.
- Versioned, immutable manifest revisions with explicit component descriptors.
- Separate completeness assessments.
- A portable human-readable metadata representation as the first candidate, with deterministic canonicalization for cryptographic operations.
- Algorithm and format agility, with explicit schema/contract versions and migration lineage.

**Still open for evidence-backed selection:**
- UUIDv4-class versus UUIDv7-class or another interoperable opaque identifier.
- Whether artifact record IDs are generated by intake operators, registrars, or any conforming participant, and how duplicate/conflicting registration is reconciled.
- Initial digest algorithm(s), future migration policy, and exact byte-scope conventions.
- JSON/JCS profile versus deterministic CBOR profile, including cross-language conformance.
- Whether an OCI-inspired descriptor subset is sufficient or a dedicated Tessera descriptor schema is required.
- Exact manifest revision, extension, unknown-field, and compatibility rules.
- Signature envelope and key lifecycle choices, handled jointly with the Integrity & Trust Decision Pack.

### 15.11 Conformance cases required before adoption

Any selected approach must pass at least these cases:

1. Same model name from two unrelated publishers does not collapse model identities.
2. Same version label from different releases remains distinguishable.
3. Identical bytes acquired from two sources may share a verified fingerprint while preserving separate occurrence and provenance records.
4. A filename, URL, gateway, or provider change does not change the artifact record identity.
5. A byte change produces a different fingerprint result and cannot silently mutate the historical artifact subject.
6. A derivative receives its own artifact identity and explicit lineage.
7. Different manifest revisions remain independently addressable and verifiable.
8. Unknown or external components are not interpreted as absent or included.
9. Two independent implementations produce the same deterministic representation for the same conforming record.
10. Unsupported numeric values, duplicate keys, malformed encodings, and ambiguous canonicalization are rejected or handled by explicit rules.
11. Unicode strings are preserved and semantic normalization is not applied silently.
12. A schema-valid record with false or unsupported claims is not presented as fact merely because validation passed.
13. A signature over a prior manifest revision does not validate a materially changed revision.
14. A content address from one storage ecosystem can coexist with other retrieval references without changing canonical identity.
15. A record export can be imported by an independent implementation while preserving IDs, revisions, source attribution, and unknown states.

### 15.12 Sources and scope of external standards review

The comparative observations above use the following primary specifications and project documentation:
- RFC 9562 defines UUID formats, including UUIDv7 and UUIDv4.
- RFC 8785 defines JCS and its constraints for deterministic JSON representation.
- RFC 8949 defines CBOR and deterministic encoding requirements.
- JSON Schema's official specification site identifies 2020-12 as the current specification version.
- IPFS specifications define CIDv1 as a self-describing content address using multicodec and multihash; IPFS documentation distinguishes CIDs from raw file hashes and describes content-addressing behavior.
- OCI Image Specification describes content descriptors containing media type, digest, and byte size.

These sources establish what the standards describe, not that they are automatically the right choices for Tessera. No implementation, interoperability benchmark, security audit, or production-scale test has been performed as part of this assessment.
