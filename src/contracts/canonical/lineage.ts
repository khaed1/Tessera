import type { ValidationIssue } from "../index.js";
import type { Spend } from "./budget.js";
import { closingEdges, resolve, type Parent } from "./derivation.js";
import { ruleIssue, type CanonicalRecord } from "./records.js";
import type { LineageAssertionRecord, LineageEndpoint } from "./release-lineage.js";

interface Head {
  child: string;
  parents: Parent[];
}

// One whole head per assertion. A null projection has no edges in this scope.
interface Assertion {
  id: string;
  heads: (Head | null)[];
}

function endpointId(endpoint: LineageEndpoint): string {
  return endpoint.kind === "model" ? endpoint.modelId : endpoint.modelVersionId;
}

function currentClaims(
  records: readonly CanonicalRecord[], revisions: ReadonlyMap<string, CanonicalRecord>,
): Map<string, Assertion[]> {
  const superseded = new Set<string>();
  for (const record of records) {
    if (record.recordType !== "lineage-assertion" || record.previousRevisionId === undefined) continue;
    const previous = revisions.get(record.previousRevisionId);
    if (previous?.recordType === "lineage-assertion" && previous.lineageAssertionId === record.lineageAssertionId) {
      superseded.add(previous.revisionId);
    }
  }
  const current = new Map<string, { record: LineageAssertionRecord; index: number }[]>();
  records.forEach((record, index) => {
    if (record.recordType !== "lineage-assertion" || superseded.has(record.revisionId)) return;
    const heads = current.get(record.lineageAssertionId) ?? [];
    heads.push({ record, index });
    current.set(record.lineageAssertionId, heads);
  });

  const scopes = new Map<string, Assertion[]>();
  for (const [id, heads] of current) {
    const projections = new Map<string, (Head | null)[]>();
    for (const { record, index } of heads) {
      if (record.status === "disputed") continue;
      const scope = `${record.child.kind}/${record.sourceId}`;
      const field = record.child.kind === "model" ? "modelId" : "modelVersionId";
      const options = projections.get(scope) ?? [];
      options.push({ child: endpointId(record.child), parents: record.parents.map((parent, item) => ({
        id: endpointId(parent), path: `/${index}/parents/${item}/${field}`,
      })) });
      projections.set(scope, options);
    }
    for (const [scope, options] of projections) {
      if (options.length < heads.length) options.push(null);
      const assertions = scopes.get(scope) ?? [];
      assertions.push({ id, heads: options });
      scopes.set(scope, assertions);
    }
  }
  return scopes;
}

function unionOf(assertions: readonly Assertion[], spend: Spend): Map<string, Parent[]> {
  const union = new Map<string, Parent[]>();
  for (const { heads } of assertions) for (const head of heads) {
    spend(1 + (head?.parents.length ?? 0));
    if (head === null) continue;
    const parents = union.get(head.child) ?? [];
    for (const parent of head.parents) parents.push(parent);
    union.set(head.child, parents);
  }
  return union;
}

/** Tarjan's strongly connected components, sinks first, without recursion. */
function stronglyConnected(graph: ReadonlyMap<string, readonly string[]>, spend: Spend): string[][] {
  const components: string[][] = [];
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const open: string[] = [];
  const active = new Set<string>();
  for (const start of graph.keys()) {
    if (order.has(start)) continue;
    const frames = [{ id: start, next: 0 }];
    while (frames.length) {
      spend(1);
      const frame = frames[frames.length - 1];
      const { id } = frame;
      if (frame.next === 0) {
        low.set(id, order.size);
        order.set(id, order.size);
        open.push(id);
        active.add(id);
      }
      const target = graph.get(id)?.[frame.next++];
      if (target !== undefined) {
        if (!order.has(target)) frames.push({ id: target, next: 0 });
        else if (active.has(target)) low.set(id, Math.min(low.get(id)!, order.get(target)!));
        continue;
      }
      frames.pop();
      if (frames.length) {
        const parent = frames[frames.length - 1].id;
        low.set(parent, Math.min(low.get(parent)!, low.get(id)!));
      }
      if (low.get(id) !== order.get(id)) continue;
      const component = open.splice(open.lastIndexOf(id));
      for (const member of component) active.delete(member);
      components.push(component);
    }
  }
  return components;
}

