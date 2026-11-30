import fs from 'node:fs';
import { StreamStore } from '../core/stream-store.js';
import { StreamEvent } from '../core/types.js';

export interface StreamTailWatcherOptions {
  /** Sequence number already seen; events with `seq > startFromSeq` will be emitted. Defaults to current stream head. */
  startFromSeq?: number;
  /** Fallback poll interval in ms alongside fs.watch (default 250ms). */
  pollIntervalMs?: number;
  /** Whether fs.watch & poll timers keep the Node.js event loop alive (default false). */
  persistent?: boolean;
  /** Verify SHA-256 event hash before emitting events read from disk (default true). */
  verifyEventHash?: boolean;
  /** Invoked in strictly ascending `seq` order as soon as each event hits the event store. */
  onEvent: (event: StreamEvent) => void;
  /** Optional handler invoked if a tampered or corrupt event is encountered on disk. */
  onError?: (err: Error) => void;
}

/**
 * Real-time in-process + cross-process tailer for `.numberone/stream/`.
 *
 * Combines:
 *  1. `StreamStore.onAppend` for 0ms in-process delivery
 *  2. `fs.watch` on `stream/events/` and `stream/` (`head.json` atomic rename) for low-latency cross-process wakeups
 *  3. Lightweight fallback polling timer for filesystems where kernel watchers coalesce/drop events
 *  4. Strict monotonic sequence cursor & SHA-256 event hash verification
 */
export class StreamTailWatcher {
  private readonly store: StreamStore;
  private readonly pollIntervalMs: number;
  private readonly persistent: boolean;
  private readonly verifyEventHash: boolean;
  private readonly onEvent: (event: StreamEvent) => void;
  private readonly onError?: (err: Error) => void;

  private cursorSeq: number;
  private running = false;
  private polling = false;
  private pendingRepoll = false;
  private unsubAppend: (() => void) | null = null;
  private eventsDirWatcher: fs.FSWatcher | null = null;
  private streamDirWatcher: fs.FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private fsDebounceTimer: NodeJS.Timeout | null = null;

  constructor(store: StreamStore, options: StreamTailWatcherOptions) {
    this.store = store;
    this.pollIntervalMs = Math.max(
      25,
      Number.isFinite(options.pollIntervalMs) ? Math.floor(options.pollIntervalMs!) : 250
    );
    this.persistent = options.persistent ?? false;
    this.verifyEventHash = options.verifyEventHash !== false;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
    this.cursorSeq =
      options.startFromSeq !== undefined && Number.isFinite(options.startFromSeq)
        ? Math.max(0, Math.floor(options.startFromSeq))
        : store.isInitialized()
          ? store.getHead().lastSeq
          : 0;
  }

  public getCursorSeq(): number {
    return this.cursorSeq;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;

    // 1. 0ms in-process event hook
    this.unsubAppend = this.store.onAppend((ev) => {
      if (!this.running) return;
      if (ev.seq === this.cursorSeq + 1) {
        this.emitVerifiedEvent(ev);
      } else if (ev.seq > this.cursorSeq) {
        this.pollNow();
      }
    });

    // 2. Cross-process filesystem watchers on stream/events/ and stream/
    this.attachFsWatchers();

    // 3. Fallback poll interval (also lazily attaches fs.watch if .numberone/ is initialized later)
    this.pollTimer = setInterval(() => {
      if (!this.running) return;
      if (!this.eventsDirWatcher && this.store.isInitialized()) {
        this.attachFsWatchers();
      }
      this.pollNow();
    }, this.pollIntervalMs);
    if (!this.persistent) {
      this.pollTimer.unref();
    }

    // Immediate catch-up drain if startFromSeq < head.lastSeq
    this.pollNow();
  }

