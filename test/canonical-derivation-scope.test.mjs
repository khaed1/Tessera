import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeRecordJson, parseRecordSet, validateRecordSet } from "../dist/contracts/canonical/index.js";
import { deepFreeze, id, sample } from "./support/canonical/index.mjs";

// Scope under test: per source, every head must fit some acyclic reading
// selecting one whole head per artifact. See checkDerivation in derivation.ts.
const S1 = id("source", 1);
const S2 = id("source", 2);
const S3 = id("source", 3);
const sources = [S1, S2, S3].map((sourceId, n) => ({ ...sample("source"), sourceId, revisionId: id("revision", 900 + n) }));
const base = sample("artifact");
const from = (artifactId, sourceId = S1, status = "asserted") => ({ artifactId, sourceId, status });
/** Revision n of an artifact; `previous` is a revision number or null. */
const artifact = (artifactId, n, previous, ...edges) => ({
  ...base, artifactId, revisionId: id("revision", n),
  ...(previous === null ? {} : { previousRevisionId: id("revision", previous) }),
  derivation: edges.length ? "derived" : "original", derivedFrom: edges,
});

/** Every record order for a small set, otherwise the given and reversed orders. */
function orders(records) {
  if (records.length > 5) return [records, records.toReversed()];
  if (records.length < 2) return [records];
  return records.flatMap((record, n) => orders(records.toSpliced(n, 1)).map((rest) => [record, ...rest]));
}

/** Accepted in any order, with every claim returned as supplied. */
function accepts(...artifacts) {
  for (const order of orders(artifacts)) {
    const set = deepFreeze([...order, ...sources]);
    const text = JSON.stringify(set);
    const result = validateRecordSet(set);
    assert.deepEqual(result, { valid: true, value: set, errors: [] });
    assert.equal(result.value, set);
    assert.equal(JSON.stringify(result.value), text);
    assert.deepEqual(parseRecordSet(decodeRecordJson(text)), set);
  }
}

/**
 * Rejected in any order, only for derivation cycles, and each path resolves to
 * the edge it names. `closers` lists the [revision number, parent] edges on the
 * cycle, any of which may be the one reported as closing it.
 */
function rejects(artifacts, closers) {
  const allowed = new Set(closers.map(([n, parent]) => `${id("revision", n)} ${parent}`));
  for (const order of orders(artifacts)) {
    const set = deepFreeze([...order, ...sources]);
    const result = validateRecordSet(set);
    assert.equal(result.valid, false, JSON.stringify(set));
    assert.ok(result.errors.length > 0);
    assert.equal(new Set(result.errors.map((issue) => issue.path)).size, result.errors.length);
    for (const issue of result.errors) {
      assert.equal(issue.keyword, "derivation-cycle");
      const [, index, item] = /^\/(\d+)\/derivedFrom\/(\d+)\/artifactId$/.exec(issue.path);
      const parent = set[index].derivedFrom[item].artifactId;
      assert.equal(issue.params.id, parent);
      assert.ok(allowed.has(`${set[index].revisionId} ${parent}`), `unexpected edge ${issue.path}`);
    }
  }
}

test("scope: one source's loop over current revisions is rejected", () => {
  rejects([artifact("A", 1, null, from("B")), artifact("B", 2, null, from("A"))], [[1, "B"], [2, "A"]]);
  rejects([
    artifact("A", 1, null, from("B")), artifact("B", 2, null, from("C")), artifact("C", 3, null, from("root"), from("A")),
    artifact("root", 4, null),
  ], [[1, "B"], [2, "C"], [3, "A"]]);
});

test("attribution: a loop pooled from independent sources is kept", () => {
  accepts(artifact("A", 1, null, from("B", S1)), artifact("B", 2, null, from("A", S2)));
  accepts(artifact("A", 1, null, from("B", S1, "verified")), artifact("B", 2, null, from("A", S2, "verified")));
  accepts(
    artifact("A", 1, null, from("B", S1)), artifact("B", 2, null, from("C", S2)), artifact("C", 3, null, from("A", S3)),
  );
});

test("attribution: another source neither hides nor joins one source's own loop", () => {
  rejects([
    artifact("A", 1, null, from("B", S2), from("B", S1)), artifact("B", 2, null, from("A", S1), from("C", S2)),
    artifact("C", 3, null),
  ], [[1, "B"], [2, "A"]]);
  // Both sources loop, so each has its own finding.
  const both = [artifact("A", 1, null, from("B", S1), from("B", S2)), artifact("B", 2, null, from("A", S1), from("A", S2))];
  assert.deepEqual(validateRecordSet([...both, ...sources]).errors.map((issue) => issue.path),
    ["/1/derivedFrom/0/artifactId", "/1/derivedFrom/1/artifactId"]);
});

