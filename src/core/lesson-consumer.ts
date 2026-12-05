import fs from 'node:fs';
import path from 'node:path';
import { resolveStoredBridgeAuth } from '../bridge/credentials.js';
import { maybeAutoPushToRemoteBridge } from '../bridge/remote-bridge-sync.js';
import { stripTrailingSlashes } from '../bridge/semver.js';
import { syncBridgeLiveFeedFiles } from '../bridge/stream-bridge.js';
import { StreamTailWatcher } from '../bridge/stream-tailer.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import { readResponseTextBounded, resilientFetch } from '../utils/http.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';
import {
  CORE_NUMBER_ONE_LESSONS,
  globalEntryToLessonRecord,
  normalizeLessonKey,
  readGlobalLessonRegistry
} from './core-lessons.js';
import {
  collectConsumedLessons,
  evaluateEventAgainstLessons,
  hasReportedLessonForTriggerEvent,
  resolveLessonReference
} from './lesson-usage.js';
import { ReplayEngine } from './replay-engine.js';
import { StreamStore } from './stream-store.js';
import { normalizeBridgeUrl, resolveProfileDir } from './tenant.js';
import {
  Actor,
  ConsumedLesson,
  EventType,
  LessonRecord,
  LessonSourceKind,
  LessonTriggerOutcome,
  LessonTriggerSurface,
  LessonUsageRecord,
  StreamEvent
} from './types.js';
import { generateUlid } from './ulid.js';

export interface ReportLessonUsedInput {
  lessonId?: string;
  lessonTitle?: string;
  lesson?: LessonRecord;
  lessonSource?: LessonSourceKind;
  surface?: LessonTriggerSurface;
  outcome?: LessonTriggerOutcome;
  context?: string;
  score?: number;
  matchReasons?: string[];
  triggerEventId?: string;
  triggerEventType?: EventType;
  affectedPaths?: string[];
  tags?: string[];
  harness?: string;
  sessionId?: string;
  agentId?: string;
  taskStreamId?: string;
  actor?: Actor;
  syncLiveFeed?: boolean;
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
  profileDir?: string;
  extraLessons?: ConsumedLesson[];
}

export interface ReportLessonUsedResult {
  event: StreamEvent;
  usage: LessonUsageRecord;
  lesson: LessonRecord;
  lessonSource: LessonSourceKind;
  appliedCount: number;
}

export interface LessonConsumeEvent {
  action: 'consumed' | 'updated' | 'superseded';
  lesson: ConsumedLesson;
  source: LessonSourceKind;
  timestamp: string;
}

export interface LessonTriggerNotification {
  persisted: boolean;
  event?: StreamEvent;
  usage: LessonUsageRecord;
  lesson: ConsumedLesson;
  appliedCount: number;
  sourceEvent?: StreamEvent;
}

