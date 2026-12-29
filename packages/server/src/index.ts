// ============================================================================
// @agentswarm/server — Public Exports (Frozen Contract for @agentswarm/cli)
// ============================================================================

export {
  startSwarmServer,
  type RunningSwarmServer,
  type ServerOptions,
} from './app.js';

export {
  AuthService,
  AuthFailureRateLimiter,
  computeEdgeGateHash,
  deriveServerFingerprint,
  timingSafeSecretEqual,
  DEFAULT_SESSION_TTL_HOURS,
  SESSION_COOKIE_NAME,
  type AuthContext,
  type AuthRateLimitOptions,
  type AuthServiceOptions,
} from './auth.js';
export { SseBroker } from './sse.js';
export { buildSetupPayload, type SetupPayload } from './setupSnippets.js';
export { STRICT_SPA_CSP } from './staticSpa.js';
export {
  IpAllowlistManager,
  cidrsAllowIp,
  isTrustedProxyAddress,
  normalizeIp,
  parseAllowIpsList,
  parseCidr,
  resolveClientIp,
  type AllowlistState,
  type ParsedCidr,
} from './ipAllowlist.js';
export {
  createSwarmMcpServer,
  type McpClientIdentity,
  type McpProfile,
  type McpToolRuntimeContext,
} from './mcp/tools.js';
export {
  clampPollWaitSec,
  SWARM_POLL_DEFAULT_WAIT_SEC,
  SWARM_POLL_MAX_WAIT_SEC,
  SWARM_POLL_MAX_TOKENS,
  SWARM_POLL_PROGRESS_INTERVAL_MS,
  WORK_ARTIFACT_LIST_MAX_ITEMS,
} from './mcp/compat.js';