  public stop(): void {
    if (!this.running) return;
    this.running = false;

    if (this.unsubAppend) {
      this.unsubAppend();
      this.unsubAppend = null;
    }
    if (this.eventsDirWatcher) {
      try {
        this.eventsDirWatcher.close();
      } catch {
        // ignore
      }
      this.eventsDirWatcher = null;
    }
    if (this.streamDirWatcher) {
      try {
        this.streamDirWatcher.close();
      } catch {
        // ignore
      }
      this.streamDirWatcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsDebounceTimer) {
      clearTimeout(this.fsDebounceTimer);
      this.fsDebounceTimer = null;
    }
  }

  private attachFsWatchers(): void {
    if (!this.running) return;
    if (!this.eventsDirWatcher && fs.existsSync(this.store.eventsDir)) {
      try {
        const w = fs.watch(this.store.eventsDir, { persistent: this.persistent }, (_ev, filename) => {
          if (!this.running) return;
          if (filename && filename.toString().startsWith('.')) return;
          this.schedulePoll();
        });
        w.on('error', () => {
          try {
            w.close();
          } catch {
            // ignore
          }
          if (this.eventsDirWatcher === w) {
            this.eventsDirWatcher = null;
          }
        });
        this.eventsDirWatcher = w;
      } catch {
        // Fallback poll timer will still catch events
      }
    }

    if (!this.streamDirWatcher && fs.existsSync(this.store.streamDir)) {
      try {
        const w = fs.watch(this.store.streamDir, { persistent: this.persistent }, (_ev, filename) => {
          if (!this.running) return;
          const name = filename ? filename.toString() : '';
          if (name && name !== 'head.json') return;
          this.schedulePoll();
        });
        w.on('error', () => {
          try {
            w.close();
          } catch {
            // ignore
          }
          if (this.streamDirWatcher === w) {
            this.streamDirWatcher = null;
          }
        });
        this.streamDirWatcher = w;
      } catch {
        // Fallback poll timer will still catch events
      }
    }
  }

  private schedulePoll(): void {
    if (!this.running || this.fsDebounceTimer) return;
    this.fsDebounceTimer = setTimeout(() => {
      this.fsDebounceTimer = null;
      if (this.running) {
        this.pollNow();
      }
    }, 10);
    if (!this.persistent) {
      this.fsDebounceTimer.unref();
    }
  }

  private emitVerifiedEvent(ev: StreamEvent): boolean {
    if (ev.seq <= this.cursorSeq) return false;
    if (this.verifyEventHash) {
      const expected = this.store.computeEventHash(ev);
      if (expected !== ev.hash) {
        this.onError?.(
          new Error(
            `Bridge refused to propagate tampered event seq=${ev.seq} (${ev.id}): SHA-256 mismatch.`
          )
        );
        return false;
      }
    }
    this.cursorSeq = ev.seq;
    try {
      this.onEvent(ev);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
    return true;
  }

  /**
   * Synchronously polls for any events appended past `cursorSeq` and emits them in ascending order.
   */
  public pollNow(): StreamEvent[] {
    if (!this.store.isInitialized()) return [];
    if (this.polling) {
      this.pendingRepoll = true;
      return [];
    }

    this.polling = true;
    const emitted: StreamEvent[] = [];
    try {
      do {
        this.pendingRepoll = false;
        const head = this.store.getHead();
        if (head.lastSeq <= this.cursorSeq) break;

        let events: StreamEvent[];
        try {
          events = this.store.query({
            sinceSeq: this.cursorSeq + 1,
            untilSeq: head.lastSeq
          });
        } catch (err) {
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
          break;
        }

        for (const ev of events) {
          if (ev.seq <= this.cursorSeq) continue;
          if (this.emitVerifiedEvent(ev)) {
            emitted.push(ev);
          } else {
            // Stop advancing past a tampered event so we never skip corrupted chain links
            break;
          }
        }
      } while (this.pendingRepoll && this.running);
    } finally {
      this.polling = false;
    }

    return emitted;
  }
}