export interface RemoteBridgeLessonSourceOptions {
  bridgeUrl: string;
  token?: string;
  principal?: string;
  allowPrivateHosts?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export interface LessonConsumerOptions {
  /** Fallback poll interval in ms for local stream, global profile, and peer workspaces (default 250). */
  pollIntervalMs?: number;
  /** Whether fs watchers and poll timers keep the Node.js event loop alive (default false). */
  persistent?: boolean;
  /** Override user profile directory for `~/.numberone/global-lessons.json`. */
  profileDir?: string;
  /** Continuously watch & consume `~/.numberone/global-lessons.json` (default true). */
  consumeGlobalProfile?: boolean;
  /** Additional initialized `.numberone/` workspace roots to continuously consume lessons from. */
  peerWorkspaces?: string[];
  /** Optional local or peer `StreamBridge` HTTP URL (e.g., `http://127.0.0.1:4100`) to poll `/lessons`. */
  bridgeHttpUrl?: string;
  /** Optional Bearer auth token for authenticating against `bridgeHttpUrl`. */
  bridgeHttpToken?: string;
  /** Allow loopback/private hosts when polling `bridgeHttpUrl` or `remoteBridge` (default false unless N1_ALLOW_PRIVATE_HOSTS=1). */
  allowPrivateHosts?: boolean;
  /** Optional remote `numberone-bridge` server to continuously consume cross-repo lessons from. */
  remoteBridge?: RemoteBridgeLessonSourceOptions;
  /** If true, idempotently ingest newly consumed external lessons into the local workspace stream (default false). */
  ingestExternalLessons?: boolean;
  /** Automatically append canonical `lesson.applied` events when workspace activity triggers a consumed lesson (default true). */
  autoReportTriggers?: boolean;
  /** Minimum relevance score required to auto-trigger a lesson on live stream events (default 40). */
  minAutoTriggerScore?: number;
  /** Cooldown in ms between repeated auto-triggers of the same lesson on the same surface/key (default 30000). */
  triggerCooldownMs?: number;
  /** Maximum lessons auto-triggered per single incoming stream event (default 3). */
  maxTriggersPerEvent?: number;
  /** Harness label stamped on auto-reported `lesson.applied` events (default `'lesson-consumer'`). */
  harness?: string;
  /** Refresh `.numberone/bridge/live-lessons.json` and `feed.md` on consume/trigger (default true). */
  syncLiveFeed?: boolean;
  /** Persist `.numberone/bridge/lesson-consumer.json` status snapshots (default true; disable for read-only relays). */
  persistStatus?: boolean;
  /** Push newly reported `lesson.applied` events to configured remote Bridge (default false unless auto-push enabled). */
  pushToBridge?: boolean;
  /** Stream sequence cursor for live activity evaluation (defaults to current stream head; all existing lessons are loaded immediately). */
  startFromSeq?: number;
  /** Invoked whenever a lesson is newly consumed, updated, or superseded. */
  onLessonConsumed?: (event: LessonConsumeEvent) => void;
  /** Invoked whenever a particular consumed lesson is triggered/used. */
  onLessonTriggered?: (notification: LessonTriggerNotification) => void;
  /** Non-fatal diagnostic error callback. */
  onError?: (err: Error) => void;
}

export interface LessonConsumerStatus {
  running: boolean;
  consumerId: string;
  workspaceRoot: string;
  startedAt: string | null;
  lastConsumedAt: string | null;
  lastEvaluatedSeq: number;
  consumedLessonsCount: number;
  consumedBySource: Record<LessonSourceKind, number>;
  eventsEvaluatedCount: number;
  triggersDetectedCount: number;
  triggersReportedCount: number;
  lastTriggeredAt: string | null;
  lastTriggeredLessonId: string | null;
  lastTriggeredLessonTitle: string | null;
  globalProfileWatched: boolean;
  peerWorkspacesCount: number;
  remoteBridgeConnected: boolean;
  recentConsumed: Array<{
    lessonId: string;
    title: string;
    source: LessonSourceKind;
    consumedAt: string;
  }>;
  recentTriggers: LessonUsageRecord[];
  statusFilePath: string;
}

export interface LessonConsumeSyncResult {
  totalConsumed: number;
  newlyConsumed: ConsumedLesson[];
  updated: ConsumedLesson[];
  ingestedEvents: StreamEvent[];
  sourcesChecked: string[];
  errors: string[];
}

export function getLessonConsumerStatusPath(store: StreamStore): string {
  return path.join(store.bridgeDir, 'lesson-consumer.json');
}

export function readLessonConsumerStatusFile(store: StreamStore): LessonConsumerStatus | null {
  const statusPath = getLessonConsumerStatusPath(store);
  const raw = readJsonSafe<Partial<LessonConsumerStatus>>(statusPath, 256_000, store.bridgeDir);
  if (!raw || typeof raw.consumerId !== 'string' || typeof raw.consumedLessonsCount !== 'number') {
    return null;
  }
  return raw as LessonConsumerStatus;
}

/**
 * Records an immutable, SHA-256 hash-chained `lesson.applied` event proving that a particular
 * lesson was used or triggered, updates live Bridge feeds (`live-lessons.json` + `feed.md`),
 * and optionally triggers incremental remote Bridge push.
 */
export function reportLessonUsed(
  store: StreamStore,
  replayEngine: ReplayEngine,
  input: ReportLessonUsedInput
): ReportLessonUsedResult {
  if (!store.isInitialized()) {
    throw new Error(`Workspace is not initialized at ${store.workspaceRoot}. Run \`n1 attach\` first.`);
  }

  const state = replayEngine.getCurrentState();
  const resolved: ConsumedLesson | null = input.lesson
    ? {
        ...input.lesson,
        source: input.lessonSource ?? input.lesson.source ?? 'workspace',
        consumedAt: input.lesson.timestamp
      }
    : resolveLessonReference(
        store,
        state,
        { lessonId: input.lessonId, lessonTitle: input.lessonTitle },
        { profileDir: input.profileDir, extraLessons: input.extraLessons }
      );

  if (!resolved) {
    const label = input.lessonId ?? input.lessonTitle ?? '(unspecified)';
    throw new Error(
      `Lesson "${label}" not found in workspace stream, global profile, or core Number One invariants.`
    );
  }

  const lessonSource: LessonSourceKind = input.lessonSource ?? resolved.source ?? 'workspace';
  const surface: LessonTriggerSurface = input.surface ?? 'manual';
  const outcome: LessonTriggerOutcome = input.outcome ?? 'applied';
  const usageId = `luse_${generateUlid()}`;
  const rawContext =
    input.context?.trim() || `Lesson "${resolved.title}" used (${surface}/${outcome})`;
  const cleanContext = redactSecrets(rawContext).slice(0, 1000);
  const cleanReasons = Array.from(
    new Set(
      (input.matchReasons ?? [])
        .map((r) => redactSecrets(String(r)).trim().slice(0, 240))
        .filter(Boolean)
    )
  ).slice(0, 12);
  const score =
    typeof input.score === 'number' && Number.isFinite(input.score)
      ? Math.max(0, Math.round(input.score))
      : undefined;
  const affectedPaths = Array.from(
    new Set([...(input.affectedPaths ?? []), ...resolved.affectedPaths])
  ).slice(0, 40);
  const tags = Array.from(
    new Set([
      'lesson',
      'lesson-applied',
      `surface:${surface}`,
      `outcome:${outcome}`,
      `source:${lessonSource}`,
      ...(input.tags ?? [])
    ])
  ).slice(0, 32);

  const summary = `Lesson triggered [${surface}/${outcome}]: ${resolved.title}${
    cleanContext ? ` — ${cleanContext.replace(/\s+/g, ' ').slice(0, 120)}` : ''
  }`;

  const event = store.append({
    type: 'lesson.applied',
    actor: input.actor ?? {
      kind: 'numberone',
      id: 'lesson-consumer',
      name: 'Number One Lesson Consumer'
    },
    harness: input.harness?.trim() || 'cli',
    sessionId: input.sessionId,
    causationId: input.triggerEventId,
    correlationId: input.taskStreamId ?? resolved.id,
    summary,
    affectedPaths,
    tags,
    payload: {
      usageId,
      lessonId: resolved.id,
      lessonTitle: resolved.title,
      lessonSource,
      surface,
      outcome,
      ...(score !== undefined ? { score } : {}),
      matchReasons: cleanReasons,
      context: cleanContext,
      preventionRule: resolved.preventionRule,
      resolution: resolved.resolution,
      severity: resolved.severity,
      verified: resolved.verified,
      ...(input.triggerEventId ? { triggerEventId: input.triggerEventId } : {}),
      ...(input.triggerEventType ? { triggerEventType: input.triggerEventType } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.taskStreamId ? { taskStreamId: input.taskStreamId } : {})
    }
  });

  const nextState = replayEngine.getCurrentState();
  const cfg = store.readConfig();
  if (input.syncLiveFeed !== false && cfg?.bridge?.syncLiveFeed !== false) {
    try {
      syncBridgeLiveFeedFiles(store, nextState);
    } catch {
      // Non-fatal live feed refresh
    }
  }

  if (input.pushToBridge !== false) {
    void maybeAutoPushToRemoteBridge(store.workspaceRoot, {
      bridgeUrl: input.bridgeUrl,
      allowPrivateHosts: input.allowPrivateHosts,
      force: input.pushToBridge === true
    }).catch(() => {
      // Best-effort transparent forwarding; never fail local usage reporting
    });
  }

  const appliedCount =
    nextState.lessonUsageCounts &&
    isSafeRecordKey(resolved.id) &&
    Object.prototype.hasOwnProperty.call(nextState.lessonUsageCounts, resolved.id)
      ? nextState.lessonUsageCounts[resolved.id]!
      : resolved.appliedCount + 1;

  const updatedLesson: LessonRecord =
    isSafeRecordKey(resolved.id) && Object.prototype.hasOwnProperty.call(nextState.lessons, resolved.id)
      ? nextState.lessons[resolved.id]!
      : {
          ...resolved,
          appliedCount,
          lastAppliedAt: event.timestamp,
          lastAppliedEventId: event.id,
          lastTriggerSurface: surface,
          lastTriggerOutcome: outcome
        };

  const usage: LessonUsageRecord =
    nextState.lessonUsages.find((u) => u.eventId === event.id) ?? {
      id: usageId,
      eventId: event.id,
      seq: event.seq,
      timestamp: event.timestamp,
      lessonId: resolved.id,
      lessonTitle: resolved.title,
      lessonSource,
      surface,
      outcome,
      ...(score !== undefined ? { score } : {}),
      matchReasons: cleanReasons,
      context: cleanContext,
      ...(input.triggerEventId ? { triggerEventId: input.triggerEventId } : {}),
      ...(input.triggerEventType ? { triggerEventType: input.triggerEventType } : {}),
      harness: event.harness,
      sessionId: event.sessionId,
      actor: event.actor,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.taskStreamId ? { taskStreamId: input.taskStreamId } : {}),
      affectedPaths: event.affectedPaths,
      tags: event.tags
    };

  return {
    event,
    usage,
    lesson: updatedLesson,
    lessonSource,
    appliedCount
  };
}

function buildRemoteAuthHeaders(
  remote: RemoteBridgeLessonSourceOptions,
  profileDir?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Encoding': 'br, gzip, deflate',
    'User-Agent': 'numberone-lesson-consumer/1.2'
  };
  const resolved = resolveStoredBridgeAuth({
    bridgeUrl: remote.bridgeUrl,
    token: remote.token,
    principal: remote.principal,
    allowPrivateHosts: remote.allowPrivateHosts,
    profileDir
  });
  if (resolved.token) {
    headers.Authorization = `Bearer ${resolved.token}`;
  } else if (resolved.principal) {
    headers['X-Bridge-Principal'] = resolved.principal;
  }
  return headers;
}

function lessonFingerprint(lesson: LessonRecord): string {
  return JSON.stringify([
    lesson.id,
    lesson.title,
    lesson.preventionRule,
    lesson.resolution,
    lesson.severity,
    lesson.verified,
    lesson.supersededBy ?? '',
    lesson.affectedPaths,
    lesson.errorSignatures,
    lesson.failedApproaches,
    lesson.tags
  ]);
}

/**
 * Continuous real-time Lesson Consumer & Trigger Monitor for NumberOneAgent.
 *
 * Constantly consumes lessons from:
 *  1. The local workspace event stream (0ms in-process + fs.watch + fallback polling)
 *  2. The global user profile lesson registry (`~/.numberone/global-lessons.json`)
 *  3. Built-in core Number One invariants (`CORE_NUMBER_ONE_LESSONS`)
 *  4. Optional peer `.numberone/` workspaces, local/peer `StreamBridge` HTTP endpoints,
 *     and remote `numberone-bridge` control planes
 *
 * Continuously evaluates incoming workspace activity against the active consumed catalog
 * and reports whenever a particular lesson is used or triggered (appending canonical
 * `lesson.applied` events, updating live Bridge feeds, and invoking real-time callbacks).
 */
