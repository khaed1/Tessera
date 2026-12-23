import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { validateCanonicalRecord, validateSourceRecord } from "../dist/contracts/canonical/records.js";
import {
  ROOT, assertIssue, compileSchema, deepFreeze, id, readJson, readSchema, sample,
} from "./support/canonical/index.mjs";

const schema = compileSchema("source-record");
const minimal = sample("source");
const legacy = readJson("fixtures/canonical/source/valid/legacy-full.json");
const full = readJson("fixtures/canonical/source/valid/full.json");

function accept(value) {
  deepFreeze(value);
  assert.equal(schema(value), true, JSON.stringify(schema.errors));
  assert.equal(validateSourceRecord(value).value, value);
  assert.equal(validateCanonicalRecord(value).value, value);
}

function reject(change, pointer, keyword) {
  const value = deepFreeze({ ...minimal, ...change });
  assert.equal(schema(value), keyword === "consistency", JSON.stringify(value));
  assertIssue(validateSourceRecord(value), pointer, keyword);
  assertIssue(validateCanonicalRecord(value), pointer, keyword);
}

test("v1 minimal, legacy and extended examples preserve their distinct revision contents", () => {
  for (const value of [minimal, legacy, full]) accept(value);
  assert.equal(full.previousRevisionId, legacy.revisionId);
  assert.equal(legacy.previousRevisionId, minimal.revisionId);
  assert.deepEqual(Object.keys(full).sort(), Object.keys(readSchema("source-record").properties).sort());
  for (const sourceType of readSchema("source-record").properties.sourceType.enum) {
    accept({ ...minimal, sourceType, name: "  Alias  " });
  }
  reject({ trusted: true }, "/trusted", "additionalProperties");
  reject({ sources: [] }, "/sources", "additionalProperties");
});

test("identity claims and control evidence are independent and preserve withheld references", () => {
  const { verifiedIdentity, assertedIdentity, controlEvidence } = full;
  for (const claim of [{ verifiedIdentity }, { assertedIdentity }, { controlEvidence }]) {
    accept({ ...minimal, ...claim });
  }
  accept({ ...full, assertedIdentity: { ...assertedIdentity, value: "A different alias" } });
  reject({ verifiedIdentity: { value: "Alias", evidence: verifiedIdentity.evidence } },
    "/verifiedIdentity/verifiedBy", "required");
  reject({ verifiedIdentity: { value: "Alias", verifiedBy: id("source", 2) }, controlEvidence },
    "/verifiedIdentity/evidence", "required");
  reject({ verifiedIdentity: { ...verifiedIdentity, verifiedBy: minimal.sourceId } },
    "/verifiedIdentity/verifiedBy", "consistency");
  reject({ assertedIdentity: { value: "Alias" } }, "/assertedIdentity/assertedBy", "required");
  reject({ assertedIdentity: { ...assertedIdentity, verified: true } },
    "/assertedIdentity/verified", "additionalProperties");
  const evidence = verifiedIdentity.evidence;
  for (const [invalid, key, keyword] of [
    [{ withheldReason: "Restricted" }, "evidenceId", "required"],
    [{ ...evidence, evidenceId: id("source", 1) }, "evidenceId", "pattern"],
    [{ ...evidence, evidenceId: evidence.evidenceId + "\n" }, "evidenceId", "pattern"],
    [{ ...evidence, withheldReason: " " }, "withheldReason", "pattern"],
    [{ ...evidence, contents: "private" }, "contents", "additionalProperties"],
  ]) {
    reject({ verifiedIdentity: { ...verifiedIdentity, evidence: invalid } },
      "/verifiedIdentity/evidence/" + key, keyword);
  }
  reject({ controlEvidence: [{ ...controlEvidence[0], kind: "verified" }] }, "/controlEvidence/0/kind", "enum");
  reject({ controlEvidence: [{ kind: "ownership", evidence }] }, "/controlEvidence/0/assertedBy", "required");
});

test("affiliations preserve distinct attributions and require typed targets", () => {
  const [edge] = full.affiliations;
  accept({ ...minimal, affiliations: [edge, { ...edge, assertedBy: id("source", 8) }] });
  reject({ affiliations: [{ sourceId: edge.sourceId, relation: edge.relation }] },
    "/affiliations/0/assertedBy", "required");
  for (const key of ["sourceId", "assertedBy"]) {
    reject({ affiliations: [{ ...edge, [key]: id("revision", 2) }] }, "/affiliations/0/" + key, "pattern");
  }
  reject({ affiliations: [{ ...edge, relation: "trusted" }] }, "/affiliations/0/relation", "enum");
  reject({ affiliations: [{ ...edge, independent: true }] }, "/affiliations/0/independent", "additionalProperties");
});

