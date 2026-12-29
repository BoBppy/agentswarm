import { useCallback, useEffect, useRef, useState } from 'react';
import type { SwarmEvent } from '../types';

export type SseConnectionState = 'connected' | 'reconnecting' | 'disconnected';

const EVENTS = [
  'project_created', 'project_default_changed', 'item_created', 'item_updated',
  'item_solved', 'item_terminal', 'item_paused', 'board_event', 'board_post',
  'claim_created', 'claim_released', 'claim_changed', 'resource_lease_changed',
  'finding_reported', 'finding_added', 'dead_end_reported', 'dead_end_added',
  'intel_broadcast', 'intel_added', 'artifact_uploaded', 'directive_issued',
  'approval_created', 'approval_resolved', 'approval_changed',
  'session_updated', 'session_stop', 'kb_updated',
] as const;

export function useSwarmSSE(
  enabled: boolean,
  onEvent: (event: SwarmEvent) => void,
): { status: SseConnectionState; reconnect: () => void } {
  const [status, setStatus] = useState<SseConnectionState>('disconnected');
  const [epoch, setEpoch] = useState(0);
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const reconnect = useCallback(() => setEpoch((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) { setStatus('disconnected'); return; }
    let closed = false;
    setStatus('reconnecting');
    const es = new EventSource('/events', { withCredentials: true });

    const dispatch = (raw: MessageEvent<string>, explicitType?: string) => {
      if (closed) return;
      try {
        const p = JSON.parse(raw.data) as Record<string, unknown>;
        handlerRef.current({
          type: (typeof p.type === 'string' && p.type) || explicitType || 'message',
          projectId: typeof p.projectId === 'string' ? p.projectId : null,
          itemId: typeof p.itemId === 'string' ? p.itemId : null,
          timestamp: typeof p.timestamp === 'string' ? p.timestamp : new Date().toISOString(),
          data: p.data && typeof p.data === 'object' ? (p.data as Record<string, unknown>) : p,
        });
      } catch { /* keepalive */ }
    };

    es.onopen = () => { if (!closed) setStatus('connected'); };
    es.onerror = () => { if (!closed) setStatus('reconnecting'); };
    es.onmessage = (e) => dispatch(e);
    const ls: Array<[string, EventListener]> = EVENTS.map((n) => {
      const fn: EventListener = (e) => dispatch(e as MessageEvent<string>, n);
      es.addEventListener(n, fn);
      return [n, fn];
    });
    return () => { closed = true; ls.forEach(([n, fn]) => es.removeEventListener(n, fn)); es.close(); };
  }, [enabled, epoch]);

  return { status, reconnect };
}
