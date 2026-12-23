import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRecordSet, validateRecordSet } from "../dist/contracts/canonical/index.js";
import { assertIssue, assertValid, deepFreeze, id, sample } from "./support/canonical/index.mjs";

const S1 = id("source", 1);
const S2 = id("source", 2);
const rev = (n) => id("revision", n);
const sources = [S1, S2].map((sourceId, n) => ({ ...sample("source"), sourceId, revisionId: rev(900 + n) }));
const kinds = ["model", "model-version"];
const field = (kind) => kind === "model" ? "modelId" : "modelVersionId";
const endpoint = (kind, n) => ({ kind, [field(kind)]: id(kind, n) });
const assertId = (n) => id("lineage-assertion", n);

function subject(kind, n, revision) {
  return { ...sample(kind), [field(kind)]: id(kind, n), revisionId: rev(revision),
    ...(kind === "model-version" ? { modelId: "unresolved" } : {}) };
}

function claim(kind, assertion, revision, child, parents, fields = {}) {
  return {
    schemaVersion: "1", recordType: "lineage-assertion", lineageAssertionId: assertId(assertion),
    revisionId: rev(revision), sourceId: S1, status: "asserted", assertedAt: { sourceId: S1, value: null, qualifier: "unknown" },
    relation: parents.length > 1 ? "merge-of" : "fork", child: endpoint(kind, child),
    parents: parents.map((parent) => endpoint(kind, parent)), ...fields,
  };
}

