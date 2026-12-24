import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCanonicalRecord, validateRecordSet, parseRecordSet, RecordValidationError } from "../dist/contracts/canonical/index.js";
import { id, sample, deepFreeze } from "./support/canonical/index.mjs";

test("record set: equal-content records with different property order keep issue-code order", () => {
  const artifact = { ...sample("artifact"), artifactId: id("source", 98), revisionId: id("revision", 777) };
  const first = {
    schemaVersion: "1", recordType: "change", changeId: id("change", 1), revisionId: id("revision", 1),
    action: "dispute", targetRevisionId: artifact.revisionId, scope: "whole-record",
    sourceId: id("source", 99),
    assertedAt: { sourceId: id("source", 98), value: null, qualifier: "unknown" }, disclosure: "unknown",
  };
  const second = Object.fromEntries(Object.entries(structuredClone(first)).reverse());
  for (const record of [first, second, artifact]) assert.equal(validateCanonicalRecord(record).valid, true);
  let reference;
  for (const records of [[first,second,artifact],[second,first,artifact],[artifact,first,second],
    [artifact,second,first],[first,artifact,second],[second,artifact,first]]) {
    deepFreeze(records);
    for (const options of [undefined, { workLimit: 1 }]) {
      const result = validateRecordSet(records, options);
      assert.equal(result.valid, false);
      const codes = result.errors.map(error => error.keyword);
      reference ??= codes;
      assert.deepEqual(codes, reference);
      assert.equal(result.errors.filter(error => error.keyword === "wrong-kind").length, 2);
      assert.equal(result.errors.filter(error => error.keyword === "dangling-reference").length, 2);
      for (const error of result.errors) {
        if (!["wrong-kind", "dangling-reference"].includes(error.keyword)) continue;
        const value = error.path.slice(1).split("/").reduce((value, key) => value[key], records);
        assert.equal(value, error.params.id);
      }
      assert.throws(() => parseRecordSet(records, options), error => {
        assert.ok(error instanceof RecordValidationError);
        assert.deepEqual(error.errors, result.errors);
        return true;
      });
    }
  }
});
