import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ARCHIVE_CLASSES, CUSTODY_STATES, INTAKE_DISPOSITIONS, STATUS_SCHEMA_VERSION, validateStatus,
} from "../dist/contracts/canonical/status.js";

const schema = JSON.parse(readFileSync(new URL("../schemas/status.v1.schema.json", import.meta.url), "utf8"));
const dimensions = {
  intakeDisposition: ["accepted-for-review", "needs-information", "rejected-at-intake", "withdrawn-closed"],
  archiveClass: ["core", "historical-registry"],
  custodyState: ["declared", "observed", "integrity-checked", "recently-retrievable"],
};
const values = {
  intakeDisposition: INTAKE_DISPOSITIONS, archiveClass: ARCHIVE_CLASSES, custodyState: CUSTODY_STATES,
};

function accept(fields) {
  const input = Object.freeze({ schemaVersion: "1", ...fields });
  const result = validateStatus(input);
  assert.deepEqual(result, { valid: true, value: input, errors: [] });
  assert.equal(result.value, input);
}

function reject(input, path) {
  const result = validateStatus(input);
  assert.equal(result.valid, false, JSON.stringify(input));
  assert.ok(result.errors.some(error => error.path === path), JSON.stringify(result.errors));
}

test("v1 exports and reusable schema definitions agree with the vocabulary", () => {
  assert.equal(STATUS_SCHEMA_VERSION, "1");
  for (const [field, expected] of Object.entries(dimensions)) {
    assert.deepEqual(values[field], expected);
    assert.ok(Object.isFrozen(values[field]));
    assert.deepEqual(schema.$defs[field].enum, expected);
    assert.equal(schema.properties[field].$ref, `#/$defs/${field}`);
  }
});

for (const [field, literals] of Object.entries(dimensions)) {
  for (const literal of literals) {
    test(`${field} accepts ${literal} alone and other dimensions reject it`, () => {
      accept({ [field]: literal });
      for (const other of Object.keys(dimensions)) {
        if (other !== field) reject({ schemaVersion: "1", [other]: literal }, "/" + other);
      }
    });
  }

  test(`${field} rejects unknown, mistyped and claim-only values`, () => {
    for (const invalid of ["unknown", "", literals[0].toUpperCase(), "asserted", "verified", "inferred",
      "disputed", null, 1, true, [literals[0]], {}]) {
      reject({ schemaVersion: "1", [field]: invalid }, "/" + field);
    }
  });
}

test("all pairs and triples are independent, including registry with explicit custody", () => {
  for (const intakeDisposition of dimensions.intakeDisposition) {
    for (const archiveClass of dimensions.archiveClass) {
      accept({ intakeDisposition, archiveClass });
      for (const custodyState of dimensions.custodyState) {
        accept({ intakeDisposition, archiveClass, custodyState });
      }
    }
    for (const custodyState of dimensions.custodyState) accept({ intakeDisposition, custodyState });
  }
  for (const archiveClass of dimensions.archiveClass) {
    for (const custodyState of dimensions.custodyState) accept({ archiveClass, custodyState });
  }
});

test("closed object requires version 1 and at least one dimension", () => {
  for (const input of [null, [], "core", {}, { schemaVersion: "1" }]) reject(input, "");
  reject({ archiveClass: "core" }, "/schemaVersion");
  for (const schemaVersion of [1, "2", null]) reject({ schemaVersion, archiveClass: "core" }, "/schemaVersion");
  const valid = { schemaVersion: "1", custodyState: "observed" };
  reject({ ...valid, claimStatus: "observed" }, "/claimStatus");
  reject({ ...valid, status: "verified" }, "/status");
  reject({ ...valid, "extra/~": false }, "/extra~1~0");
  reject({ ...valid, intakeDisposition: "received" }, "/intakeDisposition");
});