for (const kind of kinds) {
  const subjects = [1, 2, 3, 4, 5].map((n) => subject(kind, n, 800 + n));
  const link = (assertion, revision, child, parents, fields) => claim(kind, assertion, revision, child, parents, fields);
  const setOf = (claims) => deepFreeze([...claims, ...subjects, ...sources]);

  function accepts(...claims) {
    for (const ordered of [claims, claims.toReversed()]) {
      const set = setOf(ordered);
      const result = validateRecordSet(set);
      assertValid(result);
      assert.equal(result.value, set);
      assert.equal(parseRecordSet(set), set);
    }
  }

  // Which exact parent edges may receive a cycle finding depends on traversal
  // order. Never report a feeder, history, a disputed edge or a wrong field.
  function rejects(claims, closers) {
    const allowed = new Set(closers.map(([revision, parent]) => `${rev(revision)} ${id(kind, parent)}`));
    for (const ordered of [claims, claims.toReversed()]) {
      const set = setOf(ordered);
      const result = validateRecordSet(set);
      assert.equal(result.valid, false);
      assert.ok(result.errors.length > 0);
      assert.equal(new Set(result.errors.map((issue) => issue.path)).size, result.errors.length);
      for (const issue of result.errors) {
        assert.equal(issue.keyword, "lineage-cycle");
        assert.equal(issue.instancePath, issue.path);
        const [, index, parent, actualField] = /^\/(\d+)\/parents\/(\d+)\/(modelId|modelVersionId)$/.exec(issue.path);
        assert.equal(actualField, field(kind));
        const record = set[index];
        const parentId = record.parents[parent][actualField];
        assert.equal(issue.params.id, parentId);
        assert.ok(allowed.has(`${record.revisionId} ${parentId}`), `unexpected edge ${issue.path}`);
      }
    }
  }

  test(`${kind} lineage: one source's two- and three-assertion cycles fail`, () => {
    rejects([link(1, 1, 1, [2]), link(2, 2, 2, [1])], [[1, 2], [2, 1]]);
    rejects([link(1, 1, 1, [2]), link(2, 2, 2, [3]), link(3, 3, 3, [1])], [[1, 2], [2, 3], [3, 1]]);
  });

  test(`${kind} lineage: every affirmative status participates`, () => {
    for (const status of ["asserted", "observed", "verified", "inferred"]) {
      rejects([link(1, 1, 1, [2], { status }), link(2, 2, 2, [1])], [[1, 2], [2, 1]]);
    }
  });

  test(`${kind} lineage: independently attributed cycles and disputed edges are preserved`, () => {
    accepts(link(1, 1, 1, [2]), link(2, 2, 2, [1], { sourceId: S2 }));
    accepts(link(1, 1, 1, [2]), link(2, 2, 2, [1], { status: "disputed" }));
    accepts(link(1, 1, 1, [2], { status: "disputed" }), link(2, 2, 2, [1], { status: "disputed" }));
    rejects([
      link(1, 1, 1, [2]), link(2, 2, 2, [1]), link(3, 3, 2, [1], { sourceId: S2, status: "disputed" }),
    ], [[1, 2], [2, 1]]);
  });

  test(`${kind} lineage: all distinct assertions about the same child participate`, () => {
    rejects([link(1, 1, 1, [2]), link(2, 2, 1, [3]), link(3, 3, 2, [1])], [[1, 2], [3, 1]]);
  });

  test(`${kind} lineage: a superseded loop remains history`, () => {
    const cycle = [link(1, 1, 1, [2]), link(2, 2, 2, [1])];
    accepts(...cycle, link(1, 3, 1, [3], { previousRevisionId: rev(1) }));
    accepts(...cycle, link(1, 3, 1, [2], { previousRevisionId: rev(1), status: "disputed" }));
    accepts(...cycle, link(1, 3, 1, [2], { previousRevisionId: rev(1), sourceId: S2 }));
    rejects([...cycle, link(1, 3, 1, [2], { previousRevisionId: rev(1) })], [[2, 1], [3, 2]]);
  });

  test(`${kind} lineage: a predecessor from another assertion supersedes nothing`, () => {
    const set = setOf([link(1, 1, 1, [2]), link(2, 2, 2, [1]), link(3, 3, 1, [3], { previousRevisionId: rev(1) })]);
    const result = validateRecordSet(set);
    assertIssue(result, "/2/previousRevisionId", "wrong-subject");
    assertIssue(result, `/1/parents/0/${field(kind)}`, "lineage-cycle");
    assert.equal(result.errors.length, 2);
  });

  test(`${kind} lineage: history and disputes still require valid endpoint references`, () => {
    const set = setOf([
      link(1, 1, 1, [99]), link(1, 2, 1, [3], { previousRevisionId: rev(1) }),
      link(2, 3, 2, [99], { status: "disputed" }),
    ]);
    const result = validateRecordSet(set);
    assertIssue(result, `/0/parents/0/${field(kind)}`, "dangling-reference");
    assertIssue(result, `/2/parents/0/${field(kind)}`, "dangling-reference");
    assert.equal(result.errors.length, 2);
  });

  test(`${kind} lineage: a fork sibling cannot hide an impossible affirmative head`, () => {
    const fork = [link(1, 1, 1, [3]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }),
      link(1, 3, 1, [3], { previousRevisionId: rev(1) })];
    rejects([...fork, link(2, 4, 2, [1])], [[2, 2]]);
    accepts(...fork, link(2, 4, 2, [1]), link(1, 5, 1, [3], { previousRevisionId: rev(2) }));
  });

  test(`${kind} lineage: a cycle pooled only across alternatives of forked assertions is preserved`, () => {
    const forks = [
      link(1, 1, 1, [3]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }), link(1, 3, 1, [3], { previousRevisionId: rev(1) }),
      link(2, 4, 2, [3]), link(2, 5, 2, [1], { previousRevisionId: rev(4) }), link(2, 6, 2, [3], { previousRevisionId: rev(4) }),
    ];
    accepts(...forks);
    const projected = structuredClone(forks);
    projected[2].status = "disputed";
    projected[5].sourceId = S2;
    accepts(...projected);
  });

  test(`${kind} lineage: forks with no acyclic reading fail on cycle edges`, () => {
    rejects([
      link(1, 1, 1, [4]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }), link(1, 3, 1, [3], { previousRevisionId: rev(1) }),
      link(2, 4, 2, [1]), link(3, 5, 3, [1]), link(4, 6, 5, [1]),
    ], [[2, 2], [3, 3], [4, 1], [5, 1]]);
  });

  test(`${kind} lineage: every merge parent is required even on a fork`, () => {
    rejects([
      link(1, 1, 1, [3]), link(1, 2, 1, [3, 2], { previousRevisionId: rev(1) }),
      link(1, 3, 1, [3], { previousRevisionId: rev(1) }), link(2, 4, 2, [1]),
    ], [[2, 2]]);
    rejects([link(1, 1, 1, [3, 2]), link(2, 2, 2, [1])], [[1, 2], [2, 1]]);
  });

  test(`${kind} lineage: acyclic joins, diamonds and distinct assertions are preserved`, () => {
    accepts(link(1, 1, 2, [1]), link(2, 2, 3, [1]), link(3, 3, 4, [2, 3]), link(4, 4, 4, [1]));
  });

  test(`${kind} lineage: changing-child heads remain alternatives of one assertion`, () => {
    const fork = [link(1, 1, 1, [3]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }),
      link(1, 3, 2, [1], { previousRevisionId: rev(1) })];
    accepts(...fork);
    rejects([...fork, link(2, 4, 2, [1])], [[2, 2]]);
    const impossible = [link(1, 1, 1, [3]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }),
      link(1, 3, 2, [3], { previousRevisionId: rev(1) }), link(2, 4, 2, [1]), link(3, 5, 3, [2])];
    rejects(impossible, [[2, 2], [3, 3], [4, 1], [5, 2]]);
  });

  test(`${kind} lineage: every impossible head of a changing-child fork is reported`, () => {
    // (1>2 | 3>4), 2>1, 4>3: each alternative closes its own cycle. The issues
    // on the fork also lie on the cycles of the two unforked heads.
    const claims = [
      link(1, 1, 1, [5]), link(1, 2, 1, [2], { previousRevisionId: rev(1) }), link(1, 3, 3, [4], { previousRevisionId: rev(1) }),
      link(2, 4, 2, [1]), link(3, 5, 4, [3]), link(4, 6, 5, [1]),
    ];
    for (const ordered of [claims, claims.toReversed()]) {
      const result = validateRecordSet(setOf(ordered));
      assert.deepEqual(result.errors.map(({ path, keyword }) => [path, keyword]).sort(),
        [2, 3].map((n) => [`/${ordered.findIndex(({ revisionId }) => revisionId === rev(n))}/parents/0/${field(kind)}`, "lineage-cycle"]).sort());
    }
  });
}

