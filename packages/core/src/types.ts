// ============================================================================
// @agentswarm/core — Layer A Domain-Agnostic Types & Contracts
// ZERO domain-specific (e.g. CTF) hardcoding allowed in this package.
// ============================================================================

export type MemberRole = 'admin' | 'member' | 'readonly';
export type ReliabilityTier = 'high' | 'standard' | 'lottery';
export type SessionRole = 'solver' | 'verifier' | 'distiller' | 'advisor';
export type SessionStatus = 'ACTIVE' | 'IDLE' | 'STOPPED' | 'EXPIRED';

export type ClaimMode = 'EXCLUSIVE' | 'RACE_LOTTERY';
export type ClaimStatus = 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'REVOKED';
export type ClaimOutcome = 'DONE' | 'PARKED' | 'DEAD_END' | 'REFUSED_BY_FILTER';

export type ResourceLeaseStatus = 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'REVOKED';

export type TrustState = 'VERIFIED' | 'UNVERIFIED' | 'DISPUTED';

export type BoardEventKind =
  | 'MESSAGE'
  | 'SYSTEM'
  | 'FINDING'
  | 'DEAD_END'
  | 'PROGRESS'
  | 'INTEL'
  | 'CLAIM'
  | 'RELEASE'
  | 'DIRECTIVE'
  | 'APPROVAL'
  | 'TERMINAL'
  | 'POSTMORTEM';

export type DirectiveKind =
  | 'CONTINUE'
  | 'HANDOVER_SOON'
  | 'STEER'
  | 'PIVOT'
  | 'PAUSE'
  | 'STOP_IMMEDIATELY'
  | 'DUMP_STATE_AND_STOP';

export type DirectiveStatus = 'PENDING' | 'DELIVERED' | 'ACKED' | 'EXPIRED';

export type ApprovalStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'CANCELLED';

export type MemoryScope = 'work_item' | 'project' | 'team';
export type MemoryKind =
  | 'PITFALL'
  | 'ENV_FIX'
  | 'TRICK'
  | 'SKILL_CARD'
  | 'PLAYBOOK'
  | 'NOTE';
export type MemoryStatus = 'DRAFT' | 'ACTIVE' | 'QUARANTINED' | 'DEPRECATED';
export type MemoryVoteType = 'useful' | 'misleading';

export type SkillDeltaAction = 'CREATE' | 'PATCH' | 'ROLLBACK' | 'STATUS_CHANGE';

export type ArtifactKind =
  | 'SOLVE_SCRIPT'
  | 'EXPLOIT'
  | 'WRITEUP'
  | 'LOG'
  | 'REPRO'
  | 'BINARY'
  | 'PATCH'
  | 'ATTACHMENT'
  | 'OTHER';

export type WorkItemStatus = string;

// ============================================================================
// Core Entities
// ============================================================================

