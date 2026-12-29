import type {
  Artifact,
  BoardEvent,
  CaseFile,
  CaseFileArtifactSummary,
  CaseFileClaimSummary,
  CaseFileHandoverNote,
  CaseFileLeaseSummary,
  CaseFileSteleEntry,
  Claim,
  DeadEnd,
  Finding,
  KbSearchHit,
  PackDefinition,
  Project,
  ResourceLease,
  Session,
  WorkItem,
} from '../types.js';
import { estimateTokens, secondsRemaining } from '../utils.js';

export interface MaterializeCaseFileInput {
  item: WorkItem;
  handoverNotes?: readonly CaseFileHandoverNote[];
  claims: readonly Claim[];
  leases: readonly ResourceLease[];
  findings: readonly Finding[];
  deadEnds: readonly DeadEnd[];
  recentIntel: readonly BoardEvent[];
  artifacts: readonly Artifact[];
  recentBoard: readonly BoardEvent[];
  suggestedKb?: readonly KbSearchHit[];
  deltaOnly?: boolean;
  sinceSeq?: number;
  latestSeq?: number;
  maxTokens?: number;
  nowMs?: number;
}

/**
 * Materializes the 3-Layer Stele Living Case File strictly bounded to L1+L2 (~1200 tokens max),
 * or a compact delta view when `deltaOnly=true` and `sinceSeq > 0`.
 * Never injects L3 `detailDoc` or raw artifact blob content automatically.
 */
