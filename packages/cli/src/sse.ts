import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

export interface SseMessage {
  id: string | null;
  event: string;
  data: string;
  json: Record<string, unknown> | null;
}

export interface SseClientOptions {
  url: string;
  token?: string;
  edgeSecret?: string;
  expectedFingerprint?: string;
  onMessage: (msg: SseMessage) => void;
  onConnect?: () => void;
  onError?: (err: Error) => void;
  onFingerprintMismatch?: (expected: string, observed: string) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

/**
 * Zero-dependency outbound SSE client using `node:http` / `node:https`.
 * Supports `Authorization: Bearer`, `Last-Event-ID` catch-up, multi-line `data:` framing,
 * comment pings (`: ping`), automatic reconnect, and immediate clean socket teardown.
 */
export class SseClient {
  private readonly opts: SseClientOptions;
  private closed = false;
  private lastEventId: string | null = null;
  private activeReq: http.ClientRequest | null = null;
  private activeRes: http.IncomingMessage | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempt = 0;

  constructor(opts: SseClientOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.closed) return;
    this.connect();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.activeRes) {
      this.activeRes.destroy();
      this.activeRes = null;
    }
    if (this.activeReq) {
      this.activeReq.destroy();
      this.activeReq = null;
    }
  }

  private connect(): void {
    if (this.closed) return;

    const target = new URL(this.opts.url);
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    };
    if (this.opts.token) {
      headers['Authorization'] = `Bearer ${this.opts.token}`;
    }
    if (this.opts.edgeSecret) {
      headers['X-Swarm-Gate'] = this.opts.edgeSecret;
    }
    if (this.lastEventId) {
      headers['Last-Event-ID'] = this.lastEventId;
    }

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
      },
      (res) => {
        this.activeRes = res;
        const fpHeaderRaw = res.headers['x-swarm-server-fp'];
        const observedFp = Array.isArray(fpHeaderRaw) ? fpHeaderRaw[0]?.trim() : fpHeaderRaw?.trim();
        if (
          this.opts.expectedFingerprint &&
          observedFp &&
          observedFp.toLowerCase() !== this.opts.expectedFingerprint.toLowerCase()
        ) {
          res.destroy();
          this.close();
          this.opts.onFingerprintMismatch?.(this.opts.expectedFingerprint, observedFp);
          this.opts.onError?.(
            new Error(
              `SERVER_FINGERPRINT_MISMATCH: expected "${this.opts.expectedFingerprint}", got "${observedFp}"`,
            ),
          );
          return;
        }
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          const err = new Error(`SSE HTTP ${res.statusCode ?? 0}`);
          this.opts.onError?.(err);
          this.scheduleReconnect();
          return;
        }

        this.attempt = 0;
        this.opts.onConnect?.();

        const decoder = new StringDecoder('utf8');
        let buffer = '';
        let curEvent = 'message';
        let curId: string | null = null;
        let curDataLines: string[] = [];

        const dispatch = () => {
          if (curDataLines.length === 0) {
            curEvent = 'message';
            return;
          }
          const data = curDataLines.join('\n');
          let json: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(data) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              json = parsed as Record<string, unknown>;
            }
          } catch {
            // plain text SSE payload
          }
          if (curId !== null) {
            this.lastEventId = curId;
          } else if (json && typeof json['eventId'] === 'number') {
            this.lastEventId = String(json['eventId']);
          }
          const msg: SseMessage = {
            id: curId,
            event: curEvent || 'message',
            data,
            json,
          };
          curEvent = 'message';
          curId = null;
          curDataLines = [];
          this.opts.onMessage(msg);
        };

        const processLine = (rawLine: string) => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line === '') {
            dispatch();
            return;
          }
          if (line.startsWith(':')) {
            // Comment / heartbeat ping
            return;
          }
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (value.startsWith(' ')) value = value.slice(1);

          if (field === 'event') {
            curEvent = value;
          } else if (field === 'data') {
            curDataLines.push(value);
          } else if (field === 'id') {
            if (!value.includes('\0')) {
              curId = value;
            }
          }
        };

        res.on('data', (chunk: Buffer) => {
          if (this.closed) return;
          buffer += decoder.write(chunk);
          let nlIdx = buffer.indexOf('\n');
          while (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            processLine(line);
            nlIdx = buffer.indexOf('\n');
          }
        });

        res.on('end', () => {
          if (this.closed) return;
          buffer += decoder.end();
          if (buffer.length > 0) {
            processLine(buffer);
            buffer = '';
          }
          dispatch();
          this.scheduleReconnect();
        });

        res.on('error', (err) => {
          if (this.closed) return;
          this.opts.onError?.(err);
          this.scheduleReconnect();
        });
      },
    );

    this.activeReq = req;

    req.on('error', (err) => {
      if (this.closed) return;
      this.opts.onError?.(err);
      this.scheduleReconnect();
    });

    req.end();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const base = this.opts.reconnectBaseMs ?? 250;
    const max = this.opts.reconnectMaxMs ?? 5_000;
    const delay = Math.min(max, base * Math.pow(2, Math.min(this.attempt, 6)));
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }
}
