import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SwarmDb } from '../db/sqlite.js';
import { MembersRepo } from '../db/repos/membersRepo.js';
import { ProjectsRepo, type CreateProjectInput } from '../db/repos/projectsRepo.js';
import { WorkItemsRepo } from '../db/repos/workItemsRepo.js';
import { SessionsRepo } from '../db/repos/sessionsRepo.js';
import { ClaimsRepo } from '../db/repos/claimsRepo.js';
import { BoardRepo } from '../db/repos/boardRepo.js';
import { SteleRepo } from '../db/repos/steleRepo.js';
import { ControlRepo } from '../db/repos/controlRepo.js';
import { BlobStore, sanitizeLogicalFilename, toLogicalPosixPath } from '../blobs.js';
import { PackRegistry } from '../packRegistry.js';
import { SwarmEventBus } from './eventBus.js';
import { Sanitizer } from './sanitizer.js';
import { buildEnvelope, pickHighestPriorityDirective } from './envelope.js';
import { formatWarBoard, materializeCaseFile } from './caseFile.js';
import { KbEngine, type KbEngineOptions } from './kbEngine.js';
import {
  ClaimConflictError,
  FailClosedError,
  NotFoundError,
  ResourceLeaseConflictError,
  ValidationError,
  type ApprovalStatus,
  type ApprovalTicket,
  type Artifact,
  type ArtifactKind,
  type AttachmentManifestEntry,
  type BoardEvent,
  type BoardEventKind,
  type CaseFile,
  type CaseFileHandoverNote,
  type Claim,
  type ClaimMode,
  type ClaimOutcome,
  type DeadEnd,
  type Directive,
  type DirectiveKind,
  type EnsureMatchReason,
  type EnsureWorkItemAction,
  type EnsureWorkItemResult,
  type EnvelopeHeader,
  type Finding,
  type KbSearchHit,
  type Member,
  type MemberRole,
  type MemberWithToken,
  type PackDefinition,
  type PackExportBundle,
  type Project,
  type ReliabilityTier,
  type ResourceLease,
  type SanitizerContext,
  type Session,
  type SessionRole,
  type SwarmSnapshotResult,
  type SwarmSnapshotStatus,
  type TrustState,
  type WorkItem,
} from '../types.js';
import {
  isGenericAttachmentName,
  normalizeAttachmentBaseName,
  normalizeEndpoint,
  normalizeSlug,
  nowIso,
  parseCsvOrArray,
  secondsRemaining,
  titleSimilarity,
} from '../utils.js';

export interface SwarmEngineOptions {
  dbPath?: string;
  dataDir?: string;
  packs?: readonly PackDefinition[];
  defaultProject?: {
    slug?: string;
    name?: string;
    packId?: string;
    config?: Record<string, unknown>;
  };
  kbOptions?: KbEngineOptions;
  busyTimeoutMs?: number;
}

export interface RegisterSessionInput {
  id?: string;
  memberId: string;
  projectId?: string | null;
  itemId?: string | null;
  host?: string;
  os?: string;
  harness?: string;
  model?: string;
  reliabilityTier?: ReliabilityTier;
  role?: SessionRole;
  capabilities?: string[] | string;
  maxSteps?: number | null;
  maxDurationSec?: number | null;
}

export interface EnsureWorkItemInput {
  project?: string;
  title: string;
  category?: string;
  description?: string;
  attachmentNames?: string[] | string;
  attachmentHashes?: string[] | string;
  endpoint?: string;
  endpoints?: string[] | string;
  aliases?: string[] | string;
  metadata?: Record<string, unknown>;
  sessionId?: string;
  memberId?: string;
  session?: Omit<RegisterSessionInput, 'projectId' | 'itemId'>;
}

export interface AcquireClaimInput {
  itemId: string;
  scopeKey: string;
  mode?: ClaimMode;
  sessionId: string;
  resourceLeaseId?: string | null;
  ttlSec?: number;
  nowMs?: number;
}

export interface ReleaseClaimInput {
  itemId: string;
  claimId: string;
  sessionId?: string;
  outcome: ClaimOutcome;
  exactBlocker?: string;
  handoverNote?: string;
  nowMs?: number;
}

export const FILTER_BLOCK_HANDOFF_NOTICE =
  'BLOCKED_BY_FILTER: hand off to uncensored/alternate harness or decompose into neutral sub-tasks';

