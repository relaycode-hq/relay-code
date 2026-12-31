import {
  parseEventEnvelope,
  type EventId,
  type RelayEvent,
  type RelayEventOf,
  type RelayEventPayloads,
  type RelayEventType,
  type SessionId,
} from "@relay/shared";
import { newId, nowIso } from "./ids";

export type EventSubscriber = (event: RelayEvent) => void;

export class EventBus {
  readonly sessionId: SessionId;
  private sequence = 0;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly listeners = new Set<EventSubscriber>();
  private readonly history: RelayEvent[] = [];
  private readonly historyLimit: number;

  constructor(options: { sessionId?: SessionId; historyLimit?: number } = {}) {
    this.sessionId = options.sessionId ?? newId("sess");
    this.historyLimit = options.historyLimit ?? 500;
  }

  get lastSequence(): number {
    return this.sequence;
  }

  publish<T extends RelayEventType>(
    type: T,
    payload: RelayEventPayloads[T],
  ): RelayEventOf<T> {
    const event = parseEventEnvelope({
      id: newId("evt"),
      type,
      sessionId: this.sessionId,
      sequence: this.sequence + 1,
      timestamp: nowIso(),
      payload,
    }) as RelayEventOf<T>;
    const stored = event as unknown as RelayEvent;
    this.sequence = stored.sequence;
    this.history.push(stored);
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }
    for (const subscriber of this.subscribers) {
      try {
        subscriber(stored);
      } catch {

      }
    }
    for (const listener of this.listeners) {
      try {
        listener(stored);
      } catch {

      }
    }
    return event;
  }

  subscribe(subscriber: EventSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  listen(listener: EventSubscriber): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  replaySince(since: number): RelayEvent[] {
    return this.history.filter((event) => event.sequence > since);
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  nextEventId(): EventId {
    return newId("evt");
  }
}