export class ContinuousLessonConsumer {
  public readonly consumerId: string;
  private readonly store: StreamStore;
  private readonly replayEngine: ReplayEngine;

  private options: LessonConsumerOptions = {};
  private running = false;
  private startedAt: string | null = null;
  private lastConsumedAt: string | null = null;
  private lastEvaluatedSeq = 0;
  private eventsEvaluatedCount = 0;
  private triggersDetectedCount = 0;
  private triggersReportedCount = 0;
  private lastTriggeredAt: string | null = null;
  private lastTriggeredLessonId: string | null = null;
  private lastTriggeredLessonTitle: string | null = null;
  private globalProfileWatched = false;
  private remoteBridgeConnected = false;

  private readonly consumedById = new Map<string, ConsumedLesson>();
  private readonly fingerprintById = new Map<string, string>();
  private readonly externalById = new Map<string, ConsumedLesson>();
  private readonly recentConsumed: Array<{
    lessonId: string;
    title: string;
    source: LessonSourceKind;
    consumedAt: string;
  }> = [];
  private readonly recentTriggers: LessonUsageRecord[] = [];
  private readonly reportedEventLessonKeys = new Set<string>();
  private readonly emittedAppliedEventIds = new Set<string>();
  private readonly cooldownByKey = new Map<string, number>();

  private readonly consumeListeners = new Set<(event: LessonConsumeEvent) => void>();
  private readonly triggerListeners = new Set<(notification: LessonTriggerNotification) => void>();

  private tailer: StreamTailWatcher | null = null;
  private globalDirWatcher: fs.FSWatcher | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private remoteTimer: NodeJS.Timeout | null = null;
  private remotePollInFlight = false;
  private remoteLastBridgeSeq = 0;
  private lastGlobalSignature = '';
  private readonly peerLastSeq = new Map<string, number>();
  private evaluating = false;
  private reportingInternally = false;

