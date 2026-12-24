import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DEFAULT_WORK_LIMIT, RecordValidationError, parseRecordSet, validateRecordSet } from "../dist/contracts/canonical/index.js";
import { assertIssue, assertValid, deepFreeze, id, sample } from "./support/canonical/index.mjs";

const S1 = id("source", 1);
const S2 = id("source", 2);
const rev = (n) => id("revision", n);
const range = (count) => Array.from({ length: count }, (_, n) => n);
const sources = [S1, S2].map((sourceId, n) => ({ ...sample("source"), sourceId, revisionId: rev(900001 + n) }));
const model = (n) => ({ kind: "model", modelId: id("model", n) });

/** Build model claims from [only head] or [first head, ...], each [child, ...parents]. Several heads follow one root. */
function lineageSet(assertions) {
  const claims = [];
  let last = 0;
  assertions.forEach((heads, n) => {
    const add = ([child, ...parents], fields = {}) => {
      last = Math.max(last, child, ...parents);
      claims.push({
        schemaVersion: "1", recordType: "lineage-assertion", lineageAssertionId: id("lineage-assertion", n + 1),
        revisionId: rev(claims.length + 1), sourceId: S1, status: "asserted",
        assertedAt: { sourceId: S1, value: null, qualifier: "unknown" }, relation: parents.length > 1 ? "merge-of" : "fork",
        child: model(child), parents: parents.map(model), ...fields,
      });
    };
    add(heads[0]);
    const root = rev(claims.length);
    if (heads.length > 1) for (const head of heads) add(head, { previousRevisionId: root });
  });
  const subjects = range(last).map((n) => ({ ...sample("model"), modelId: id("model", n + 1), revisionId: rev(100001 + n) }));
  return deepFreeze([...claims, ...subjects, ...sources]);
}

/** Build artifacts from lists of heads, each a list of [parent, sourceId, status]. */
function derivationSet(artifacts) {
  const records = [];
  artifacts.forEach((heads, n) => {
    const add = (edges, fields = {}) => records.push({
      ...sample("artifact"), artifactId: id("artifact", n + 1), revisionId: rev(records.length + 1), memberships: [],
      derivation: edges.length ? "derived" : "original",
      derivedFrom: edges.map(([parent, sourceId, status]) => ({ artifactId: id("artifact", parent), sourceId, status })), ...fields,
    });
    add(heads[0]);
    const root = rev(records.length);
    if (heads.length > 1) for (const head of heads) add(head, { previousRevisionId: root });
  });
  return deepFreeze([...records, ...sources]);
}

/**
 * A chain of diamonds, closed by the two edges end > x > 1. Each diamond is a
 * merge and one fork (left > next | right > next), so every path through the
 * chain makes another combination of choices. A separate fork reads acyclically.
 */
function diamondChain(count) {
  const end = 3 * count + 1;
  return lineageSet([
    ...range(count).flatMap((n) => {
      const top = 3 * n + 1;
      return [[[top, top + 1, top + 2]], [[top + 1, top + 3], [top + 2, top + 3]]];
    }),
    [[end, end + 1]], [[end + 1, 1]], [[end + 2, end + 3], [end + 3, end + 2]],
  ]);
}

/**
 * One fork per pigeon, one changing-child head per hole. Two pigeons in one
 * hole close a cycle, so with one more pigeon than holes no reading exists,
 * and every fork interlocks with every other.
 */
function interlocked(holes, pigeons = holes + 1) {
  const at = (pigeon, hole) => pigeon * holes + hole + 1;
  return lineageSet(range(pigeons).map((pigeon) => range(holes).map((hole) =>
    [at(pigeon, hole), ...range(pigeons).filter((other) => other !== pigeon).map((other) => at(other, hole))])));
}

/** Forks (a > b | b > a), each on its own cycle of the union graph. */
const unrelated = (count) => lineageSet(range(count).map((n) => [[2 * n + 1, 2 * n + 2], [2 * n + 2, 2 * n + 1]]));

const digest = (results) => createHash("sha256").update(JSON.stringify(results)).digest("hex").slice(0, 16);

function assertExceeded(result, limit) {
  assert.deepEqual([result.valid, result.errors.map(({ path, keyword, params }) => ({ path, keyword, params }))],
    [false, [{ path: "", keyword: "validation-budget-exceeded", params: { limit } }]]);
}

// The expectations of the tests named "R3 parity" were recorded from the
// untouched R3 build (6c15f1d). They cover every field of every issue.
test("R3 parity: the diamond chain within budget", () => {
  // Whatever the length, both alternatives of the first fork are named. Every other cycle shares one of them.
  for (const count of [1, 2, 4, 6, 8]) {
    const result = validateRecordSet(diamondChain(count));
    assert.deepEqual(result.errors.map(({ path, keyword }) => `${keyword} ${path}`),
      ["lineage-cycle /2/parents/0/modelId", "lineage-cycle /3/parents/0/modelId"]);
    assert.equal(digest(result), "c9281b79044ce9cb");
  }
});

