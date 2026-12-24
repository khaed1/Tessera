import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  CHANGE_SCHEMA_VERSION, hasChangePointer, validateChangeRecord,
} from "../dist/contracts/canonical/changes.js";

const fixtures = new URL("../fixtures/canonical/change/", import.meta.url);

function fixture(name) {
  return JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
}

function invalid(value, path, keyword) {
  const result = validateChangeRecord(value);
  assert.equal(result.valid, false, JSON.stringify(result.errors));
  assert.ok(result.errors.some((issue) => issue.path === path && issue.keyword === keyword), JSON.stringify(result.errors));
}

test("accepts independently attributable, append-preserving corrections, disputes and supersessions", () => {
  assert.equal(CHANGE_SCHEMA_VERSION, "1");
  for (const name of ["valid/correction.json", "valid/dispute-unknown-time.json", "valid/supersession.json"]) {
    const value = fixture(name);
    const before = structuredClone(value);
    assert.deepEqual(validateChangeRecord(value), { valid: true, value, errors: [] });
    assert.deepEqual(value, before, "validation does not rewrite a retained assertion");
  }
});

test("a dispute without grounds remains a valid challenge, not an inferred false claim", () => {
  const dispute = fixture("valid/dispute-unknown-time.json");
  assert.equal(Object.hasOwn(dispute, "reason"), false);
  assert.equal(validateChangeRecord(dispute).valid, true);
});

test("requires a reason for every non-dispute action", () => {
  for (const action of ["correction", "clarification", "reassessment", "withdrawal", "supersession"]) {
    const value = fixture("valid/correction.json");
    value.action = action;
    delete value.reason;
    if (action === "supersession") {
      value.replacementRevisionId = fixture("valid/supersession.json").replacementRevisionId;
      value.purpose = fixture("valid/supersession.json").purpose;
    }
    invalid(value, "/reason", "required");
  }
});

test("supersession identifies a replacement and purpose; dispute and withdrawal cannot", () => {
  const supersession = fixture("valid/supersession.json");
  delete supersession.replacementRevisionId;
  invalid(supersession, "/replacementRevisionId", "required");

  const missingPurpose = fixture("valid/supersession.json");
  delete missingPurpose.purpose;
  invalid(missingPurpose, "/purpose", "required");

  for (const action of ["dispute", "withdrawal"]) {
    const value = fixture("valid/correction.json");
    value.action = action;
    value.replacementRevisionId = fixture("valid/supersession.json").replacementRevisionId;
    assert.equal(validateChangeRecord(value).valid, false, `${action} must not replace its target`);
  }
});

test("time null is valid if and only if qualified unknown", () => {
  const exactUnknown = fixture("valid/correction.json");
  exactUnknown.assertedAt.value = null;
  invalid(exactUnknown, "/assertedAt/value", "type");

  const unknownExact = fixture("valid/dispute-unknown-time.json");
  unknownExact.assertedAt.value = "2026-03-01";
  invalid(unknownExact, "/assertedAt/value", "type");
});

test("validates exact revision/source reference shapes without resolving them", () => {
  const target = fixture("valid/correction.json");
  target.targetRevisionId = "urn:tessera:source:22222222-2222-4222-8222-222222222222";
  invalid(target, "/targetRevisionId", "pattern");

  const evidence = fixture("valid/correction.json");
  evidence.evidenceRevisionIds = ["urn:tessera:source:44444444-4444-4444-8444-444444444444"];
  invalid(evidence, "/evidenceRevisionIds/0", "pattern");

  const source = fixture("valid/correction.json");
  source.assertedAt.sourceId += "\n";
  invalid(source, "/assertedAt/sourceId", "pattern");
});

test("accepts only whole-record or unique, RFC 6901 escaped pointer scopes", () => {
  const pointer = fixture("valid/correction.json");
  pointer.scope = ["/", "/a~0b/c~1d"];
  assert.equal(validateChangeRecord(pointer).valid, true);

  for (const [scope, path, keyword] of [
    [[], "/scope", "minItems"],
    [["name"], "/scope/0", "pattern"],
    [["/a~2b"], "/scope/0", "pattern"],
    [["/name", "/name"], "/scope", "uniqueItems"],
  ]) {
    const value = fixture("valid/correction.json");
    value.scope = scope;
    invalid(value, path, keyword);
  }
});

test("rejects predecessor links and direct self-targets", () => {
  const predecessor = fixture("valid/correction.json");
  predecessor.previousRevisionId = predecessor.targetRevisionId;
  invalid(predecessor, "/previousRevisionId", "additionalProperties");

  invalid(fixture("invalid/self-target.json"), "/targetRevisionId", "consistency");

  const replacementSelf = fixture("valid/supersession.json");
  replacementSelf.replacementRevisionId = replacementSelf.revisionId;
  invalid(replacementSelf, "/replacementRevisionId", "consistency");

  const sameReplacement = fixture("valid/supersession.json");
  sameReplacement.replacementRevisionId = sameReplacement.targetRevisionId;
  invalid(sameReplacement, "/replacementRevisionId", "consistency");
});

test("validates linked changes independently", () => {
  const first = fixture("valid/dispute-unknown-time.json");
  const second = fixture("valid/supersession.json");
  second.targetRevisionId = first.revisionId;
  second.replacementRevisionId = fixture("valid/correction.json").targetRevisionId;
  assert.equal(validateChangeRecord(first).valid, true);
  assert.equal(validateChangeRecord(second).valid, true);
});