  constructor(store: StreamStore, replayEngine: ReplayEngine) {
    this.store = store;
    this.replayEngine = replayEngine;
    this.consumerId = `lcons-${generateUlid()}`;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public onLessonConsumed(listener: (event: LessonConsumeEvent) => void): () => void {
    this.consumeListeners.add(listener);
    return () => {
      this.consumeListeners.delete(listener);
    };
  }

  public onLessonTriggered(listener: (notification: LessonTriggerNotification) => void): () => void {
    this.triggerListeners.add(listener);
    return () => {
      this.triggerListeners.delete(listener);
    };
  }

  /**
   * Returns extra continuously-consumed lessons (from external sources such as global profile
   * overrides, peer workspaces, or local/remote Bridge) for injection into `LessonEngine` and `AuthorityEngine`.
   */
  public getExtraLessons(): ConsumedLesson[] {
    return Array.from(this.externalById.values()).filter((l) => !l.supersededBy);
  }

  /**
   * Returns all currently consumed active lessons (workspace + external/bridge + global + core),
   * hydrated with live usage counts from the workspace projection.
   */
  public getConsumedLessons(filter?: {
    source?: LessonSourceKind;
    verifiedOnly?: boolean;
    tag?: string;
    profileDir?: string;
  }): ConsumedLesson[] {
    const state = this.replayEngine.getCurrentState();
    return collectConsumedLessons(this.store, state, {
      profileDir: filter?.profileDir ?? this.options.profileDir,
      extraLessons: this.getExtraLessons(),
      includeGlobalProfile: this.options.consumeGlobalProfile !== false,
      includeCore: true,
      source: filter?.source,
      verifiedOnly: filter?.verifiedOnly,
      tag: filter?.tag
    });
  }

  public getStatus(): LessonConsumerStatus {
    const all = this.getConsumedLessons();
    const consumedBySource: Record<LessonSourceKind, number> = {
      workspace: 0,
      core: 0,
      global: 0,
      bridge: 0
    };
    for (const l of all) {
      consumedBySource[l.source] = (consumedBySource[l.source] ?? 0) + 1;
    }

    return {
      running: this.running,
      consumerId: this.consumerId,
      workspaceRoot: this.store.workspaceRoot,
      startedAt: this.startedAt,
      lastConsumedAt: this.lastConsumedAt,
      lastEvaluatedSeq: this.lastEvaluatedSeq,
      consumedLessonsCount: all.length,
      consumedBySource,
      eventsEvaluatedCount: this.eventsEvaluatedCount,
      triggersDetectedCount: this.triggersDetectedCount,
      triggersReportedCount: this.triggersReportedCount,
      lastTriggeredAt: this.lastTriggeredAt,
      lastTriggeredLessonId: this.lastTriggeredLessonId,
      lastTriggeredLessonTitle: this.lastTriggeredLessonTitle,
      globalProfileWatched: this.globalProfileWatched,
      peerWorkspacesCount: (this.options.peerWorkspaces ?? []).length,
      remoteBridgeConnected: this.remoteBridgeConnected,
      recentConsumed: [...this.recentConsumed],
      recentTriggers: [...this.recentTriggers],
      statusFilePath: getLessonConsumerStatusPath(this.store)
    };
  }

  /**
   * Starts constant lesson consumption and live workspace activity trigger monitoring.
   */
  public async start(options: LessonConsumerOptions = {}): Promise<LessonConsumerStatus> {
    if (this.running) {
      this.stop();
    }

    const cfg = this.store.isInitialized() ? this.store.readConfig() : null;
    this.options = {
      ...options,
      pollIntervalMs: options.pollIntervalMs ?? cfg?.lessons?.pollIntervalMs ?? 250,
      consumeGlobalProfile: options.consumeGlobalProfile ?? cfg?.lessons?.consumeGlobalProfile ?? true,
      ingestExternalLessons: options.ingestExternalLessons ?? cfg?.lessons?.ingestExternalLessons ?? false,
      autoReportTriggers: options.autoReportTriggers ?? cfg?.lessons?.autoReportTriggers ?? true,
      minAutoTriggerScore: options.minAutoTriggerScore ?? cfg?.lessons?.minAutoTriggerScore ?? 40,
      triggerCooldownMs: options.triggerCooldownMs ?? cfg?.lessons?.triggerCooldownMs ?? 30_000,
      maxTriggersPerEvent: options.maxTriggersPerEvent ?? 3
    };

    if (options.onLessonConsumed) {
      this.consumeListeners.add(options.onLessonConsumed);
    }
    if (options.onLessonTriggered) {
      this.triggerListeners.add(options.onLessonTriggered);
    }

    this.cooldownByKey.clear();
    this.running = true;
    this.startedAt = new Date().toISOString();
    const headSeq = this.store.isInitialized() ? this.store.getHead().lastSeq : 0;
    this.lastEvaluatedSeq =
      options.startFromSeq !== undefined && Number.isFinite(options.startFromSeq)
        ? Math.max(0, Math.floor(options.startFromSeq))
        : headSeq;

    // 1. Immediate full initial consumption pass across workspace, core, global, peers, and Bridge
    await this.consumeNow();

    // 2. Attach real-time StreamTailWatcher on the local workspace stream
    const pollMs = Math.max(50, Math.floor(this.options.pollIntervalMs ?? 250));
    const persistent = Boolean(this.options.persistent);
    this.tailer = new StreamTailWatcher(this.store, {
      startFromSeq: this.lastEvaluatedSeq,
      pollIntervalMs: pollMs,
      persistent,
      verifyEventHash: true,
      onEvent: (ev) => this.handleIncomingStreamEvent(ev),
      onError: (err) => this.options.onError?.(err)
    });
    this.tailer.start();

    // 3. Watch global profile registry (~/.numberone/global-lessons.json)
    if (this.options.consumeGlobalProfile !== false) {
      this.attachGlobalProfileWatcher();
    }

    // 4. Periodic sync timer for global profile fallback + peer workspaces + local Bridge HTTP
    const externalPollMs = Math.max(100, pollMs);
    this.syncTimer = setInterval(() => {
      if (!this.running) return;
      if (this.options.consumeGlobalProfile !== false) {
        if (!this.globalDirWatcher) {
          this.attachGlobalProfileWatcher();
        }
        this.syncGlobalProfileLessons(false);
      }
      if ((this.options.peerWorkspaces?.length ?? 0) > 0) {
        this.syncPeerWorkspaceLessons(false);
      }
    }, externalPollMs);
    if (!persistent) {
      this.syncTimer.unref();
    }

    // 5. Optional HTTP/remote Bridge continuous polling timer
    if (this.options.bridgeHttpUrl || this.options.remoteBridge) {
      const remotePollMs = Math.max(
        250,
        Math.floor(this.options.remoteBridge?.pollIntervalMs ?? Math.max(1000, pollMs * 2))
      );
      this.remoteTimer = setInterval(() => {
        if (!this.running || this.remotePollInFlight) return;
        void this.pollBridgeLessonSources(false);
      }, remotePollMs);
      if (!persistent) {
        this.remoteTimer.unref();
      }
    }

    this.persistStatusSnapshot();
    return this.getStatus();
  }

  public stop(): void {
    this.running = false;
    this.globalProfileWatched = false;
    this.remoteBridgeConnected = false;

    if (this.tailer) {
      this.tailer.stop();
      this.tailer = null;
    }
    if (this.globalDirWatcher) {
      try {
        this.globalDirWatcher.close();
      } catch {
        // ignore
      }
      this.globalDirWatcher = null;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.remoteTimer) {
      clearInterval(this.remoteTimer);
      this.remoteTimer = null;
    }
    if (this.options.onLessonConsumed) {
      this.consumeListeners.delete(this.options.onLessonConsumed);
    }
    if (this.options.onLessonTriggered) {
      this.triggerListeners.delete(this.options.onLessonTriggered);
    }

    this.persistStatusSnapshot();
  }

  /**
   * Synchronously drains any pending local stream events immediately.
   */
  public flush(): StreamEvent[] {
    return this.tailer ? this.tailer.pollNow() : [];
  }

  /**
   * Forces an immediate consumption refresh across ALL configured lesson sources:
   * workspace stream, built-in core invariants, global profile registry, peer workspaces,
   * and optional local/remote Bridge endpoints.
   */
  public async consumeNow(overrideOptions?: {
    profileDir?: string;
    ingestExternalLessons?: boolean;
  }): Promise<LessonConsumeSyncResult> {
    const newlyConsumed: ConsumedLesson[] = [];
    const updated: ConsumedLesson[] = [];
    const ingestedEvents: StreamEvent[] = [];
    const sourcesChecked: string[] = [];
    const errors: string[] = [];

    const prevProfileDir = this.options.profileDir;
    const prevIngest = this.options.ingestExternalLessons;
    if (overrideOptions?.profileDir !== undefined) {
      this.options = { ...this.options, profileDir: overrideOptions.profileDir };
    }
    if (overrideOptions?.ingestExternalLessons !== undefined) {
      this.options = { ...this.options, ingestExternalLessons: overrideOptions.ingestExternalLessons };
    }

    try {
      // 1. Workspace lessons
      if (this.store.isInitialized()) {
        sourcesChecked.push('workspace');
        const state = this.replayEngine.getCurrentState();
        for (const l of Object.values(state.lessons)) {
          if (l.supersededBy) continue;
          const res = this.upsertConsumedLesson(
            { ...l, source: l.source ?? 'workspace', consumedAt: l.timestamp },
            false
          );
          if (res.kind === 'consumed') newlyConsumed.push(res.lesson);
          else if (res.kind === 'updated') updated.push(res.lesson);
        }
      }

      // 2. Built-in core institutional lessons
      sourcesChecked.push('core');
      for (const core of CORE_NUMBER_ONE_LESSONS) {
        const res = this.upsertConsumedLesson(
          { ...core, source: 'core', consumedAt: core.timestamp },
          false
        );
        if (res.kind === 'consumed') newlyConsumed.push(res.lesson);
        else if (res.kind === 'updated') updated.push(res.lesson);
      }

      // 3. Global profile registry
      if (this.options.consumeGlobalProfile !== false) {
        sourcesChecked.push('global-profile');
        const globalDelta = this.syncGlobalProfileLessons(true);
        newlyConsumed.push(...globalDelta.newlyConsumed);
        updated.push(...globalDelta.updated);
        ingestedEvents.push(...globalDelta.ingestedEvents);
      }

      // 4. Peer workspaces
      if ((this.options.peerWorkspaces?.length ?? 0) > 0) {
        sourcesChecked.push('peer-workspaces');
        const peerDelta = this.syncPeerWorkspaceLessons(true);
        newlyConsumed.push(...peerDelta.newlyConsumed);
        updated.push(...peerDelta.updated);
        ingestedEvents.push(...peerDelta.ingestedEvents);
      }

      // 5. Local StreamBridge HTTP and/or remote numberone-bridge
      if (this.options.bridgeHttpUrl || this.options.remoteBridge) {
        sourcesChecked.push('bridge');
        const bridgeDelta = await this.pollBridgeLessonSources(true);
        newlyConsumed.push(...bridgeDelta.newlyConsumed);
        updated.push(...bridgeDelta.updated);
        ingestedEvents.push(...bridgeDelta.ingestedEvents);
        errors.push(...bridgeDelta.errors);
      }
    } finally {
      if (overrideOptions?.profileDir !== undefined) {
        this.options = { ...this.options, profileDir: prevProfileDir };
      }
      if (overrideOptions?.ingestExternalLessons !== undefined) {
        this.options = { ...this.options, ingestExternalLessons: prevIngest };
      }
    }

    if (newlyConsumed.length > 0 || updated.length > 0) {
      this.lastConsumedAt = new Date().toISOString();
      this.persistStatusSnapshot();
    }

    return {
      totalConsumed: this.getConsumedLessons().length,
      newlyConsumed,
      updated,
      ingestedEvents,
      sourcesChecked,
      errors
    };
  }

  /**
   * Imperatively evaluates a single StreamEvent against the live consumed lesson catalog
   * and optionally reports triggered lessons (`lesson.applied`).
   */
  public evaluateEvent(
    event: StreamEvent,
    overrideOptions?: {
      autoReport?: boolean;
      minScore?: number;
      maxTriggers?: number;
      bypassCooldown?: boolean;
    }
  ): LessonTriggerNotification[] {
    if (!this.store.isInitialized()) return [];
    const state = this.replayEngine.getCurrentState();
    const consumed = this.getConsumedLessons();
    const triggers = evaluateEventAgainstLessons(this.store, state, event, consumed, {
      minScore: overrideOptions?.minScore ?? this.options.minAutoTriggerScore ?? 40,
      maxTriggers: overrideOptions?.maxTriggers ?? this.options.maxTriggersPerEvent ?? 3
    });

    this.eventsEvaluatedCount += 1;
    this.lastEvaluatedSeq = Math.max(this.lastEvaluatedSeq, event.seq);

    if (triggers.length === 0) return [];

    const shouldReport = overrideOptions?.autoReport ?? this.options.autoReportTriggers !== false;
    const cooldownMs = Math.max(0, this.options.triggerCooldownMs ?? 30_000);
    const nowMs = Date.now();
    const notifications: LessonTriggerNotification[] = [];

    for (const t of triggers) {
      const evLessonKey = `${event.id}::${t.lesson.id}`;
      if (
        this.reportedEventLessonKeys.has(evLessonKey) ||
        hasReportedLessonForTriggerEvent(state, event.id, t.lesson.id)
      ) {
        continue;
      }

      const dedupeTarget = event.affectedPaths[0] ?? event.type;
      const cooldownKey = `${t.lesson.id}::${t.surface}::${dedupeTarget}`;
      if (!overrideOptions?.bypassCooldown && cooldownMs > 0) {
        const lastMs = this.cooldownByKey.get(cooldownKey);
        if (lastMs !== undefined && nowMs - lastMs < cooldownMs) {
          continue;
        }
      }

      this.rememberEventLessonKey(evLessonKey);
      this.cooldownByKey.set(cooldownKey, nowMs);
      this.triggersDetectedCount += 1;

      let notification: LessonTriggerNotification;
      if (shouldReport) {
        const rawAgent =
          event.payload.agent && typeof event.payload.agent === 'object' && !Array.isArray(event.payload.agent)
            ? (event.payload.agent as { id?: unknown })
            : undefined;
        const rawTask =
          event.payload.taskStream &&
          typeof event.payload.taskStream === 'object' &&
          !Array.isArray(event.payload.taskStream)
            ? (event.payload.taskStream as { id?: unknown })
            : undefined;

        let reported: ReportLessonUsedResult;
        this.reportingInternally = true;
        try {
          reported = reportLessonUsed(this.store, this.replayEngine, {
            lesson: t.lesson,
            lessonSource: t.lesson.source,
            surface: t.surface,
            outcome: t.outcome,
            score: t.score,
            matchReasons: t.reasons,
            context: t.context,
            triggerEventId: event.id,
            triggerEventType: event.type,
            affectedPaths: event.affectedPaths,
            tags: ['auto-triggered', ...event.tags.slice(0, 6)],
            harness: this.options.harness ?? 'lesson-consumer',
            sessionId: event.sessionId,
            agentId: typeof rawAgent?.id === 'string' ? rawAgent.id : undefined,
            taskStreamId: typeof rawTask?.id === 'string' ? rawTask.id : undefined,
            syncLiveFeed: this.options.syncLiveFeed,
            pushToBridge: this.options.pushToBridge,
            bridgeUrl: this.options.remoteBridge?.bridgeUrl,
            allowPrivateHosts: this.options.allowPrivateHosts ?? this.options.remoteBridge?.allowPrivateHosts,
            profileDir: this.options.profileDir,
            extraLessons: this.getExtraLessons()
          });
        } finally {
          this.reportingInternally = false;
        }
        this.triggersReportedCount += 1;
        this.rememberEmittedAppliedEventId(reported.event.id);
        notification = {
          persisted: true,
          event: reported.event,
          usage: reported.usage,
          lesson: {
            ...t.lesson,
            appliedCount: reported.appliedCount,
            lastAppliedAt: reported.event.timestamp,
            lastAppliedEventId: reported.event.id,
            lastTriggerSurface: t.surface,
            lastTriggerOutcome: t.outcome
          },
          appliedCount: reported.appliedCount,
          sourceEvent: event
        };
      } else {
        const ts = new Date().toISOString();
        const syntheticUsage: LessonUsageRecord = {
          id: `luse_preview_${generateUlid()}`,
          eventId: event.id,
          seq: event.seq,
          timestamp: ts,
          lessonId: t.lesson.id,
          lessonTitle: t.lesson.title,
          lessonSource: t.lesson.source,
          surface: t.surface,
          outcome: t.outcome,
          score: t.score,
          matchReasons: t.reasons,
          context: t.context,
          triggerEventId: event.id,
          triggerEventType: event.type,
          harness: this.options.harness ?? 'lesson-consumer',
          sessionId: event.sessionId,
          actor: { kind: 'numberone', id: 'lesson-consumer', name: 'Number One Lesson Consumer' },
          affectedPaths: event.affectedPaths,
          tags: ['auto-triggered', 'preview']
        };
        notification = {
          persisted: false,
          usage: syntheticUsage,
          lesson: t.lesson,
          appliedCount: t.lesson.appliedCount,
          sourceEvent: event
        };
      }

      this.recordTriggerTelemetry(notification.usage);
      notifications.push(notification);
      this.emitTriggerNotification(notification);
    }

    if (notifications.length > 0) {
      this.persistStatusSnapshot();
    }

    return notifications;
  }

  /**
   * Notifies consumer listeners when a lesson trigger was recorded externally (e.g. `agent.reportLessonUsed`).
   */
  public notifyExternalTrigger(result: ReportLessonUsedResult): void {
    if (this.emittedAppliedEventIds.has(result.event.id)) {
      return;
    }
    this.rememberEmittedAppliedEventId(result.event.id);
    if (result.usage.triggerEventId) {
      this.rememberEventLessonKey(`${result.usage.triggerEventId}::${result.lesson.id}`);
    }
    this.triggersDetectedCount += 1;
    this.triggersReportedCount += 1;
    this.recordTriggerTelemetry(result.usage);
    const consumed: ConsumedLesson = {
      ...result.lesson,
      source: result.lessonSource,
      consumedAt: result.lesson.timestamp
    };
    this.consumedById.set(consumed.id, consumed);
    this.emitTriggerNotification({
      persisted: true,
      event: result.event,
      usage: result.usage,
      lesson: consumed,
      appliedCount: result.appliedCount
    });
    if (this.running) {
      this.persistStatusSnapshot();
    }
  }

  private handleIncomingStreamEvent(event: StreamEvent): void {
    if (!this.running) return;
    this.lastEvaluatedSeq = Math.max(this.lastEvaluatedSeq, event.seq);

    if (
      event.type === 'lesson.captured' ||
      event.type === 'lesson.verified' ||
      event.type === 'lesson.superseded' ||
      event.type === 'lesson.applied'
    ) {
      const state = this.replayEngine.getCurrentState();
      const lessonId =
        typeof event.payload.lessonId === 'string' && event.payload.lessonId
          ? event.payload.lessonId
          : event.id;

      if (event.type === 'lesson.superseded') {
        const existing = this.consumedById.get(lessonId);
        if (existing) {
          const next: ConsumedLesson = {
            ...existing,
            supersededBy:
              typeof event.payload.supersededBy === 'string'
                ? event.payload.supersededBy
                : event.id
          };
          this.consumedById.delete(lessonId);
          this.fingerprintById.delete(lessonId);
          this.emitConsumeEvent({
            action: 'superseded',
            lesson: next,
            source: next.source,
            timestamp: event.timestamp
          });
          this.persistStatusSnapshot();
        }
        return;
      }

      if (event.type === 'lesson.applied') {
        if (this.reportingInternally) {
          return;
        }
        const existingUsage = state.lessonUsages.find((u) => u.eventId === event.id);
        const alreadyEmitted = this.emittedAppliedEventIds.has(event.id);
        if (existingUsage) {
          this.recordTriggerTelemetry(existingUsage);
          if (existingUsage.triggerEventId) {
            this.rememberEventLessonKey(`${existingUsage.triggerEventId}::${lessonId}`);
          }
        }
        const nextCount =
          state.lessonUsageCounts &&
          isSafeRecordKey(lessonId) &&
          Object.prototype.hasOwnProperty.call(state.lessonUsageCounts, lessonId)
            ? state.lessonUsageCounts[lessonId]!
            : (this.consumedById.get(lessonId)?.appliedCount ?? 0) + 1;

        let resolvedConsumed = this.consumedById.get(lessonId);
        if (resolvedConsumed) {
          resolvedConsumed = {
            ...resolvedConsumed,
            appliedCount: nextCount,
            lastAppliedAt: event.timestamp,
            lastAppliedEventId: event.id,
            ...(existingUsage ? { lastTriggerSurface: existingUsage.surface, lastTriggerOutcome: existingUsage.outcome } : {})
          };
          this.consumedById.set(lessonId, resolvedConsumed);
        } else {
          const lookedUp = resolveLessonReference(
            this.store,
            state,
            { lessonId },
            { profileDir: this.options.profileDir, extraLessons: this.getExtraLessons() }
          );
          if (lookedUp) {
            resolvedConsumed = {
              ...lookedUp,
              appliedCount: nextCount,
              lastAppliedAt: event.timestamp,
              lastAppliedEventId: event.id
            };
            this.consumedById.set(lessonId, resolvedConsumed);
          }
        }

        if (!alreadyEmitted && existingUsage && resolvedConsumed) {
          this.rememberEmittedAppliedEventId(event.id);
          this.triggersDetectedCount += 1;
          this.triggersReportedCount += 1;
          this.emitTriggerNotification({
            persisted: true,
            event,
            usage: existingUsage,
            lesson: resolvedConsumed,
            appliedCount: nextCount
          });
          this.persistStatusSnapshot();
        }
        return;
      }

      if (isSafeRecordKey(lessonId) && Object.prototype.hasOwnProperty.call(state.lessons, lessonId)) {
        const rec = state.lessons[lessonId]!;
        if (!rec.supersededBy) {
          const res = this.upsertConsumedLesson(
            { ...rec, source: rec.source ?? 'workspace', consumedAt: event.timestamp },
            true
          );
          if (res.kind !== 'unchanged') {
            this.lastConsumedAt = new Date().toISOString();
            this.persistStatusSnapshot();
          }
        }
      }
      return;
    }

    // Re-entrancy guard while evaluating & optionally appending lesson.applied
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      this.evaluateEvent(event);
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.evaluating = false;
    }
  }

