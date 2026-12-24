import type { ValidationIssue } from "../index.js";
import type { Spend } from "./budget.js";
import { ruleIssue, type ArtifactRecord, type CanonicalRecord } from "./records.js";

export interface Parent {
  id: string;
  path: string;
}

// Each option contains all of one head's affirmative parents for one source.
// An absent vertex has only empty projections and is trivially resolved.
type Options = Map<string, Parent[][]>;

// Every edge to an active ancestor closes a cycle. Use explicit frames so long
// derivation chains cannot overflow.
export function closingEdges(
  graph: ReadonlyMap<string, Parent[]>, spend: Spend, resolved: ReadonlySet<string> = new Set(),
): Parent[] {
  const closing: Parent[] = [];
  const visited = new Set<string>();
  const active = new Set<string>();
  for (const start of graph.keys()) {
    if (resolved.has(start) || visited.has(start)) continue;
    const stack = [{ id: start, next: 0 }];
    while (stack.length) {
      spend(1);
      const frame = stack[stack.length - 1];
      active.add(frame.id);
      visited.add(frame.id);
      const edge = graph.get(frame.id)?.[frame.next++];
      if (!edge) {
        active.delete(frame.id);
        stack.pop();
      } else if (active.has(edge.id)) {
        closing.push(edge);
      } else if (!resolved.has(edge.id) && !visited.has(edge.id)) {
        stack.push({ id: edge.id, next: 0 });
      }
    }
  }
  return closing;
}

function currentClaims(
  records: readonly CanonicalRecord[], revisions: ReadonlyMap<string, CanonicalRecord>,
): Map<string, Options> {
  const superseded = new Set<string>();
  for (const record of records) {
    if (record.recordType !== "artifact" || record.previousRevisionId === undefined) continue;
    const previous = revisions.get(record.previousRevisionId);
    if (previous?.recordType === "artifact" && previous.artifactId === record.artifactId) {
      superseded.add(previous.revisionId);
    }
  }
  const current = new Map<string, { record: ArtifactRecord; index: number }[]>();
  records.forEach((record, index) => {
    if (record.recordType !== "artifact" || superseded.has(record.revisionId)) return;
    const heads = current.get(record.artifactId);
    if (heads) heads.push({ record, index });
    else current.set(record.artifactId, [{ record, index }]);
  });

  const claims = new Map<string, Options>();
  for (const [child, heads] of current) {
    const bySource = new Map<string, Parent[][]>();
    for (const { record, index } of heads) {
      const projection = new Map<string, Parent[]>();
      record.derivedFrom.forEach(({ artifactId, sourceId, status }, item) => {
        if (status === "disputed") return;
        const parents = projection.get(sourceId) ?? [];
        parents.push({ id: artifactId, path: `/${index}/derivedFrom/${item}/artifactId` });
        projection.set(sourceId, parents);
      });
      for (const [source, parents] of projection) {
        const options = bySource.get(source) ?? [];
        options.push(parents);
        bySource.set(source, options);
      }
    }
    for (const [source, options] of bySource) {
      // All empty projections are equivalent for feasibility, including heads
      // that mention only a different source. Keep one without a cross product.
      if (options.length < heads.length) options.push([]);
      const graph = claims.get(source) ?? new Map<string, Parent[][]>();
      graph.set(child, options);
      claims.set(source, graph);
    }
  }
  return claims;
}

/**
 * Resolve a child as soon as one whole head has all parents resolved. The
 * insertion order witnesses an acyclic choice. Conversely, every acyclic
 * reading resolves in parent-first order. A blocked vertex stays unavailable.
 */
export function resolve(graph: ReadonlyMap<string, { id: string }[][]>, spend: Spend, blocked?: string): Set<string> {
  interface Pending { child: string; remaining: number }
  const waiting = new Map<string, Pending[]>();
  const resolved = new Set<string>();
  for (const [child, options] of graph) {
    if (child === blocked) continue;
    for (const parents of options) {
      spend(1 + parents.length);
      const option = { child, remaining: 0 };
      for (const { id } of parents) {
        if (!graph.has(id)) continue;
        option.remaining++;
        const dependents = waiting.get(id) ?? [];
        dependents.push(option);
        waiting.set(id, dependents);
      }
      if (!option.remaining) resolved.add(child);
    }
  }
  // Set iteration visits newly added children once, without recursion.
  for (const parent of resolved) {
    for (const option of waiting.get(parent) ?? []) {
      if (--option.remaining === 0) resolved.add(option.child);
    }
  }
  return resolved;
}

/**
 * Check snapshot consistency independently per source. Omission from a head
 * does not establish withdrawal. History and disputes remain addressable and
 * the caller checks references and predecessors across all revisions.
 *
 * For V active artifacts, H projected heads, E edges and F forks per source,
 * space is O(V+H+E), time O((1+F)(V+H+E)). Acyclic unions and single-head
 * graphs take one linear traversal. No combinations of readings are enumerated.
 * Traversals and resolutions spend the caller's work budget.
 */
export function checkDerivation(
  records: readonly CanonicalRecord[], revisions: ReadonlyMap<string, CanonicalRecord>, errors: ValidationIssue[],
  spend: Spend,
): void {
  function report({ id, path }: Parent) {
    errors.push(ruleIssue(path, "derivation-cycle", "must not close a derivation cycle", { id }));
  }
  for (const graph of currentClaims(records, revisions).values()) {
    const union = new Map<string, Parent[]>();
    const forks: string[] = [];
    for (const [child, options] of graph) {
      union.set(child, options.flat());
      if (options.length > 1) forks.push(child);
    }
    const cycles = closingEdges(union, spend);
    if (!cycles.length) continue;
    if (!forks.length) {
      cycles.forEach(report);
      continue;
    }

    const resolved = resolve(graph, spend);
    if (resolved.size !== graph.size) {
      // Every unresolved option has an unresolved parent. Report only DFS
      // back edges in that residual graph, never feeders or optional loops
      // among resolved vertices.
      closingEdges(union, spend, resolved).forEach(report);
      continue;
    }

    // A head can be chosen iff all its parents can precede its child. Once
    // they do, add the child and replay the global resolution for the rest.
    // Any parent left out depends on the blocked child (global resolution
    // succeeded), so this particular edge really does close a cycle.
    for (const child of forks) {
      const withoutChild = resolve(graph, spend, child);
      for (const parent of union.get(child)!) {
        if (graph.has(parent.id) && !withoutChild.has(parent.id)) report(parent);
      }
    }
  }
}
