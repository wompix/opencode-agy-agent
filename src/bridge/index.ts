// Public surface of the bridge layer: the only module `src/index.ts` imports from.

export { DEFAULT_MODEL_LIMITS } from "../acp/catalog.js"
export type { AcpDiscoveredModel } from "../acp/protocol.js"
export {
  ACP_PROVIDER_ID,
  localCompactionSummary,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "../prompt/history.js"
export { applyRetryPolicy, isOwnCredentialEvent } from "./access.js"
export { SessionBridgeManager } from "./registry.js"
export {
  EXECUTION_EVENT_TYPES,
  EXECUTION_STARTED_EVENT,
  SESSION_CHANGE_EVENT_TYPES,
  SESSION_CHANGE_EVENTS,
  SESSION_END_EVENT_TYPES,
  SESSION_END_EVENTS,
} from "./session.js"