  private upsertConsumedLesson(
    lesson: ConsumedLesson,
    emitEvents: boolean
  ): { kind: 'consumed' | 'updated' | 'unchanged'; lesson: ConsumedLesson } {
    if (!this.consumedById.has(lesson.id)) {
      const incomingTitleKey = normalizeLessonKey(lesson.title);
      const incomingEventIds = new Set<string>([
        ...(lesson.eventId ? [lesson.eventId] : []),
        ...(lesson.sourceEventIds ?? [])
      ]);

      let matchedDuplicate: ConsumedLesson | undefined;
      for (const existing of this.consumedById.values()) {
        if (existing.supersededBy) continue;
        const sameEvent =
          (existing.eventId && incomingEventIds.has(existing.eventId)) ||
          (existing.sourceEventIds?.some((id) => incomingEventIds.has(id)) ?? false);
        const sameTitle =
          incomingTitleKey.length > 0 && normalizeLessonKey(existing.title) === incomingTitleKey;
        if (sameEvent || sameTitle) {
          matchedDuplicate = existing;
          break;
        }
      }

      if (matchedDuplicate) {
        // Authoritative workspace lesson replaces a prior lower-precedence external duplicate;
        // otherwise keep the existing lesson and skip inserting a duplicate copy.
        if (lesson.source === 'workspace' && matchedDuplicate.source !== 'workspace') {
          this.consumedById.delete(matchedDuplicate.id);
          this.externalById.delete(matchedDuplicate.id);
          this.fingerprintById.delete(matchedDuplicate.id);
        } else {
          return { kind: 'unchanged', lesson: matchedDuplicate };
        }
      }
    }

    const fp = lessonFingerprint(lesson);
    const prevFp = this.fingerprintById.get(lesson.id);
    if (prevFp === fp) {
      return { kind: 'unchanged', lesson: this.consumedById.get(lesson.id) ?? lesson };
    }

    const kind: 'consumed' | 'updated' = prevFp === undefined ? 'consumed' : 'updated';
    this.consumedById.set(lesson.id, lesson);
    this.fingerprintById.set(lesson.id, fp);

    if (lesson.source !== 'workspace') {
      this.externalById.set(lesson.id, lesson);
    }

    if (kind === 'consumed') {
      this.recentConsumed.push({
        lessonId: lesson.id,
        title: lesson.title,
        source: lesson.source,
        consumedAt: lesson.consumedAt
      });
      if (this.recentConsumed.length > 50) {
        this.recentConsumed.splice(0, this.recentConsumed.length - 50);
      }
    }

    if (emitEvents) {
      this.emitConsumeEvent({
        action: kind,
        lesson,
        source: lesson.source,
        timestamp: new Date().toISOString()
      });
    }

    return { kind, lesson };
  }

