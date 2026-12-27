import { createHash } from "node:crypto";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// A deterministic IsolationRunner for stopping at an awaited checkpoint without
// depending on process startup, timer resolution or disk speed.
export function inspection(entries, pause = false) {
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let calls = 0;
  return {
    get calls() { return calls; },
    reached: reached.promise,
    resume: resume.resolve,
    async run(job, emit) {
      calls++;
      const cancelled = { profile: "process", outcome: "cancelled", code: "cancelled" };
      for (const [path, bytes] of entries) {
        const size = Buffer.byteLength(bytes);
        await emit({ type: "progress", path, phase: "hashing", bytesRead: size, declaredBytes: size });
        await emit({ type: "file", file: { path, size, sha256: digest(bytes), incomplete: false, findings: [] } });
      }
      reached.resolve();
      if (pause && calls === 1) await resume.promise;
      if (job.cancellation.aborted) return cancelled;
      const value = { type: "end", outcome: "observed" };
      await emit(value);
      return { profile: "process", outcome: "completed", value };
    },
  };
}

// Fail only a transaction that has staged the requested ledger entry. Injecting
// outside transact simulates losing the reply after the adapter really commits.
export function interruptPublication(store, ref, error, afterCommit) {
  let interrupted = false;
  return {
    ...store,
    get interrupted() { return interrupted; },
    async transact(fn) {
      let staged = false;
      const result = await store.transact(async tx => {
        const value = await fn(tx);
        staged = !interrupted && await tx.operation(ref) !== null;
        if (staged && !afterCommit) {
          interrupted = true;
          throw error;
        }
        return value;
      });
      if (staged) {
        interrupted = true;
        throw error;
      }
      return result;
    },
  };
}
