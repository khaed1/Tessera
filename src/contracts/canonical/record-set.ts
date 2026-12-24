import type { ValidationIssue, ValidationResult } from "../index.js";
import { BudgetExceeded, DEFAULT_WORK_LIMIT, workBudget } from "./budget.js";
import { ruleIssue, unwrap, validateCanonicalRecord, type CanonicalRecord, type RecordType } from "./records.js";
import { checkDerivation } from "./derivation.js";
import { checkLineage } from "./lineage.js";
import { hasChangePointer } from "./changes.js";
import { assessmentCoverageIssues } from "./packages.js";
import type { ArtifactPin } from "./artifact-events.js";

function subjectId(record: CanonicalRecord): string {
  switch (record.recordType) {
    case "model": return record.modelId;
    case "model-version": return record.modelVersionId;
    case "artifact": return record.artifactId;
    case "source": return record.sourceId;
    case "release-assertion": return record.releaseAssertionId;
    case "lineage-assertion": return record.lineageAssertionId;
    case "package-manifest": return record.manifestId;
    case "completeness-assessment": return record.assessmentId;
    case "occurrence": return record.occurrenceId;
    case "transformation": return record.transformationId;
    case "change": return record.changeId;
  }
}

const SUBJECT_FIELD = {
  "model": "modelId", "model-version": "modelVersionId", "artifact": "artifactId", "source": "sourceId",
  "release-assertion": "releaseAssertionId", "lineage-assertion": "lineageAssertionId",
  "package-manifest": "manifestId", "completeness-assessment": "assessmentId",
  "occurrence": "occurrenceId", "transformation": "transformationId", "change": "changeId",
} as const satisfies Record<RecordType, string>;

/** A Change Record has no predecessor field. */
function predecessorOf(record: CanonicalRecord | undefined): string | undefined {
  return record === undefined || record.recordType === "change" ? undefined : record.previousRevisionId;
}

/** The fields, besides sourceId itself, that hold a Source ID. */
const SOURCE_FIELDS = new Set(["sourceId", "originSourceId", "assertedBy", "verifiedBy"]);

/** Every Source ID nested in a record, with its path. The schemas are closed, so a field name suffices. */
function sourceReferences(value: unknown, path = ""): { field: string; id: string }[] {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const field = path ? `${path}/${key}` : key;
    return SOURCE_FIELDS.has(key) && typeof child === "string" ? [{ field, id: child }] : sourceReferences(child, field);
  });
}

/** Every member of a predecessor cycle. Each revision has at most one predecessor. */
function cycleMembers(revisions: ReadonlyMap<string, CanonicalRecord>): Set<string> {
  const members = new Set<string>();
  const done = new Set<string>();
  for (const start of revisions.keys()) {
    const trail: string[] = [];
    const onTrail = new Set<string>();
    let id: string | undefined = start;
    while (id !== undefined && revisions.has(id) && !done.has(id) && !onTrail.has(id)) {
      trail.push(id);
      onTrail.add(id);
      id = predecessorOf(revisions.get(id));
    }
    if (id !== undefined && onTrail.has(id)) {
      for (const member of trail.slice(trail.indexOf(id))) members.add(member);
    }
    for (const visited of trail) done.add(visited);
  }
  return members;
}

export interface RecordSetOptions {
  /** Steps of cycle-check work to allow, a positive safe integer. Default: `DEFAULT_WORK_LIMIT`. */
  readonly workLimit?: number;
}

/**
 * Validate a self-contained array of records of any kind, in any order. It may
 * hold several revisions of one subject. Issue paths start with the record's array index.
 * Relationships are checked only once every record is valid on its own. Records
 * are never merged, reordered or chosen between. Artifact derivation and typed
 * lineage cycles are checked independently within each source's current claims.
 * Evidence URNs and acquisition keys are external and never resolved.
 *
 * Both cycle checks share one budget of counted steps. When it runs out, one
 * `validation-budget-exceeded` issue replaces their findings: the set is not
 * accepted, and nothing is said about whether it has a cycle.
 */