export interface AcquireResourceLeaseInput {
  itemId: string;
  resourceKey: string;
  resourceType?: string;
  endpoint?: string | null;
  sessionId: string;
  ttlSec?: number;
  maxUses?: number | null;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export interface ReportWorkInput {
  itemId: string;
  claimId?: string | null;
  sessionId?: string | null;
  memberId?: string | null;
  authorName?: string;
  kind: 'FINDING' | 'DEAD_END' | 'PROGRESS' | 'INTEL';
  title: string;
  summary: string;
  detailDoc?: string | null;
  reproCmd?: string | null;
  artifactId?: string | null;
  invalidationCond?: string | null;
  tags?: string[] | string;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export interface UploadArtifactInput {
  itemId: string;
  sessionId?: string | null;
  memberId?: string | null;
  authorName?: string;
  kind: ArtifactKind;
  filename: string;
  content: Buffer | Uint8Array | string;
  mimeType?: string;
  reproCmd?: string | null;
  verified?: boolean;
  metadata?: Record<string, unknown>;
}

export interface PostBoardMessageInput {
  projectId: string;
  itemId?: string | null;
  channel?: string;
  kind?: BoardEventKind;
  sessionId?: string | null;
  memberId?: string | null;
  authorName?: string;
  body: string;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface WorkBriefWarBoardResult {
  mode: 'WAR_BOARD';
  project: Project;
  warBoard: string;
  items: WorkItem[];
  envelope: EnvelopeHeader;
}

export interface WorkBriefCaseFileResult {
  mode: 'CASE_FILE';
  project: Project;
  item: WorkItem;
  caseFile: CaseFile;
  envelope: EnvelopeHeader;
}

export type WorkBriefResult = WorkBriefWarBoardResult | WorkBriefCaseFileResult;

/**
 * Layer A unified orchestration facade. 100% domain-agnostic.
 */
export class SwarmEngine {
  readonly db: SwarmDb;
  readonly dataDir: string;
  readonly blobs: BlobStore;
  readonly packs: PackRegistry;
  readonly eventBus: SwarmEventBus;
  readonly sanitizer: Sanitizer;
  readonly kb: KbEngine;

  readonly members: MembersRepo;
  readonly projects: ProjectsRepo;
  readonly workItems: WorkItemsRepo;
  readonly sessions: SessionsRepo;
  readonly claims: ClaimsRepo;
  readonly board: BoardRepo;
  readonly stele: SteleRepo;
  readonly control: ControlRepo;

  private readonly defaultProjectSpec: {
    slug: string;
    name: string;
    packId: string;
    config: Record<string, unknown>;
  };

  constructor(options: SwarmEngineOptions = {}) {
    this.dataDir = options.dataDir ?? join(tmpdir(), `agentswarm-${process.pid}`);
    const dbPath = options.dbPath ?? join(this.dataDir, 'agentswarm.db');
    this.db = new SwarmDb({ dbPath, busyTimeoutMs: options.busyTimeoutMs });
    this.blobs = new BlobStore(this.dataDir);
    this.packs = new PackRegistry(options.packs ?? []);
    this.eventBus = new SwarmEventBus();
    this.sanitizer = new Sanitizer();

    this.members = new MembersRepo(this.db);
    this.projects = new ProjectsRepo(this.db);
    this.workItems = new WorkItemsRepo(this.db);
    this.sessions = new SessionsRepo(this.db);
    this.claims = new ClaimsRepo(this.db);
    this.board = new BoardRepo(this.db);
    this.stele = new SteleRepo(this.db);
    this.control = new ControlRepo(this.db);

    this.defaultProjectSpec = {
      slug: options.defaultProject?.slug ?? 'default',
      name: options.defaultProject?.name ?? 'Default Workspace',
      packId: options.defaultProject?.packId ?? 'generic',
      config: options.defaultProject?.config ?? {},
    };

    this.kb = new KbEngine(
      this.db,
      this.workItems,
      this.sanitizer,
      this.eventBus,
      (projectId, itemId) => this.getSanitizerContext(projectId, itemId),
      options.kbOptions,
    );

    this.seedPackDefaultKbCards();
  }

  private seedPackDefaultKbCards(): void {
    for (const pack of this.packs.list()) {
      if (!pack.defaultKbCards || pack.defaultKbCards.length === 0) continue;
      for (const card of pack.defaultKbCards) {
        this.kb.seedBuiltInCard(card, pack.id);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  // ==========================================================================
  // Members & Auth
  // ==========================================================================

  bootstrapAdmin(name = 'admin', fixedToken?: string): MemberWithToken | { member: Member; token: null } {
    return this.members.bootstrapAdmin(name, fixedToken);
  }

  issueMemberToken(input: {
    name: string;
    displayName?: string;
    role?: MemberRole;
    fixedToken?: string;
  }): MemberWithToken {
    return this.members.issueToken(input);
  }

  revokeMemberToken(memberIdOrName: string): Member {
    return this.members.revoke(memberIdOrName);
  }

  authenticateToken(rawToken: string): Member | null {
    return this.members.authenticateToken(rawToken);
  }

  listMembers(includeRevoked = false): Member[] {
    return this.members.list(includeRevoked);
  }

  // ==========================================================================
  // Projects & War-Board
  // ==========================================================================

  createProject(input: CreateProjectInput): Project {
    const packId = (input.packId?.trim() || 'generic').toLowerCase();
    if (!this.packs.has(packId)) {
      throw new ValidationError(`Pack "${packId}" is not registered`);
    }
    const project = this.projects.create({ ...input, packId });
    this.eventBus.emit('project_created', { project }, { projectId: project.id });
    return project;
  }

  getOrBootstrapDefaultProject(): Project {
    const existing = this.projects.getDefault();
    if (existing) return existing;
    const packId = this.packs.has(this.defaultProjectSpec.packId)
      ? this.defaultProjectSpec.packId
      : 'generic';
    return this.createProject({
      slug: this.defaultProjectSpec.slug,
      name: this.defaultProjectSpec.name,
      packId,
      isDefault: true,
      config: this.defaultProjectSpec.config,
    });
  }

  resolveProject(idOrSlug?: string | null): Project {
    if (!idOrSlug || !idOrSlug.trim()) {
      return this.getOrBootstrapDefaultProject();
    }
    const found = this.projects.getByIdOrSlug(idOrSlug);
    if (!found) {
      throw new NotFoundError(`Project not found: ${idOrSlug}`);
    }
    return found;
  }

  setDefaultProject(idOrSlug: string): Project {
    const project = this.projects.setDefault(idOrSlug);
    this.eventBus.emit('project_default_changed', { project }, { projectId: project.id });
    return project;
  }

  listProjects(): Project[] {
    return this.projects.list();
  }

  formatWarBoard(projectIdOrSlug?: string | null, maxLines = 100): string {
    const project = this.resolveProject(projectIdOrSlug);
    const pack = this.packs.getOrGeneric(project.packId);
    const items = this.workItems.listByProject(project.id);
    const activeSessions = this.sessions.listByProject(project.id, true);
    const activeClaimsByItem = new Map<string, Claim[]>();
    const deadEndsCountByItem = new Map<string, number>();

    for (const item of items) {
      activeClaimsByItem.set(item.id, this.claims.listClaimsForItem(item.id, true));
      deadEndsCountByItem.set(item.id, this.stele.listDeadEndsForItem(item.id).length);
    }

    const pendingApprovals = this.control.listApprovals({
      projectId: project.id,
      status: 'PENDING_APPROVAL',
    });

    return formatWarBoard({
      project,
      pack,
      items,
      activeSessions,
      activeClaimsByItem,
      deadEndsCountByItem,
      pendingApprovalsCount: pendingApprovals.length,
      maxLines,
    });
  }

  // ==========================================================================
  // Sessions & Budget Enforcement
  // ==========================================================================

  registerSession(input: RegisterSessionInput): Session {
    const member = this.members.getById(input.memberId);
    if (!member) throw new NotFoundError(`Member not found: ${input.memberId}`);
    const session = this.sessions.register({
      ...input,
      memberName: member.name,
    });
    this.eventBus.emit(
      'session_updated',
      { session },
      { projectId: session.projectId, itemId: session.itemId },
    );
    return session;
  }

  heartbeatSession(
    sessionId: string,
    opts: {
      incrementSteps?: number;
      projectId?: string | null;
      itemId?: string | null;
      lastSeenSeq?: number;
      capabilities?: string[] | string;
      nowMs?: number;
    } = {},
  ): {
    session: Session;
    budgetExceeded: boolean;
    handoverSoon: boolean;
    stopDirective: Directive | null;
    handoverDirective: Directive | null;
  } {
    const nowMs = opts.nowMs ?? Date.now();
    const res = this.db.inImmediateTransaction(() => {
      const updated = this.sessions.touch(sessionId, { ...opts, nowMs });
      const elapsedSec = Math.max(0, Math.floor((nowMs - Date.parse(updated.startedAt)) / 1000));
      const stepsExceeded =
        updated.maxSteps !== null && updated.stepCount >= updated.maxSteps;
      const timeExceeded =
        updated.maxDurationSec !== null && elapsedSec >= updated.maxDurationSec;

      if (stepsExceeded || timeExceeded) {
        const reason = stepsExceeded
          ? `Session step budget exceeded (${updated.stepCount}/${updated.maxSteps} steps). Dump state and stop.`
          : `Session duration budget exceeded (${elapsedSec}s/${updated.maxDurationSec}s). Dump state and stop.`;

        const existingStop = this.control
          .listDirectives({ targetSessionId: updated.id, status: 'PENDING' })
          .find((d) => d.kind === 'DUMP_STATE_AND_STOP');

        const projectId = updated.projectId ?? this.getOrBootstrapDefaultProject().id;
        const stopDirective =
          existingStop ??
          this.control.issueDirective({
            projectId,
            itemId: updated.itemId,
            targetSessionId: updated.id,
            kind: 'DUMP_STATE_AND_STOP',
            reason,
            issuedBy: 'budget_guard',
            metadata: { stepsExceeded, timeExceeded, stepCount: updated.stepCount, elapsedSec },
          });

        return {
          session: updated,
          budgetExceeded: true,
          handoverSoon: false,
          stopDirective,
          handoverDirective: null,
        };
      }

      // 85/90 Handover Protocol: emit soft HANDOVER_SOON at >= 80% of step or duration budget
      const stepsHandover =
        updated.maxSteps !== null &&
        updated.maxSteps > 0 &&
        updated.stepCount / updated.maxSteps >= 0.8;
      const timeHandover =
        updated.maxDurationSec !== null &&
        updated.maxDurationSec > 0 &&
        elapsedSec / updated.maxDurationSec >= 0.8;

      if (stepsHandover || timeHandover) {
        const reason = stepsHandover
          ? `Reached >=80% step budget (${updated.stepCount}/${updated.maxSteps}). Release PARKED with compact handover_note soon.`
          : `Reached >=80% duration budget (${elapsedSec}s/${updated.maxDurationSec}s). Release PARKED with compact handover_note soon.`;

        const existingHandover = this.control
          .listDirectives({ targetSessionId: updated.id })
          .find(
            (d) =>
              d.kind === 'HANDOVER_SOON' &&
              (d.status === 'PENDING' || d.status === 'DELIVERED'),
          );

        const projectId = updated.projectId ?? this.getOrBootstrapDefaultProject().id;
        const handoverDirective =
          existingHandover ??
          this.control.issueDirective({
            projectId,
            itemId: updated.itemId,
            targetSessionId: updated.id,
            kind: 'HANDOVER_SOON',
            reason,
            issuedBy: 'budget_guard',
            metadata: { stepsHandover, timeHandover, stepCount: updated.stepCount, elapsedSec },
          });

        return {
          session: updated,
          budgetExceeded: false,
          handoverSoon: true,
          stopDirective: null,
          handoverDirective,
        };
      }

      return {
        session: updated,
        budgetExceeded: false,
        handoverSoon: false,
        stopDirective: null,
        handoverDirective: null,
      };
    });

    if (res.budgetExceeded && res.stopDirective) {
      this.eventBus.emit(
        'directive_issued',
        { directive: res.stopDirective },
        { projectId: res.stopDirective.projectId, itemId: res.stopDirective.itemId },
      );
      this.eventBus.emit(
        'session_stop',
        {
          sessionId: res.session.id,
          memberId: res.session.memberId,
          memberName: res.session.memberName,
          directive: res.stopDirective.kind,
          reason: res.stopDirective.reason,
        },
        { projectId: res.stopDirective.projectId, itemId: res.stopDirective.itemId },
      );
    } else if (res.handoverSoon && res.handoverDirective) {
      this.eventBus.emit(
        'directive_issued',
        { directive: res.handoverDirective },
        { projectId: res.handoverDirective.projectId, itemId: res.handoverDirective.itemId },
      );
    }

    return res;
  }

  stopSession(sessionId: string, reason = 'Session stopped'): Session {
    const stopped = this.db.inImmediateTransaction(() => {
      this.claims.releaseAllForSession(sessionId);
      return this.sessions.markStopped(sessionId);
    });
    this.eventBus.emit(
      'session_stop',
      {
        sessionId: stopped.id,
        memberId: stopped.memberId,
        memberName: stopped.memberName,
        reason,
      },
      { projectId: stopped.projectId, itemId: stopped.itemId },
    );
    return stopped;
  }

  listSessions(projectId?: string, activeOnly = false): Session[] {
    const project = this.resolveProject(projectId);
    return this.sessions.listByProject(project.id, activeOnly);
  }

  // ==========================================================================
  // Zero-Friction Auto-Find-or-Create (`ensureWorkItem`)
  // ==========================================================================

  ensureWorkItem(input: EnsureWorkItemInput): EnsureWorkItemResult {
    const rawTitle = input.title?.trim() ?? '';
    if (!rawTitle) {
      throw new ValidationError('ensureWorkItem requires a non-empty title');
    }

    const attachmentNames = parseCsvOrArray(input.attachmentNames);
    const attachmentHashes = parseCsvOrArray(input.attachmentHashes).map((h) => h.toLowerCase());
    const endpointsRaw = [
      ...(input.endpoint ? [input.endpoint] : []),
      ...parseCsvOrArray(input.endpoints),
    ];
    const normalizedEndpoints = [...new Set(endpointsRaw.map(normalizeEndpoint).filter(Boolean))];
    const inputAliases = parseCsvOrArray(input.aliases).map(normalizeSlug);
    const canonicalSlug = normalizeSlug(rawTitle);

    const manifestEntries: AttachmentManifestEntry[] = [];
    for (let i = 0; i < Math.max(attachmentNames.length, attachmentHashes.length); i++) {
      const name = attachmentNames[i];
      const sha256 = attachmentHashes[i];
      if (name || sha256) {
        manifestEntries.push({
          name: name ? sanitizeLogicalFilename(name) : `attachment_${i + 1}`,
          sha256: sha256 || undefined,
          logicalPath: name ? toLogicalPosixPath(name, canonicalSlug) : undefined,
        });
      }
    }

    let createdItem = false;

    const txResult = this.db.inImmediateTransaction(() => {
      const project = this.resolveProject(input.project);
      const pack = this.packs.getOrGeneric(project.packId);

      // Register or retrieve session
      let session: Session | null = null;
      if (input.session) {
        session = this.registerSession({
          ...input.session,
          projectId: project.id,
        });
      } else if (input.sessionId) {
        session = this.sessions.getById(input.sessionId);
      }

      const existingItems = this.workItems.listByProject(project.id);
      let matched: WorkItem | null = null;
      let matchReason: EnsureMatchReason | null = null;

      // 1. Match by canonical slug or alias
      const candidateSlugs = new Set<string>([canonicalSlug, ...inputAliases]);
      for (const item of existingItems) {
        if (candidateSlugs.has(item.slug)) {
          matched = item;
          matchReason = 'slug';
          break;
        }
        if (item.aliases.some((a) => candidateSlugs.has(normalizeSlug(a)))) {
          matched = item;
          matchReason = 'alias';
          break;
        }
      }

      // 2. Match by overlapping attachment sha256 hashes
      if (!matched && attachmentHashes.length > 0) {
        const hashSet = new Set(attachmentHashes.filter((h) => h.length >= 16));
        if (hashSet.size > 0) {
          for (const item of existingItems) {
            const itemHashes = item.attachments
              .map((a) => a.sha256?.toLowerCase())
              .filter((h): h is string => Boolean(h));
            if (itemHashes.some((h) => hashSet.has(h))) {
              matched = item;
              matchReason = 'attachment_hash';
              break;
            }
          }
        }
      }

      // 3. Match by normalized endpoint
      if (!matched && normalizedEndpoints.length > 0) {
        const epSet = new Set(normalizedEndpoints);
        for (const item of existingItems) {
          const itemEps = item.endpoints.map(normalizeEndpoint);
          if (itemEps.some((ep) => ep && epSet.has(ep))) {
            matched = item;
            matchReason = 'endpoint';
            break;
          }
        }
      }

      // 4. Match by exact attachment filename + similar title
      if (!matched && attachmentNames.length > 0) {
        const inputFileBases = attachmentNames.map(normalizeAttachmentBaseName);
        for (const item of existingItems) {
          const itemFileBases = new Set(
            item.attachments.map((a) => normalizeAttachmentBaseName(a.name)),
          );
          const sharedFiles = inputFileBases.filter((f) => itemFileBases.has(f));
          if (sharedFiles.length === 0) continue;
          const hasSpecificFile = sharedFiles.some((f) => !isGenericAttachmentName(f));
          const sim = titleSimilarity(rawTitle, item.title);
          if ((hasSpecificFile && sim >= 0.45) || sim >= 0.72) {
            matched = item;
            matchReason = 'attachment_name_title';
            break;
          }
        }
      }

      let item: WorkItem;
      let action: EnsureWorkItemAction;

      if (matched) {
        item = matched;
        if (item.isTerminal) {
          action = pack.alreadyTerminalAction ?? 'ALREADY_TERMINAL';
        } else {
          action = 'JOINED_EXISTING';
          // Merge any newly supplied non-conflicting endpoints/attachments/aliases
          const nextEndpoints = [...new Set([...item.endpoints, ...normalizedEndpoints])];
          const nextAliases = [
            ...new Set([
              ...item.aliases,
              ...inputAliases,
              ...(canonicalSlug !== item.slug ? [canonicalSlug] : []),
            ]),
          ];
          const existingAttKeys = new Set(
            item.attachments.map((a) => `${a.name.toLowerCase()}|${a.sha256 ?? ''}`),
          );
          const mergedAttachments = [...item.attachments];
          for (const entry of manifestEntries) {
            const key = `${entry.name.toLowerCase()}|${entry.sha256 ?? ''}`;
            if (!existingAttKeys.has(key)) {
              mergedAttachments.push(entry);
              existingAttKeys.add(key);
            }
          }
          const changed =
            nextEndpoints.length !== item.endpoints.length ||
            nextAliases.length !== item.aliases.length ||
            mergedAttachments.length !== item.attachments.length;
          if (changed) {
            item = this.workItems.updateFields(item.id, {
              endpoints: nextEndpoints,
              aliases: nextAliases,
              attachments: mergedAttachments,
            });
          }
        }
      } else {
        createdItem = true;
        action = 'CREATED';
        const metaValidation = pack.validateItemMetadata(
          {
            ...(input.metadata ?? {}),
            ...(input.category ? { category: input.category } : {}),
            ...(normalizedEndpoints.length > 0 ? { endpoints: normalizedEndpoints } : {}),
            ...(manifestEntries.length > 0 ? { attachments: manifestEntries } : {}),
          },
          project.config,
        );
        if (!metaValidation.valid) {
          throw new ValidationError(
            `Pack "${pack.id}" rejected WorkItem metadata: ${metaValidation.errors.join('; ')}`,
          );
        }

        item = this.workItems.create({
          projectId: project.id,
          slug: canonicalSlug,
          aliases: inputAliases,
          title: rawTitle,
          category: input.category || (metaValidation.normalized.category as string | undefined) || 'general',
          description: input.description ?? '',
          attachments: manifestEntries,
          endpoints: normalizedEndpoints,
          metadata: metaValidation.normalized,
        });

        const creatorName = session?.memberName || 'system';
        const briefSummary = [
          `Created ${pack.itemTypeLabel} "${item.title}" (${item.slug}) [${item.category}]`,
          normalizedEndpoints.length > 0 ? `endpoints=${normalizedEndpoints.join(',')}` : '',
          manifestEntries.length > 0
            ? `attachments=${manifestEntries.map((a) => a.name).join(',')}`
            : '',
          input.description?.trim()
            ? `brief=${input.description.trim().slice(0, 240)}`
            : '',
        ]
          .filter(Boolean)
          .join(' | ');

        this.board.append({
          projectId: project.id,
          itemId: item.id,
          channel: 'main',
          kind: 'SYSTEM',
          authorSessionId: session?.id ?? null,
          authorMemberId: session?.memberId ?? input.memberId ?? null,
          authorName: creatorName,
          body: briefSummary,
          metadata: { action: 'item_created', slug: item.slug },
        });
      }

      if (session) {
        session = this.sessions.touch(session.id, {
          projectId: project.id,
          itemId: item.id,
        });
      }

      const suggestedKb = item.isTerminal
        ? []
        : this.kb.search({
            query: `${item.title} ${item.category} ${item.description.slice(0, 160)}`,
            category: undefined,
            scope: 'all',
            projectId: project.id,
            limit: 3,
            maxTokens: 200,
          }).hits;

      const caseFile = this.buildCaseFile(item.id, {
        sinceSeq: 0,
        suggestedKb,
      });
      const envelope = this.buildEnvelopeForContext({
        projectId: project.id,
        itemId: item.id,
        sessionId: session?.id ?? null,
      });

      return {
        action,
        matchReason,
        isTerminal: item.isTerminal,
        project,
        item,
        session,
        caseFile,
        suggestedKb,
        envelope,
      };
    });

    if (createdItem) {
      this.eventBus.emit(
        'item_created',
        { item: txResult.item, projectSlug: txResult.project.slug },
        { projectId: txResult.project.id, itemId: txResult.item.id },
      );
    }

    return txResult;
  }

  // ==========================================================================
  // CaseFile, Envelope & Fail-Closed Guard
  // ==========================================================================

  buildCaseFile(
    itemId: string,
    opts: {
      sinceSeq?: number;
      deltaOnly?: boolean;
      suggestedKb?: readonly KbSearchHit[];
      maxTokens?: number;
      nowMs?: number;
    } = {},
  ): CaseFile {
    const item = this.workItems.getById(itemId);
    if (!item) throw new NotFoundError(`WorkItem not found: ${itemId}`);

    const nowMs = opts.nowMs ?? Date.now();
    const sinceSeq = opts.sinceSeq ?? 0;
    const latestSeq = this.board.getLatestSeq(item.projectId);
    const isDelta = Boolean(opts.deltaOnly && sinceSeq > 0);

    const allClaims = this.claims.listClaimsForItem(item.id, true, nowMs);
    const allLeases = this.claims.listResourceLeasesForItem(item.id, true, nowMs);
    const allFindings = this.stele.listFindingsForItem(item.id);
    const allDeadEnds = this.stele.listDeadEndsForItem(item.id);
    const allArtifacts = this.stele.listArtifactsForItem(item.id);
    const allHandoverNotes: CaseFileHandoverNote[] = this.claims
      .listHandoverClaimsForItem(item.id, 5)
      .map((c) => ({
        claimId: c.id,
        scopeKey: c.scopeKey,
        memberName: c.memberName,
        outcome: c.outcome ?? 'PARKED',
        note: c.handoverNote || c.exactBlocker || '',
        exactBlocker: c.exactBlocker,
        releasedAt: c.releasedAt ?? c.updatedAt,
      }));

    const recentBoard = this.board.list({
      projectId: item.projectId,
      itemId: item.id,
      sinceSeq,
      limit: 30,
    });
    const recentIntel = this.board
      .list({
        projectId: item.projectId,
        kind: 'INTEL',
        sinceSeq: isDelta ? sinceSeq : 0,
        limit: 10,
      })
      .filter((e) => e.itemId !== item.id);

    if (isDelta) {
      const anchorTime = this.board.getBySeq(sinceSeq)?.createdAt ?? null;
      const newFindingIds = new Set<string>();
      const newDeadEndIds = new Set<string>();
      const newClaimIds = new Set<string>();
      const newArtifactIds = new Set<string>();

      for (const ev of recentBoard) {
        if (typeof ev.metadata.findingId === 'string') newFindingIds.add(ev.metadata.findingId);
        if (typeof ev.metadata.deadEndId === 'string') newDeadEndIds.add(ev.metadata.deadEndId);
        if (typeof ev.metadata.claimId === 'string') newClaimIds.add(ev.metadata.claimId);
        if (typeof ev.metadata.artifactId === 'string') newArtifactIds.add(ev.metadata.artifactId);
      }

      const deltaClaims = allClaims.filter((c) => newClaimIds.has(c.id));
      const deltaHandovers = allHandoverNotes.filter((h) => newClaimIds.has(h.claimId));
      const deltaLeases = allLeases.filter(
        (l) => anchorTime !== null && l.updatedAt > anchorTime,
      );
      const deltaFindings = allFindings.filter(
        (f) =>
          newFindingIds.has(f.id) ||
          (anchorTime !== null && f.updatedAt > f.createdAt && f.updatedAt > anchorTime),
      );
      const deltaDeadEnds = allDeadEnds.filter((d) => newDeadEndIds.has(d.id));
      const deltaArtifacts = allArtifacts.filter(
        (a) => newArtifactIds.has(a.id) || (anchorTime !== null && a.createdAt > anchorTime),
      );

      return materializeCaseFile({
        item,
        handoverNotes: deltaHandovers,
        claims: deltaClaims,
        leases: deltaLeases,
        findings: deltaFindings,
        deadEnds: deltaDeadEnds,
        recentIntel,
        artifacts: deltaArtifacts,
        recentBoard,
        deltaOnly: true,
        sinceSeq,
        latestSeq,
        maxTokens: opts.maxTokens ?? 1200,
        nowMs,
      });
    }

    return materializeCaseFile({
      item,
      handoverNotes: allHandoverNotes,
      claims: allClaims,
      leases: allLeases,
      findings: allFindings,
      deadEnds: allDeadEnds,
      recentIntel,
      artifacts: allArtifacts,
      recentBoard,
      suggestedKb: opts.suggestedKb,
      deltaOnly: false,
      sinceSeq,
      latestSeq,
      maxTokens: opts.maxTokens ?? 1200,
      nowMs,
    });
  }

  buildEnvelopeForContext(opts: {
    projectId: string;
    itemId?: string | null;
    sessionId?: string | null;
    allowPostmortem?: boolean;
    forcedDirective?: { kind: DirectiveKind; reason?: string } | null;
    nowMs?: number;
  }): EnvelopeHeader {
    const nowMs = opts.nowMs ?? Date.now();
    const project = this.projects.getById(opts.projectId);
    if (!project) throw new NotFoundError(`Project not found: ${opts.projectId}`);

    const item = opts.itemId ? this.workItems.getById(opts.itemId) : null;
    const session = opts.sessionId ? this.sessions.getById(opts.sessionId) : null;
    const sinceSeq = session?.lastSeenSeq ?? 0;

    let leaseRemainingSec: number | null = null;
    if (session && item) {
      const activeClaims = this.claims.listActiveClaimsForSession(session.id, item.id, nowMs);
      if (activeClaims.length > 0) {
        leaseRemainingSec = Math.max(
          ...activeClaims.map((c) => secondsRemaining(c.expiresAt, nowMs)),
        );
      }
    }

    const newDeadEnds = item
      ? this.board.countSince({
          projectId: project.id,
          itemId: item.id,
          kind: 'DEAD_END',
          sinceSeq,
        })
      : 0;

    const newIntel = this.board.countSince({
      projectId: project.id,
      kind: 'INTEL',
      sinceSeq,
      excludeItemId: item?.id,
    });

    // Check if session holds an active authorized postmortem claim on a terminal item
    let effectiveAllowPostmortem = opts.allowPostmortem === true;
    if (!effectiveAllowPostmortem && item?.isTerminal && item.postmortemOpen && session) {
      const activeClaims = this.claims.listActiveClaimsForSession(session.id, item.id, nowMs);
      if (activeClaims.some((c) => item.postmortemScopes.includes(c.scopeKey.toUpperCase()))) {
        effectiveAllowPostmortem = true;
      }
    }

    const activeDirectives = this.control
      .listActiveDirectivesForContext({
        projectId: project.id,
        itemId: item?.id ?? null,
        sessionId: session?.id ?? null,
      })
      .filter((d) => {
        // Authorized postmortem sessions (WRITEUP / DISTILL / RETRO) ignore the automatic
        // terminal-transition STOP_IMMEDIATELY broadcast, while still obeying operator/budget stops.
        if (effectiveAllowPostmortem && d.kind === 'STOP_IMMEDIATELY' && d.metadata.terminalStatus) {
          return false;
        }
        return true;
      });
    const topDirective = pickHighestPriorityDirective(activeDirectives);

    // Proactive 85/90 Handover Protocol check against live session budget
    let effectiveForcedDirective = opts.forcedDirective ?? null;
    if (!effectiveForcedDirective && session && session.status === 'ACTIVE') {
      const elapsedSec = Math.max(0, Math.floor((nowMs - Date.parse(session.startedAt)) / 1000));
      const stepsExceeded = session.maxSteps !== null && session.stepCount >= session.maxSteps;
      const timeExceeded =
        session.maxDurationSec !== null && elapsedSec >= session.maxDurationSec;
      const stepsHandover =
        !stepsExceeded &&
        session.maxSteps !== null &&
        session.maxSteps > 0 &&
        session.stepCount / session.maxSteps >= 0.8;
      const timeHandover =
        !timeExceeded &&
        session.maxDurationSec !== null &&
        session.maxDurationSec > 0 &&
        elapsedSec / session.maxDurationSec >= 0.8;

      if (stepsExceeded || timeExceeded) {
        effectiveForcedDirective = {
          kind: 'DUMP_STATE_AND_STOP',
          reason: stepsExceeded
            ? `Session step budget exceeded (${session.stepCount}/${session.maxSteps}).`
            : `Session duration budget exceeded (${elapsedSec}s/${session.maxDurationSec}s).`,
        };
      } else if (stepsHandover || timeHandover) {
        effectiveForcedDirective = {
          kind: 'HANDOVER_SOON',
          reason: stepsHandover
            ? `Reached >=80% step budget (${session.stepCount}/${session.maxSteps}). Prepare handover_note & release(PARKED).`
            : `Reached >=80% duration budget (${elapsedSec}s/${session.maxDurationSec}s). Prepare handover_note & release(PARKED).`,
        };
      }
    }

    return buildEnvelope({
      project,
      item,
      leaseRemainingSec,
      newDeadEnds,
      newIntel,
      activeDirective: topDirective,
      forcedDirective: effectiveForcedDirective,
      allowPostmortem: effectiveAllowPostmortem,
    });
  }

  getWorkBrief(opts: {
    project?: string;
    itemId?: string;
    sessionId?: string;
    sinceSeq?: number;
    deltaOnly?: boolean;
    maxTokens?: number;
  } = {}): WorkBriefResult {
    const project = this.resolveProject(opts.project);

    if (!opts.itemId || !opts.itemId.trim()) {
      const warBoard = this.formatWarBoard(project.id);
      const items = this.workItems.listByProject(project.id);
      const envelope = this.buildEnvelopeForContext({
        projectId: project.id,
        sessionId: opts.sessionId ?? null,
      });
      if (opts.sessionId && this.sessions.getById(opts.sessionId)) {
        const latestSeq = this.board.getLatestSeq(project.id);
        this.sessions.touch(opts.sessionId, { projectId: project.id, lastSeenSeq: latestSeq });
      }
      return {
        mode: 'WAR_BOARD',
        project,
        warBoard,
        items,
        envelope,
      };
    }

    const item = this.workItems.getByIdOrSlug(project.id, opts.itemId);
    if (!item) throw new NotFoundError(`WorkItem not found: ${opts.itemId}`);

    const session = opts.sessionId ? this.sessions.getById(opts.sessionId) : null;
    const effectiveSinceSeq =
      opts.sinceSeq !== undefined
        ? opts.sinceSeq
        : opts.deltaOnly && session && session.lastSeenSeq > 0
          ? session.lastSeenSeq
          : 0;

    const envelope = this.buildEnvelopeForContext({
      projectId: item.projectId,
      itemId: item.id,
      sessionId: opts.sessionId ?? null,
    });
    const caseFile = this.buildCaseFile(item.id, {
      sinceSeq: effectiveSinceSeq,
      deltaOnly: opts.deltaOnly,
      maxTokens: opts.maxTokens ?? 1200,
    });

    if (session) {
      const latestSeq = this.board.getLatestSeq(item.projectId);
      this.sessions.touch(session.id, {
        projectId: item.projectId,
        itemId: item.id,
        lastSeenSeq: latestSeq,
      });
    }

    return {
      mode: 'CASE_FILE',
      project,
      item,
      caseFile,
      envelope,
    };
  }

  /**
   * Fail-Closed guard: blocks non-postmortem mutations whenever a WorkItem is terminal or paused.
   */
  assertItemMutable(
    item: WorkItem,
    opts: {
      allowPostmortem?: boolean;
      scopeKey?: string;
      sessionId?: string | null;
    } = {},
  ): void {
    if (item.isTerminal) {
      const normalizedScope = opts.scopeKey?.trim().toUpperCase();
      const postmortemScopeAllowed =
        opts.allowPostmortem === true &&
        item.postmortemOpen &&
        normalizedScope !== undefined &&
        item.postmortemScopes.map((s) => s.toUpperCase()).includes(normalizedScope);

      let hasPostmortemClaim = false;
      if (opts.allowPostmortem === true && item.postmortemOpen && opts.sessionId) {
        const sessionClaims = this.claims.listActiveClaimsForSession(opts.sessionId, item.id);
        const allowedSet = new Set(item.postmortemScopes.map((s) => s.toUpperCase()));
        hasPostmortemClaim = sessionClaims.some((c) => allowedSet.has(c.scopeKey.toUpperCase()));
      }

      if (postmortemScopeAllowed || hasPostmortemClaim) {
        return;
      }

      const envelope = this.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: opts.sessionId ?? null,
      });
      throw new FailClosedError(
        'ITEM_TERMINAL',
        `WorkItem "${item.slug}" is in terminal status ${item.status}. Mutation blocked (Fail-Closed).`,
        envelope,
      );
    }

    if (item.status === 'PAUSED') {
      const envelope = this.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: opts.sessionId ?? null,
      });
      throw new FailClosedError(
        'ITEM_PAUSED',
        `WorkItem "${item.slug}" is PAUSED. Mutation blocked.`,
        envelope,
      );
    }
  }

  // ==========================================================================
  // Claims & Resource Leases (Atomic CAS)
  // ==========================================================================

  acquireClaim(input: AcquireClaimInput): { claim: Claim; envelope: EnvelopeHeader } {
    const result = this.db.inImmediateTransaction(() => {
      const item = this.workItems.getById(input.itemId);
      if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);

      const session = this.sessions.getById(input.sessionId);
      if (!session) throw new NotFoundError(`Session not found: ${input.sessionId}`);

      this.assertItemMutable(item, {
        allowPostmortem: true,
        scopeKey: input.scopeKey,
        sessionId: session.id,
      });

      const isPostmortemClaim =
        item.isTerminal &&
        item.postmortemOpen &&
        item.postmortemScopes
          .map((s) => s.toUpperCase())
          .includes(input.scopeKey.trim().toUpperCase());

      try {
        const claim = this.claims.acquireClaim({
          projectId: item.projectId,
          itemId: item.id,
          scopeKey: input.scopeKey,
          mode: input.mode ?? 'EXCLUSIVE',
          sessionId: session.id,
          memberId: session.memberId,
          memberName: session.memberName,
          resourceLeaseId: input.resourceLeaseId ?? null,
          ttlSec: input.ttlSec ?? 300,
          nowMs: input.nowMs,
        });

        this.sessions.touch(session.id, {
          projectId: item.projectId,
          itemId: item.id,
          nowMs: input.nowMs,
        });

        this.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'main',
          kind: 'CLAIM',
          authorSessionId: session.id,
          authorMemberId: session.memberId,
          authorName: session.memberName,
          body: `Claimed [${claim.mode}] scope "${claim.scopeKey}" (ttl=${claim.ttlSec}s)`,
          metadata: { claimId: claim.id, scopeKey: claim.scopeKey, mode: claim.mode },
        });

        const envelope = this.buildEnvelopeForContext({
          projectId: item.projectId,
          itemId: item.id,
          sessionId: session.id,
          allowPostmortem: isPostmortemClaim,
          nowMs: input.nowMs,
        });

        return { claim, envelope, item };
      } catch (err) {
        if (err instanceof ClaimConflictError) {
          const envelope = this.buildEnvelopeForContext({
            projectId: item.projectId,
            itemId: item.id,
            sessionId: session.id,
            nowMs: input.nowMs,
          });
          throw new ClaimConflictError(err.message, err.holders, envelope);
        }
        throw err;
      }
    });