test("R3 parity: increasing interlocked forks within budget", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((holes) => digest(validateRecordSet(interlocked(holes)))), [
    "adb05e0c93c0078d", "709c457914d081f4", "4ee96d85eda642a6", "5885367ec6249096", "bea3c5e3d1b7040a", "5b18b78c673f4d94",
  ]);
  for (const holes of [2, 4, 6]) assertValid(validateRecordSet(interlocked(holes, holes)));
});

test("R3 parity: 256 unrelated forks", () => {
  assertValid(validateRecordSet(unrelated(256)));
});

test("R3 parity: generated lineage and derivation sets", () => {
  let state = 1;
  const pick = (count) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return (state >>> 8) % count;
  };
  const others = (self, count, most) => range(count).map((n) => n + 1).filter((n) => n !== self && pick(count) < most);
  const results = { lineage: [], derivation: [] };
  for (let run = 0; run < 600; run++) {
    const nodes = 3 + pick(5);
    results.lineage.push(validateRecordSet(lineageSet(range(2 + pick(6)).map(() => range(1 + pick(3)).map(() => {
      const child = 1 + pick(nodes);
      const parents = others(child, nodes, 1);
      return [child, ...(parents.length ? parents : [child % nodes + 1])];
    })))));
    results.derivation.push(validateRecordSet(derivationSet(range(nodes).map((n) => range(1 + pick(3)).map(() =>
      others(n + 1, nodes, 2).map((parent) => [parent, pick(4) ? S1 : S2, pick(8) ? "asserted" : "disputed"]))))));
  }
  const summary = (list) => ({ accepted: list.filter(({ valid }) => valid).length,
    issues: list.flatMap(({ errors }) => errors).length, digest: digest(list.map(({ valid, errors }) => ({ valid, errors }))) });
  assert.deepEqual({ lineage: summary(results.lineage), derivation: summary(results.derivation) }, {
    lineage: { accepted: 319, issues: 882, digest: "a7b54944c10ad2f3" },
    derivation: { accepted: 189, issues: 1039, digest: "f77338de61912129" },
  });
});

test("budget: the 95-record diamond chain is undecided by default, not cyclic", () => {
  const set = diamondChain(12);
  assert.equal(set.length, 95);
  const result = validateRecordSet(set);
  assertExceeded(result, DEFAULT_WORK_LIMIT);
  assert.deepEqual(validateRecordSet(set), result);
});

test("budget: densely interlocked forks run out in the search, and unrelated forks do not", () => {
  assertExceeded(validateRecordSet(interlocked(8)), DEFAULT_WORK_LIMIT);
  // Linear: 256 forks take no more than 8 times the work that suffices for 32.
  const enough = 32 * 50;
  assertValid(validateRecordSet(unrelated(32), { workLimit: enough }));
  assertValid(validateRecordSet(unrelated(256), { workLimit: 8 * enough }));
});

test("budget: exhaustion at any point gives one issue and never accepts", () => {
  const loop = [[[2, S1, "asserted"]], [[1, S1, "asserted"]]].map((edges) => [edges]);
  for (const [name, set] of Object.entries({
    accepted: unrelated(4), search: interlocked(2), explanation: diamondChain(2), singles: lineageSet([[[1, 2]], [[2, 1]]]),
    derivation: derivationSet(loop), "derivation forks": derivationSet([[[], [[2, S1, "asserted"]]], loop[1]]),
  })) {
    const decided = validateRecordSet(set);
    let limit = 1;
    for (; ; limit++) {
      const result = validateRecordSet(set, { workLimit: limit });
      if (result.errors[0]?.keyword !== "validation-budget-exceeded") {
        assert.deepEqual(result, decided, name);
        break;
      }
      assertExceeded(result, limit);
    }
    assert.ok(limit > 1, name);
    assert.deepEqual(validateRecordSet(set, { workLimit: limit + 1 }), decided, name);
  }
});

test("budget: exhaustion replaces cycle findings only", () => {
  const set = structuredClone(lineageSet([[[1, 2]], [[2, 1]]]));
  set[0].previousRevisionId = rev(999);
  const result = validateRecordSet(set, { workLimit: 1 });
  assertIssue(result, "/0/previousRevisionId", "dangling-reference");
  assertIssue(result, "", "validation-budget-exceeded");
  assert.equal(result.errors.length, 2);
});

test("budget: callers may change the limit but not remove it", () => {
  const set = unrelated(1);
  assert.equal(parseRecordSet(set, {}), set);
  assert.throws(() => parseRecordSet(set, { workLimit: 1 }), (error) => error instanceof RecordValidationError
    && error.errors[0].keyword === "validation-budget-exceeded");
  for (const workLimit of [0, -1, 1.5, NaN, Infinity, "9", null]) {
    assert.throws(() => validateRecordSet(set, { workLimit }), RangeError);
  }
});
