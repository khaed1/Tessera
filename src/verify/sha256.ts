/**
 * Bounded incremental SHA-256 (Job 1 digest logic, reusable).
 *
 * `createBoundedHash(byteLimit)` shares its byte counter and digest state
 * machine with `verifyArtifact` via `bindBoundedHash`, so that any reader
 * holding bytes - a file stream, an archive member, an isolated inspection
 * process - can hash them as they arrive. It depends on `node:crypto` and
 * `node:util` only: no schema loading, no file I/O, no other Tessera module,
 * so it is safe to import where nothing else of the toolchain is available.
 *
 * Contract:
 *   - `byteLimit` is a non-negative safe integer: the most bytes a digest
 *     will ever be finalized over. Anything else throws `invalid-limit`.
 *   - `update(chunk)` takes a `Uint8Array` (a `Buffer` is one) and hashes
 *     exactly the bytes the view covers, honouring `byteOffset`/`byteLength`.
 *     It returns `true` while the running total is within the limit.
 *   - The chunk that carries the total past the limit is counted in
 *     `bytesRead`, sets `exceeded`, discards the hash state and returns
 *     `false`. From then on the instance is closed: later chunks are neither
 *     counted nor hashed, and `finish()` throws `limit-exceeded`. No digest
 *     of an over-limit input can be obtained from it.
 *   - `finish()` returns the lowercase hex digest of the bytes seen and may
 *     be called once. A second call, or an `update` after it, throws
 *     `finalized`. Fewer bytes than the limit is not an error here: the
 *     digest covers `bytesRead` bytes and the caller compares `bytesRead`
 *     with the length it expected (the verifier reports that as `truncated`).
 *   - `bytesRead` is always a non-negative safe integer. If the excess chunk
 *     would carry it past `Number.MAX_SAFE_INTEGER` it saturates there, which
 *     is only reachable with a limit within one chunk of that bound.
 *
 * Memory is constant: one SHA-256 state and two numbers, whatever the size of
 * the input. Chunks are consumed synchronously and never retained.
 */
import { createHash, type Hash } from "node:crypto";
import { types } from "node:util";

/** Digest algorithm of the primitive, as named in Artifact References. */
export const BOUNDED_HASH_ALGORITHM = "sha-256";

/** Length in hex characters of every digest `finish()` returns. */
export const BOUNDED_HASH_HEX_LENGTH = 64;

export type BoundedHashErrorCode =
  /** `byteLimit` is not a non-negative safe integer. */
  | "invalid-limit"
  /** `update` was given something other than a `Uint8Array`. */
  | "invalid-chunk"
  /** `finish` was called after more than `byteLimit` bytes were seen. */
  | "limit-exceeded"
  /** `update` or `finish` was called after `finish` already returned. */
  | "finalized";

/** The only error this module throws; `code` says which rule was broken. */
export class BoundedHashError extends Error {
  readonly code: BoundedHashErrorCode;

  constructor(code: BoundedHashErrorCode, message: string) {
    super(message);
    this.name = "BoundedHashError";
    this.code = code;
  }
}

export interface BoundedHash {
  /** The limit this instance was created with. */
  readonly byteLimit: number;
  /**
   * Bytes seen so far, including the first chunk that crossed the limit and
   * nothing after it. Always a non-negative safe integer.
   */
  readonly bytesRead: number;
  /** True once more than `byteLimit` bytes were seen. Never resets. */
  readonly exceeded: boolean;
  /** True once `finish()` has returned a digest. */
  readonly finished: boolean;
  /**
   * Counts and hashes one chunk. Returns `true` while within the limit and
   * `false` once the limit is exceeded (for this and every later call).
   * Throws `invalid-chunk` for a non-`Uint8Array`, `finalized` after `finish`.
   */
  update(chunk: Uint8Array): boolean;
  /**
   * Returns the lowercase hex SHA-256 of the `bytesRead` bytes seen. Callable
   * once. Throws `limit-exceeded` after an overrun, `finalized` if repeated.
   */
  finish(): string;
}

// The intrinsic getter, so a chunk cannot report a length other than the one
// the hash will actually consume by shadowing `byteLength` or `length`.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  "byteLength",
)?.get as (this: Uint8Array) => number;

/**
 * Creates a bounded incremental SHA-256. See the module comment for the full
 * contract. Throws `BoundedHashError` (`invalid-limit`) unless `byteLimit` is
 * a non-negative safe integer.
 */
export function createBoundedHash(byteLimit: number): BoundedHash {
  return bindBoundedHash(validateByteLimit(byteLimit), createHash("sha256"));
}

function validateByteLimit(byteLimit: number): number {
  if (typeof byteLimit !== "number" || !Number.isSafeInteger(byteLimit) || byteLimit < 0) {
    throw new BoundedHashError("invalid-limit", "byteLimit must be a non-negative safe integer");
  }
  // Normalize -0 so the limit reads back as plain zero.
  return byteLimit === 0 ? 0 : byteLimit;
}

/**
 * Internal shared state machine. Takes exclusive ownership of a fresh SHA-256
 * Hash: callers must not update, finalize or reuse it outside this wrapper.
 * Isolated readers use the fixed-algorithm `createBoundedHash` factory above.
 * @internal
 */
export function bindBoundedHash(byteLimit: number, digest: Hash): BoundedHash {
  const limit = validateByteLimit(byteLimit);
  let hash: Hash | null = digest;
  let bytesRead = 0;
  let exceeded = false;
  let finished = false;

  return Object.freeze({
    get byteLimit(): number {
      return limit;
    },
    get bytesRead(): number {
      return bytesRead;
    },
    get exceeded(): boolean {
      return exceeded;
    },
    get finished(): boolean {
      return finished;
    },
    update(chunk: Uint8Array): boolean {
      if (!types.isUint8Array(chunk)) {
        throw new BoundedHashError("invalid-chunk", "chunk must be a Uint8Array");
      }
      if (finished) {
        throw new BoundedHashError("finalized", "update after finish");
      }
      if (exceeded || hash === null) return false;

      const length = typedArrayByteLength.call(chunk);
      // limit - bytesRead is exact (both are safe integers, bytesRead <= limit),
      // so the comparison cannot be fooled by a sum that loses precision.
      if (length > limit - bytesRead) {
        const total = bytesRead + length;
        bytesRead = Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
        exceeded = true;
        hash = null;
        return false;
      }
      if (length > 0) hash.update(chunk);
      bytesRead += length;
      return true;
    },
    finish(): string {
      if (finished) {
        throw new BoundedHashError("finalized", "finish may be called once");
      }
      if (exceeded || hash === null) {
        throw new BoundedHashError("limit-exceeded", "more than byteLimit bytes were seen; no digest is available");
      }
      const digest = hash.digest("hex");
      hash = null;
      finished = true;
      return digest;
    },
  });
}
