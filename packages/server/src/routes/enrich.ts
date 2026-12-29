import type { SwarmEngine, WorkItem } from '@agentswarm/core';
import { listFlagSubmissions } from '@agentswarm/packs';

export interface EnrichedWorkItem extends WorkItem {
  activeAgentCount: number;
  activeClaimCount: number;
  deadEndCount: number;
  findingCount: number;
  activeLeaseCount: number;
  pendingApprovalCount: number;
  activeModels: string[];
  verifiedFlag: string | null;
}

export interface FlatFlagSubmission {
  id: string;
  flag: string;
  flagPreview?: string;
  reproArtifactId: string | null;
  status: string;
  reason?: string;
  createdAt: string;
  createdByMemberId: string | null;
  createdBySessionId: string | null;
  payload: Record<string, unknown>;
}

export function getFlatFlagSubmissions(
  engine: SwarmEngine,
  itemId: string,
): FlatFlagSubmission[] {
  const rows = listFlagSubmissions(engine, itemId);
  return rows.map((row) => {
    const payload = row.record.payload;
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason
        : typeof payload.resolutionNote === 'string'
          ? payload.resolutionNote
          : undefined;
    return {
      id: row.record.id,
      flag: row.flag,
      flagPreview: typeof payload.flagPreview === 'string' ? payload.flagPreview : undefined,
      reproArtifactId: row.reproArtifactId,
      status: row.status,
      reason,
      createdAt: row.record.createdAt,
      createdByMemberId: row.record.createdByMemberId,
      createdBySessionId: row.record.createdBySessionId,
      payload,
    };
  });
}

export function enrichWorkItem(engine: SwarmEngine, item: WorkItem): EnrichedWorkItem {
  const activeSessions = engine.sessions.listByItem(item.id, true);
  const activeClaims = engine.claims.listClaimsForItem(item.id, true);
  const activeLeases = engine.claims.listResourceLeasesForItem(item.id, true);
  const findings = engine.stele.listFindingsForItem(item.id);
  const deadEnds = engine.stele.listDeadEndsForItem(item.id);
  const pendingApprovals = engine.control.listApprovals({
    itemId: item.id,
    status: 'PENDING_APPROVAL',
  });
  const submissions = getFlatFlagSubmissions(engine, item.id);
  const accepted = submissions.find((s) => s.status === 'ACCEPTED');
  const activeModels = [
    ...new Set(
      activeSessions
        .map((s) => s.model)
        .filter((m) => m && m !== 'unknown'),
    ),
  ];

  return {
    ...item,
    activeAgentCount: activeSessions.length,
    activeClaimCount: activeClaims.length,
    deadEndCount: deadEnds.length,
    findingCount: findings.length,
    activeLeaseCount: activeLeases.length,
    pendingApprovalCount: pendingApprovals.length,
    activeModels,
    verifiedFlag: accepted?.flag ?? null,
  };
}