test("lineage: model and version scopes remain separate, including forks changing endpoint kind", () => {
  const subjects = kinds.flatMap((kind, k) => [1, 2, 3].map(n => subject(kind, n, 800 + 10 * k + n)));
  const model = claim("model", 1, 1, 1, [2]);
  const version = claim("model-version", 2, 2, 2, [1]);
  assertValid(validateRecordSet([model, version, ...subjects, ...sources]));
  // In either kind's scope, each assertion has one empty projection.
  const forks = [model, version,
    claim("model", 1, 3, 1, [2], { previousRevisionId: rev(1) }),
    claim("model-version", 1, 4, 1, [2], { previousRevisionId: rev(1) }),
    claim("model-version", 2, 5, 2, [1], { previousRevisionId: rev(2) }),
    claim("model", 2, 6, 2, [1], { previousRevisionId: rev(2) })];
  const result = validateRecordSet(deepFreeze([...forks, ...subjects, ...sources]));
  assertValid(result);
  assertValid(validateRecordSet(result.value.toReversed()));
});

test("lineage: many independent changing-child forks have acyclic witnesses", () => {
  const kind = "model";
  const count = 24;
  const root = 2 * count + 1;
  const subjects = Array.from({ length: root }, (_, n) => subject(kind, n + 1, 1001 + n));
  const forks = Array.from({ length: count }, (_, n) => {
    const a = 2 * n + 1;
    const b = a + 1;
    const first = 3 * n + 1;
    return [
      claim(kind, n + 1, first, a, [root]),
      claim(kind, n + 1, first + 1, a, [b], { previousRevisionId: rev(first) }),
      claim(kind, n + 1, first + 2, b, [a], { previousRevisionId: rev(first) }),
    ];
  }).flat();
  assertValid(validateRecordSet(deepFreeze([...forks, ...subjects, ...sources])));
  // Choosing the first head of the first fork now forces a cycle regardless
  // of the other 23 fork choices.
  const impossible = [ ...forks, claim(kind, count + 1, 80, 2, [1]), ...subjects, ...sources ];
  const result = validateRecordSet(impossible);
  assertIssue(result, "/1/parents/0/modelId", "lineage-cycle");
  assert.equal(result.errors.length, 1);
});