export function validateRecordSet(value: unknown, options: RecordSetOptions = {}): ValidationResult<CanonicalRecord[]> {
  const { workLimit = DEFAULT_WORK_LIMIT } = options;
  const spend = workBudget(workLimit);
  if (!Array.isArray(value)) {
    return { valid: false, errors: [ruleIssue("", "type", "must be array", { type: "array" })] };
  }
  const errors: ValidationIssue[] = [];
  const records: CanonicalRecord[] = [];
  // An indexed loop also visits the holes of a sparse array.
  for (let index = 0; index < value.length; index++) {
    const result = validateCanonicalRecord(value[index]);
    if (result.valid) records.push(result.value);
    else for (const error of result.errors) {
      errors.push({ ...error, path: `/${index}${error.path}`, instancePath: `/${index}${error.instancePath}` });
    }
  }
  if (errors.length) return { valid: false, errors };

  const revisions = new Map<string, CanonicalRecord>();
  const subjects = new Map<string, RecordType>();
  const resolvedModels = new Map<string, string>();
  const firstRevisions = new Set<string>();
  records.forEach((record, index) => {
    if (revisions.has(record.revisionId)) {
      errors.push(ruleIssue(`/${index}/revisionId`, "duplicate-id", "must be unique in the set", { id: record.revisionId }));
    } else {
      revisions.set(record.revisionId, record);
    }
    const id = subjectId(record);
    const path = `/${index}/${SUBJECT_FIELD[record.recordType]}`;
    const kind = subjects.get(id);
    if (kind === undefined) subjects.set(id, record.recordType);
    if (kind !== undefined && kind !== record.recordType) {
      errors.push(ruleIssue(path, "duplicate-id", `already identifies a ${kind}`, { id }));
    } else if (predecessorOf(record) === undefined) {
      if (firstRevisions.has(id)) {
        errors.push(ruleIssue(path, "duplicate-id", record.recordType === "change"
          ? "already identifies another Change Record"
          : "already has a first revision; a later one names its predecessor", { id }));
      }
      firstRevisions.add(id);
    }
  });

  records.forEach((record, index) => {
    // An opaque artifactId may have any text, so it can also collide with a revision.
    if (record.recordType === "artifact" && revisions.has(record.artifactId)) {
      errors.push(ruleIssue(`/${index}/artifactId`, "duplicate-id", "already identifies a revision", { id: record.artifactId }));
    }
    function refer(field: string, id: string, expected: RecordType) {
      const actual = subjects.get(id) ?? (revisions.has(id) ? "revision" : undefined);
      if (actual === expected) return true;
      errors.push(actual === undefined
        ? ruleIssue(`/${index}/${field}`, "dangling-reference", `must identify a ${expected} in the set`, { id })
        : ruleIssue(`/${index}/${field}`, "wrong-kind", `must identify a ${expected}, not a ${actual}`, { id }));
      return false;
    }
    /** An exact revision, of the given kind and subject when the reference states them. */
    function pin(field: string, id: string, expected?: RecordType, subject?: string): CanonicalRecord | undefined {
      const path = `/${index}/${field}`;
      const found = revisions.get(id);
      if (found === undefined) {
        const actual = subjects.get(id);
        errors.push(actual === undefined
          ? ruleIssue(path, "dangling-reference", "must identify a revision in the set", { id })
          : ruleIssue(path, "wrong-kind", `must identify a revision, not a ${actual}`, { id }));
      } else if (expected !== undefined && found.recordType !== expected) {
        errors.push(ruleIssue(path, "wrong-kind",
          `must identify a revision of a ${expected}, not a ${found.recordType}`, { id }));
      } else if (subject !== undefined && subjectId(found) !== subject) {
        errors.push(ruleIssue(path, "wrong-subject", "must identify a revision of the same subject", { id }));
      } else {
        return found;
      }
      return undefined;
    }
    function artifactPin(field: string, { artifactId, artifactRevisionId }: ArtifactPin) {
      const known = refer(`${field}/artifactId`, artifactId, "artifact");
      const found = pin(`${field}/artifactRevisionId`, artifactRevisionId, "artifact", known ? artifactId : undefined);
      return known && found !== undefined;
    }
    if (record.recordType === "model-version" && record.modelId !== "unresolved") {
      refer("modelId", record.modelId, "model");
      const model = resolvedModels.get(record.modelVersionId);
      if (model !== undefined && model !== record.modelId) {
        errors.push(ruleIssue(`/${index}/modelId`, "ambiguous-model", "version already resolves to another model", { model }));
      } else {
        resolvedModels.set(record.modelVersionId, record.modelId);
      }
    }
    if (record.recordType === "artifact") {
      record.memberships.forEach(({ modelVersionId, sourceId }, item) => {
        refer(`memberships/${item}/modelVersionId`, modelVersionId, "model-version");
        refer(`memberships/${item}/sourceId`, sourceId, "source");
      });
      record.acquisitions?.forEach(({ sourceId }, item) => refer(`acquisitions/${item}/sourceId`, sourceId, "source"));
      record.derivedFrom.forEach(({ artifactId, sourceId }, item) => {
        refer(`derivedFrom/${item}/artifactId`, artifactId, "artifact");
        refer(`derivedFrom/${item}/sourceId`, sourceId, "source");
      });
    }
    switch (record.recordType) {
      case "model":
      case "model-version":
      case "artifact":
        record.sources?.forEach(({ sourceId }, item) => refer(`sources/${item}/sourceId`, sourceId, "source"));
        break;
      case "source":
        // Its own sourceId is the subject; only the nested ones are references.
        for (const { field, id } of sourceReferences(record)) {
          if (field !== "sourceId") refer(field, id, "source");
        }
        break;
      default:
        for (const { field, id } of sourceReferences(record)) refer(field, id, "source");
    }
    switch (record.recordType) {
      case "release-assertion":
        if (record.modelVersionId !== undefined) refer("modelVersionId", record.modelVersionId, "model-version");
        record.artifactIds?.forEach((id, item) => refer(`artifactIds/${item}`, id, "artifact"));
        break;
      case "lineage-assertion":
        for (const [field, end] of [["child", record.child] as const,
          ...record.parents.map((parent, item) => [`parents/${item}`, parent] as const)]) {
          if (end.kind === "model") refer(`${field}/modelId`, end.modelId, "model");
          else refer(`${field}/modelVersionId`, end.modelVersionId, "model-version");
        }
        break;
      case "package-manifest":
        if (record.version.kind === "resolved") refer("version/modelVersionId", record.version.modelVersionId, "model-version");
        record.components.forEach(({ reference }, item) => {
          if (reference.kind === "resolved") refer(`components/${item}/reference/artifactId`, reference.artifactId, "artifact");
        });
        break;
      case "completeness-assessment": {
        const { manifestId, manifestRevisionId } = record.manifest;
        const known = refer("manifest/manifestId", manifestId, "package-manifest");
        const manifest = pin("manifest/manifestRevisionId", manifestRevisionId, "package-manifest",
          known ? manifestId : undefined);
        if (known && manifest?.recordType === "package-manifest") {
          for (const issue of assessmentCoverageIssues(record, manifest)) {
            errors.push({ ...issue, path: `/${index}${issue.path}`, instancePath: `/${index}${issue.instancePath}` });
          }
        }
        break;
      }
      case "occurrence":
        artifactPin("artifact", record.artifact);
        break;
      case "transformation": {
        const declared = new Map<string, string>();
        let validPins = true;
        function declare(field: string, artifact: ArtifactPin) {
          if (!artifactPin(field, artifact)) validPins = false;
          declared.set(artifact.artifactRevisionId, artifact.artifactId);
        }
        record.inputs.forEach((input, item) => {
          if (input.kind === "exact") declare(`inputs/${item}/pin`, input.pin);
        });
        declare("output", record.output);
        record.occurrences?.forEach(({ occurrenceId, occurrenceRevisionId }, item) => {
          const known = refer(`occurrences/${item}/occurrenceId`, occurrenceId, "occurrence");
          const occurrence = pin(`occurrences/${item}/occurrenceRevisionId`, occurrenceRevisionId, "occurrence",
            known ? occurrenceId : undefined);
          if (!known || occurrence?.recordType !== "occurrence" || !validPins) return;
          const { artifactId, artifactRevisionId } = occurrence.artifact;
          // The occurrence's own pin is checked at its record. Avoid a second
          // relationship error if that pin cannot resolve to an exact artifact.
          const artifact = revisions.get(artifactRevisionId);
          if (subjects.get(artifactId) !== "artifact" || artifact?.recordType !== "artifact"
            || subjectId(artifact) !== artifactId) return;
          if (declared.get(artifactRevisionId) !== artifactId) {
            errors.push(ruleIssue(`/${index}/occurrences/${item}/occurrenceRevisionId`, "consistency",
              "must pin an artifact revision declared as an exact input or the output", { artifactId, artifactRevisionId }));
          }
        });
        break;
      }
      case "change": {
        const target = pin("targetRevisionId", record.targetRevisionId);
        if (record.replacementRevisionId !== undefined) {
          pin("replacementRevisionId", record.replacementRevisionId, target?.recordType,
            target !== undefined && record.action !== "supersession" ? subjectId(target) : undefined);
        }
        record.evidenceRevisionIds?.forEach((id, item) => pin(`evidenceRevisionIds/${item}`, id));
        if (target !== undefined && record.scope !== "whole-record") {
          record.scope.forEach((pointer, item) => {
            if (!hasChangePointer(target, pointer)) {
              errors.push(ruleIssue(`/${index}/scope/${item}`, "consistency",
                "must point to a value in the target revision", { pointer }));
            }
          });
        }
        break;
      }
    }
    const previousId = predecessorOf(record);
    if (previousId !== undefined) pin("previousRevisionId", previousId, record.recordType, subjectId(record));
  });

  const decided = errors.length;
  try {
    checkDerivation(records, revisions, errors, spend);
    checkLineage(records, revisions, errors, spend);
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    errors.splice(decided, errors.length, ruleIssue("", "validation-budget-exceeded",
      "needs more cycle-check work than the limit allows; undecided, not proof of a cycle", { limit: workLimit }));
  }
  const cycle = cycleMembers(revisions);
  records.forEach((record, index) => {
    if (cycle.has(record.revisionId)) {
      errors.push(ruleIssue(`/${index}/previousRevisionId`, "predecessor-cycle", "must not lead back to this revision",
        { id: record.revisionId }));
    }
  });
  return errors.length ? { valid: false, errors } : { valid: true, value: value as CanonicalRecord[], errors: [] };
}

export function parseRecordSet(value: unknown, options?: RecordSetOptions): CanonicalRecord[] {
  return unwrap("RecordSet", validateRecordSet(value, options));
}