    this.eventBus.emit(
      'claim_created',
      { claim: result.claim },
      { projectId: result.item.projectId, itemId: result.item.id },
    );

    return { claim: result.claim, envelope: result.envelope };
  }

  releaseClaim(input: ReleaseClaimInput): { claim: Claim; envelope: EnvelopeHeader } {
    const isFilterRefusal = input.outcome === 'REFUSED_BY_FILTER';
    const rawBlocker = input.exactBlocker
      ? this.sanitizer.stripFilterRefusalBoilerplate(input.exactBlocker).text.trim()
      : '';
    const rawHandover = input.handoverNote
      ? this.sanitizer.stripFilterRefusalBoilerplate(input.handoverNote).text.trim()
      : '';

    const effectiveBlocker = isFilterRefusal
      ? rawBlocker
        ? rawBlocker.startsWith('BLOCKED_BY_FILTER:')
          ? rawBlocker
          : `${FILTER_BLOCK_HANDOFF_NOTICE} (scope context: ${rawBlocker})`
        : FILTER_BLOCK_HANDOFF_NOTICE
      : rawBlocker || null;

    const effectiveHandover = isFilterRefusal
      ? rawHandover || effectiveBlocker
      : rawHandover || null;

    // REFUSED_BY_FILTER parks the claim for handoff (distinct from DEAD_END; never adds a DeadEnd!)
    const storedOutcome: ClaimOutcome = isFilterRefusal ? 'PARKED' : input.outcome;

    const result = this.db.inImmediateTransaction(() => {
      const item = this.workItems.getById(input.itemId);
      if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);

      const claim = this.claims.releaseClaim({
        claimId: input.claimId,
        outcome: storedOutcome,
        exactBlocker: effectiveBlocker,
        handoverNote: effectiveHandover,
        nowMs: input.nowMs,
      });

      const bodyText = isFilterRefusal
        ? `Parked scope "${claim.scopeKey}" (REFUSED_BY_FILTER -> PARKED) | ${effectiveBlocker}`
        : `Released scope "${claim.scopeKey}" with outcome=${claim.outcome}` +
          (claim.exactBlocker ? ` | blocker: ${claim.exactBlocker}` : '') +
          (claim.handoverNote ? ` | handover: ${claim.handoverNote.slice(0, 140)}` : '');

      this.board.append({
        projectId: item.projectId,
        itemId: item.id,
        channel: 'main',
        kind: 'RELEASE',
        authorSessionId: claim.sessionId,
        authorMemberId: claim.memberId,
        authorName: claim.memberName,
        body: bodyText,
        metadata: {
          claimId: claim.id,
          outcome: claim.outcome,
          requestedOutcome: input.outcome,
          refusedByFilter: isFilterRefusal,
          exactBlocker: claim.exactBlocker,
          handoverNote: claim.handoverNote,
        },
      });

      const envelope = this.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: input.sessionId ?? claim.sessionId,
        nowMs: input.nowMs,
      });

      return { claim, envelope, item };
    });

    this.eventBus.emit(
      'claim_released',
      {
        claim: result.claim,
        requestedOutcome: input.outcome,
        refusedByFilter: isFilterRefusal,
        ...(isFilterRefusal ? { handoffNotice: FILTER_BLOCK_HANDOFF_NOTICE } : {}),
      },
      { projectId: result.item.projectId, itemId: result.item.id },
    );

    return { claim: result.claim, envelope: result.envelope };
  }

  acquireResourceLease(
    input: AcquireResourceLeaseInput,
  ): { lease: ResourceLease; envelope: EnvelopeHeader } {
    const result = this.db.inImmediateTransaction(() => {
      const item = this.workItems.getById(input.itemId);
      if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);
      const session = this.sessions.getById(input.sessionId);
      if (!session) throw new NotFoundError(`Session not found: ${input.sessionId}`);

      this.assertItemMutable(item, { sessionId: session.id });

      try {
        const lease = this.claims.acquireResourceLease({
          projectId: item.projectId,
          itemId: item.id,
          resourceKey: input.resourceKey,
          resourceType: input.resourceType,
          endpoint: input.endpoint ?? null,
          sessionId: session.id,
          memberId: session.memberId,
          memberName: session.memberName,
          ttlSec: input.ttlSec ?? 180,
          maxUses: input.maxUses ?? null,
          metadata: input.metadata,
          nowMs: input.nowMs,
        });

        const envelope = this.buildEnvelopeForContext({
          projectId: item.projectId,
          itemId: item.id,
          sessionId: session.id,
          nowMs: input.nowMs,
        });
        return { lease, envelope, item };
      } catch (err) {
        if (err instanceof ResourceLeaseConflictError) {
          const envelope = this.buildEnvelopeForContext({
            projectId: item.projectId,
            itemId: item.id,
            sessionId: session.id,
            nowMs: input.nowMs,
          });
          throw new ResourceLeaseConflictError(err.message, err.holder, envelope);
        }
        throw err;
      }
    });

    this.eventBus.emit(
      'resource_lease_changed',
      { action: 'acquired', lease: result.lease },
      { projectId: result.item.projectId, itemId: result.item.id },
    );

    return { lease: result.lease, envelope: result.envelope };
  }

  consumeResourceLeaseUse(
    leaseId: string,
    sessionId: string,
    nowMs = Date.now(),
  ): { lease: ResourceLease; exhausted: boolean } {
    const res = this.claims.consumeResourceLeaseUse(leaseId, sessionId, nowMs);
    this.eventBus.emit(
      'resource_lease_changed',
      { action: res.exhausted ? 'exhausted' : 'used', lease: res.lease },
      { projectId: res.lease.projectId, itemId: res.lease.itemId },
    );
    return res;
  }

  releaseResourceLease(leaseId: string, nowMs = Date.now()): ResourceLease | null {
    const lease = this.claims.releaseResourceLease(leaseId, nowMs);
    if (lease) {
      this.eventBus.emit(
        'resource_lease_changed',
        { action: 'released', lease },
        { projectId: lease.projectId, itemId: lease.itemId },
      );
    }
    return lease;
  }

  // ==========================================================================
  // 3-Layer Stele Reporting (Findings, DeadEnds, Progress, Intel)
  // ==========================================================================

  reportWork(input: ReportWorkInput): {
    kind: ReportWorkInput['kind'];
    finding?: Finding;
    deadEnd?: DeadEnd;
    boardEvent: BoardEvent;
    envelope: EnvelopeHeader;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const tx = this.db.inImmediateTransaction(() => {
      const item = this.workItems.getById(input.itemId);
      if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);

      const session = input.sessionId ? this.sessions.getById(input.sessionId) : null;
      const member =
        (input.memberId ? this.members.getById(input.memberId) : null) ??
        (session ? this.members.getById(session.memberId) : null);

      // INTEL can be broadcast post-solve (e.g. isomorphism hint discovered on win);
      // FINDING / DEAD_END / PROGRESS are strictly fail-closed on terminal items!
      this.assertItemMutable(item, {
        allowPostmortem: input.kind === 'INTEL',
        sessionId: session?.id ?? null,
      });

      const authorName = input.authorName?.trim() || session?.memberName || member?.name || 'system';
      const reliabilityTier: ReliabilityTier = session?.reliabilityTier ?? 'standard';

      // Anti-cascade hygiene: strip raw upstream safety-filter refusal boilerplate before storage
      const cleanTitle = this.sanitizer.stripFilterRefusalBoilerplate(input.title).text;
      const cleanSummary = this.sanitizer.stripFilterRefusalBoilerplate(input.summary).text;
      const cleanDetailDoc = input.detailDoc
        ? this.sanitizer.stripFilterRefusalBoilerplate(input.detailDoc).text
        : null;
      const cleanInvalidation = input.invalidationCond
        ? this.sanitizer.stripFilterRefusalBoilerplate(input.invalidationCond).text
        : null;

      let finding: Finding | undefined;
      let deadEnd: DeadEnd | undefined;
      let boardEvent: BoardEvent;

      if (input.kind === 'FINDING') {
        let artifactValidForItem = false;
        if (input.artifactId) {
          const art = this.stele.getArtifactById(input.artifactId);
          if (!art) {
            throw new NotFoundError(`Artifact not found: ${input.artifactId}`);
          }
          if (art.itemId !== item.id) {
            throw new ValidationError(
              `Artifact ${art.id} belongs to another WorkItem (${art.itemId}) and cannot be attached to ${item.id}`,
            );
          }
          artifactValidForItem = true;
        }

        // Lottery tier findings default UNVERIFIED unless backed by BOTH reproCmd and valid artifactId
        const trustState: TrustState =
          reliabilityTier === 'lottery'
            ? input.reproCmd?.trim() && artifactValidForItem
              ? 'VERIFIED'
              : 'UNVERIFIED'
            : 'VERIFIED';

        finding = this.stele.createFinding({
          projectId: item.projectId,
          itemId: item.id,
          claimId: input.claimId ?? null,
          sessionId: session?.id ?? null,
          memberId: member?.id ?? null,
          authorName,
          reliabilityTier,
          trustState,
          title: cleanTitle,
          summary: cleanSummary,
          detailDoc: cleanDetailDoc,
          reproCmd: input.reproCmd ?? null,
          artifactId: input.artifactId ?? null,
          tags: input.tags,
        });

        boardEvent = this.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'main',
          kind: 'FINDING',
          authorSessionId: session?.id ?? null,
          authorMemberId: member?.id ?? null,
          authorName,
          body: `[${finding.trustState}] ${finding.title}: ${finding.summary}`,
          metadata: {
            findingId: finding.id,
            trustState: finding.trustState,
            artifactId: finding.artifactId,
            ...(input.metadata ?? {}),
          },
        }).event;
      } else if (input.kind === 'DEAD_END') {
        deadEnd = this.stele.createDeadEnd({
          projectId: item.projectId,
          itemId: item.id,
          claimId: input.claimId ?? null,
          sessionId: session?.id ?? null,
          memberId: member?.id ?? null,
          authorName,
          title: cleanTitle,
          summary: cleanSummary,
          detailDoc: cleanDetailDoc,
          invalidationCond: cleanInvalidation,
          tags: input.tags,
        });

        boardEvent = this.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'main',
          kind: 'DEAD_END',
          authorSessionId: session?.id ?? null,
          authorMemberId: member?.id ?? null,
          authorName,
          body: `[DEAD_END] ${deadEnd.title}: ${deadEnd.summary} (Reopen if: ${deadEnd.invalidationCond})`,
          metadata: {
            deadEndId: deadEnd.id,
            invalidationCond: deadEnd.invalidationCond,
            ...(input.metadata ?? {}),
          },
        }).event;
      } else if (input.kind === 'INTEL') {
        const tags = parseCsvOrArray(input.tags);
        boardEvent = this.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'intel',
          kind: 'INTEL',
          authorSessionId: session?.id ?? null,
          authorMemberId: member?.id ?? null,
          authorName,
          body: `[INTEL from ${item.slug}] ${cleanTitle.trim()}: ${cleanSummary.trim()}`,
          metadata: {
            sourceItemId: item.id,
            sourceItemSlug: item.slug,
            tags,
            detailDoc: cleanDetailDoc,
            ...(input.metadata ?? {}),
          },
        }).event;
      } else {
        boardEvent = this.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'main',
          kind: 'PROGRESS',
          authorSessionId: session?.id ?? null,
          authorMemberId: member?.id ?? null,
          authorName,
          body: `[PROGRESS] ${cleanTitle.trim()}: ${cleanSummary.trim()}`,
          metadata: { ...(input.metadata ?? {}) },
        }).event;
      }

      if (input.claimId) {
        this.claims.renewClaim(input.claimId, nowMs);
      }

      let budgetDirective: Directive | null = null;
      if (session) {
        const hb = this.heartbeatSession(session.id, {
          incrementSteps: 1,
          projectId: item.projectId,
          itemId: item.id,
          lastSeenSeq: boardEvent.seq,
          nowMs,
        });
        budgetDirective = hb.stopDirective ?? hb.handoverDirective;
      }

      const envelope = this.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: session?.id ?? null,
        forcedDirective: budgetDirective
          ? { kind: budgetDirective.kind, reason: budgetDirective.reason }
          : null,
        nowMs,
      });

      return { item, finding, deadEnd, boardEvent, envelope };
    });

    if (tx.finding) {
      this.eventBus.emit(
        'finding_reported',
        { finding: tx.finding },
        { projectId: tx.item.projectId, itemId: tx.item.id },
      );
    } else if (tx.deadEnd) {
      this.eventBus.emit(
        'dead_end_reported',
        { deadEnd: tx.deadEnd },
        { projectId: tx.item.projectId, itemId: tx.item.id },
      );
    } else if (input.kind === 'INTEL') {
      this.eventBus.emit(
        'intel_broadcast',
        { event: tx.boardEvent },
        { projectId: tx.item.projectId, itemId: tx.item.id },
      );
    }
    this.eventBus.emit(
      'board_event',
      { event: tx.boardEvent },
      { projectId: tx.item.projectId, itemId: tx.item.id },
    );

    return {
      kind: input.kind,
      finding: tx.finding,
      deadEnd: tx.deadEnd,
      boardEvent: tx.boardEvent,
      envelope: tx.envelope,
    };
  }

  verifyFinding(findingId: string, verifierSessionId: string): Finding {
    const verifier = this.sessions.getById(verifierSessionId);
    if (!verifier) throw new NotFoundError(`Verifier session not found: ${verifierSessionId}`);
    const updated = this.stele.verifyFinding(findingId, verifierSessionId);
    this.eventBus.emit(
      'finding_reported',
      { finding: updated, verified: true },
      { projectId: updated.projectId, itemId: updated.itemId },
    );
    return updated;
  }

  // ==========================================================================
  // Artifacts & BlobStore
  // ==========================================================================

  uploadArtifact(input: UploadArtifactInput): { artifact: Artifact; envelope: EnvelopeHeader } {
    const item = this.workItems.getById(input.itemId);
    if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);

    const session = input.sessionId ? this.sessions.getById(input.sessionId) : null;
    const member =
      (input.memberId ? this.members.getById(input.memberId) : null) ??
      (session ? this.members.getById(session.memberId) : null);

    // Allow WRITEUP / LOG artifacts during open postmortem; block normal solve mutations when terminal
    const allowPostmortem = input.kind === 'WRITEUP' || input.kind === 'LOG';
    this.assertItemMutable(item, { allowPostmortem, sessionId: session?.id ?? null });

    const stored = this.blobs.put(input.content);
    const safeFilename = sanitizeLogicalFilename(input.filename);
    const logicalPath = toLogicalPosixPath(input.filename, item.slug);
    const authorName = input.authorName?.trim() || session?.memberName || member?.name || 'system';

    const artifact = this.stele.createArtifact({
      projectId: item.projectId,
      itemId: item.id,
      sessionId: session?.id ?? null,
      memberId: member?.id ?? null,
      authorName,
      kind: input.kind,
      filename: safeFilename,
      logicalPath,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
      mimeType: input.mimeType ?? 'text/plain; charset=utf-8',
      reproCmd: input.reproCmd ?? null,
      verified: input.verified ?? false,
      metadata: input.metadata,
    });

    const envelope = this.buildEnvelopeForContext({
      projectId: item.projectId,
      itemId: item.id,
      sessionId: session?.id ?? null,
      allowPostmortem,
    });

    this.eventBus.emit(
      'artifact_uploaded',
      { artifact },
      { projectId: item.projectId, itemId: item.id },
    );

    return { artifact, envelope };
  }

  getArtifactContent(artifactId: string): { artifact: Artifact; content: Buffer } {
    const artifact = this.stele.getArtifactById(artifactId);
    if (!artifact) throw new NotFoundError(`Artifact not found: ${artifactId}`);
    const content = this.blobs.get(artifact.sha256);
    if (!content) {
      throw new NotFoundError(`Blob missing for artifact ${artifact.id} (${artifact.sha256})`);
    }
    return { artifact, content };
  }

  verifyArtifact(artifactId: string, verifierSessionId: string): Artifact {
    const verifier = this.sessions.getById(verifierSessionId);
    if (!verifier) throw new NotFoundError(`Verifier session not found: ${verifierSessionId}`);
    return this.stele.verifyArtifact(artifactId, verifierSessionId);
  }

  // ==========================================================================
  // Board
  // ==========================================================================

  postBoardMessage(input: PostBoardMessageInput): {
    event: BoardEvent;
    deduplicated: boolean;
    envelope: EnvelopeHeader;
  } {
    const project = this.resolveProject(input.projectId);
    const session = input.sessionId ? this.sessions.getById(input.sessionId) : null;
    const member =
      (input.memberId ? this.members.getById(input.memberId) : null) ??
      (session ? this.members.getById(session.memberId) : null);
    const authorName = input.authorName?.trim() || session?.memberName || member?.name || 'system';
    const cleanBody = this.sanitizer.stripFilterRefusalBoilerplate(input.body).text;

    const { event, deduplicated } = this.board.append({
      projectId: project.id,
      itemId: input.itemId ?? null,
      channel: input.channel ?? 'main',
      kind: input.kind ?? 'MESSAGE',
      authorSessionId: session?.id ?? null,
      authorMemberId: member?.id ?? null,
      authorName,
      body: cleanBody,
      requestId: input.requestId ?? null,
      metadata: input.metadata,
    });

    if (session) {
      this.sessions.touch(session.id, { projectId: project.id, lastSeenSeq: event.seq });
    }

    if (!deduplicated) {
      this.eventBus.emit(
        'board_event',
        { event },
        { projectId: project.id, itemId: event.itemId },
      );
    }

    const envelope = this.buildEnvelopeForContext({
      projectId: project.id,
      itemId: input.itemId ?? null,
      sessionId: session?.id ?? null,
    });

    return { event, deduplicated, envelope };
  }

  // ==========================================================================
  // Directives, Terminal Transitions & Approvals
  // ==========================================================================

  issueDirective(input: {
    projectId: string;
    itemId?: string | null;
    targetSessionId?: string | null;
    kind: DirectiveKind;
    reason?: string;
    issuedBy?: string;
    metadata?: Record<string, unknown>;
  }): Directive {
    const directive = this.control.issueDirective(input);
    this.eventBus.emit(
      'directive_issued',
      { directive },
      { projectId: directive.projectId, itemId: directive.itemId },
    );
    if (directive.kind === 'STOP_IMMEDIATELY' || directive.kind === 'DUMP_STATE_AND_STOP') {
      this.eventBus.emit(
        'session_stop',
        {
          directiveId: directive.id,
          targetSessionId: directive.targetSessionId,
          itemId: directive.itemId,
          kind: directive.kind,
          reason: directive.reason,
        },
        { projectId: directive.projectId, itemId: directive.itemId },
      );
    }
    return directive;
  }

  /**
   * Atomically flips a WorkItem to a pack-approved terminal status, increments version,
   * revokes ALL active claims & resource leases, broadcasts STOP_IMMEDIATELY directives,
   * opens postmortem slots, invokes `pack.onTerminalTransition`, and emits EventBus notifications.
   */
  markWorkItemTerminal(
    itemId: string,
    opts: {
      status?: string;
      sessionId?: string | null;
      memberId?: string | null;
      actorLabel?: string;
      reason?: string;
      metadata?: Record<string, unknown>;
      nowMs?: number;
    } = {},
  ): {
    item: WorkItem;
    revokedClaims: number;
    revokedLeases: number;
    stopDirectives: Directive[];
    envelope: EnvelopeHeader;
  } {
    const tx = this.db.inImmediateTransaction(() => {
      const existing = this.workItems.getById(itemId);
      if (!existing) throw new NotFoundError(`WorkItem not found: ${itemId}`);

      const project = this.projects.getById(existing.projectId)!;
      const pack = this.packs.getOrGeneric(project.packId);
      const terminalStatus = opts.status?.trim() || pack.defaultTerminalStatus;

      if (!pack.terminalStates.includes(terminalStatus)) {
        throw new ValidationError(
          `Status "${terminalStatus}" is not a valid terminal state for pack "${pack.id}" (allowed: ${pack.terminalStates.join(', ')})`,
        );
      }

      const session = opts.sessionId ? this.sessions.getById(opts.sessionId) : null;
      const member =
        (opts.memberId ? this.members.getById(opts.memberId) : null) ??
        (session ? this.members.getById(session.memberId) : null);

      const solvedByLabel =
        opts.actorLabel?.trim() ||
        (session ? `${session.memberName}/${session.harness}` : member?.name || 'operator');
      const reason =
        opts.reason?.trim() || `${terminalStatus} by ${solvedByLabel}`;

      const updated = this.workItems.markTerminal(existing.id, {
        terminalStatus,
        postmortemScopes: pack.postmortemScopes,
        solvedBySessionId: session?.id ?? null,
        solvedByMemberId: member?.id ?? null,
        solvedByLabel,
      });

      const { revokedClaims, revokedLeases } = this.claims.revokeAllForItem(
        existing.id,
        opts.nowMs,
      );

      // Issue item-wide STOP_IMMEDIATELY + targeted STOP_IMMEDIATELY for each active session on this item
      const activeSessions = this.sessions.listByItem(existing.id, true);
      const stopDirectives: Directive[] = [];

      stopDirectives.push(
        this.control.issueDirective({
          projectId: project.id,
          itemId: existing.id,
          targetSessionId: null,
          kind: 'STOP_IMMEDIATELY',
          reason,
          issuedBy: solvedByLabel,
          metadata: { terminalStatus, ...(opts.metadata ?? {}) },
        }),
      );

      for (const s of activeSessions) {
        if (session && s.id === session.id) continue;
        stopDirectives.push(
          this.control.issueDirective({
            projectId: project.id,
            itemId: existing.id,
            targetSessionId: s.id,
            kind: 'STOP_IMMEDIATELY',
            reason,
            issuedBy: solvedByLabel,
            metadata: { terminalStatus },
          }),
        );
      }

      this.board.append({
        projectId: project.id,
        itemId: existing.id,
        channel: 'main',
        kind: 'TERMINAL',
        authorSessionId: session?.id ?? null,
        authorMemberId: member?.id ?? null,
        authorName: solvedByLabel,
        body:
          `[TERMINAL:${terminalStatus}] ${updated.slug} transitioned to ${terminalStatus} (${reason}). ` +
          `Revoked ${revokedClaims} claim(s) & ${revokedLeases} lease(s). ` +
          (updated.postmortemOpen
            ? `Postmortem slots open: ${updated.postmortemScopes.join(', ')}.`
            : ''),
        metadata: {
          terminalStatus,
          revokedClaims,
          revokedLeases,
          postmortemScopes: updated.postmortemScopes,
        },
      });

      pack.onTerminalTransition?.({
        engine: this,
        project,
        item: updated,
        previousStatus: existing.status,
        terminalStatus,
        session,
        member,
        reason,
        metadata: opts.metadata,
      });

      const envelope = this.buildEnvelopeForContext({
        projectId: project.id,
        itemId: updated.id,
        sessionId: session?.id ?? null,
        nowMs: opts.nowMs,
      });

      return {
        project,
        item: updated,
        revokedClaims,
        revokedLeases,
        stopDirectives,
        envelope,
        reason,
        solvedByLabel,
      };
    });

    this.eventBus.emit(
      'item_terminal',
      {
        item: tx.item,
        status: tx.item.status,
        solvedByLabel: tx.solvedByLabel,
        reason: tx.reason,
        revokedClaims: tx.revokedClaims,
        revokedLeases: tx.revokedLeases,
      },
      { projectId: tx.project.id, itemId: tx.item.id },
    );

    for (const dir of tx.stopDirectives) {
      this.eventBus.emit(
        'directive_issued',
        { directive: dir },
        { projectId: tx.project.id, itemId: tx.item.id },
      );
      if (dir.targetSessionId) {
        this.eventBus.emit(
          'session_stop',
          {
            targetSessionId: dir.targetSessionId,
            itemId: tx.item.id,
            kind: dir.kind,
            reason: dir.reason,
          },
          { projectId: tx.project.id, itemId: tx.item.id },
        );
      }
    }

    return {
      item: tx.item,
      revokedClaims: tx.revokedClaims,
      revokedLeases: tx.revokedLeases,
      stopDirectives: tx.stopDirectives,
      envelope: tx.envelope,
    };
  }

  setWorkItemPaused(itemId: string, paused: boolean, actorName = 'operator'): WorkItem {
    const item = this.workItems.setPaused(itemId, paused);
    this.board.append({
      projectId: item.projectId,
      itemId: item.id,
      channel: 'main',
      kind: 'SYSTEM',
      authorName: actorName,
      body: paused ? `Paused WorkItem "${item.slug}"` : `Resumed WorkItem "${item.slug}"`,
    });
    this.eventBus.emit(
      'item_paused',
      { item, paused },
      { projectId: item.projectId, itemId: item.id },
    );
    return item;
  }

  createApprovalTicket(input: {
    projectId: string;
    itemId: string;
    packId: string;
    kind: string;
    title: string;
    summary: string;
    requestedBySessionId?: string | null;
    requestedByMemberId?: string | null;
    requesterName: string;
    payload?: Record<string, unknown>;
  }): ApprovalTicket {
    const ticket = this.control.createApproval(input);
    this.board.append({
      projectId: ticket.projectId,
      itemId: ticket.itemId,
      channel: 'main',
      kind: 'APPROVAL',
      authorSessionId: ticket.requestedBySessionId,
      authorMemberId: ticket.requestedByMemberId,
      authorName: ticket.requesterName,
      body: `[NEEDS-YOU ${ticket.id}] ${ticket.title}: ${ticket.summary}`,
      metadata: { approvalTicketId: ticket.id, kind: ticket.kind },
    });
    this.eventBus.emit(
      'approval_created',
      { ticket },
      { projectId: ticket.projectId, itemId: ticket.itemId },
    );
    return ticket;
  }

  resolveApprovalTicket(
    ticketId: string,
    opts: {
      decision: 'APPROVED' | 'REJECTED';
      resolvedByMemberId?: string | null;
      resolutionNote?: string | null;
    },
  ): { ticket: ApprovalTicket; packResult: unknown } {
    const tx = this.db.inImmediateTransaction(() => {
      const existing = this.control.getApprovalById(ticketId);
      if (!existing) throw new NotFoundError(`ApprovalTicket not found: ${ticketId}`);
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new ValidationError(
          `ApprovalTicket ${ticketId} is already resolved (${existing.status})`,
        );
      }

      const ticket = this.control.resolveApproval(ticketId, opts);
      const project = this.projects.getById(ticket.projectId)!;
      const item = this.workItems.getById(ticket.itemId)!;
      const pack = this.packs.getOrGeneric(ticket.packId);
      const resolvedByMember = opts.resolvedByMemberId
        ? this.members.getById(opts.resolvedByMemberId)
        : null;

      const packResult = pack.onApprovalResolved?.({
        engine: this,
        project,
        item,
        ticket,
        decision: opts.decision,
        resolvedByMember,
        resolutionNote: opts.resolutionNote ?? null,
      });

      return { ticket, packResult, project, item };
    });

    this.eventBus.emit(
      'approval_resolved',
      { ticket: tx.ticket, decision: opts.decision },
      { projectId: tx.project.id, itemId: tx.item.id },
    );

    return { ticket: tx.ticket, packResult: tx.packResult };
  }

  listApprovalTickets(opts: {
    projectId?: string;
    itemId?: string;
    status?: ApprovalStatus;
  } = {}): ApprovalTicket[] {
    return this.control.listApprovals(opts);
  }

  // ==========================================================================
  // Pack Tools, Exporters & Sanitizer Context
  // ==========================================================================

  getSanitizerContext(
    projectId?: string | null,
    itemId?: string | null,
    extraLiteralSecrets: readonly string[] = [],
  ): SanitizerContext {
    const members = this.members.list(true);
    const teammateNames = members.flatMap((m) => [m.name, m.displayName]);

    const project = projectId ? this.projects.getById(projectId) : null;
    const item = itemId ? this.workItems.getById(itemId) : null;
    const extraRules = [];

    if (project) {
      const pack = this.packs.getOrGeneric(project.packId);
      if (pack.getSanitizerRules) {
        extraRules.push(...pack.getSanitizerRules(project, item ?? undefined));
      }
    } else {
      for (const pack of this.packs.list()) {
        if (pack.getSanitizerRules) {
          extraRules.push(...pack.getSanitizerRules(undefined, item ?? undefined));
        }
      }
    }

    return {
      teammateNames,
      extraRules,
      extraLiteralSecrets: [...extraLiteralSecrets],
    };
  }

  async executePackTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: { sessionId?: string | null; memberId?: string | null; projectId?: string | null } = {},
  ): Promise<unknown> {
    const session = ctx.sessionId ? this.sessions.getById(ctx.sessionId) : null;
    const member =
      (ctx.memberId ? this.members.getById(ctx.memberId) : null) ??
      (session ? this.members.getById(session.memberId) : null);

    let project = ctx.projectId
      ? this.resolveProject(ctx.projectId)
      : session?.projectId
        ? this.resolveProject(session.projectId)
        : null;

    if (!project && typeof args.item_id === 'string') {
      const itm = this.workItems.getById(args.item_id);
      if (itm) project = this.projects.getById(itm.projectId);
    }
    project = project ?? this.getOrBootstrapDefaultProject();

    const found =
      this.packs.findTool(toolName, project.packId) ?? this.packs.findTool(toolName);
    if (!found) {
      throw new NotFoundError(`Pack tool not found: ${toolName}`);
    }

    return found.tool.handler(
      {
        engine: this,
        session,
        member,
        project,
      },
      args,
    );
  }

  exportWorkItem(itemId: string, options?: Record<string, unknown>): PackExportBundle {
    const item = this.workItems.getById(itemId);
    if (!item) throw new NotFoundError(`WorkItem not found: ${itemId}`);
    const project = this.projects.getById(item.projectId)!;
    const pack = this.packs.getOrGeneric(project.packId);

    if (pack.exportItem) {
      return pack.exportItem({ engine: this, project, item, options });
    }

    // Domain-agnostic fallback exporter strictly isolated to itemId + sanitized
    const sanCtx = this.getSanitizerContext(project.id, item.id);
    const findings = this.stele.listFindingsForItem(item.id);
    const deadEnds = this.stele.listDeadEndsForItem(item.id);
    let redactionCount = 0;

    const redactText = (txt: string): string => {
      const res = this.sanitizer.redact(txt, sanCtx);
      redactionCount += res.findings.length;
      return res.redacted;
    };

    const summaryMd = [
      `# ${redactText(item.title)} (${item.slug})`,
      '',
      `- Status: ${item.status}`,
      `- Category: ${item.category}`,
      '',
      '## Verified Findings',
      ...findings
        .filter((f) => f.trustState === 'VERIFIED')
        .map((f) => `- **${redactText(f.title)}**: ${redactText(f.summary)}`),
      '',
      '## Dead Ends',
      ...deadEnds.map((d) => `- **${redactText(d.title)}**: ${redactText(d.summary)}`),
    ].join('\n');

    return {
      itemId: item.id,
      itemSlug: item.slug,
      packId: pack.id,
      files: [
        {
          path: 'summary.md',
          content: summaryMd,
          mimeType: 'text/markdown; charset=utf-8',
        },
      ],
      redactionCount,
      sanitized: true,
      exportedAt: nowIso(),
    };
  }

  // ==========================================================================
  // Hot WAL-Safe Snapshot Export & Status (VPS -> Offline LAN Migration)
  // ==========================================================================

  private countFilesRecursive(dirPath: string): number {
    if (!existsSync(dirPath)) return 0;
    let total = 0;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += this.countFilesRecursive(full);
      } else if (entry.isFile()) {
        total++;
      }
    }
    return total;
  }

  getSnapshotStatus(): SwarmSnapshotStatus {
    const countOf = (sql: string): number =>
      this.db.get<{ cnt: number }>(sql)?.cnt ?? 0;

    const dbSizeBytes =
      this.db.dbPath !== ':memory:' && existsSync(this.db.dbPath)
        ? statSync(this.db.dbPath).size
        : 0;
    const blobsDir = join(this.dataDir, 'blobs');
    const secretPath = join(this.dataDir, '.server_secret');

    return {
      dataDir: this.dataDir,
      dbPath: this.db.dbPath,
      journalMode: this.db.getJournalMode(),
      dbSizeBytes,
      hasServerSecret: existsSync(secretPath),
      blobsCount: this.countFilesRecursive(blobsDir),
      counts: {
        projects: countOf('SELECT COUNT(*) AS cnt FROM projects'),
        workItems: countOf('SELECT COUNT(*) AS cnt FROM work_items'),
        activeItems: countOf('SELECT COUNT(*) AS cnt FROM work_items WHERE is_terminal = 0'),
        terminalItems: countOf('SELECT COUNT(*) AS cnt FROM work_items WHERE is_terminal = 1'),
        members: countOf('SELECT COUNT(*) AS cnt FROM members'),
        sessions: countOf('SELECT COUNT(*) AS cnt FROM sessions'),
        memoryItems: countOf('SELECT COUNT(*) AS cnt FROM memory_items'),
        skillDeltas: countOf('SELECT COUNT(*) AS cnt FROM skill_deltas'),
        artifacts: countOf('SELECT COUNT(*) AS cnt FROM artifacts'),
      },
    };
  }

  /**
   * Produces a hot, WAL-safe, standalone snapshot directory using `node:sqlite` `VACUUM INTO`,
   * copying `blobs/` and `.server_secret` and writing `snapshot-manifest.json`.
   */
  exportSnapshot(destDir: string): SwarmSnapshotResult {
    const resolvedDest = resolve(destDir);
    if (!resolvedDest || resolvedDest === resolve(this.dataDir)) {
      throw new ValidationError('Snapshot destination directory must differ from active dataDir');
    }

    mkdirSync(resolvedDest, { recursive: true });
    const destDbPath = join(resolvedDest, 'agentswarm.db');
    if (existsSync(destDbPath)) {
      rmSync(destDbPath, { force: true });
    }
    // Remove any stale WAL/SHM files in destination before VACUUM INTO
    rmSync(`${destDbPath}-wal`, { force: true });
    rmSync(`${destDbPath}-shm`, { force: true });

    // Hot WAL-safe atomic SQLite snapshot
    this.db.vacuumInto(destDbPath);

    // Copy content-addressed blobs/
    const srcBlobsDir = join(this.dataDir, 'blobs');
    const destBlobsDir = join(resolvedDest, 'blobs');
    rmSync(destBlobsDir, { recursive: true, force: true });
    mkdirSync(destBlobsDir, { recursive: true });
    let blobsCopied = 0;
    if (existsSync(srcBlobsDir)) {
      cpSync(srcBlobsDir, destBlobsDir, { recursive: true });
      blobsCopied = this.countFilesRecursive(destBlobsDir);
    }

    // Copy .server_secret if present
    const srcSecret = join(this.dataDir, '.server_secret');
    const destSecret = join(resolvedDest, '.server_secret');
    let hasServerSecret = false;
    if (existsSync(srcSecret)) {
      copyFileSync(srcSecret, destSecret);
      hasServerSecret = true;
    }

    const status = this.getSnapshotStatus();
    const dbSizeBytes = existsSync(destDbPath) ? statSync(destDbPath).size : 0;
    const exportedAt = nowIso();
    const stats = {
      projects: status.counts.projects,
      workItems: status.counts.workItems,
      members: status.counts.members,
      memoryItems: status.counts.memoryItems,
      skillDeltas: status.counts.skillDeltas,
      artifacts: status.counts.artifacts,
      blobsCopied,
      dbSizeBytes,
    };

    const manifestPath = join(resolvedDest, 'snapshot-manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          format: 'agentswarm-snapshot-v1',
          exportedAt,
          hasServerSecret,
          stats,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    return {
      destDir: resolvedDest,
      dbPath: destDbPath,
      blobsDir: destBlobsDir,
      manifestPath,
      hasServerSecret,
      stats,
      exportedAt,
    };
  }
}