test("status: a loop needing a disputed edge is kept", () => {
  accepts(artifact("A", 1, null, from("B")), artifact("B", 2, null, from("A", S1, "disputed")));
  accepts(artifact("A", 1, null, from("B", S1, "disputed")), artifact("B", 2, null, from("A", S1, "disputed")));
});

test("status: every affirmative status counts, alone or mixed", () => {
  const affirmed = ["asserted", "observed", "verified", "inferred"];
  for (const first of affirmed) for (const second of affirmed) {
    rejects([artifact("A", 1, null, from("B", S1, first)), artifact("B", 2, null, from("A", S1, second))], [[1, "B"], [2, "A"]]);
  }
});

test("status: one source's dispute does not veto an edge another source affirms", () => {
  rejects([
    artifact("A", 1, null, from("B", S1), from("B", S2, "disputed")), artifact("B", 2, null, from("A", S1)),
  ], [[1, "B"], [2, "A"]]);
});

test("revisions: a loop needing a superseded claim is kept", () => {
  // The current snapshot no longer includes A from B. It proves no withdrawal.
  accepts(artifact("A", 1, null, from("B")), artifact("A", 2, 1), artifact("B", 3, null), artifact("B", 4, 3, from("A")));
  // Superseded at any depth, not only by the next revision.
  accepts(
    artifact("A", 1, null, from("B")), artifact("A", 2, 1), artifact("A", 3, 2, from("C")), artifact("B", 4, null, from("A")),
    artifact("C", 5, null),
  );
});

test("revisions: a later omission or dispute changes the snapshot only", () => {
  const cycle = [artifact("A", 1, null, from("B")), artifact("B", 2, null, from("A"))];
  rejects(cycle, [[1, "B"], [2, "A"]]);
  accepts(...cycle, artifact("B", 3, 2));
  accepts(...cycle, artifact("B", 3, 2, from("A", S1, "disputed")));
});

test("revisions: S2's later dispute leaves S1's prior evidence addressable", () => {
  const prior = artifact("A", 1, null, from("B", S1, "observed"));
  const later = artifact("A", 2, 1, from("B", S2, "disputed"));
  const reverse = artifact("B", 3, null, from("A", S1));
  accepts(prior, later, reverse);
  const records = parseRecordSet([later, reverse, prior, ...sources]);
  const history = records.find((record) => record.revisionId === records[0].previousRevisionId);
  assert.deepEqual(history.derivedFrom, [from("B", S1, "observed")]);
  assert.deepEqual(records[0].derivedFrom, [from("B", S2, "disputed")]);
});

test("revisions: a true cycle involving a later revision is rejected", () => {
  // A's first revision is clean; its later one closes the loop with B's only revision.
  rejects([artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("B", 3, null, from("A"))], [[2, "B"], [3, "A"]]);
  // Restated by a later revision, the edge remains current.
  rejects([artifact("A", 1, null, from("B")), artifact("A", 2, 1, from("B")), artifact("B", 3, null, from("A"))],
    [[2, "B"], [3, "A"]]);
  // Later revisions on both sides.
  rejects([
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("B", 3, null), artifact("B", 4, 3, from("A")),
  ], [[2, "B"], [4, "A"]]);
});

test("branches: a cycle on one branch is rejected and located on that branch", () => {
  const fork = [artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1, from("C"))];
  rejects([...fork, artifact("B", 4, null, from("A")), artifact("C", 5, null)], [[2, "B"]]);
  // The other branch does not supersede it; a revision continuing its own branch does.
  accepts(...fork, artifact("A", 6, 2), artifact("B", 4, null, from("A")), artifact("C", 5, null));
});

test("branches: a loop pooled from branches of two artifacts is kept", () => {
  // Each direction can use the other artifact’s empty head.
  accepts(
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1),
    artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4),
  );
});

test("branches: every choice of A and B loops, directly or through C and D", () => {
  rejects([
    artifact("feeder", 9, null, from("A")),
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1, from("C")),
    artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4, from("D")),
    artifact("C", 7, null, from("B")), artifact("D", 8, null, from("A")),
  ], [[2, "B"], [3, "C"], [5, "A"], [6, "D"], [7, "B"], [8, "A"]]);
});

test("branches: three artifacts each choosing either other artifact have no acyclic reading", () => {
  rejects([
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1, from("C")),
    artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4, from("C")),
    artifact("C", 7, null), artifact("C", 8, 7, from("A")), artifact("C", 9, 7, from("B")),
  ], [[2, "B"], [3, "C"], [5, "A"], [6, "C"], [8, "A"], [9, "B"]]);
});

test("branches: A's empty sibling cannot rescue its impossible head through both B choices", () => {
  rejects([
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1),
    artifact("B", 4, null), artifact("B", 5, 4, from("C")), artifact("B", 6, 4, from("D")),
    artifact("C", 7, null, from("A")), artifact("D", 8, null, from("A")),
  ], [[2, "B"]]);
});