export function materializeCaseFile(input: MaterializeCaseFileInput): CaseFile {
  const maxTokens = input.maxTokens ?? 1200;
  const nowMs = input.nowMs ?? Date.now();
  const { item } = input;
  const sinceSeq = input.sinceSeq ?? 0;
  const latestSeq = input.latestSeq ?? sinceSeq;
  const isDelta = Boolean(input.deltaOnly && sinceSeq > 0);
  const allHandoverNotes: CaseFileHandoverNote[] = [...(input.handoverNotes ?? [])];
  const allSuggestedKb: KbSearchHit[] = [...(input.suggestedKb ?? [])].slice(0, 3);

  const activeClaims: CaseFileClaimSummary[] = input.claims.map((c) => ({
    id: c.id,
    scopeKey: c.scopeKey,
    mode: c.mode,
    holder: `${c.memberName}/${c.sessionId.slice(-6)}`,
    sessionId: c.sessionId,
    expiresInSec: secondsRemaining(c.expiresAt, nowMs),
  }));

  const activeLeases: CaseFileLeaseSummary[] = input.leases.map((l) => ({
    id: l.id,
    resourceKey: l.resourceKey,
    resourceType: l.resourceType,
    endpoint: l.endpoint,
    holder: `${l.memberName}/${l.sessionId.slice(-6)}`,
    usesRemaining: l.maxUses !== null ? Math.max(0, l.maxUses - l.usesCount) : null,
    expiresInSec: secondsRemaining(l.expiresAt, nowMs),
  }));

  const toSteleFinding = (f: Finding): CaseFileSteleEntry => ({
    id: f.id,
    title: f.title,
    summary: f.summary,
    authorName: f.authorName,
    trustState: f.trustState,
    reproCmd: f.reproCmd,
    artifactId: f.artifactId,
    tags: f.tags,
    createdAt: f.createdAt,
  });

  const allVerifiedFindings = input.findings
    .filter((f) => f.trustState === 'VERIFIED')
    .map(toSteleFinding);
  const allUnverifiedFindings = input.findings
    .filter((f) => f.trustState !== 'VERIFIED')
    .map(toSteleFinding);

  const allDeadEnds: CaseFileSteleEntry[] = input.deadEnds.map((d) => ({
    id: d.id,
    title: d.title,
    summary: d.summary,
    authorName: d.authorName,
    invalidationCond: d.invalidationCond,
    tags: d.tags,
    createdAt: d.createdAt,
  }));

  const allArtifacts: CaseFileArtifactSummary[] = input.artifacts.map((a) => ({
    id: a.id,
    kind: a.kind,
    filename: a.filename,
    logicalPath: a.logicalPath,
    sha256Short: a.sha256.slice(0, 12),
    sizeBytes: a.sizeBytes,
    verified: a.verified,
    reproCmd: a.reproCmd,
  }));

  const lines: string[] = [];
  let truncated = false;
  let usedTokens = 0;

  const tryPush = (line: string, mandatory = false): boolean => {
    const cost = estimateTokens(line + '\n');
    if (!mandatory && usedTokens + cost > maxTokens - 18) {
      truncated = true;
      return false;
    }
    lines.push(line);
    usedTokens += cost;
    return true;
  };

  // Mandatory L1 header
  if (isDelta) {
    tryPush(
      `# CASE DELTA: ${item.title} (${item.slug}) | ${item.status} v${item.version} (since=#${sinceSeq} -> #${latestSeq})`,
      true,
    );
    if (item.isTerminal) {
      tryPush(
        `TERMINAL: ${item.status} by ${item.solvedByLabel ?? 'unknown'} at ${item.solvedAt ?? ''}`,
        true,
      );
    }
  } else {
    tryPush(
      `# CASE FILE: ${item.title} (${item.slug}) [${item.category}] | ${item.status} v${item.version} (seq=#${latestSeq})`,
      true,
    );
    if (item.endpoints.length > 0) {
      tryPush(`Endpoints: ${item.endpoints.join(', ')}`, true);
    }
    if (item.attachments.length > 0) {
      const attList = item.attachments
        .slice(0, 8)
        .map((a) => (a.sha256 ? `${a.name}(${a.sha256.slice(0, 8)})` : a.name))
        .join(', ');
      tryPush(`Attachments: ${attList}`, true);
    }
    if (item.description) {
      const descPreview =
        item.description.length > 220
          ? `${item.description.slice(0, 217).replace(/\s+/g, ' ').trim()}...`
          : item.description.replace(/\s+/g, ' ').trim();
      tryPush(`Brief: ${descPreview}`);
    }
    if (item.isTerminal) {
      tryPush(
        `TERMINAL: ${item.status} by ${item.solvedByLabel ?? 'unknown'} at ${item.solvedAt ?? ''}` +
          (item.postmortemOpen ? ` | Postmortem slots: ${item.postmortemScopes.join(', ')}` : ''),
        true,
      );
    }
  }

  // Handover Notes (pinned at TOP of Living Case File for clean zero-rework relay)
  const includedHandoverNotes: CaseFileHandoverNote[] = [];
  if (allHandoverNotes.length > 0) {
    if (tryPush('## Handover Notes')) {
      for (const h of allHandoverNotes) {
        const cleanNote = h.note.replace(/\s+/g, ' ').trim().slice(0, 220);
        if (tryPush(`- [${h.outcome}] ${h.scopeKey} (${h.memberName}): ${cleanNote}`)) {
          includedHandoverNotes.push(h);
        }
      }
    }
  }

  // Active Claims (high priority so agents never duplicate scopes)
  if (activeClaims.length > 0) {
    if (tryPush('## Active Claims')) {
      let omitted = 0;
      for (const c of activeClaims) {
        if (
          !tryPush(`- [${c.mode}] ${c.scopeKey} -> ${c.holder} (${c.expiresInSec}s left, id=${c.id})`)
        ) {
          omitted++;
        }
      }
      if (omitted > 0) lines.push(`- ... (+${omitted} claims omitted)`);
    }
  }

  // Active Resource Leases
  if (activeLeases.length > 0) {
    if (tryPush('## Active Resource Leases')) {
      for (const l of activeLeases) {
        const uses = l.usesRemaining !== null ? `, uses_left=${l.usesRemaining}` : '';
        tryPush(`- [${l.resourceType}] ${l.resourceKey} -> ${l.holder} (${l.expiresInSec}s${uses})`);
      }
    }
  }

  // Dead Ends (highest priority knowledge to prevent wasted retries — show newest first if trimming)
  const includedDeadEnds: CaseFileSteleEntry[] = [];
  if (allDeadEnds.length > 0) {
    if (tryPush('## Dead Ends (Do NOT repeat unless invalidation condition met)')) {
      const reversed = [...allDeadEnds].reverse();
      let omitted = 0;
      for (const d of reversed) {
        if (
          tryPush(
            `- [DE:${d.id}] ${d.title}: ${d.summary} | Reopen if: ${d.invalidationCond}`,
          )
        ) {
          includedDeadEnds.push(d);
        } else {
          omitted++;
        }
      }
      if (omitted > 0) lines.push(`- ... (+${omitted} older dead ends omitted)`);
    }
  }

  // Verified Findings
  const includedVerified: CaseFileSteleEntry[] = [];
  if (allVerifiedFindings.length > 0) {
    if (tryPush('## Verified Findings')) {
      const reversed = [...allVerifiedFindings].reverse();
      let omitted = 0;
      for (const f of reversed) {
        const proof = f.artifactId ? ` [art:${f.artifactId}]` : '';
        if (tryPush(`- [F:${f.id}] ${f.title}: ${f.summary}${proof}`)) {
          includedVerified.push(f);
        } else {
          omitted++;
        }
      }
      if (omitted > 0) lines.push(`- ... (+${omitted} older findings omitted)`);
    }
  }

  // Unverified Findings (e.g., lottery tier without repro)
  const includedUnverified: CaseFileSteleEntry[] = [];
  if (allUnverifiedFindings.length > 0) {
    if (tryPush('## Unverified Findings (Verify before relying)')) {
      const reversed = [...allUnverifiedFindings].reverse();
      let omitted = 0;
      for (const f of reversed) {
        if (tryPush(`- [UNVERIFIED F:${f.id}] ${f.title}: ${f.summary} (by ${f.authorName})`)) {
          includedUnverified.push(f);
        } else {
          omitted++;
        }
      }
      if (omitted > 0) lines.push(`- ... (+${omitted} unverified omitted)`);
    }
  }

  // Cross-Item Intel
  const includedIntel: BoardEvent[] = [];
  if (input.recentIntel.length > 0) {
    if (tryPush('## Cross-Item Intel')) {
      const reversed = [...input.recentIntel].reverse();
      for (const evt of reversed) {
        const body = evt.body.replace(/\s+/g, ' ').slice(0, 140);
        if (tryPush(`- [#${evt.seq}] ${body}`)) {
          includedIntel.push(evt);
        }
      }
    }
  }

  // Artifacts (L1 index only, never raw blob contents)
  const includedArtifacts: CaseFileArtifactSummary[] = [];
  if (allArtifacts.length > 0) {
    if (tryPush('## Artifacts')) {
      const reversed = [...allArtifacts].reverse();
      for (const a of reversed) {
        const vTag = a.verified ? 'VERIFIED' : 'unverified';
        if (tryPush(`- [${a.id}] ${a.kind} ${a.logicalPath} (${a.sha256Short}, ${vTag})`)) {
          includedArtifacts.push(a);
        }
      }
    }
  }

  // Recent Board Messages
  const includedBoard: BoardEvent[] = [];
  if (input.recentBoard.length > 0) {
    if (tryPush('## Recent Board')) {
      const reversed = [...input.recentBoard].reverse();
      let omitted = 0;
      for (const evt of reversed) {
        const body = evt.body.replace(/\s+/g, ' ').slice(0, 140);
        if (tryPush(`- [#${evt.seq} @${evt.authorName} #${evt.channel}] ${body}`)) {
          includedBoard.push(evt);
        } else {
          omitted++;
        }
      }
      if (omitted > 0) lines.push(`- ... (+${omitted} earlier board messages omitted)`);
    }
  }

  // Suggested KB (<=3 L1 titles, folded strictly INSIDE the 1,200-token CaseFile budget)
  const includedSuggestedKb: KbSearchHit[] = [];
  if (!isDelta && allSuggestedKb.length > 0) {
    if (tryPush('## Suggested KB (use swarm_call op=kb_get)')) {
      for (const hit of allSuggestedKb) {
        if (tryPush(`- [${hit.id} | ${hit.kind}/${hit.category}] ${hit.title}`)) {
          includedSuggestedKb.push(hit);
        }
      }
    }
  }

  if (
    isDelta &&
    includedHandoverNotes.length === 0 &&
    activeClaims.length === 0 &&
    activeLeases.length === 0 &&
    includedDeadEnds.length === 0 &&
    includedVerified.length === 0 &&
    includedUnverified.length === 0 &&
    includedIntel.length === 0 &&
    includedArtifacts.length === 0 &&
    includedBoard.length === 0
  ) {
    tryPush(`(no new changes since #${sinceSeq})`, true);
  }

  const rendered = lines.join('\n');
  return {
    item,
    handoverNotes: includedHandoverNotes,
    activeClaims,
    activeLeases,
    verifiedFindings: includedVerified.reverse(),
    unverifiedFindings: includedUnverified.reverse(),
    deadEnds: includedDeadEnds.reverse(),
    recentIntel: includedIntel.reverse(),
    artifacts: includedArtifacts.reverse(),
    recentBoard: includedBoard.reverse(),
    suggestedKb: includedSuggestedKb,
    isDelta,
    sinceSeq,
    latestSeq,
    estimatedTokens: estimateTokens(rendered),
    truncated,
    rendered,
  };
}