/**
 * Every cycle lies in one strongly connected component of the union graph.
 * Drop all other edges and group the components that one assertion's heads
 * span, since its choice affects them together. No cycle, and no assertion on
 * a cycle, crosses two groups. A head without remaining edges becomes null.
 *
 * Each pass spends one step per vertex, head, parent, member, link or group it
 * visits, including heads and parents that it drops. Groups join by size and
 * finding one compresses its path, so grouping stays near linear.
 */
function cyclicGroups(assertions: readonly Assertion[], spend: Spend): Assertion[][] {
  const component = new Map<string, number>();
  const graph = new Map<string, string[]>();
  for (const [child, parents] of unionOf(assertions, spend)) {
    spend(1 + parents.length);
    graph.set(child, parents.map(({ id }) => id));
  }
  stronglyConnected(graph, spend).forEach((members, index) => {
    spend(members.length);
    for (const id of members) component.set(id, index);
  });
  const linked = new Map<number, number>();
  const sizes = new Map<number, number>();
  function groupOf(index: number): number {
    let root = index;
    spend(1);
    while (linked.has(root)) {
      spend(1);
      root = linked.get(root)!;
    }
    while (index !== root) {
      spend(1);
      const next = linked.get(index)!;
      linked.set(index, root);
      index = next;
    }
    return root;
  }
  /** Join two groups, given by their roots, and return the root of the result. */
  function join(left: number, right: number): number {
    spend(1);
    if (left === right) return left;
    const leftSize = sizes.get(left) ?? 1;
    const rightSize = sizes.get(right) ?? 1;
    const [root, child] = leftSize < rightSize ? [right, left] : [left, right];
    linked.set(child, root);
    sizes.set(root, leftSize + rightSize);
    return root;
  }
  const projected: Assertion[] = [];
  for (const { id, heads } of assertions) {
    const inside = heads.map((head) => {
      spend(1 + (head?.parents.length ?? 0));
      const parents = head?.parents.filter((parent) => component.get(parent.id) === component.get(head.child));
      return head && parents?.length ? { child: head.child, parents } : null;
    });
    spend(inside.length);
    const roots = inside.flatMap((head) => head === null ? [] : [component.get(head.child)!]);
    if (!roots.length) continue;
    projected.push({ id, heads: inside });
    let group = groupOf(roots[0]);
    for (const root of roots) group = join(group, groupOf(root));
  }
  const groups = new Map<number, Assertion[]>();
  for (const assertion of projected) {
    const first = assertion.heads.find((head) => {
      spend(1);
      return head !== null;
    })!;
    const root = groupOf(component.get(first.child)!);
    const group = groups.get(root) ?? [];
    group.push(assertion);
    groups.set(root, group);
  }
  spend(groups.size);
  return [...groups.values()];
}

/**
 * With a fixed child per assertion, resolve using the same whole-head options
 * as artifact derivation. An endpoint depends on ALL assertions about that
 * child; each assertion depends on the parents of ONE head. The assertion and
 * endpoint IDs have disjoint kinds. Only real parent edges carry issue paths.
 */
function optionGraph(assertions: readonly Assertion[]): Map<string, { id: string }[][]> {
  const graph = new Map<string, { id: string }[][]>();
  for (const { id, heads } of assertions) {
    const first = heads.find((head) => head !== null);
    if (first === undefined) continue;
    graph.set(id, heads.map((head) => head?.parents ?? []));
    const dependencies = graph.get(first.child) ?? [[]];
    dependencies[0].push({ id });
    graph.set(first.child, dependencies);
  }
  return graph;
}

function varyingChild({ heads }: Assertion, spend: Spend): boolean {
  spend(heads.length);
  return new Set(heads.flatMap((head) => head === null ? [] : [head.child])).size > 1;
}

/**
 * Explain a failed resolution. For every unresolved vertex, follow one
 * unresolved dependency per option. A sink component of those edges blocks
 * itself whatever the rest of the graph selects. With single heads it is one
 * simple cycle.
 */
