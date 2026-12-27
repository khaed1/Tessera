/**
 * The fixed entry module of the inspection child. The bootstrap in
 * `process.ts` imports it by name and calls `runInspection` once, inside the
 * lockdown, with the one input the child may read.
 *
 * It only assembles: the real input opener and readers, the real scanners and
 * `inspectPackage`. Input bytes are read here and nowhere else in Tessera's
 * intake. Every module this file loads, directly or not, must be listed in
 * `INSPECTION_MODULES`, and every builtin in `INSPECTION_BUILTINS`.
 */

import { readDirectory, withInput } from "./input.js";
import { SCANNER_FACTORIES, inspectPackage, type InspectionDeps, type InspectionReason } from "./inspection.js";
import type { InspectionEntry } from "./process-protocol.js";
import { readTar } from "./tar.js";
import { readZip } from "./zip.js";

const DEPS: InspectionDeps = Object.freeze({ withInput, readDirectory, readTar, readZip, ...SCANNER_FACTORIES });

/**
 * Inspects the input and returns the one outcome the bootstrap turns into the
 * terminal event. It returns after the last stability check has passed and
 * every descriptor is closed. Each progress and file event is awaited, so a
 * slow parent holds the reading back. Whatever was sent before a rejection is
 * partial: the outcome carries a reason and nothing else. A failure to send,
 * such as a result too large for one frame, is thrown to the bootstrap.
 */
export const runInspection: InspectionEntry = async ({ input, limits, emit }) => {
  let end: { readonly outcome: "observed" | "rejected"; readonly reason?: InspectionReason } | undefined;
  await inspectPackage(DEPS, { inputPath: input.path, limits }, async (event) => {
    if (event.type === "end") end = event;
    else await emit(event);
  });
  if (end?.outcome === "observed") return { outcome: "observed" };
  // The bootstrap maps an `inspection/*` reason to its closed intake code.
  return { outcome: "rejected", reason: end?.reason ?? "inspection/reader-failed" };
};