test("context and disclosure metadata reject blank, empty or repeated entries", () => {
  for (const key of ["controlEvidence", "affiliations", "limitations", "disclosureRestrictions"]) {
    reject({ [key]: [] }, "/" + key, "minItems");
    reject({ [key]: [full[key][0], structuredClone(full[key][0])] }, "/" + key, "uniqueItems");
  }
  for (const key of ["limitations", "disclosureRestrictions"]) {
    reject({ [key]: ["\t"] }, "/" + key + "/0", "pattern");
  }
  reject({ captureContext: " " }, "/captureContext", "pattern");
  reject({ confidence: "trusted" }, "/confidence", "enum");
  accept({ ...minimal, confidence: "unknown" });
});

for (const field of ["validityPeriod", "observationPeriod"]) {
  test(field + " accepts explicit uncertainty and inclusive calendar bounds without a clock", () => {
    for (const period of [
      "unknown", { start: "unknown", end: "0001-01-01" }, { start: "9999-12-31", end: "unknown" },
      { start: "2000-02-29", end: "2000-02-29" }, { start: "0096-02-29", end: "2024-02-29" },
    ]) accept({ ...minimal, [field]: period });
    for (const start of ["0000-01-01", "2024-2-29", "2024-13-01", "unknown\n", "2024-02-29T00:00:00Z"]) {
      reject({ [field]: { start, end: "unknown" } }, "/" + field + "/start", "pattern");
    }
    reject({ [field]: { start: "unknown" } }, "/" + field + "/end", "required");
    reject({ [field]: { start: "1900-02-29", end: "unknown" } }, "/" + field + "/start", "consistency");
    for (const end of ["2023-02-29", "2024-02-30", "2024-04-31"]) {
      reject({ [field]: { start: "unknown", end } }, "/" + field + "/end", "consistency");
    }
    reject({ [field]: { start: "2024-01-01", end: "2023-12-31" } }, "/" + field + "/end", "consistency");
  });
}

test("SourceRecord declarations require attribution, typed IDs and evidence", () => {
  const parent = path.join(ROOT, "test/scratch");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, "source-"));
  try {
    writeFileSync(path.join(dir, "probe.ts"), `
      import { validateSourceRecord, type SourceRecord, type SourceAffiliation, type SourcePeriod,
        type SourceEvidence, type SourceControlEvidence } from "../../../dist/contracts/canonical/records.js";
      declare const input: unknown;
      const result = validateSourceRecord(input);
      if (result.valid) {
        const source: SourceRecord = result.value;
        const period: SourcePeriod = { start: "2024-02-29", end: "unknown" };
        const evidence: SourceEvidence = { evidenceId: "urn:tessera:evidence:00000001-0000-4000-8000-000000000001" };
        const control: SourceControlEvidence = { kind: "ownership", assertedBy: source.sourceId, evidence };
        const updated: SourceRecord = { ...source, observationPeriod: period, controlEvidence: [control],
          verifiedIdentity: { value: "Alias", verifiedBy: "urn:tessera:source:00000002-0000-4000-8000-000000000002", evidence } };
        // @ts-expect-error Evidence is required even if withheld.
        const bare: SourceRecord["verifiedIdentity"] = { value: "Alias", verifiedBy: source.sourceId };
        // @ts-expect-error An affiliation needs attribution.
        const edge: SourceAffiliation = { relation: "depends-on", sourceId: source.sourceId };
        // @ts-expect-error A source is not an evidence ID.
        const wrong: SourceEvidence = { evidenceId: source.sourceId };
        // @ts-expect-error Control evidence must be nonempty.
        const empty: SourceRecord = { ...source, controlEvidence: [] };
        // @ts-expect-error Confidence has a closed vocabulary.
        const trusted: SourceRecord = { ...source, confidence: "trusted" };
      }
    `);
    writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
      extends: path.join(ROOT, "tsconfig.json"), compilerOptions: { rootDir: ".", noEmit: true }, include: ["probe.ts"],
    }));
    const child = spawnSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", dir],
      { encoding: "utf8" });
    assert.equal(child.status, 0, child.stdout + child.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