function blockedCore(
  graph: ReadonlyMap<string, { id: string }[][]>, resolved: ReadonlySet<string>, spend: Spend,
): string[] {
  const blocking = new Map<string, string[]>();
  for (const [id, options] of graph) {
    if (resolved.has(id)) continue;
    blocking.set(id, options.map((option) =>
      option.find((dependency) => graph.has(dependency.id) && !resolved.has(dependency.id))!.id));
  }
  return stronglyConnected(blocking, spend)[0];
}

// Head positions, by assertion index, that no acyclic selection contains together.
type Conflict = Map<number, number>;

/**
 * Order forks so that each follows as many conflicting forks as possible. A
 * choice then stays next to the choices that can refute it.
 */
function searchOrder(forks: Iterable<number>, links: readonly ReadonlySet<number>[], spend: Spend): number[] {
  const order: number[] = [];
  const pending = new Map([...forks].map((fork) => [fork, 0]));
  while (pending.size) {
    let best = -1;
    let most = -1;
    for (const [fork, weight] of pending) if (weight > most) [best, most] = [fork, weight];
    spend(pending.size + links[best].size);
    pending.delete(best);
    order.push(best);
    for (const fork of links[best]) if (pending.has(fork)) pending.set(fork, pending.get(fork)! + 1);
  }
  return order;
}

type FindReading = (forced?: { index: number; head: number }) => Assertion[] | undefined;

/**
 * Return a search for heads whose assertions fit one acyclic reading,
 * optionally with one head forced. It returns undefined if there is none.
 *
 * Revisions may change an assertion's child. Only those forks need explicit
 * choices: splitting their options by child would let both children drop the
 * same assertion. Stable-child forks remain in the polynomial resolver.
 *
 * Resolve only complete choices. A failure records the forks of one blocked
 * core as a conflict and jumps back to the last of them. A fork whose every
 * head is refuted combines those refutations into a conflict of earlier forks.
 * No conflict is found twice under one order, and conflicts combine only
 * through a fork they share, so unrelated forks add to the search and never
 * multiply it. When a core relates new forks, reorder and keep the cores.
 * Cores hold for every forced head, so later searches reuse them.
 *
 * For n forks of at most k heads, each order records O(n * k^(w+1)) conflicts,
 * where w is the most earlier forks a combined conflict can mention, and there
 * are at most n^2 orders. Forks that conflict in a chain or a star have w = 1.
 * The general problem is NP-complete (heads can encode the literals of SAT
 * clauses), so densely interlocked forks remain exponential in w until the
 * work budget runs out.
 */
