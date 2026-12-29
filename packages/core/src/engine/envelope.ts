import type { Directive, DirectiveKind, EnvelopeHeader, Project, WorkItem } from '../types.js';

const DIRECTIVE_PRIORITY: Record<DirectiveKind, number> = {
  STOP_IMMEDIATELY: 100,
  DUMP_STATE_AND_STOP: 90,
  PAUSE: 80,
  PIVOT: 50,
  STEER: 40,
  HANDOVER_SOON: 30,
  CONTINUE: 10,
};

export function pickHighestPriorityDirective(
  directives: readonly Directive[],
): Directive | null {
  if (directives.length === 0) return null;
  let best = directives[0]!;
  for (let i = 1; i < directives.length; i++) {
    const candidate = directives[i]!;
    if (DIRECTIVE_PRIORITY[candidate.kind] > DIRECTIVE_PRIORITY[best.kind]) {
      best = candidate;
    }
  }
  return best;
}

export interface BuildEnvelopeInput {
  project: Project;
  item?: WorkItem | null;
  leaseRemainingSec?: number | null;
  newDeadEnds?: number;
  newIntel?: number;
  activeDirective?: Directive | null;
  forcedDirective?: { kind: DirectiveKind; reason?: string } | null;
  allowPostmortem?: boolean;
}

export function buildEnvelope(input: BuildEnvelopeInput): EnvelopeHeader {
  const {
    project,
    item = null,
    leaseRemainingSec = null,
    newDeadEnds = 0,
    newIntel = 0,
    activeDirective = null,
    forcedDirective = null,
    allowPostmortem = false,
  } = input;

  let directive: DirectiveKind = 'CONTINUE';
  let directiveReason: string | null = null;

  if (activeDirective) {
    directive = activeDirective.kind;
    directiveReason = activeDirective.reason || null;
  }

  if (item && item.isTerminal && !allowPostmortem) {
    directive = 'STOP_IMMEDIATELY';
    const actor = item.solvedByLabel || 'another teammate';
    directiveReason = `${item.status} by ${actor}. Do NOT run any further commands or tool calls; output a 1-line stop summary and exit.`;
  } else if (item && item.status === 'PAUSED' && DIRECTIVE_PRIORITY['PAUSE'] >= DIRECTIVE_PRIORITY[directive]) {
    directive = 'PAUSE';
    directiveReason = directiveReason ?? 'WorkItem is currently PAUSED by operator.';
  }

  if (
    forcedDirective &&
    DIRECTIVE_PRIORITY[forcedDirective.kind] >= DIRECTIVE_PRIORITY[directive]
  ) {
    directive = forcedDirective.kind;
    directiveReason = forcedDirective.reason ?? directiveReason;
  }

  const statusText = item ? item.status : 'PROJECT';
  const version = item ? item.version : null;

  let formatted: string;
  if (directive === 'STOP_IMMEDIATELY' && item) {
    const reasonSuffix = directiveReason ? ` — ${directiveReason}` : '';
    formatted = `[PROJECT: ${project.slug} | ITEM: ${item.slug} | STATUS: ${statusText} | DIRECTIVE: STOP_IMMEDIATELY${reasonSuffix}]`;
  } else if (item) {
    const leasePart = leaseRemainingSec !== null ? `${leaseRemainingSec}s` : 'none';
    const reasonSuffix =
      directive !== 'CONTINUE' && directiveReason ? ` — ${directiveReason}` : '';
    formatted = `[PROJECT: ${project.slug} | ITEM: ${item.slug} | STATUS: ${statusText} v${item.version} | LEASE: ${leasePart} | NEW_DEAD_ENDS: ${newDeadEnds} | NEW_INTEL: ${newIntel} | DIRECTIVE: ${directive}${reasonSuffix}]`;
  } else {
    const reasonSuffix =
      directive !== 'CONTINUE' && directiveReason ? ` — ${directiveReason}` : '';
    formatted = `[PROJECT: ${project.slug} | STATUS: OVERVIEW | NEW_INTEL: ${newIntel} | DIRECTIVE: ${directive}${reasonSuffix}]`;
  }

  return {
    projectSlug: project.slug,
    itemSlug: item ? item.slug : null,
    status: statusText,
    version,
    leaseRemainingSec,
    newDeadEnds,
    newIntel,
    directive,
    directiveReason,
    formatted,
  };
}