  private maybeIngestExternalLesson(lesson: ConsumedLesson): StreamEvent | null {
    if (!this.options.ingestExternalLessons || !this.store.isInitialized()) return null;
    if (lesson.source === 'workspace' || lesson.source === 'core') return null;

    const state = this.replayEngine.getCurrentState();
    const targetTitleKey = normalizeLessonKey(lesson.title);
    const alreadyExists = Object.values(state.lessons).some(
      (l) => !l.supersededBy && (l.id === lesson.id || normalizeLessonKey(l.title) === targetTitleKey)
    );
    if (alreadyExists) return null;

    const appended = this.store.append({
      type: 'lesson.captured',
      actor: { kind: 'external-sync', id: 'lesson-consumer', name: 'Number One Lesson Consumer' },
      harness: this.options.harness ?? 'lesson-consumer',
      summary: `Consumed external lesson (${lesson.source}): ${lesson.title}`,
      affectedPaths: lesson.affectedPaths,
      tags: Array.from(new Set(['lesson', 'consumed', `source:${lesson.source}`, ...lesson.tags])),
      payload: {
        lessonId: lesson.id,
        lessonSource: lesson.source,
        title: lesson.title,
        problem: lesson.problem,
        rootCause: lesson.rootCause,
        resolution: lesson.resolution,
        preventionRule: lesson.preventionRule,
        failedApproaches: lesson.failedApproaches,
        errorSignatures: lesson.errorSignatures,
        severity: lesson.severity,
        verified: false,
        ...(lesson.sourceWorkspace ? { sourceWorkspace: lesson.sourceWorkspace } : {}),
        ...(lesson.sourceBridgeUrl ? { sourceBridgeUrl: lesson.sourceBridgeUrl } : {})
      }
    });

    if (this.options.syncLiveFeed !== false) {
      try {
        syncBridgeLiveFeedFiles(this.store, this.replayEngine.getCurrentState());
      } catch {
        // non-fatal
      }
    }
    return appended;
  }