function readingSearch(assertions: readonly Assertion[], spend: Spend): FindReading {
  const position = new Map(assertions.map(({ id }, index) => [id, index]));
  // A null head closes nothing, so no other head of its assertion fits better.
  const needed = [...assertions.keys()].filter((index) => !assertions[index].heads.includes(null));
  const varying = needed.filter((index) => varyingChild(assertions[index], spend));
  const links = assertions.map(() => new Set<number>());
  const cores: Conflict[] = [];

  return (forced) => {
    spend(needed.length + (forced ? assertions[forced.index].heads.length : 0));
    const forks = new Set(varying);
    if (forced) forks.add(forced.index);
    const fixed = needed.filter((index) => !forks.has(index)).map((index) => assertions[index]);
    for (;;) {
      const order = searchOrder(forks, links, spend);
      const rank = new Map(order.map((fork, depth) => [fork, depth]));
      const chosen = new Map<number, number>();
      const conflicts = new Map(order.map((fork): [number, Conflict[]] => [fork, []]));
      // File a conflict under its last fork, and return the depth of that fork.
      const record = (conflict: Conflict): number => {
        spend(conflict.size);
        let depth = 0;
        for (const fork of conflict.keys()) depth = Math.max(depth, rank.get(fork)!);
        conflicts.get(order[depth])!.push(conflict);
        return depth;
      };
      // An earlier forced head may have come from an assertion not chosen here.
      for (const core of cores) {
        spend(core.size);
        if ([...core.keys()].every((fork) => forks.has(fork))) record(core);
      }
      let depth = 0;
      let related = false;
      while (!related) {
        if (depth < order.length) {
          const fork = order[depth];
          spend(assertions[fork].heads.length);
          const refuted = new Map<number, Conflict>();
          for (const conflict of conflicts.get(fork)!) {
            spend(conflict.size);
            const head = conflict.get(fork)!;
            if (refuted.has(head)) continue;
            let applies = true;
            for (const [other, at] of conflict) if (other !== fork && chosen.get(other) !== at) applies = false;
            if (applies) refuted.set(head, conflict);
          }
          const permitted = forced?.index === fork ? [forced.head] : [...assertions[fork].heads.keys()];
          const next = permitted.find((head) => !refuted.has(head));
          if (next !== undefined) {
            chosen.set(fork, next);
            depth++;
            continue;
          }
          const combined: Conflict = new Map(permitted.flatMap((head) => [...refuted.get(head)!]));
          combined.delete(fork);
          if (!combined.size) return undefined;
          depth = record(combined);
          continue;
        }
        const selected = fixed.slice();
        for (const [fork, head] of chosen) selected.push({ id: assertions[fork].id, heads: [assertions[fork].heads[head]] });
        const graph = optionGraph(selected);
        const resolved = resolve(graph, spend);
        if (resolved.size === graph.size) return selected;
        const blocked = blockedCore(graph, resolved, spend).flatMap((id) => {
          const index = position.get(id);
          return index !== undefined && forks.has(index) ? [index] : [];
        });
        if (!blocked.length) return undefined;
        const core: Conflict = new Map(blocked.map((fork) => [fork, chosen.get(fork)!]));
        cores.push(core);
        spend(blocked.length ** 2);
        for (const fork of blocked) for (const other of blocked) {
          if (fork === other || links[fork].has(other)) continue;
          links[fork].add(other);
          related = true;
        }
        if (!related) depth = record(core);
      }
    }
  };
}

/**
 * The parents through which these heads of one assertion and child must close
 * a cycle with an acyclic reading of the other assertions. Once the parents of
 * a head precede its child, the remaining reading resolves after them.
 */
function closingParents(reading: readonly Assertion[], id: string, heads: readonly Head[], spend: Spend): Parent[][] {
  const graph = optionGraph([...reading.filter((assertion) => assertion.id !== id), { id, heads: [...heads] }]);
  const preceding = resolve(graph, spend, heads[0].child);
  return heads.map(({ parents }) => parents.filter((parent) => graph.has(parent.id) && !preceding.has(parent.id)));
}

interface Edge {
  assertion: Assertion;
  head: Head;
  parent: Parent;
}

/**
 * Find a cycle through one head that takes at most one head per assertion.
 * Only changing-child forks can contradict themselves on a simple path. Search
 * depth-first along the shortest remaining path. A state is redundant if its
 * endpoint was reached before with a subset of its fork choices. Requiring a
 * way back that avoids the current path limits the choices that combine to
 * forks on one cycle of the union graph.
 */