test("keeps a groundless dispute linked to the exact earlier correction", () => {
  const correction = fixture("valid/correction.json");
  const dispute = fixture("valid/dispute-unknown-time.json");
  dispute.targetRevisionId = correction.revisionId;
  dispute.scope = ["/reason"];
  delete dispute.supportStatus;
  const before = structuredClone([correction, dispute]);

  assert.equal(validateChangeRecord(correction).valid, true);
  assert.equal(validateChangeRecord(dispute).valid, true);
  assert.equal(hasChangePointer(correction, dispute.scope[0]), true);
  assert.deepEqual([correction, dispute], before);
});

test("resolves non-root pointers through own JSON properties, including null leaves", () => {
  const target = JSON.parse(
    '{"":null,"a/b":{"~key":null},"~1":1,"values":[null,{"x":true}],"__proto__":null}',
  );
  Object.setPrototypeOf(target, { inherited: true });
  for (const pointer of ["/", "/a~1b/~0key", "/~01", "/values/0", "/values/1/x", "/__proto__"]) {
    assert.equal(hasChangePointer(target, pointer), true, pointer);
  }
  for (const pointer of ["", "values", "#/values", "/missing", "/values/1/missing", "/values/0/x",
    "/a~1b/~", "/a~1b/~2key", "/inherited", "/constructor", "/toString", "/values/length"]) {
    assert.equal(hasChangePointer(target, pointer), false, pointer);
  }
  assert.equal(hasChangePointer(null, "/"), false);
  assert.equal(hasChangePointer("text", "/0"), false);
  assert.equal(hasChangePointer({ "01": null }, "/01"), true);
  assert.equal(hasChangePointer({ "a~2": true }, "/a~2"), false);
  assert.equal(hasChangePointer({
    get secret() { assert.fail("pointer lookup must not invoke a getter"); },
  }, "/secret"), false);
});

test("requires canonical, in-bounds own array indices", () => {
  const target = [null, , "last"];
  Object.setPrototypeOf(target, { 1: "inherited", 3: "out of bounds" });
  for (const pointer of ["/0", "/2"]) {
    assert.equal(hasChangePointer(target, pointer), true, pointer);
  }
  for (const pointer of ["/1", "/3", "/-", "/-0", "/01", "/+1", "/1.0", "/1e0", "/0\n",
    "/9007199254740993", "/4294967295"]) {
    assert.equal(hasChangePointer(target, pointer), false, pointer);
  }
  assert.equal(hasChangePointer([], "/0"), false);
});

test("requires independent issuer and time attribution and limits purpose to supersession", () => {
  const correction = fixture("valid/correction.json");
  correction.assertedAt.sourceId = fixture("valid/supersession.json").sourceId;
  assert.equal(validateChangeRecord(correction).valid, true);
  delete correction.sourceId;
  invalid(correction, "/sourceId", "required");

  const missingTimeSource = fixture("valid/correction.json");
  delete missingTimeSource.assertedAt.sourceId;
  invalid(missingTimeSource, "/assertedAt/sourceId", "required");

  const missingTime = fixture("valid/correction.json");
  delete missingTime.assertedAt.value;
  invalid(missingTime, "/assertedAt/value", "required");

  for (const action of ["correction", "clarification", "reassessment", "withdrawal", "dispute"]) {
    const value = fixture("valid/correction.json");
    value.action = action;
    value.purpose = "Operational use";
    assert.equal(validateChangeRecord(value).valid, false, action);
  }
});

test("published types narrow by action and time qualifier", () => {
  const filename = fileURLToPath(new URL("./canonical-changes.types.mts", import.meta.url));
  const source = `
    import type { AssertedAt, ChangeRecord, RevisionId } from "../dist/contracts/canonical/changes.js";

    declare const record: ChangeRecord;
    declare const time: AssertedAt;
    if (time.qualifier === "unknown") {
      const value: null = time.value;
    } else {
      const value: string = time.value;
    }

    if (record.action !== "dispute") {
      const reason: string = record.reason;
    } else {
      const reason: string | undefined = record.reason;
      const replacement: undefined = record.replacementRevisionId;
    }
    if (record.action === "supersession") {
      const purpose: string = record.purpose;
      const replacement: RevisionId = record.replacementRevisionId;
      // @ts-expect-error supersession requires a purpose
      const missingPurpose: ChangeRecord = { ...record, purpose: undefined };
    } else {
      const purpose: undefined = record.purpose;
    }
    if (record.action === "withdrawal") {
      const replacement: undefined = record.replacementRevisionId;
    }
    // @ts-expect-error IDs identify immutable assertions
    record.changeId = record.changeId;
    // @ts-expect-error IDs identify immutable revisions
    record.revisionId = record.revisionId;
    // @ts-expect-error Change Records have no predecessor field
    record.previousRevisionId;
    // @ts-expect-error unknown time requires null
    const invalidTime: AssertedAt = { ...time, qualifier: "unknown", value: "2026" };
  `;
  const options = { strict: true, exactOptionalPropertyTypes: true, noEmit: true,
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2024, types: [] };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, ...args) => name === filename
    ? ts.createSourceFile(name, source, options.target, true)
    : getSourceFile(name, ...args);
  const program = ts.createProgram([filename], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(ts.formatDiagnosticsWithColorAndContext(diagnostics, host), "");
});