  private attachGlobalProfileWatcher(): void {
    if (this.globalDirWatcher || !this.running) return;
    let profileDir: string;
    try {
      profileDir = resolveProfileDir(this.options.profileDir);
    } catch {
      return;
    }
    try {
      const st = fs.lstatSync(profileDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      const watcher = fs.watch(profileDir, { persistent: Boolean(this.options.persistent) }, (_ev, filename) => {
        if (!this.running) return;
        const name = filename ? filename.toString() : '';
        if (name && name !== 'global-lessons.json') return;
        this.syncGlobalProfileLessons(false);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        if (this.globalDirWatcher === watcher) {
          this.globalDirWatcher = null;
          this.globalProfileWatched = false;
        }
      });
      this.globalDirWatcher = watcher;
      this.globalProfileWatched = true;
    } catch {
      this.globalProfileWatched = false;
    }
  }

  private syncGlobalProfileLessons(forceRead: boolean): {
    newlyConsumed: ConsumedLesson[];
    updated: ConsumedLesson[];
    ingestedEvents: StreamEvent[];
  } {
    const newlyConsumed: ConsumedLesson[] = [];
    const updated: ConsumedLesson[] = [];
    const ingestedEvents: StreamEvent[] = [];

    let profileDir: string;
    try {
      profileDir = resolveProfileDir(this.options.profileDir);
    } catch {
      return { newlyConsumed, updated, ingestedEvents };
    }

    const regPath = path.join(profileDir, 'global-lessons.json');
    try {
      const st = fs.lstatSync(regPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { newlyConsumed, updated, ingestedEvents };
      }
      const sig = `${st.mtimeMs}:${st.size}`;
      if (!forceRead && sig === this.lastGlobalSignature) {
        return { newlyConsumed, updated, ingestedEvents };
      }
      this.lastGlobalSignature = sig;
    } catch {
      return { newlyConsumed, updated, ingestedEvents };
    }

    const reg = readGlobalLessonRegistry(this.options.profileDir);
    if (!reg) return { newlyConsumed, updated, ingestedEvents };

    const emitEvents = this.running && !forceRead;
    for (const entry of reg.lessons) {
      const rec = globalEntryToLessonRecord(entry);
      const consumed: ConsumedLesson = {
        ...rec,
        source: 'global',
        consumedAt: entry.updatedAt,
        ...(entry.sourceWorkspace ? { sourceWorkspace: entry.sourceWorkspace } : {})
      };
      const res = this.upsertConsumedLesson(consumed, emitEvents);
      if (res.kind === 'consumed') {
        newlyConsumed.push(res.lesson);
        const ing = this.maybeIngestExternalLesson(res.lesson);
        if (ing) ingestedEvents.push(ing);
      } else if (res.kind === 'updated') {
        updated.push(res.lesson);
      }
    }

    if ((newlyConsumed.length > 0 || updated.length > 0) && emitEvents) {
      this.lastConsumedAt = new Date().toISOString();
      if (this.options.syncLiveFeed !== false && this.store.isInitialized()) {
        try {
          syncBridgeLiveFeedFiles(this.store, this.replayEngine.getCurrentState());
        } catch {
          // non-fatal
        }
      }
      this.persistStatusSnapshot();
    }

    return { newlyConsumed, updated, ingestedEvents };
  }

  private syncPeerWorkspaceLessons(forceRead: boolean): {
    newlyConsumed: ConsumedLesson[];
    updated: ConsumedLesson[];
    ingestedEvents: StreamEvent[];
  } {
    const newlyConsumed: ConsumedLesson[] = [];
    const updated: ConsumedLesson[] = [];
    const ingestedEvents: StreamEvent[] = [];

    const selfRoot = path.resolve(this.store.workspaceRoot);
    const emitEvents = this.running && !forceRead;

    for (const rawPeer of this.options.peerWorkspaces ?? []) {
      const peerRoot = path.resolve(rawPeer);
      if (peerRoot === selfRoot) continue;
      const peerStore = new StreamStore(peerRoot);
      if (!peerStore.isInitialized()) continue;

      let headSeq: number;
      try {
        headSeq = peerStore.getHead().lastSeq;
      } catch {
        continue;
      }
      if (!forceRead && this.peerLastSeq.get(peerRoot) === headSeq) {
        continue;
      }
      this.peerLastSeq.set(peerRoot, headSeq);

      try {
        const peerReplay = new ReplayEngine(peerStore);
        const peerState = peerReplay.getCurrentState();
        for (const l of Object.values(peerState.lessons)) {
          if (l.supersededBy) continue;
          const consumed: ConsumedLesson = {
            ...l,
            source: 'bridge',
            consumedAt: l.timestamp,
            sourceWorkspace: peerRoot
          };
          const res = this.upsertConsumedLesson(consumed, emitEvents);
          if (res.kind === 'consumed') {
            newlyConsumed.push(res.lesson);
            const ing = this.maybeIngestExternalLesson(res.lesson);
            if (ing) ingestedEvents.push(ing);
          } else if (res.kind === 'updated') {
            updated.push(res.lesson);
          }
        }
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if ((newlyConsumed.length > 0 || updated.length > 0) && emitEvents) {
      this.lastConsumedAt = new Date().toISOString();
      this.persistStatusSnapshot();
    }

    return { newlyConsumed, updated, ingestedEvents };
  }

  private async pollBridgeLessonSources(forceRead: boolean): Promise<{
    newlyConsumed: ConsumedLesson[];
    updated: ConsumedLesson[];
    ingestedEvents: StreamEvent[];
    errors: string[];
  }> {
    const newlyConsumed: ConsumedLesson[] = [];
    const updated: ConsumedLesson[] = [];
    const ingestedEvents: StreamEvent[] = [];
    const errors: string[] = [];

    if (process.env.N1_OFFLINE === '1') {
      return { newlyConsumed, updated, ingestedEvents, errors };
    }

    this.remotePollInFlight = true;
    const emitEvents = this.running && !forceRead;
    const allowPrivate =
      this.options.allowPrivateHosts === true ||
      this.options.remoteBridge?.allowPrivateHosts === true ||
      process.env.N1_ALLOW_PRIVATE_HOSTS === '1';

    try {
      // A. Local/Peer StreamBridge HTTP `GET /lessons`
      if (this.options.bridgeHttpUrl?.trim()) {
        const normalized = normalizeBridgeUrl(this.options.bridgeHttpUrl.trim());
        if (normalized) {
          const base = stripTrailingSlashes(normalized);
          try {
            const headers: Record<string, string> = { Accept: 'application/json' };
            const httpToken = this.options.bridgeHttpToken?.trim();
            if (httpToken) {
              headers.Authorization = `Bearer ${httpToken}`;
            }
            const res = await resilientFetch(`${base}/lessons`, {
              method: 'GET',
              headers,
              timeoutMs: 5_000,
              allowPrivateHosts: allowPrivate,
              requireHttps: !allowPrivate
            });
            if (res.status >= 200 && res.status < 300) {
              const rawText = await readResponseTextBounded(res, 2_000_000, 5_000);
              const data = JSON.parse(rawText) as { lessons?: Array<Record<string, unknown>> };
              this.remoteBridgeConnected = true;
              for (const raw of Array.isArray(data.lessons) ? data.lessons : []) {
                if (
                  !raw ||
                  typeof raw !== 'object' ||
                  Array.isArray(raw) ||
                  typeof raw.id !== 'string' ||
                  typeof raw.title !== 'string' ||
                  raw.supersededBy
                ) {
                  continue;
                }
                const cleanId = redactSecrets(raw.id.trim()).slice(0, 160);
                const cleanTitle = redactSecrets(raw.title.trim()).slice(0, 240);
                if (!cleanId || !cleanTitle || !isSafeRecordKey(cleanId)) continue;
                const toStrArr = (v: unknown, max: number): string[] =>
                  Array.isArray(v)
                    ? v
                        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                        .map((item) => redactSecrets(item.trim()).slice(0, 300))
                        .slice(0, max)
                    : [];
                const sev = raw.severity;
                const severity: LessonRecord['severity'] =
                  sev === 'low' || sev === 'medium' || sev === 'high' || sev === 'critical'
                    ? sev
                    : 'medium';
                const consumed: ConsumedLesson = {
                  id: cleanId,
                  eventId: typeof raw.eventId === 'string' ? raw.eventId.slice(0, 160) : cleanId,
                  seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0,
                  timestamp:
                    typeof raw.timestamp === 'string' ? raw.timestamp : new Date().toISOString(),
                  title: cleanTitle,
                  problem:
                    typeof raw.problem === 'string'
                      ? redactSecrets(raw.problem).slice(0, 1000)
                      : cleanTitle,
                  rootCause:
                    typeof raw.rootCause === 'string'
                      ? redactSecrets(raw.rootCause).slice(0, 1000)
                      : 'Consumed from peer StreamBridge',
                  failedApproaches: toStrArr(raw.failedApproaches, 20),
                  resolution:
                    typeof raw.resolution === 'string'
                      ? redactSecrets(raw.resolution).slice(0, 1000)
                      : '',
                  preventionRule:
                    typeof raw.preventionRule === 'string' && raw.preventionRule.trim()
                      ? redactSecrets(raw.preventionRule).slice(0, 1000)
                      : cleanTitle,
                  errorSignatures: toStrArr(raw.errorSignatures, 20),
                  affectedPaths: toStrArr(raw.affectedPaths, 40),
                  tags: Array.from(new Set(['bridge-consumed', ...toStrArr(raw.tags, 24)])),
                  severity,
                  verified: Boolean(raw.verified),
                  appliedCount:
                    typeof raw.appliedCount === 'number' && Number.isFinite(raw.appliedCount)
                      ? Math.max(0, Math.floor(raw.appliedCount))
                      : 0,
                  source: 'bridge',
                  consumedAt: new Date().toISOString(),
                  sourceBridgeUrl: base,
                  sourceEventIds: toStrArr(raw.sourceEventIds, 20)
                };
                const up = this.upsertConsumedLesson(consumed, emitEvents);
                if (up.kind === 'consumed') {
                  newlyConsumed.push(up.lesson);
                  const ing = this.maybeIngestExternalLesson(up.lesson);
                  if (ing) ingestedEvents.push(ing);
                } else if (up.kind === 'updated') {
                  updated.push(up.lesson);
                }
              }
            } else {
              errors.push(`StreamBridge HTTP /lessons returned HTTP ${res.status}`);
            }
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            errors.push(`StreamBridge HTTP poll failed: ${msg}`);
            this.options.onError?.(new Error(msg));
          }
        }
      }

      // B. Remote `numberone-bridge` control plane `GET /api/v1/events`
      if (this.options.remoteBridge?.bridgeUrl?.trim()) {
        const remote = this.options.remoteBridge;
        const normalized = normalizeBridgeUrl(remote.bridgeUrl.trim());
        if (normalized) {
          const base = stripTrailingSlashes(normalized);
          const sinceParam =
            this.remoteLastBridgeSeq > 0
              ? `?sinceSeq=${this.remoteLastBridgeSeq + 1}&type=stream.event.ingested&limit=200`
              : '?type=stream.event.ingested&limit=200';
          const resolvedRemoteAuth = resolveStoredBridgeAuth({
            bridgeUrl: base,
            token: remote.token,
            principal: remote.principal,
            allowPrivateHosts: allowPrivate || remote.allowPrivateHosts,
            profileDir: this.options.profileDir
          });
          const remoteAllowPrivate = allowPrivate || resolvedRemoteAuth.allowPrivateHosts;
          try {
            const res = await resilientFetch(`${base}/api/v1/events${sinceParam}`, {
              method: 'GET',
              headers: buildRemoteAuthHeaders(remote, this.options.profileDir),
              timeoutMs: remote.timeoutMs ?? 8_000,
              allowPrivateHosts: remoteAllowPrivate,
              requireHttps: !remoteAllowPrivate
            });
            if (res.status >= 200 && res.status < 300) {
              const rawText = await readResponseTextBounded(res, 16_000_000, remote.timeoutMs ?? 8_000);
              const parsed = JSON.parse(rawText) as { events?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
              const events = Array.isArray(parsed) ? parsed : Array.isArray(parsed.events) ? parsed.events : [];
              this.remoteBridgeConnected = true;

              for (const ev of events) {
                const seq =
                  typeof ev.globalSeq === 'number'
                    ? ev.globalSeq
                    : typeof ev.seq === 'number'
                      ? ev.seq
                      : 0;
                if (seq > this.remoteLastBridgeSeq) this.remoteLastBridgeSeq = seq;
                if (ev.type !== 'stream.event.ingested') continue;
                const payload =
                  ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
                    ? (ev.payload as Record<string, unknown>)
                    : null;
                if (!payload || payload.sourceType !== 'lesson.captured') continue;

                const sourceEventId =
                  typeof payload.sourceEventId === 'string' && payload.sourceEventId
                    ? payload.sourceEventId
                    : typeof ev.id === 'string'
                      ? ev.id
                      : `bridge-lesson-${seq}`;
                const summary = typeof payload.summary === 'string' ? payload.summary : 'Remote Bridge Lesson';
                const cleanTitle = summary.startsWith('Lesson: ') ? summary.slice(8).trim() : summary;
                const tags = Array.isArray(payload.tags)
                  ? payload.tags.filter((t): t is string => typeof t === 'string')
                  : ['bridge-lesson'];
                const affectedPaths = Array.isArray(payload.affectedPaths)
                  ? payload.affectedPaths.filter((p): p is string => typeof p === 'string')
                  : [];

                const consumed: ConsumedLesson = {
                  id: `bridge-${sourceEventId}`,
                  eventId: sourceEventId,
                  seq: typeof payload.sourceSeq === 'number' ? payload.sourceSeq : 0,
                  timestamp:
                    typeof payload.sourceTimestamp === 'string'
                      ? payload.sourceTimestamp
                      : typeof ev.timestamp === 'string'
                        ? ev.timestamp
                        : new Date().toISOString(),
                  title: redactSecrets(cleanTitle).slice(0, 240),
                  problem: redactSecrets(summary).slice(0, 1000),
                  rootCause: 'Consumed from remote NumberOne Bridge',
                  failedApproaches: [],
                  resolution: redactSecrets(summary).slice(0, 1000),
                  preventionRule: redactSecrets(summary).slice(0, 1000),
                  errorSignatures: [],
                  affectedPaths,
                  tags: Array.from(new Set(['bridge-consumed', ...tags])),
                  severity: 'medium',
                  verified: false,
                  appliedCount: 0,
                  source: 'bridge',
                  consumedAt: new Date().toISOString(),
                  sourceBridgeUrl: base,
                  sourceEventIds: [sourceEventId]
                };

                const up = this.upsertConsumedLesson(consumed, emitEvents);
                if (up.kind === 'consumed') {
                  newlyConsumed.push(up.lesson);
                  const ing = this.maybeIngestExternalLesson(up.lesson);
                  if (ing) ingestedEvents.push(ing);
                } else if (up.kind === 'updated') {
                  updated.push(up.lesson);
                }
              }
            } else {
              errors.push(`Remote Bridge /api/v1/events returned HTTP ${res.status}`);
            }
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            errors.push(`Remote Bridge lesson poll failed: ${msg}`);
            this.options.onError?.(new Error(msg));
          }
        }
      }
    } finally {
      this.remotePollInFlight = false;
    }

    if ((newlyConsumed.length > 0 || updated.length > 0) && emitEvents) {
      this.lastConsumedAt = new Date().toISOString();
      this.persistStatusSnapshot();
    }

    return { newlyConsumed, updated, ingestedEvents, errors };
  }

  private rememberEventLessonKey(key: string): void {
    this.reportedEventLessonKeys.add(key);
    if (this.reportedEventLessonKeys.size > 2000) {
      const oldest = this.reportedEventLessonKeys.values().next().value;
      if (oldest !== undefined) {
        this.reportedEventLessonKeys.delete(oldest);
      }
    }
  }

  private rememberEmittedAppliedEventId(eventId: string): void {
    this.emittedAppliedEventIds.add(eventId);
    if (this.emittedAppliedEventIds.size > 2000) {
      const oldest = this.emittedAppliedEventIds.values().next().value;
      if (oldest !== undefined) {
        this.emittedAppliedEventIds.delete(oldest);
      }
    }
  }

  private recordTriggerTelemetry(usage: LessonUsageRecord): void {
    this.lastTriggeredAt = usage.timestamp;
    this.lastTriggeredLessonId = usage.lessonId;
    this.lastTriggeredLessonTitle = usage.lessonTitle;
    if (!this.recentTriggers.some((u) => u.eventId === usage.eventId)) {
      this.recentTriggers.push(usage);
      if (this.recentTriggers.length > 50) {
        this.recentTriggers.splice(0, this.recentTriggers.length - 50);
      }
    }
  }

  private emitConsumeEvent(event: LessonConsumeEvent): void {
    for (const fn of Array.from(this.consumeListeners)) {
      try {
        fn(event);
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private emitTriggerNotification(notification: LessonTriggerNotification): void {
    for (const fn of Array.from(this.triggerListeners)) {
      try {
        fn(notification);
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private persistStatusSnapshot(): void {
    if (this.options.persistStatus === false) return;
    if (!this.store.isInitialized()) return;
    try {
      ensureDir(this.store.bridgeDir, 0o700);
      const statusPath = getLessonConsumerStatusPath(this.store);
      if (!isWritablePathConfinedToRoot(this.store.bridgeDir, statusPath)) return;
      atomicWriteJsonSync(statusPath, { schemaVersion: 1, ...this.getStatus() }, 0o600);
    } catch {
      // Non-fatal status snapshot persistence
    }
  }
}
