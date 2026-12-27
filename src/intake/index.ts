/**
 * Public entry of Job 5 (intake + validation): one factory, `createIntakeService`,
 * assembled from the identity gate, the asynchronous inspection session, atomic
 * publication and sealed-finding release (`./service.js`). Nothing else here is
 * exported: every other intake module stays internal to this package.
 */
export {
  createIntakeService, intakePolicyDigest,
  type IntakeService, type IntakeServiceOptions,
  type IntakeStartRequest, type IntakeStartResult,
  type IntakeStatusRequest, type IntakeStatusResult,
} from "./service.js";
export type { IntakeEmbargo } from "./identity.js";
export type { ReuseCandidate } from "./session.js";
export type { IntakeReleaseResult } from "./release.js";
export { DEFAULT_INTAKE_LIMITS, type IntakeLimits } from "./policy.js";
