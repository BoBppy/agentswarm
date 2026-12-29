import {
  normalizeEndpoint,
  ValidationError,
  type EnvelopeHeader,
  type ResourceLease,
  type SwarmEngine,
} from '@agentswarm/core';
import type { AcquireTargetLeaseInput } from './types.js';

export const CTF_TARGET_RESOURCE_TYPE = 'ctf_target_instance';

/**
 * Acquires an exclusive lease on a fragile or single-session CTF target instance
 * (e.g. stateful container, rate-limited endpoint, or battery/attempt-budgeted box).
 */
export function acquireTargetLease(
  engine: SwarmEngine,
  input: AcquireTargetLeaseInput,
): { lease: ResourceLease; envelope: EnvelopeHeader } {
  const normalized = normalizeEndpoint(input.endpoint);
  if (!normalized) {
    throw new ValidationError('Target endpoint is required for target instance lease');
  }
  const proto = (input.proto ?? 'tcp').toLowerCase();
  const resourceKey = `target:${normalized}`;

  return engine.acquireResourceLease({
    itemId: input.itemId,
    resourceKey,
    resourceType: CTF_TARGET_RESOURCE_TYPE,
    endpoint: normalized,
    sessionId: input.sessionId,
    ttlSec: input.ttlSec ?? 180,
    maxUses: input.maxUses ?? null,
    metadata: {
      proto,
      single_session: input.singleSession ?? true,
      raw_endpoint: input.endpoint,
      ...(input.metadata ?? {}),
    },
    nowMs: input.nowMs,
  });
}

/**
 * Records a single target interaction against a budgeted (battery/uses) target lease.
 */
export function useTargetLease(
  engine: SwarmEngine,
  leaseId: string,
  sessionId: string,
  nowMs?: number,
): { lease: ResourceLease; exhausted: boolean } {
  return engine.consumeResourceLeaseUse(leaseId, sessionId, nowMs);
}

export function releaseTargetLease(
  engine: SwarmEngine,
  leaseId: string,
  nowMs?: number,
): ResourceLease | null {
  return engine.releaseResourceLease(leaseId, nowMs);
}

export function listTargetLeases(
  engine: SwarmEngine,
  itemId: string,
  activeOnly = true,
  nowMs?: number,
): ResourceLease[] {
  return engine.claims
    .listResourceLeasesForItem(itemId, activeOnly, nowMs)
    .filter((l) => l.resourceType === CTF_TARGET_RESOURCE_TYPE);
}
