import type { SwarmDb } from '../sqlite.js';
import { ValidationError, type BoardEvent, type BoardEventKind } from '../../types.js';
import { newId, nowIso, parseMentions, safeJsonParse } from '../../utils.js';

interface BoardEventRow {
  seq: number;
  id: string;
  project_id: string;
  item_id: string | null;
  channel: string;
  kind: BoardEventKind;
  author_session_id: string | null;
  author_member_id: string | null;
  author_name: string;
  body: string;
  mentions_json: string;
  channel_mentions_json: string;
  reply_to_seqs_json: string;
  request_id: string | null;
  metadata_json: string;
  created_at: string;
  [key: string]: unknown;
}

function mapBoardEvent(row: BoardEventRow): BoardEvent {
  return {
    seq: row.seq,
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    channel: row.channel,
    kind: row.kind,
    authorSessionId: row.author_session_id,
    authorMemberId: row.author_member_id,
    authorName: row.author_name,
    body: row.body,
    mentions: safeJsonParse<string[]>(row.mentions_json, []),
    channelMentions: safeJsonParse<string[]>(row.channel_mentions_json, []),
    replyToSeqs: safeJsonParse<number[]>(row.reply_to_seqs_json, []),
    requestId: row.request_id,
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    createdAt: row.created_at,
  };
}

export interface AppendBoardEventInput {
  projectId: string;
  itemId?: string | null;
  channel?: string;
  kind?: BoardEventKind;
  authorSessionId?: string | null;
  authorMemberId?: string | null;
  authorName: string;
  body: string;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

export class BoardRepo {
  constructor(private readonly db: SwarmDb) {}

  append(input: AppendBoardEventInput): { event: BoardEvent; deduplicated: boolean } {
    const body = input.body.trim();
    if (!body) throw new ValidationError('Board event body cannot be empty');
    const channel = (input.channel?.trim() || 'main').toLowerCase();
    const requestId = input.requestId?.trim() || null;

    return this.db.inImmediateTransaction(() => {
      if (requestId) {
        const existing = this.db.get<BoardEventRow>(
          `SELECT * FROM board_events WHERE project_id = ? AND request_id = ? LIMIT 1`,
          input.projectId,
          requestId,
        );
        if (existing) {
          return { event: mapBoardEvent(existing), deduplicated: true };
        }
      }

      const parsed = parseMentions(body);
      const id = newId('brd');
      const now = nowIso();
      const res = this.db.run(
        `INSERT INTO board_events (
          id, project_id, item_id, channel, kind,
          author_session_id, author_member_id, author_name, body,
          mentions_json, channel_mentions_json, reply_to_seqs_json,
          request_id, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.projectId,
        input.itemId ?? null,
        channel,
        input.kind ?? 'MESSAGE',
        input.authorSessionId ?? null,
        input.authorMemberId ?? null,
        input.authorName,
        body,
        JSON.stringify(parsed.mentions),
        JSON.stringify(parsed.channelMentions),
        JSON.stringify(parsed.replyToSeqs),
        requestId,
        JSON.stringify(input.metadata ?? {}),
        now,
      );

      const inserted = this.db.get<BoardEventRow>(
        `SELECT * FROM board_events WHERE seq = ?`,
        res.lastInsertRowid,
      )!;
      return { event: mapBoardEvent(inserted), deduplicated: false };
    });
  }

  getBySeq(seq: number): BoardEvent | null {
    const row = this.db.get<BoardEventRow>(`SELECT * FROM board_events WHERE seq = ?`, seq);
    return row ? mapBoardEvent(row) : null;
  }

  getLatestSeq(projectId: string): number {
    const row = this.db.get<{ max_seq: number | null }>(
      `SELECT MAX(seq) AS max_seq FROM board_events WHERE project_id = ?`,
      projectId,
    );
    return row?.max_seq ?? 0;
  }

  list(opts: {
    projectId: string;
    itemId?: string | null;
    channel?: string;
    kind?: BoardEventKind;
    sinceSeq?: number;
    limit?: number;
  }): BoardEvent[] {
    const conditions: string[] = ['project_id = ?'];
    const params: (string | number)[] = [opts.projectId];

    if (opts.itemId) {
      conditions.push('item_id = ?');
      params.push(opts.itemId);
    }
    if (opts.channel) {
      conditions.push('channel = ?');
      params.push(opts.channel.trim().toLowerCase());
    }
    if (opts.kind) {
      conditions.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.sinceSeq !== undefined && opts.sinceSeq > 0) {
      conditions.push('seq > ?');
      params.push(opts.sinceSeq);
    }

    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    params.push(limit);

    return this.db
      .all<BoardEventRow>(
        `SELECT * FROM board_events
         WHERE ${conditions.join(' AND ')}
         ORDER BY seq ASC
         LIMIT ?`,
        ...params,
      )
      .map(mapBoardEvent);
  }

  countSince(opts: {
    projectId: string;
    itemId?: string;
    kind: BoardEventKind;
    sinceSeq: number;
    excludeItemId?: string;
  }): number {
    const conditions = ['project_id = ?', 'kind = ?', 'seq > ?'];
    const params: (string | number)[] = [opts.projectId, opts.kind, opts.sinceSeq];
    if (opts.itemId) {
      conditions.push('item_id = ?');
      params.push(opts.itemId);
    }
    if (opts.excludeItemId) {
      conditions.push('(item_id IS NULL OR item_id <> ?)');
      params.push(opts.excludeItemId);
    }
    const row = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM board_events WHERE ${conditions.join(' AND ')}`,
      ...params,
    );
    return row?.cnt ?? 0;
  }
}