export interface Member {
  id: string;
  name: string;
  displayName: string;
  role: MemberRole;
  tokenPrefix: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface MemberWithToken {
  member: Member;
  token: string;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  packId: string;
  isDefault: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentManifestEntry {
  name: string;
  sha256?: string;
  size?: number;
  logicalPath?: string;
}

export interface WorkItem {
  id: string;
  projectId: string;
  slug: string;
  aliases: string[];
  title: string;
  category: string;
  description: string;
  status: WorkItemStatus;
  isTerminal: boolean;
  postmortemOpen: boolean;
  postmortemScopes: string[];
  version: number;
  attachments: AttachmentManifestEntry[];
  endpoints: string[];
  metadata: Record<string, unknown>;
  solvedBySessionId: string | null;
  solvedByMemberId: string | null;
  solvedByLabel: string | null;
  solvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  memberId: string;
  memberName: string;
  projectId: string | null;
  itemId: string | null;
  host: string;
  os: string;
  harness: string;
  model: string;
  reliabilityTier: ReliabilityTier;
  role: SessionRole;
  capabilities: string[];
  status: SessionStatus;
  stepCount: number;
  maxSteps: number | null;
  maxDurationSec: number | null;
  lastSeenSeq: number;
  startedAt: string;
  lastHeartbeatAt: string;
  stoppedAt: string | null;
}

export interface Claim {
  id: string;
  projectId: string;
  itemId: string;
  scopeKey: string;
  mode: ClaimMode;
  sessionId: string;
  memberId: string;
  memberName: string;
  resourceLeaseId: string | null;
  status: ClaimStatus;
  outcome: ClaimOutcome | null;
  exactBlocker: string | null;
  handoverNote: string | null;
  ttlSec: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  releasedAt: string | null;
}

export interface ResourceLease {
  id: string;
  projectId: string;
  itemId: string;
  resourceKey: string;
  resourceType: string;
  endpoint: string | null;
  sessionId: string;
  memberId: string;
  memberName: string;
  status: ResourceLeaseStatus;
  ttlSec: number;
  maxUses: number | null;
  usesCount: number;
  metadata: Record<string, unknown>;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  releasedAt: string | null;
}

export interface BoardEvent {
  seq: number;
  id: string;
  projectId: string;
  itemId: string | null;
  channel: string;
  kind: BoardEventKind;
  authorSessionId: string | null;
  authorMemberId: string | null;
  authorName: string;
  body: string;
  mentions: string[];
  channelMentions: string[];
  replyToSeqs: number[];
  requestId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface Finding {
  id: string;
  projectId: string;
  itemId: string;
  claimId: string | null;
  sessionId: string | null;
  memberId: string | null;
  authorName: string;
  reliabilityTier: ReliabilityTier;
  trustState: TrustState;
  verifiedBySessionId: string | null;
  title: string;
  summary: string;
  detailDoc: string | null;
  reproCmd: string | null;
  artifactId: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DeadEnd {
  id: string;
  projectId: string;
  itemId: string;
  claimId: string | null;
  sessionId: string | null;
  memberId: string | null;
  authorName: string;
  title: string;
  summary: string;
  detailDoc: string | null;
  invalidationCond: string;
  tags: string[];
  invalidatedAt: string | null;
  invalidatedByFindingId: string | null;
  createdAt: string;
}

export interface Artifact {
  id: string;
  projectId: string;
  itemId: string;
  sessionId: string | null;
  memberId: string | null;
  authorName: string;
  kind: ArtifactKind;
  filename: string;
  logicalPath: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  reproCmd: string | null;
  verified: boolean;
  verifiedBySessionId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface Directive {
  id: string;
  projectId: string;
  itemId: string | null;
  targetSessionId: string | null;
  kind: DirectiveKind;
  reason: string;
  issuedBy: string;
  status: DirectiveStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  deliveredAt: string | null;
  ackedAt: string | null;
}

export interface ApprovalTicket {
  id: string;
  projectId: string;
  itemId: string;
  packId: string;
  kind: string;
  title: string;
  summary: string;
  requestedBySessionId: string | null;
  requestedByMemberId: string | null;
  requesterName: string;
  status: ApprovalStatus;
  payload: Record<string, unknown>;
  resolutionNote: string | null;
  resolvedByMemberId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PackRecord {
  id: string;
  packId: string;
  projectId: string;
  itemId: string | null;
  recordType: string;
  dedupKey: string | null;
  status: string;
  payload: Record<string, unknown>;
  createdBySessionId: string | null;
  createdByMemberId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  sourceItemId: string | null;
  kind: MemoryKind;
  category: string;
  title: string;
  summary: string;
  detailDoc: string | null;
  tags: string[];
  status: MemoryStatus;
  revision: number;
  hitCount: number;
  usefulVotes: number;
  failVotes: number;
  authorMemberId: string | null;
  authorName: string;
  promotedAutomatically: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SkillDelta {
  id: string;
  memoryItemId: string;
  revision: number;
  action: SkillDeltaAction;
  prevTitle: string | null;
  prevSummary: string | null;
  prevDetailDoc: string | null;
  prevStatus: MemoryStatus | null;
  nextTitle: string;
  nextSummary: string;
  nextDetailDoc: string | null;
  nextStatus: MemoryStatus;
  rationale: string;
  sourceItemId: string | null;
  authorName: string;
  createdAt: string;
}

// ============================================================================
// Materialized Views, Envelopes & KB Responses
// ============================================================================

export interface EnvelopeHeader {
  projectSlug: string;
  itemSlug: string | null;
  status: string;
  version: number | null;
  leaseRemainingSec: number | null;
  newDeadEnds: number;
  newIntel: number;
  directive: DirectiveKind;
  directiveReason: string | null;
  formatted: string;
}

export interface CaseFileClaimSummary {
  id: string;
  scopeKey: string;
  mode: ClaimMode;
  holder: string;
  sessionId: string;
  expiresInSec: number;
}

export interface CaseFileLeaseSummary {
  id: string;
  resourceKey: string;
  resourceType: string;
  endpoint: string | null;
  holder: string;
  usesRemaining: number | null;
  expiresInSec: number;
}

export interface CaseFileSteleEntry {
  id: string;
  title: string;
  summary: string;
  authorName: string;
  trustState?: TrustState;
  reproCmd?: string | null;
  artifactId?: string | null;
  invalidationCond?: string;
  tags: string[];
  createdAt: string;
}

export interface CaseFileArtifactSummary {
  id: string;
  kind: ArtifactKind;
  filename: string;
  logicalPath: string;
  sha256Short: string;
  sizeBytes: number;
  verified: boolean;
  reproCmd: string | null;
}

export interface CaseFileHandoverNote {
  claimId: string;
  scopeKey: string;
  memberName: string;
  outcome: ClaimOutcome;
  note: string;
  exactBlocker: string | null;
  releasedAt: string;
}

export interface CaseFile {
  item: WorkItem;
  handoverNotes: CaseFileHandoverNote[];
  activeClaims: CaseFileClaimSummary[];
  activeLeases: CaseFileLeaseSummary[];
  verifiedFindings: CaseFileSteleEntry[];
  unverifiedFindings: CaseFileSteleEntry[];
  deadEnds: CaseFileSteleEntry[];
  recentIntel: BoardEvent[];
  artifacts: CaseFileArtifactSummary[];
  recentBoard: BoardEvent[];
  suggestedKb: KbSearchHit[];
  isDelta: boolean;
  sinceSeq: number;
  latestSeq: number;
  estimatedTokens: number;
  truncated: boolean;
  rendered: string;
}

export interface KbSearchHit {
  id: string;
  scope: MemoryScope;
  kind: MemoryKind;
  category: string;
  title: string;
  summary: string;
  tags: string[];
  status: MemoryStatus;
  revision: number;
  usefulVotes: number;
  failVotes: number;
  rank: number;
}

export interface KbSearchResult {
  query: string;
  hits: KbSearchHit[];
  estimatedTokens: number;
  truncated: boolean;
  rendered: string;
}

export interface KbDetailResult {
  item: MemoryItem;
  detailDoc: string;
  truncated: boolean;
  estimatedTokens: number;
  wrappedContent: string;
}

export type EnsureWorkItemAction =
  | 'CREATED'
  | 'JOINED_EXISTING'
  | 'ALREADY_SOLVED'
  | 'ALREADY_TERMINAL';

export type EnsureMatchReason =
  | 'slug'
  | 'alias'
  | 'attachment_hash'
  | 'endpoint'
  | 'attachment_name_title';

export interface EnsureWorkItemResult {
  action: EnsureWorkItemAction;
  matchReason: EnsureMatchReason | null;
  isTerminal: boolean;
  project: Project;
  item: WorkItem;
  session: Session | null;
  caseFile: CaseFile;
  suggestedKb: KbSearchHit[];
  envelope: EnvelopeHeader;
}

// ============================================================================
// Sanitizer Types
// ============================================================================

export type SanitizerCategory =
  | 'secret_flag'
  | 'private_ip'
  | 'secret_token'
  | 'local_path'
  | 'teammate_name'
  | 'pack_custom';

export interface SanitizerRule {
  id: string;
  category: SanitizerCategory;
  description: string;
  pattern: RegExp;
  replacement: string;
}

export interface SanitizerMatch {
  ruleId: string;
  category: SanitizerCategory;
  description: string;
  matchedPreview: string;
  index: number;
}

export interface SanitizerContext {
  teammateNames?: string[];
  extraRules?: SanitizerRule[];
  extraLiteralSecrets?: string[];
}

export interface SanitizerInspectResult {
  clean: boolean;
  findings: SanitizerMatch[];
}

export interface SanitizerRedactResult {
  redacted: string;
  findings: SanitizerMatch[];
  changed: boolean;
}

// ============================================================================
// Event Bus / SSE Events
// ============================================================================

export type SwarmEventType =
  | 'project_created'
  | 'project_default_changed'
  | 'item_created'
  | 'item_updated'
  | 'item_terminal'
  | 'item_solved'
  | 'item_paused'
  | 'claim_created'
  | 'claim_released'
  | 'resource_lease_changed'
  | 'finding_reported'
  | 'dead_end_reported'
  | 'intel_broadcast'
  | 'board_event'
  | 'artifact_uploaded'
  | 'directive_issued'
  | 'session_updated'
  | 'session_stop'
  | 'approval_created'
  | 'approval_resolved'
  | 'kb_updated';

export interface SwarmEvent<T = Record<string, unknown>> {
  eventId: number;
  type: SwarmEventType;
  projectId: string | null;
  itemId: string | null;
  timestamp: string;
  data: T;
}

// ============================================================================
// PackDefinition — 5 Narrow Extension Points for Layer B Packs
// ============================================================================

export interface PackUiColumn {
  key: string;
  label: string;
  width?: number;
  align?: 'left' | 'right';
}

export interface PackToolParamSpec {
  name: string;
  type: 'string' | 'number' | 'boolean';
  required?: boolean;
  description: string;
  enumValues?: readonly string[];
  defaultValue?: string | number | boolean;
}

export interface PackToolContext {
  engine: unknown; // Typed as SwarmEngine by packs; avoids circular module dependency
  session: Session | null;
  member: Member | null;
  project: Project;
}

export interface PackToolDefinition {
  name: string;
  description: string;
  parameters: readonly PackToolParamSpec[];
  handler: (
    ctx: PackToolContext,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}

export interface PackTerminalContext {
  engine: unknown;
  project: Project;
  item: WorkItem;
  previousStatus: string;
  terminalStatus: string;
  session: Session | null;
  member: Member | null;
  reason: string;
  metadata?: Record<string, unknown>;
}

export interface PackApprovalResolvedContext {
  engine: unknown;
  project: Project;
  item: WorkItem;
  ticket: ApprovalTicket;
  decision: 'APPROVED' | 'REJECTED';
  resolvedByMember: Member | null;
  resolutionNote: string | null;
}

export interface PackExportFile {
  path: string;
  content: string;
  mimeType: string;
}

export interface PackExportBundle {
  itemId: string;
  itemSlug: string;
  packId: string;
  files: PackExportFile[];
  redactionCount: number;
  sanitized: boolean;
  exportedAt: string;
}

export interface PackExportContext {
  engine: unknown;
  project: Project;
  item: WorkItem;
  options?: Record<string, unknown>;
}

export interface PackMetadataValidation {
  valid: boolean;
  errors: string[];
  normalized: Record<string, unknown>;
}

export interface PackKbSeedCard {
  slug: string;
  scope?: MemoryScope;
  kind: MemoryKind;
  category: string;
  title: string;
  summary: string;
  detailDoc: string;
  tags: readonly string[];
}

export interface SwarmSnapshotStats {
  projects: number;
  workItems: number;
  members: number;
  memoryItems: number;
  skillDeltas: number;
  artifacts: number;
  blobsCopied: number;
  dbSizeBytes: number;
}

export interface SwarmSnapshotResult {
  destDir: string;
  dbPath: string;
  blobsDir: string;
  manifestPath: string;
  hasServerSecret: boolean;
  stats: SwarmSnapshotStats;
  exportedAt: string;
}

export interface SwarmSnapshotStatus {
  dataDir: string;
  dbPath: string;
  journalMode: string;
  dbSizeBytes: number;
  hasServerSecret: boolean;
  blobsCount: number;
  counts: {
    projects: number;
    workItems: number;
    activeItems: number;
    terminalItems: number;
    members: number;
    sessions: number;
    memoryItems: number;
    skillDeltas: number;
    artifacts: number;
  };
}

export interface PackDefinition {
  // Identity
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly itemTypeLabel: string;
  readonly defaultCategories: readonly string[];

  // Extension Point 1: Item Schema & UI Columns
  readonly uiColumns: readonly PackUiColumn[];
  validateItemMetadata(
    metadata: Record<string, unknown>,
    projectConfig?: Record<string, unknown>,
  ): PackMetadataValidation;
  formatWarBoardValues?(item: WorkItem): Record<string, string>;

  // Extension Point 2: Terminal State & Approval Hooks
  readonly terminalStates: readonly string[];
  readonly defaultTerminalStatus: string;
  readonly alreadyTerminalAction?: 'ALREADY_SOLVED' | 'ALREADY_TERMINAL';
  readonly postmortemScopes: readonly string[];
  onTerminalTransition?(ctx: PackTerminalContext): void;
  onApprovalResolved?(ctx: PackApprovalResolvedContext): unknown;

  // Extension Point 3: Extra Flat-Parameter MCP Tools
  readonly tools: readonly PackToolDefinition[];

  // Extension Point 4: Sanitizer, Prompt & Default KB Seed Rules
  getSanitizerRules?(project?: Project, item?: WorkItem): SanitizerRule[];
  readonly promptGuidelines?: readonly string[];
  readonly defaultKbCards?: readonly PackKbSeedCard[];

  // Extension Point 5: Per-Item Exporter Hook
  exportItem?(ctx: PackExportContext): PackExportBundle;
}

// ============================================================================
// Structured Error Hierarchy
// ============================================================================

export class SwarmError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SwarmError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class ValidationError extends SwarmError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, 400, details);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends SwarmError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('NOT_FOUND', message, 404, details);
    this.name = 'NotFoundError';
  }
}

export class UnauthorizedError extends SwarmError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('UNAUTHORIZED', message, 401, details);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends SwarmError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('FORBIDDEN', message, 403, details);
    this.name = 'ForbiddenError';
  }
}

export class FailClosedError extends SwarmError {
  readonly envelope: EnvelopeHeader;

  constructor(
    code: 'ITEM_TERMINAL' | 'ITEM_PAUSED',
    message: string,
    envelope: EnvelopeHeader,
  ) {
    super(code, message, 409, { envelope });
    this.name = 'FailClosedError';
    this.envelope = envelope;
  }
}

export class ClaimConflictError extends SwarmError {
  readonly holders: Claim[];
  readonly envelope?: EnvelopeHeader;

  constructor(message: string, holders: Claim[], envelope?: EnvelopeHeader) {
    super('CLAIM_CONFLICT', message, 409, { holders, envelope });
    this.name = 'ClaimConflictError';
    this.holders = holders;
    this.envelope = envelope;
  }
}

export class ResourceLeaseConflictError extends SwarmError {
  readonly holder: ResourceLease;
  readonly envelope?: EnvelopeHeader;

  constructor(
    message: string,
    holder: ResourceLease,
    envelope?: EnvelopeHeader,
  ) {
    super('RESOURCE_LEASE_CONFLICT', message, 409, { holder, envelope });
    this.name = 'ResourceLeaseConflictError';
    this.holder = holder;
    this.envelope = envelope;
  }
}

export class SanitizerViolationError extends SwarmError {
  readonly findings: SanitizerMatch[];

  constructor(message: string, findings: SanitizerMatch[]) {
    super('SANITIZER_VIOLATION', message, 422, { findings });
    this.name = 'SanitizerViolationError';
    this.findings = findings;
  }
}
