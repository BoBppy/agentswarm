export type MemberRole = 'admin' | 'member' | 'readonly';
export type ReliabilityTier = 'high' | 'standard' | 'lottery';
export type SessionStatus = 'ACTIVE' | 'IDLE' | 'STOPPED' | 'EXPIRED';
export type ClaimMode = 'EXCLUSIVE' | 'RACE_LOTTERY';
export type ClaimStatus = 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'REVOKED';
export type ClaimOutcome = 'DONE' | 'PARKED' | 'DEAD_END' | 'REFUSED_BY_FILTER';
export type DirectiveKind = 'CONTINUE' | 'STEER' | 'PIVOT' | 'PAUSE' | 'STOP_IMMEDIATELY' | 'DUMP_STATE_AND_STOP';
export type MemoryScope = 'work_item' | 'project' | 'team';
export type PrimaryTab = 'warroom' | 'kb';
export type ThemeMode = 'dark' | 'light';
export type NoticeTone = 'ok' | 'warn' | 'err' | 'info';

export interface AuthMember {
  id: string;
  name: string;
  displayName?: string;
  role: MemberRole;
  tokenPrefix?: string;
  createdAt?: string;
}

export interface AuthConfig { edgeGateRequired: boolean; }
export interface IpAllowlistState {
  enabled: boolean; clientIp: string; staticCidrs: string[]; dynamicCidrs: string[]; effectiveCidrs: string[];
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  packId: string;
  description?: string;
  isDefault: boolean;
  config: Record<string, unknown>;
}

export interface WorkItem {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  status: string;
  isTerminal: boolean;
  version: number;
  endpoints: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  activeAgentCount?: number;
  deadEndCount?: number;
  pendingApprovalCount?: number;
  activeModels?: string[];
  verifiedFlag?: string | null;
}

export interface Session {
  id: string;
  memberName: string;
  projectId: string | null;
  itemId: string | null;
  host: string;
  os: string;
  harness: string;
  model: string;
  reliabilityTier: ReliabilityTier;
  role: string;
  status: SessionStatus;
  capabilities?: string[];
  stepCount: number;
  maxSteps: number | null;
  lastHeartbeatAt: string;
}

export interface Claim {
  id: string;
  scopeKey: string;
  mode: ClaimMode;
  sessionId: string;
  memberName: string;
  status: ClaimStatus;
  outcome: ClaimOutcome | null;
  exactBlocker: string | null;
  handoverNote?: string | null;
  expiresAt: string;
}

export interface ResourceLease {
  id: string;
  resourceKey: string;
  resourceType: string;
  memberName: string;
  status: string;
  maxUses: number | null;
  usesCount: number;
  expiresAt: string;
}

export interface BoardEvent {
  seq: number;
  id: string;
  projectId: string;
  itemId: string | null;
  channel: string;
  kind: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface Finding {
  id: string;
  authorName: string;
  trustState: string;
  title: string;
  summary: string;
  detailDoc: string | null;
  reproCmd: string | null;
  createdAt: string;
}

export interface DeadEnd {
  id: string;
  authorName: string;
  title: string;
  summary: string;
  detailDoc: string | null;
  invalidationCond: string;
  invalidatedAt: string | null;
  createdAt: string;
}

export interface Artifact {
  id: string;
  authorName: string;
  kind: string;
  filename: string;
  logicalPath: string;
  sha256: string;
  sizeBytes: number;
  verified: boolean;
  createdAt: string;
}

export interface ApprovalTicket {
  id: string;
  projectId: string;
  itemId: string;
  title: string;
  summary: string;
  requesterName: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface FlagSubmission {
  id: string;
  flag: string;
  flagPreview?: string;
  status: string;
  reason?: string;
  createdAt: string;
}

export interface WorkItemDetail {
  item: WorkItem;
  project: Project | null;
  claims: Claim[];
  resourceLeases: ResourceLease[];
  findings: Finding[];
  deadEnds: DeadEnd[];
  artifacts: Artifact[];
  board: BoardEvent[];
  sessions: Session[];
  approvals: ApprovalTicket[];
  flagSubmissions: FlagSubmission[];
}

export interface ExportBundle {
  itemSlug: string;
  files: Array<{ path: string; content: string; mimeType?: string }>;
  redactionCount?: number;
}

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  sourceItemId: string | null;
  kind: string;
  category: string;
  title: string;
  summary: string;
  detailDoc: string | null;
  status: string;
  revision: number;
  usefulVotes: number;
  failVotes: number;
  metadata: Record<string, unknown>;
  updatedAt: string;
}

export interface SkillDelta {
  id: string;
  revision: number;
  action: string;
  rationale: string;
  authorName: string;
  createdAt: string;
}

export interface SetupInfo {
  baseUrl: string;
  mcpUrl: string;
  defaultProject: string;
  serverFingerprint?: string;
  snippets: {
    joinUniversal?: string;
    joinBash: string;
    joinPowerShell: string;
    noProxy: string;
    harnesses: Record<string, string>;
  };
}

export interface SwarmEvent<T = Record<string, unknown>> {
  type: string;
  projectId?: string | null;
  itemId?: string | null;
  timestamp?: string;
  data: T;
}

export interface ToastNotice {
  id: string;
  tone: NoticeTone;
  title: string;
  detail?: string;
}