test("branches: all parents in a head are required, even alongside a root", () => {
  rejects([
    artifact("A", 1, null), artifact("A", 2, 1, from("root"), from("B")), artifact("A", 3, 1),
    artifact("B", 4, null, from("A")), artifact("root", 5, null),
  ], [[2, "B"]]);
});

test("branches: a head mentioning only another source projects to an empty choice", () => {
  accepts(
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1, from("B", S2)),
    artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4, from("A", S2)),
  );
});

test("branches: a loop required by every reading is rejected", () => {
  const shared = [
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), { ...artifact("A", 3, 1, from("B")), name: "other" },
  ];
  rejects([...shared, artifact("B", 4, null, from("A"))], [[2, "B"], [3, "B"], [4, "A"]]);
  // B is forked too, but both of its branches name A.
  rejects([
    ...shared, artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4, from("A"), from("C")), artifact("C", 7, null),
  ], [[2, "B"], [3, "B"], [5, "A"], [6, "A"]]);
  // Affirmed on one branch and disputed on the other allows an empty projection.
  accepts(
    artifact("A", 1, null), artifact("A", 2, 1, from("B")), artifact("A", 3, 1, from("B", S1, "disputed")),
    artifact("B", 4, null), artifact("B", 5, 4, from("A")), artifact("B", 6, 4, from("A", S1, "disputed")),
  );
});

test("branches: a branch edge loops through single-head edges of any length, per source", () => {
  const fork = [artifact("A", 1, null), artifact("A", 2, 1, from("D")), artifact("A", 3, 1)];
  const link = (sourceId) => [
    artifact("D", 4, null, from("C", sourceId)), artifact("C", 5, null, from("B")), artifact("B", 6, null, from("A")),
  ];
  rejects([...fork, ...link(S1)], [[2, "D"]]);
  accepts(...fork, ...link(S2));
});

test("IDs are compared exactly", () => {
  accepts(artifact("A", 1, null, from("b")), artifact("b", 2, null, from("a")), artifact("a", 3, null));
  accepts(artifact("A", 1, null, from("B")), artifact("B", 2, null, from("A ")), artifact("A ", 3, null));
});

test("joins and diamonds are not cycles", () => {
  accepts(
    artifact("root", 1, null), artifact("L", 2, null, from("root")), artifact("R", 3, null, from("root")),
    artifact("join", 4, null, from("L"), from("R")),
  );
});

test("claims outside every scope still have their references and predecessors checked", () => {
  const issues = (...set) => validateRecordSet(set).errors.map(({ path, keyword }) => [path, keyword]);
  const later = artifact("A", 2, 1);
  assert.deepEqual(issues(artifact("A", 1, null, from("missing")), later, ...sources),
    [["/0/derivedFrom/0/artifactId", "dangling-reference"]]);
  assert.deepEqual(issues(artifact("A", 1, null, from("B", id("source", 99), "disputed")), later, artifact("B", 3, null)),
    [["/0/derivedFrom/0/sourceId", "dangling-reference"]]);
  assert.deepEqual(issues(artifact("A", 1, null, from(S2, S1, "disputed")), ...sources),
    [["/0/derivedFrom/0/artifactId", "wrong-kind"]]);
  assert.deepEqual(issues(artifact("A", 1, 2), artifact("A", 2, 1)),
    [["/0/previousRevisionId", "predecessor-cycle"], ["/1/previousRevisionId", "predecessor-cycle"]]);
  // A revision of another artifact supersedes nothing, so the loop is still found.
  const wrong = issues(artifact("A", 1, null, from("B")), artifact("B", 2, null, from("A")), artifact("C", 3, 1), ...sources);
  assert.deepEqual(wrong, [["/2/previousRevisionId", "wrong-subject"], ["/1/derivedFrom/0/artifactId", "derivation-cycle"]]);
});

test("deep chains are iterative on single-head edges, branches and mixed sources", () => {
  const length = 12_000;
  const chain = (sourceOf) => Array.from({ length }, (_, n) =>
    artifact(`N${n}`, 1000 + n, null, from(n + 1 < length ? `N${n + 1}` : "end", sourceOf(n))));
  const one = chain(() => S1);
  const end = artifact("end", 1, null);
  const closed = artifact("end", 2, 1, from("N0"));
  const open = artifact("end", 3, 1);
  const issues = (set) => validateRecordSet([...set, ...sources]).errors.map(({ path, keyword }) => [path, keyword]);
  for (const set of [one, one.toReversed()]) {
    assert.deepEqual(issues([...set, end]), []);
    assert.equal(issues([...set, end, closed]).length, 1);
    // Only one branch of "end" closes the loop.
    assert.deepEqual(issues([...set, end, closed, open]), [[`/${length + 1}/derivedFrom/0/artifactId`, "derivation-cycle"]]);
  }
  assert.deepEqual(issues([...chain((n) => (n % 2 ? S1 : S2)), end, closed]), []);
});