function padCell(value: string, width: number, align: 'left' | 'right' = 'left'): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  const clipped = clean.length > width ? `${clean.slice(0, Math.max(1, width - 1))}~` : clean;
  return align === 'right' ? clipped.padStart(width, ' ') : clipped.padEnd(width, ' ');
}

export interface FormatWarBoardInput {
  project: Project;
  pack: PackDefinition;
  items: readonly WorkItem[];
  activeSessions: readonly Session[];
  activeClaimsByItem: Map<string, Claim[]>;
  deadEndsCountByItem: Map<string, number>;
  pendingApprovalsCount: number;
  maxLines?: number;
}

/**
 * Compact aligned war-board formatter (`<= 100` lines, `sapper-v2` style),
 * driven completely by PackDefinition.uiColumns so Layer A stays domain-agnostic.
 */
export function formatWarBoard(input: FormatWarBoardInput): string {
  const maxLines = Math.min(100, input.maxLines ?? 100);
  const { project, pack, items, activeSessions, activeClaimsByItem, deadEndsCountByItem } = input;

  const activeItems = items.filter((i) => !i.isTerminal);
  const terminalItems = items.filter((i) => i.isTerminal);

  const lines: string[] = [];
  lines.push(
    `=== WAR BOARD: ${project.name} (${project.slug}) [pack=${pack.id}] ===`,
  );
  lines.push(
    `Items: ${items.length} total (${activeItems.length} active, ${terminalItems.length} terminal) | Online Agents: ${activeSessions.length} | Needs-You Approvals: ${input.pendingApprovalsCount}`,
  );

  const cols = pack.uiColumns;
  const header = cols
    .map((c) => padCell(c.label, c.width ?? 12, c.align ?? 'left'))
    .join(' | ');
  const sep = cols.map((c) => '-'.repeat(c.width ?? 12)).join('-+-');
  lines.push(header);
  lines.push(sep);

  // Reserve 4 lines at bottom for optional truncation summary + active agents strip
  const maxRows = Math.max(1, maxLines - lines.length - 4);
  const ordered = [...activeItems, ...terminalItems];
  const shown = ordered.slice(0, maxRows);

  for (const item of shown) {
    const packVals = pack.formatWarBoardValues?.(item) ?? {};
    const claims = activeClaimsByItem.get(item.id) ?? [];
    const agentsOnItem = new Set(
      [
        ...activeSessions.filter((s) => s.itemId === item.id).map((s) => s.id),
        ...claims.map((c) => c.sessionId),
      ],
    ).size;
    const deadCount = deadEndsCountByItem.get(item.id) ?? 0;

    const defaults: Record<string, string> = {
      slug: item.slug,
      title: item.title,
      category: item.category,
      status: item.status,
      agents: String(agentsOnItem),
      claims: String(claims.length),
      deadEnds: String(deadCount),
      ...packVals,
    };

    const rowStr = cols
      .map((c) => padCell(defaults[c.key] ?? '-', c.width ?? 12, c.align ?? 'left'))
      .join(' | ');
    lines.push(rowStr);
  }

  if (ordered.length > shown.length) {
    lines.push(`... (+${ordered.length - shown.length} more items omitted to stay <= ${maxLines} lines)`);
  }

  if (activeSessions.length > 0 && lines.length < maxLines) {
    const summary = activeSessions
      .slice(0, 6)
      .map((s) => `${s.memberName}@${s.host}(${s.harness}/${s.role})`)
      .join(', ');
    lines.push(`Agents: ${summary}${activeSessions.length > 6 ? ` +${activeSessions.length - 6}` : ''}`);
  }

  return lines.slice(0, maxLines).join('\n');
}