function cycleThrough(
  own: Assertion, head: Head, edges: ReadonlyMap<string, Edge[]>, spend: Spend,
): Edge[] | undefined {
  interface State { edge: Edge; previous?: State; used: ReadonlyMap<string, Head> }
  const seen = new Map<string, ReadonlyMap<string, Head>[]>();
  const pending: State[] = head.parents.map((parent) =>
    ({ edge: { assertion: own, head, parent }, used: new Map([[own.id, head]]) }));
  while (pending.length) {
    const state = pending.pop()!;
    const at = state.edge.parent.id;
    const earlier = seen.get(at) ?? [];
    if (earlier.some((used) => {
      spend(used.size);
      return [...used].every(([id, choice]) => state.used.get(id) === choice);
    })) continue;
    earlier.push(state.used);
    seen.set(at, earlier);

    const path: Edge[] = [];
    for (let step: State | undefined = state; step; step = step.previous) path.push(step.edge);
    spend(path.length + state.used.size);
    const allowed = ({ assertion, head }: Edge) => (state.used.get(assertion.id) ?? head) === head;
    const arrival = new Map<string, Edge | undefined>(path.map(({ parent }) => [parent.id, undefined]));
    const queue = [at];
    for (const id of queue) {
      if (id === head.child) break;
      spend(1 + (edges.get(id)?.length ?? 0));
      for (const edge of edges.get(id) ?? []) {
        if (arrival.has(edge.parent.id) || !allowed(edge)) continue;
        arrival.set(edge.parent.id, edge);
        queue.push(edge.parent.id);
      }
    }
    if (!arrival.has(head.child)) continue;
    const rest: Edge[] = [];
    for (let id = head.child; id !== at; id = rest[rest.length - 1].head.child) rest.push(arrival.get(id)!);
    const choices = new Map(state.used);
    if (rest.every(({ assertion, head }) => {
      if (!varyingChild(assertion, spend)) return true;
      const choice = choices.get(assertion.id) ?? head;
      choices.set(assertion.id, choice);
      return choice === head;
    })) return [...path, ...rest];

    // Push the shortest path's next edge last, so that it is tried first.
    const first = rest[rest.length - 1];
    const next = edges.get(at)!.filter((edge) => edge !== first && allowed(edge));
    for (const edge of [...next, first]) {
      const { assertion } = edge;
      spend(state.used.size);
      pending.push({ edge, previous: state,
        used: varyingChild(assertion, spend) ? new Map(state.used).set(assertion.id, edge.head) : state.used });
    }
  }
  return undefined;
}

/**
 * Every affirmative head must fit some acyclic reading of its source and
 * endpoint kind. Each group of linked cycles is checked alone. A head that
 * fits none receives an issue on an edge of a cycle it closes. In a group
 * without any reading, one issue may serve several heads of the same cycle.
 */
export function checkLineage(
  records: readonly CanonicalRecord[], revisions: ReadonlyMap<string, CanonicalRecord>, errors: ValidationIssue[],
  spend: Spend,
): void {
  function report({ id, path }: Parent) {
    errors.push(ruleIssue(path, "lineage-cycle", "must not close a lineage cycle", { id }));
  }
  for (const scope of currentClaims(records, revisions).values()) for (const group of cyclicGroups(scope, spend)) {
    if (group.every(({ heads }) => heads.length === 1)) {
      closingEdges(unionOf(group, spend), spend).forEach(report);
      continue;
    }

    const findReading = readingSearch(group, spend);
    const reading = findReading();
    if (reading !== undefined) {
      const changing = group.filter((assertion) => !assertion.heads.includes(null) && varyingChild(assertion, spend));
      group.forEach(({ id, heads }, index) => {
        if (heads.length === 1) return;
        const byChild = Map.groupBy(heads.filter((head) => head !== null), ({ child }) => child);
        for (const alternatives of byChild.values()) {
          closingParents(reading, id, alternatives, spend).forEach((closing, item) => {
            // This reading of the other forks may refute the head. Try the rest.
            if (closing.length && (changing.every((fork) => fork.id === id)
              || !findReading({ index, head: heads.indexOf(alternatives[item]) }))) closing.forEach(report);
          });
        }
      });
      continue;
    }

    const edges = new Map<string, Edge[]>();
    for (const assertion of group) for (const head of assertion.heads) {
      if (head === null) continue;
      const leaving = edges.get(head.child) ?? [];
      for (const parent of head.parents) leaving.push({ assertion, head, parent });
      edges.set(head.child, leaving);
    }
    // Forks first: an impossible alternative is named on its own edge.
    const reported = new Set<string>();
    const forks = group.filter(({ heads }) => heads.length > 1);
    const single = group.filter(({ heads }) => heads.length === 1);
    for (const assertion of [...forks, ...single]) for (const head of assertion.heads) {
      const cycle = head && cycleThrough(assertion, head, edges, spend);
      if (!cycle || cycle.some(({ parent }) => reported.has(parent.path))) continue;
      const own = cycle.find((edge) => edge.head === head)!.parent;
      reported.add(own.path);
      report(own);
    }
  }
}
