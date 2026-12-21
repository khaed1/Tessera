# Core Archive and Preservation Strategy

**Status:** Strategy decisions and proposals  
**Last updated:** 2026-12-21

This document records the current strategic direction for Tessera's model preservation work. It does not authorize implementation choices, legal conclusions, or automatic archival of candidate models.

## Accepted strategic direction

### 1. Historical + Representative Core Archive

Tessera's Core Archive should preserve both historically significant models and models that represent the breadth and diversity of AI development. Selection should not be limited to the newest or most popular models.

### 2. Two distinct archival collections

The archive distinguishes:

- **Core Model Collection:** models whose files Tessera actually preserves and integrity-checks.
- **Historical Registry:** historically significant models for which Tessera records available metadata, provenance, version/history information, and integrity identifiers, even when file preservation or public redistribution is not possible.

A Historical Registry entry must never imply that model files are held by Tessera or are available for download.

### 3. Two complementary preservation priorities

Tessera should pursue both:

- **Active & Trending Models:** current, popular, newly released, and repeatedly requested models. Eligible candidates may be admitted quickly, followed by review of sustained demand and long-term preservation value.
- **Historical & Representative Models:** historically, scientifically, or technically significant models; important architectural or modality milestones; and underrepresented or at-risk models.

Popularity is a legitimate product and acquisition signal, but it must not crowd out diversity or historical preservation. A currently popular model may later become historically significant.

### 4. Separate discovery, distribution, and preservation

These are related but distinct functions:

- **Discovery:** helping users find models they want now.
- **Distribution:** providing reliable, verifiable access and downloads.
- **Preservation:** making an explicit longer-term commitment to retain model files and/or historical records.

A model being discoverable or downloadable does not automatically mean it belongs in the permanently funded Core Model Collection.

### 5. Proactive preservation monitoring

Tessera should establish a proactive program that monitors models and sources for signals of possible disappearance or reduced availability, identifies candidates at risk, prioritizes them, and routes them for review.

Monitoring is not automatic archival. Every preservation or distribution decision remains subject to eligibility review, including rights and licensing, provenance, privacy, and applicable safety requirements.

### 6. Hybrid monitoring strategy

Tessera's monitoring approach should combine two complementary modes:

- **Curated monitoring:** continuously track selected, trusted sources and curated lists that are known to publish or maintain important models.
- **Broad discovery:** allow discovery of relevant models and emerging sources beyond the curated set, so the monitoring system does not become limited to a fixed list of platforms or publishers.

This hybrid direction is intended to balance signal quality and operational focus with breadth and the ability to detect models or sources outside established channels. The specific source list, discovery methods, monitoring cadence, and prioritization signals remain open questions.

Discovery or a monitoring alert does not trigger automatic preservation. Candidates must still pass the applicable eligibility and selection reviews.

## Proposed operating framework

### Candidate assessment pipeline

1. **Candidate Discovery** — identify candidates across model repositories, research publications, labs, universities, and open communities.
2. **Eligibility Check** — assess provenance, rights, licensing, privacy, and safety.
3. **Individual Assessment** — assess historical, technical, scientific, and community significance, as well as disappearance risk.
4. **Portfolio Assessment** — determine what the candidate adds to the collection and whether it addresses a representation gap.
5. **Preservation Feasibility** — assess size, cost, integrity verification, replication, and long-term storage sustainability.
6. **Selection Decision** — record the outcome, rationale, evidence, and review date.

### Portfolio-aware selection

Selection should account for the collection as a whole rather than relying only on isolated model scores or rigid quotas. Relevant dimensions include architecture, modality, language, domain, scale, and origin.

Diversity is a tie-breaking and portfolio-shaping consideration when candidates have otherwise comparable preservation value. Fixed quotas are not currently adopted.

### Possible intake outcomes

- Core Model Collection
- Sponsored preservation
- Independent community archive
- Historical Registry
- Not selected at this time

These are proposed intake outcomes, not yet a finalized funding or governance model.

### Censorship-resilience and at-risk models

Tessera should consider models with alternative alignment approaches, including less-restricted or uncensored variants, as part of its broader model landscape. It should also monitor models that become difficult to access because of platform policy changes, publisher withdrawal, government restrictions, or other causes.

The reason for a model's removal or restriction should be recorded only when supported by evidence. Suggested classifications include:

- Government restriction
- Platform policy change
- Publisher withdrawal
- Copyright or licensing issue
- Privacy or safety concern
- Unknown or unverified reason

Tessera should not assume that every removal is censorship, nor should it promise to preserve or redistribute every removed model. Rights, privacy, safety, and applicable legal requirements remain eligibility constraints.

## Open questions

- Which specific sources should be included in the initial curated monitoring set?
- How should broad discovery identify relevant models and emerging sources outside that set?
- What signals should indicate that a model is at risk of disappearing or becoming less available?
- How should disappearance risk and urgency be assessed?
- What review cadence and escalation process should apply to high-risk candidates?
- What are the final admission criteria and funding limits for the Tessera-funded Core Model Collection?
- How should sustained demand be measured without allowing popularity to dominate preservation priorities?
- What legal and operational review process is required for restricted, withdrawn, or less-restricted models?
- Which storage and replication guarantees can Tessera realistically make?

## Non-goals of this document

This strategy does not define implementation architecture, tokenomics, fixed category quotas, final scoring weights, or a blanket policy to mirror all content that disappears from other platforms.
