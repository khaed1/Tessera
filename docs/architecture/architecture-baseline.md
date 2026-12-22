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

## 10. Next architecture work products

The next documents should be developed in this order:

1. **Requirements Taxonomy and Traceability Matrix:** extract atomic, testable requirements from the accepted strategy and link each requirement to its source principle, logical domain, priority, verification approach, and unresolved decisions.
2. **System Context and Trust-Boundary Model:** identify external actors, data flows, trust assumptions, sensitive assets, and authority boundaries.
3. **Domain Responsibility and Interface Map:** define domain ownership, inputs, outputs, and dependencies without prematurely selecting deployment units.
4. **Threat Model and Failure Analysis:** translate decentralization, security, privacy, evidence, and continuity principles into concrete threat scenarios.
5. **Architecture Decision Records:** evaluate specific technical choices only when the preceding artifacts establish the relevant constraints.
6. **Phased Architecture Roadmap:** distinguish first-product requirements from later network and execution capabilities while preserving the long-term direction.

## 11. Baseline status

This document is an initial logical architecture baseline. It is ready for structured requirements extraction, but it is not yet a complete system architecture, implementation specification, security assessment, or confirmation of existing implementation behavior. Its domain boundaries and conceptual flows must be validated and refined through traceability, trust-boundary analysis, and later technical evidence.
