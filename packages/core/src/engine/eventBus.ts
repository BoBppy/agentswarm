import type { SwarmEvent, SwarmEventType } from '../types.js';
import { nowIso } from '../utils.js';

export type SwarmEventListener = (event: SwarmEvent) => void;

export interface SwarmEventFilter {
  projectId?: string;
  itemId?: string;
  types?: readonly SwarmEventType[];
}

/**
 * In-process strongly-typed EventBus with monotonic eventId and bounded replay ring buffer,
 * driving SSE `/events` (with Last-Event-ID catchup) and local wrapper hard-stops.
 */
export class SwarmEventBus {
  private nextEventId = 1;
  private readonly listeners = new Set<{
    listener: SwarmEventListener;
    filter?: SwarmEventFilter;
  }>();
  private readonly history: SwarmEvent[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 1000) {
    this.maxHistory = maxHistory;
  }

  emit<T extends Record<string, unknown>>(
    type: SwarmEventType,
    data: T,
    scope: { projectId?: string | null; itemId?: string | null } = {},
  ): SwarmEvent<T> {
    const event: SwarmEvent<T> = {
      eventId: this.nextEventId++,
      type,
      projectId: scope.projectId ?? null,
      itemId: scope.itemId ?? null,
      timestamp: nowIso(),
      data,
    };

    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }

    for (const sub of this.listeners) {
      if (this.matches(event, sub.filter)) {
        try {
          sub.listener(event);
        } catch {
          // Never allow one failing SSE/subscriber to crash core transactions
        }
      }
    }

    return event;
  }

  subscribe(listener: SwarmEventListener, filter?: SwarmEventFilter): () => void {
    const entry = { listener, filter };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  getSince(sinceEventId: number, filter?: SwarmEventFilter): SwarmEvent[] {
    return this.history.filter(
      (evt) => evt.eventId > sinceEventId && this.matches(evt, filter),
    );
  }

  getLatestEventId(): number {
    return this.nextEventId - 1;
  }

  private matches(event: SwarmEvent, filter?: SwarmEventFilter): boolean {
    if (!filter) return true;
    if (filter.projectId && event.projectId && event.projectId !== filter.projectId) {
      return false;
    }
    if (filter.itemId && event.itemId && event.itemId !== filter.itemId) {
      return false;
    }
    if (filter.types && filter.types.length > 0 && !filter.types.includes(event.type)) {
      return false;
    }
    return true;
  }
}
