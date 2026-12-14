import type { Database } from "./db.js";
import type { EventRecord } from "./types.js";

export type EventSink = (event: EventRecord) => void;

export class CommittedEventBus {
  private readonly sinks = new Set<EventSink>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(private readonly db: Database, private readonly onSinkError?: (error: unknown, event: EventRecord) => void) {
    this.unsubscribe = db.onEvent((event) => this.dispatch(event));
  }

  subscribe(sink: EventSink): () => void {
    if (this.closed) return () => undefined;
    this.sinks.add(sink);
    return () => { this.sinks.delete(sink); };
  }

  latestSeq(): number {
    return this.db.latestSeq();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.sinks.clear();
  }

  private dispatch(event: EventRecord): void {
    for (const sink of this.sinks) {
      try { sink(event); } catch (error) { this.onSinkError?.(error, event); }
    }
  }
}
