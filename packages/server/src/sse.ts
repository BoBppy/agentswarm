import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SwarmEngine, SwarmEvent, SwarmEventFilter } from '@agentswarm/core';
import type { AuthService } from './auth.js';
import { parseIntParam } from './httpUtils.js';

export interface ActiveSseClient {
  res: ServerResponse;
  cleanup: () => void;
}

/**
 * Manages live `GET /events` Server-Sent Events streams with:
 * - Bearer / Cookie / `?token=` auth
 * - `Last-Event-ID` header or `?since=` replay from `engine.eventBus.getSince(...)`
 * - Optional `?projectId=`, `?itemId=`, `?sessionId=` filtering
 * - 15s keepalive `: ping\n\n` with `.unref()`'d timer
 * - Clean teardown on client disconnect AND on `server.close()`
 */
export class SseBroker {
  private readonly clients = new Set<ActiveSseClient>();
  private readonly pingIntervalMs: number;

  constructor(
    private readonly engine: SwarmEngine,
    private readonly auth: AuthService,
    pingIntervalMs = 15_000,
  ) {
    this.pingIntervalMs = pingIntervalMs;
  }

  handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): void {
    // Allow Bearer header, HttpOnly cookie, OR ?token= (for browser/CLI EventSource)
    this.auth.requireAuth(req, url, { allowQueryToken: true });

    const rawProject = url.searchParams.get('projectId') || url.searchParams.get('project');
    const rawItem = url.searchParams.get('itemId') || url.searchParams.get('item');
    const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;

    let projectId: string | undefined;
    if (rawProject && rawProject.trim()) {
      const proj = this.engine.projects.getByIdOrSlug(rawProject.trim());
      projectId = proj ? proj.id : rawProject.trim();
    }

    let itemId: string | undefined;
    if (rawItem && rawItem.trim()) {
      const byId = this.engine.workItems.getById(rawItem.trim());
      if (byId) {
        itemId = byId.id;
      } else if (projectId) {
        const bySlug = this.engine.workItems.getByProjectAndSlug(projectId, rawItem.trim());
        itemId = bySlug ? bySlug.id : rawItem.trim();
      } else {
        const defProj = this.engine.getOrBootstrapDefaultProject();
        const bySlug = this.engine.workItems.getByProjectAndSlug(defProj.id, rawItem.trim());
        itemId = bySlug ? bySlug.id : rawItem.trim();
      }
    }

    const filter: SwarmEventFilter = {};
    if (projectId) filter.projectId = projectId;
    if (itemId) filter.itemId = itemId;

    const lastEventIdHeader = req.headers['last-event-id'];
    const lastEventIdRaw = Array.isArray(lastEventIdHeader)
      ? lastEventIdHeader[0]
      : lastEventIdHeader;
    const sinceParam =
      url.searchParams.get('since') ??
      url.searchParams.get('lastEventId') ??
      url.searchParams.get('since_seq');

    const parsedLastId =
      parseIntParam(lastEventIdRaw) ?? parseIntParam(sinceParam);
    const replaySince = parsedLastId !== undefined && parsedLastId >= 0 ? parsedLastId : null;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Prime stream immediately so EventSource transitions to OPEN without waiting
    res.write(': connected\n\n');

    let closed = false;
    let maxSentEventId = replaySince ?? 0;

    const matchesSession = (evt: SwarmEvent): boolean => {
      if (!sessionId) return true;
      const data = evt.data as Record<string, unknown>;
      if (evt.type === 'directive_issued') {
        const dir = data.directive as Record<string, unknown> | undefined;
        const target = typeof dir?.targetSessionId === 'string' ? dir.targetSessionId : null;
        if (target && target !== sessionId) return false;
      }
      if (evt.type === 'session_stop') {
        const target =
          (typeof data.targetSessionId === 'string' && data.targetSessionId) ||
          (typeof data.sessionId === 'string' && data.sessionId) ||
          null;
        if (target && target !== sessionId) return false;
      }
      if (evt.type === 'session_updated') {
        const ses = data.session as Record<string, unknown> | undefined;
        if (typeof ses?.id === 'string' && ses.id !== sessionId) return false;
      }
      return true;
    };

    const writeEvent = (evt: SwarmEvent): void => {
      if (closed || res.writableEnded) return;
      if (evt.eventId <= maxSentEventId) return;
      if (!matchesSession(evt)) return;
      maxSentEventId = evt.eventId;
      try {
        res.write(`id: ${evt.eventId}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      } catch {
        cleanup();
      }
    };

    // Subscribe FIRST, then replay, deduping by maxSentEventId so zero events are missed
    const bufferedDuringReplay: SwarmEvent[] = [];
    let replaying = replaySince !== null;

    const unsubscribe = this.engine.eventBus.subscribe(
      (evt) => {
        if (replaying) {
          bufferedDuringReplay.push(evt);
        } else {
          writeEvent(evt);
        }
      },
      filter,
    );

    if (replaySince !== null) {
      const missed = this.engine.eventBus.getSince(replaySince, filter);
      for (const evt of missed) {
        writeEvent(evt);
      }
      replaying = false;
      for (const evt of bufferedDuringReplay) {
        writeEvent(evt);
      }
      bufferedDuringReplay.length = 0;
    }

    const pingTimer = setInterval(() => {
      if (closed || res.writableEnded) return;
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, this.pingIntervalMs);
    pingTimer.unref();

    const clientRef: ActiveSseClient = {
      res,
      cleanup: () => cleanup(),
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      unsubscribe();
      this.clients.delete(clientRef);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };

    this.clients.add(clientRef);
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
  }

  closeAll(): void {
    for (const client of [...this.clients]) {
      client.cleanup();
    }
    this.clients.clear();
  }

  get activeCount(): number {
    return this.clients.size;
  }
}
