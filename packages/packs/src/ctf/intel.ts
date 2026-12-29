import {
  ValidationError,
  type BoardEvent,
  type EnvelopeHeader,
  type SwarmEngine,
} from '@agentswarm/core';
import type { BroadcastIsomorphismIntelInput } from './types.js';

/**
 * Broadcasts cross-challenge isomorphism intelligence tagged with `family_tag` and `tech_stack`.
 * Automatically increments `NEW_INTEL` in the 1-line envelope header of all other active items
 * in the same project.
 */
export function broadcastIsomorphismIntel(
  engine: SwarmEngine,
  input: BroadcastIsomorphismIntelInput,
): { event: BoardEvent; envelope: EnvelopeHeader } {
  const familyTag = input.familyTag.trim().toLowerCase();
  const techStack = input.techStack.trim().toLowerCase();
  if (!familyTag && !techStack) {
    throw new ValidationError('At least one of familyTag or techStack is required for isomorphism intel');
  }

  const tags = [
    ...(familyTag ? [`family:${familyTag}`] : []),
    ...(techStack ? [`stack:${techStack}`] : []),
  ];

  const res = engine.reportWork({
    itemId: input.itemId,
    sessionId: input.sessionId ?? null,
    memberId: input.memberId ?? null,
    kind: 'INTEL',
    title: input.title,
    summary: input.summary,
    detailDoc: input.detailDoc ?? null,
    tags,
    metadata: {
      family_tag: familyTag || null,
      tech_stack: techStack || null,
    },
  });

  return {
    event: res.boardEvent,
    envelope: res.envelope,
  };
}

export function findRelatedIntel(
  engine: SwarmEngine,
  opts: {
    projectId: string;
    familyTag?: string;
    techStack?: string;
    excludeItemId?: string;
    limit?: number;
  },
): BoardEvent[] {
  const all = engine.board.list({
    projectId: opts.projectId,
    kind: 'INTEL',
    limit: opts.limit ?? 50,
  });

  const targetFamily = opts.familyTag?.trim().toLowerCase();
  const targetStack = opts.techStack?.trim().toLowerCase();

  return all.filter((evt) => {
    if (opts.excludeItemId && evt.itemId === opts.excludeItemId) return false;
    const f = typeof evt.metadata.family_tag === 'string' ? evt.metadata.family_tag.toLowerCase() : '';
    const s = typeof evt.metadata.tech_stack === 'string' ? evt.metadata.tech_stack.toLowerCase() : '';
    if (targetFamily && targetStack) {
      return f === targetFamily || s === targetStack;
    }
    if (targetFamily) return f === targetFamily;
    if (targetStack) return s === targetStack;
    return true;
  });
}
