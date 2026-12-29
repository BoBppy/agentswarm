// ============================================================================
// @agentswarm/core — Public API Exports (Layer A Domain-Agnostic Kernel)
// ============================================================================

export * from './types.js';
export * from './utils.js';
export * from './blobs.js';
export * from './packRegistry.js';

export { SwarmDb, type SwarmDbOptions, type SqlRow } from './db/sqlite.js';
export { MembersRepo } from './db/repos/membersRepo.js';
export { ProjectsRepo, type CreateProjectInput } from './db/repos/projectsRepo.js';
export { WorkItemsRepo, type CreateWorkItemRowInput } from './db/repos/workItemsRepo.js';
export { SessionsRepo, type RegisterSessionRowInput } from './db/repos/sessionsRepo.js';
export { ClaimsRepo } from './db/repos/claimsRepo.js';
export { BoardRepo, type AppendBoardEventInput } from './db/repos/boardRepo.js';
export { SteleRepo } from './db/repos/steleRepo.js';
export { ControlRepo } from './db/repos/controlRepo.js';

export {
  SwarmEventBus,
  type SwarmEventFilter,
  type SwarmEventListener,
} from './engine/eventBus.js';
export {
  Sanitizer,
  DEFAULT_SANITIZER_RULES,
  FILTER_EVENT_REDACTED,
  FILTER_REFUSAL_PATTERNS,
} from './engine/sanitizer.js';
export {
  buildEnvelope,
  pickHighestPriorityDirective,
  type BuildEnvelopeInput,
} from './engine/envelope.js';
export {
  materializeCaseFile,
  formatWarBoard,
  type MaterializeCaseFileInput,
  type FormatWarBoardInput,
} from './engine/caseFile.js';
export {
  KbEngine,
  type KbEngineOptions,
  type KbProposeInput,
  type KbProposeResult,
  type KbSearchInput,
} from './engine/kbEngine.js';
export {
  SwarmEngine,
  FILTER_BLOCK_HANDOFF_NOTICE,
  type AcquireClaimInput,
  type AcquireResourceLeaseInput,
  type EnsureWorkItemInput,
  type PostBoardMessageInput,
  type RegisterSessionInput,
  type ReleaseClaimInput,
  type ReportWorkInput,
  type SwarmEngineOptions,
  type UploadArtifactInput,
  type WorkBriefCaseFileResult,
  type WorkBriefResult,
  type WorkBriefWarBoardResult,
} from './engine/swarmEngine.js';