/** Build model claims from [first head, ...sibling heads] or [only head], each [child, parent]. */
function forkedSet(assertions) {
  let revision = 0;
  let last = 0;
  const claims = assertions.flatMap(([first, ...siblings], n) => {
    const root = ++revision;
    for (const [child, parent] of [first, ...siblings]) last = Math.max(last, child, parent);
    return [claim("model", n + 1, root, first[0], [first[1]]), ...siblings.map(([child, parent]) =>
      claim("model", n + 1, ++revision, child, [parent], { previousRevisionId: rev(root) }))];
  });
  const subjects = Array.from({ length: last }, (_, n) => subject("model", n + 1, 10001 + n));
  return deepFreeze([...claims, ...subjects, ...sources]);
}

// The edges, as "child>parent", that carry an issue. Nothing else may fail.
function reportedEdges(set) {
  const result = validateRecordSet(set);
  return (result.errors ?? []).map(({ path, keyword }) => {
    assert.equal(keyword, "lineage-cycle");
    const { child, parents } = set[path.split("/")[1]];
    const number = ({ modelId }) => subjectNumber.get(modelId);
    return `${number(child)}>${number(parents[path.split("/")[3]])}`;
  }).sort();
}
const subjectNumber = new Map(Array.from({ length: 1000 }, (_, n) => [id("model", n + 1), n + 1]));

// The former search doubled with every satisfiable fork listed before the
// unsatisfiable one. These sets finish only if unrelated forks do not multiply.
for (const place of ["first", "middle", "last"]) for (const sink of ["separate", "shared"]) {
  test(`lineage: 64 unrelated changing-child forks with ${sink} sinks, unsatisfiable fork ${place}`, () => {
    const count = 64;
    const forks = Array.from({ length: count }, (_, n) => {
      const p = 7 + 3 * n;
      return [[p, sink === "shared" ? 6 : p + 2], [p, p + 1], [p + 1, p]];
    });
    assert.deepEqual(reportedEdges(forkedSet(forks)), []);
    forks.splice({ first: 0, middle: count / 2, last: count }[place], 0,
      [[1, 5], [1, 2], [3, 4]], [[2, 1]], [[4, 3]]);
    assert.deepEqual(reportedEdges(forkedSet(forks)), ["1>2", "3>4"]);
  });
}

test("lineage: 64 changing-child forks whose cycles all pass through one shared ancestor", () => {
  // Every (p>1 | 1>p) joins one strongly connected component with the others.
  const forks = Array.from({ length: 64 }, (_, n) => [[n + 6, 5], [n + 6, 1], [1, n + 6]]);
  assert.deepEqual(reportedEdges(forkedSet(forks)), []);
  forks.push([[2, 5], [2, 1], [3, 1]], [[1, 2]], [[1, 3]]);
  assert.deepEqual(reportedEdges(forkedSet(forks)), ["2>1", "3>1"]);
});

test("lineage: a chain of 64 changing-child forks passes one forced choice along", () => {
  // Fork n is (a>b | c>d) and shares its second pair, reversed, with fork n+1.
  // The first pair is refuted, so every fork must take its second alternative.
  const count = 64;
  const forks = Array.from({ length: count }, (_, n) => {
    const a = 2 * n + 2;
    return [[a, 1], [a, a + 1], [a + 3, a + 2]];
  });
  const chain = [...forks, [[3, 2]]];
  const refuted = forks.map(([, [child, parent]]) => `${child}>${parent}`).sort();
  assert.deepEqual(reportedEdges(forkedSet(chain)), refuted);
  assert.deepEqual(reportedEdges(forkedSet(chain.toReversed())), refuted);
  // Refuting the last second alternative leaves no reading. Each remaining
  // two-edge cycle is then named once, on the fork alternative listed first.
  const last = 2 * count + 2;
  const taken = forks.map(([, , [child, parent]]) => `${child}>${parent}`);
  assert.deepEqual(reportedEdges(forkedSet([...chain, [[last, last + 1]]])), ["2>3", ...taken].sort());
});

test("lineage: heads of a satisfiable group carry no issue for an unrelated unsatisfiable fork", () => {
  // (6>7 | 6>8) and (7>6 | 7>8) form a pooled cycle that a reading avoids.
  const pooled = [[[6, 8], [6, 7], [6, 8]], [[7, 8], [7, 6], [7, 8]]];
  assert.deepEqual(reportedEdges(forkedSet([...pooled, [[1, 5], [1, 2], [3, 4]], [[2, 1]], [[4, 3]]])), ["1>2", "3>4"]);
});
