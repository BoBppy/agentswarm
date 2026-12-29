import type {
  ApprovalTicket,
  EnvelopeHeader,
  PackRecord,
  WorkItem,
} from '@agentswarm/core';

export const CTF_CATEGORIES = [
  'web',
  'pwn',
  'reverse',
  'crypto',
  'misc',
  'forensics',
  'mobile',
  'ai',
  'blockchain',
  'hardware',
  'other',
] as const;

export type CtfCategory = (typeof CTF_CATEGORIES)[number] | string;

export interface CtfChallengeMetadata {
  category?: CtfCategory;
  points?: number | null;
  flag_regex?: string | null;
  attempts_remaining?: number | null;
  family_tag?: string | null;
  tech_stack?: string | null;
  attachments?: unknown[];
  endpoints?: string[];
  [key: string]: unknown;
}

export type TargetProto = 'http' | 'https' | 'tcp' | 'udp' | 'ssh' | 'nc' | 'other';

export interface AcquireTargetLeaseInput {
  itemId: string;
  sessionId: string;
  endpoint: string;
  proto?: TargetProto;
  singleSession?: boolean;
  maxUses?: number | null;
  ttlSec?: number;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export type CtfFlagDecision =
  | 'ACCEPTED'
  | 'ALREADY_SOLVED'
  | 'REJECTED_FORMAT'
  | 'REJECTED_DUPLICATE'
  | 'REJECTED_MISSING_REPRO'
  | 'REJECTED_NO_ATTEMPTS'
  | 'REJECTED_WRONG'
  | 'NEEDS_VERIFICATION'
  | 'PENDING_APPROVAL';

export interface CtfFlagSubmitInput {
  itemId: string;
  sessionId?: string | null;
  memberId?: string | null;
  flag: string;
  reproArtifactId?: string | null;
  verifiedBySessionId?: string | null;
  platformOutcome?: 'ACCEPTED' | 'WRONG';
  bypassApproval?: boolean;
  nowMs?: number;
}

export interface CtfFlagSubmitResult {
  decision: CtfFlagDecision;
  reason: string;
  submissionId?: string;
  attemptsRemaining: number | null;
  ticket?: ApprovalTicket;
  item: WorkItem;
  revokedClaims?: number;
  revokedLeases?: number;
  envelope: EnvelopeHeader;
}

export interface CtfFlagSubmissionRecord {
  record: PackRecord;
  flag: string;
  reproArtifactId: string | null;
  status: string;
}

export interface BroadcastIsomorphismIntelInput {
  itemId: string;
  sessionId?: string | null;
  memberId?: string | null;
  familyTag: string;
  techStack: string;
  title: string;
  summary: string;
  detailDoc?: string | null;
}

export interface CtfExportOptions {
  includeUnverifiedScripts?: boolean;
}
