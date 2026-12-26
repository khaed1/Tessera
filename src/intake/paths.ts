/**
 * Intake path validation: rejects absolute, drive-rooted, traversal,
 * ambiguous, invalid-UTF-8 and over-length paths, and detects NFC
 * normalization collisions and file/directory-prefix clashes across a
 * package's entries before any member is read.
 */

import { IntakeError, type IntakeLimits } from "./policy.js";

const DRIVE_LETTER = /^[A-Za-z]:/;
// A lone "." or ".." segment, a leading/trailing/doubled "/", a trailing
// "/." or similar are all rejected outright rather than silently resolved,
// so no two distinct raw paths can ever normalize to the same target.
const AMBIGUOUS_SEGMENT = /^\.{1,2}$/;

export interface ValidatedPath {
  /** The original, unmodified path as declared by the archive/directory entry. */
  readonly raw: string;
  /** Forward-slash-joined, NFC-normalized segments. Used for collision and clash detection. */
  readonly normalized: string;
  readonly segments: readonly string[];
  readonly depth: number;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** True if `value` round-trips through UTF-8 decoding without replacement, i.e. it was valid UTF-8 bytes. */
function isValidUtf8String(value: string): boolean {
  return !value.includes("\uFFFD") && !LONE_SURROGATE.test(value);
}

// A UTF-16 surrogate without its pair can never come from valid UTF-8.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Validate and normalize one declared path. Throws an `IntakeError` with a
 * stable `intake/path-*` code on the first problem found. Never consults the
 * filesystem: this is a pure check of the declared string.
 */
export function validateEntryPath(limits: IntakeLimits, raw: string): ValidatedPath {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new IntakeError("intake/path-ambiguous", "path must not be empty", { path: typeof raw === "string" ? raw : null });
  }
  if (raw.includes("\u0000")) {
    throw new IntakeError("intake/path-ambiguous", "path must not contain NUL", { path: raw.replaceAll("\u0000", "\\0") });
  }
  if (!isValidUtf8String(raw)) {
    throw new IntakeError("intake/path-invalid-utf8", "path is not valid UTF-8", { path: raw });
  }
  if (utf8ByteLength(raw) > limits.maxPathBytes) {
    throw new IntakeError("intake/path-too-long", "path exceeds maxPathBytes", {
      path: raw, bytes: utf8ByteLength(raw), limit: limits.maxPathBytes,
    });
  }
  const slashed = raw.replaceAll("\\", "/");
  if (slashed.startsWith("/") || slashed.startsWith("//")) {
    throw new IntakeError("intake/path-absolute", "path must not be absolute", { path: raw });
  }
  if (DRIVE_LETTER.test(slashed)) {
    throw new IntakeError("intake/path-drive", "path must not name a drive", { path: raw });
  }
  const rawSegments = slashed.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) {
    throw new IntakeError("intake/path-ambiguous", "path must not contain empty segments", { path: raw });
  }
  for (const segment of rawSegments) {
    if (AMBIGUOUS_SEGMENT.test(segment)) {
      const code = segment === ".." ? "intake/path-traversal" : "intake/path-ambiguous";
      throw new IntakeError(code, "path must not contain '.' or '..' segments", { path: raw, segment });
    }
    if (!isValidUtf8String(segment)) {
      throw new IntakeError("intake/path-invalid-utf8", "path segment is not valid UTF-8", { path: raw, segment });
    }
  }
  const normalizedSegments = rawSegments.map((segment) => segment.normalize("NFC"));
  const normalizedJoined = normalizedSegments.join("/");
  // NFC can lengthen a path (e.g. U+0344 expands), so the cap applies to the normalized form too.
  if (utf8ByteLength(normalizedJoined) > limits.maxPathBytes) {
    throw new IntakeError("intake/path-too-long", "normalized path exceeds maxPathBytes", {
      path: raw, bytes: utf8ByteLength(normalizedJoined), limit: limits.maxPathBytes,
    });
  }
  const depth = normalizedSegments.length;
  if (depth > limits.maxNestingDepth) {
    throw new IntakeError("intake/nesting-too-deep", "path exceeds maxNestingDepth", { path: raw, depth, limit: limits.maxNestingDepth });
  }
  return { raw, normalized: normalizedJoined, segments: normalizedSegments, depth };
}

/**
 * Tracks every validated path in a package and rejects, before any content
 * is read, a second entry whose NFC-normalized path collides with one
 * already seen, or an entry that would make one path both a file and a
 * directory (a "file/prefix clash"). Explicit directory entries and the
 * implicit directories every entry's parents imply are both tracked, so the
 * outcome does not depend on the order entries arrive in. A failed
 * registration changes nothing.
 */
export class PathRegistry {
  #files = new Set<string>();
  #explicitDirectories = new Set<string>();
  #directories = new Set<string>(); // explicit and implicit

  /** Register a file entry. Throws `intake/path-collision` or `intake/path-clash`. */
  register(entry: ValidatedPath): void {
    this.#check(entry, false);
    this.#commit(entry, false);
  }

  /** Register an explicit directory entry. A directory may follow files beneath it (implicit parent) but never repeat or share a name with a file. */
  registerDirectory(entry: ValidatedPath): void {
    this.#check(entry, true);
    this.#commit(entry, true);
  }

  #check(entry: ValidatedPath, isDirectory: boolean): void {
    const key = entry.normalized;
    const clash = (): never => {
      throw new IntakeError("intake/path-clash", "path is used as both a file and a directory prefix", { path: entry.raw, normalized: key });
    };
    if (isDirectory) {
      if (this.#explicitDirectories.has(key)) {
        throw new IntakeError("intake/path-collision", "two distinct paths normalize to the same NFC form", { path: entry.raw, normalized: key });
      }
      if (this.#files.has(key)) clash();
    } else {
      if (this.#files.has(key)) {
        throw new IntakeError("intake/path-collision", "two distinct paths normalize to the same NFC form", { path: entry.raw, normalized: key });
      }
      if (this.#directories.has(key)) clash();
    }
    let prefix = "";
    for (let index = 0; index < entry.segments.length - 1; index += 1) {
      prefix = prefix.length === 0 ? entry.segments[index]! : `${prefix}/${entry.segments[index]}`;
      if (this.#files.has(prefix)) {
        throw new IntakeError("intake/path-clash", "path is used as both a file and a directory prefix", { path: entry.raw, normalized: prefix });
      }
    }
  }

  #commit(entry: ValidatedPath, isDirectory: boolean): void {
    let prefix = "";
    for (let index = 0; index < entry.segments.length - 1; index += 1) {
      prefix = prefix.length === 0 ? entry.segments[index]! : `${prefix}/${entry.segments[index]}`;
      this.#directories.add(prefix);
    }
    if (isDirectory) {
      this.#explicitDirectories.add(entry.normalized);
      this.#directories.add(entry.normalized);
    } else {
      this.#files.add(entry.normalized);
    }
  }

  /** Number of distinct file paths registered (unchanged meaning). */
  get size(): number {
    return this.#files.size;
  }

  /** Number of distinct directories, explicit or implied. */
  get directoryCount(): number {
    return this.#directories.size;
  }
}
