import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AuthorityEngine } from '../core/authority-engine.js';
import { getInstitutionalLessons } from '../core/core-lessons.js';
import { hashObject, sha256Hex } from '../core/hash.js';
import { LessonEngine } from '../core/lesson-engine.js';
import { buildLessonUsageReport } from '../core/lesson-usage.js';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import {
  buildBridgeBootstrapManifest,
  getBridgeManifestPath,
  readBridgeBootstrapManifest,
  writeBridgeBootstrapManifest
} from '../core/tenant.js';
import {
  AgentRecord,
  DirectiveRecord,
  LESSON_SOURCE_KINDS,
  LESSON_TRIGGER_OUTCOMES,
  LESSON_TRIGGER_SURFACES,
  LessonRecord,
  LessonSourceKind,
  LessonTriggerOutcome,
  LessonTriggerSurface,
  LessonUsageRecord,
  PromptTraceRecord,
  ReleaseRecord,
  StreamEvent,
  TaskStreamRecord,
  WorkspaceProjection
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import { readProcStartTicks } from '../utils/lock.js';
import { redactSecrets } from '../utils/redactor.js';
import {
  isPresenceProcessAlive,
  listLiveHarnessPresences,
  removeHarnessPresence,
  writeHarnessPresence
} from './presence.js';
import {
  announceNumberOneRelease,
  ReleaseUpdateMonitor,
  ReleaseUpdateMonitorOptions
} from './release-monitor.js';
import { maybeAutoPushToRemoteBridge } from './remote-bridge-sync.js';
import {
  getInstalledNumberOneVersion,
  getInstalledPackageName,
  isNewerVersion,
  rebuildFromAlphabet
} from './semver.js';
import { StreamTailWatcher } from './stream-tailer.js';
import {
  AgentPropagationAction,
  BRIDGE_TOPICS,
  BridgeClientInfo,
  BridgeEndpointRecord,
  BridgeEndpointRecordSchema,
  BridgeEnvelope,
  BridgeSubscriberOptions,
  BridgeTopic,
  BridgeWireClientMessageSchema,
  BridgeWireServerMessage,
  DirectivePropagationAction,
  LessonPropagationAction,
  PropagatedReleaseInfo,
  ReleaseManifestSchema,
  ReleasePropagationAction,
  BridgeStatus,
  TaskStreamPropagationAction
} from './types.js';

const DEFAULT_SUBSCRIBED_TOPICS: BridgeTopic[] = ['lessons', 'updates'];
const MAX_SOCKET_LINE_BYTES = 256 * 1024;
const MAX_HTTP_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_CLIENTS = 128;

export interface StreamBridgeOptions {
  /** Enable Unix domain socket / named pipe IPC server (default true). */
  enableSocket?: boolean;
  /** Override Unix socket path or named pipe. */
  socketPath?: string;
  /** Optional loopback HTTP + SSE server configuration. */
  http?: {
    enabled: boolean;
    host?: string;
    port?: number;
    allowRemoteBind?: boolean;
    authToken?: string;
  };
  /** Event store fallback poll interval in ms alongside fs.watch (default 250). */
  pollIntervalMs?: number;
  /** Whether bridge sockets/timers keep the Node.js event loop alive (default false for embedded use, true for daemon). */
  persistent?: boolean;
  /** Automatically update `.numberone/bridge/live-lessons.json`, `live-updates.json`, and `feed.md` (default true). */
  syncLiveFeed?: boolean;
  /** Optional continuous upstream Number One release watcher configuration. */
  releaseWatch?: ReleaseUpdateMonitorOptions & { enabled?: boolean };
  /** Heartbeat interval for SSE/socket connections in ms (default 30_000). */
  heartbeatIntervalMs?: number;
  /** Maximum concurrent network/IPC subscribers (default 128). */
  maxClients?: number;
  /** Optional error callback for non-fatal watcher/transport diagnostics. */
  onError?: (err: Error) => void;
}

interface InternalSubscriber {
  info: BridgeClientInfo;
  topics: Set<BridgeTopic>;
  tags: Set<string>;
  pathPrefixes: string[];
  excludeSelfHarness: boolean;
  deliver: (envelope: BridgeEnvelope) => void;
  heartbeat?: () => void;
  close?: () => void;
}

export function getBridgeLiveFeedPaths(store: StreamStore): {
  lessonsJson: string;
  updatesJson: string;
  promptsJson: string;
  agentsJson: string;
  tasksJson: string;
  feedMarkdown: string;
} {
  return {
    lessonsJson: path.join(store.bridgeDir, 'live-lessons.json'),
    updatesJson: path.join(store.bridgeDir, 'live-updates.json'),
    promptsJson: path.join(store.bridgeDir, 'live-prompts.json'),
    agentsJson: path.join(store.bridgeDir, 'live-agents.json'),
    tasksJson: path.join(store.bridgeDir, 'live-tasks.json'),
    feedMarkdown: path.join(store.bridgeDir, 'feed.md')
  };
}

export function getBridgeEndpointPath(store: StreamStore): string {
  return path.join(store.bridgeDir, 'endpoint.json');
}

export function resolveDefaultSocketPath(store: StreamStore): string {
  const hash = sha256Hex(store.workspaceRoot).slice(0, 16);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\n1-bridge-${hash}`;
  }
  const preferred = path.join(store.bridgeDir, 'bridge.sock');
  // POSIX sockaddr_un sun_path is capped at 104 bytes (macOS) / 108 bytes (Linux)
  if (Buffer.byteLength(preferred, 'utf8') <= 100) {
    return preferred;
  }
  return path.join(os.tmpdir(), `n1b-${hash}.sock`);
}

export function readLiveBridgeEndpoint(store: StreamStore): BridgeEndpointRecord | null {
  const endpointPath = getBridgeEndpointPath(store);
  const raw = readJsonSafe<unknown>(endpointPath, 64_000, store.bridgeDir);
  if (!raw) return null;
  const parsed = BridgeEndpointRecordSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (!isPresenceProcessAlive(parsed.data)) {
    return null;
  }
  return parsed.data;
}

function hasPromptTracePayload(event: StreamEvent): boolean {
  if (event.type !== 'chat.turn') return false;
  const p = event.payload ?? {};
  return Boolean(
    (typeof p.input === 'string' && p.input.trim().length > 0) ||
      (typeof p.prompt === 'string' && p.prompt.trim().length > 0) ||
      (typeof p.inference === 'string' && p.inference.trim().length > 0) ||
      (typeof p.thinking === 'string' && p.thinking.trim().length > 0) ||
      (typeof p.output === 'string' && p.output.trim().length > 0) ||
      (typeof p.response === 'string' && p.response.trim().length > 0)
  );
}

function classifyAgentAction(event: StreamEvent): AgentPropagationAction {
  const rawAgent =
    event.payload.agent && typeof event.payload.agent === 'object' && !Array.isArray(event.payload.agent)
      ? (event.payload.agent as Record<string, unknown>)
      : null;
  const st = typeof rawAgent?.status === 'string' ? rawAgent.status : '';
  if (event.type === 'exec.crashed' || st === 'crashed') return 'crashed';
  if (event.type === 'exec.failed' || st === 'failed') return 'failed';
  if (event.type === 'exec.completed' || st === 'completed' || st === 'stopped') return 'completed';
  if (
    event.type === 'exec.started' ||
    event.type === 'harness.switched' ||
    event.payload.action === 'agent.spawned' ||
    st === 'starting'
  ) {
    return 'spawned';
  }
  return 'updated';
}

function classifyTaskAction(event: StreamEvent): TaskStreamPropagationAction {
  const rawTask =
    event.payload.taskStream &&
    typeof event.payload.taskStream === 'object' &&
    !Array.isArray(event.payload.taskStream)
      ? (event.payload.taskStream as Record<string, unknown>)
      : null;
  const phase = typeof rawTask?.phase === 'string' ? rawTask.phase : '';
  const st = typeof rawTask?.status === 'string' ? rawTask.status : '';
  if (event.type === 'exec.crashed' || phase === 'crash' || st === 'crashed') return 'crashed';
  if (event.type === 'exec.failed' || phase === 'fail' || st === 'failed') return 'failed';
  if (event.type === 'exec.completed' || phase === 'complete' || st === 'completed' || st === 'cancelled') {
    return 'completed';
  }
  if (event.type === 'exec.started' || event.type === 'harness.switched' || phase === 'spawn') {
    return 'started';
  }
  if (phase === 'output') return 'output';
  return 'progress';
}

function hasAgentPayload(event: StreamEvent): boolean {
  const raw = event.payload.agent;
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof (raw as { id?: unknown }).id === 'string' &&
      (raw as { id: string }).id.length > 0
  );
}

function hasTaskStreamPayload(event: StreamEvent): boolean {
  const raw = event.payload.taskStream;
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof (raw as { id?: unknown }).id === 'string' &&
      (raw as { id: string }).id.length > 0
  );
}

function classifyEventTopic(event: StreamEvent): {
  topic: BridgeTopic;
  lessonAction?: LessonPropagationAction;
  releaseAction?: ReleasePropagationAction;
  directiveAction?: DirectivePropagationAction;
  agentAction?: AgentPropagationAction;
  taskAction?: TaskStreamPropagationAction;
} {
  const hasAgent = hasAgentPayload(event);
  const hasTask = hasTaskStreamPayload(event);
  const agentAction = hasAgent ? classifyAgentAction(event) : undefined;
  const taskAction = hasTask ? classifyTaskAction(event) : undefined;

  switch (event.type) {
    case 'lesson.captured':
      return { topic: 'lessons', lessonAction: 'captured', agentAction, taskAction };
    case 'lesson.verified':
      return { topic: 'lessons', lessonAction: 'verified', agentAction, taskAction };
    case 'lesson.applied':
      return { topic: 'lessons', lessonAction: 'applied', agentAction, taskAction };
    case 'lesson.superseded':
      return { topic: 'lessons', lessonAction: 'superseded', agentAction, taskAction };
    case 'release.published':
      return { topic: 'updates', releaseAction: 'available', agentAction, taskAction };
    case 'release.applied':
      return { topic: 'updates', releaseAction: 'applied', agentAction, taskAction };
    case 'directive.issued':
      return { topic: 'directives', directiveAction: 'issued', agentAction, taskAction };
    case 'directive.superseded':
      return { topic: 'directives', directiveAction: 'superseded', agentAction, taskAction };
    case 'chat.turn':
      if (hasPromptTracePayload(event)) {
        return { topic: 'prompts', agentAction, taskAction };
      }
      if (hasTask) {
        return { topic: 'tasks', agentAction, taskAction };
      }
      if (hasAgent) {
        return { topic: 'agents', agentAction };
      }
      return { topic: 'stream' };
    default:
      if (hasTask) {
        return { topic: 'tasks', agentAction, taskAction };
      }
      if (hasAgent) {
        return { topic: 'agents', agentAction };
      }
      return { topic: 'stream' };
  }
}

const VALID_LESSON_SOURCES = new Set<string>(LESSON_SOURCE_KINDS);
const VALID_LESSON_SURFACES = new Set<string>(LESSON_TRIGGER_SURFACES);
const VALID_LESSON_OUTCOMES = new Set<string>(LESSON_TRIGGER_OUTCOMES);

function extractLessonFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): LessonRecord | undefined {
  const p = event.payload;
  const lessonId = typeof p.lessonId === 'string' && p.lessonId ? p.lessonId : event.id;
  if (state && Object.prototype.hasOwnProperty.call(state.lessons, lessonId)) {
    return state.lessons[lessonId];
  }
  const usageCount =
    state?.lessonUsageCounts && Object.prototype.hasOwnProperty.call(state.lessonUsageCounts, lessonId)
      ? state.lessonUsageCounts[lessonId]!
      : event.type === 'lesson.applied'
        ? 1
        : 0;
  const institutional = getInstitutionalLessons().find((l) => l.id === lessonId);
  if (institutional) {
    return {
      ...institutional,
      appliedCount: Math.max(institutional.appliedCount, usageCount)
    };
  }
  if (event.type === 'lesson.applied') {
    const sev = p.severity;
    const severity: LessonRecord['severity'] =
      sev === 'low' || sev === 'medium' || sev === 'high' || sev === 'critical' ? sev : 'medium';
    return {
      id: lessonId,
      eventId: event.id,
      seq: event.seq,
      timestamp: event.timestamp,
      title: typeof p.lessonTitle === 'string' && p.lessonTitle ? p.lessonTitle : event.summary,
      problem: typeof p.problem === 'string' ? p.problem : event.summary,
      rootCause: typeof p.rootCause === 'string' ? p.rootCause : 'Institutional lesson',
      failedApproaches: [],
      resolution: typeof p.resolution === 'string' ? p.resolution : '',
      preventionRule:
        typeof p.preventionRule === 'string' && p.preventionRule ? p.preventionRule : event.summary,
      errorSignatures: [],
      affectedPaths: event.affectedPaths,
      tags: event.tags,
      severity,
      verified: Boolean(p.verified),
      appliedCount: usageCount,
      sourceEventIds: []
    };
  }
  if (event.type !== 'lesson.captured') return undefined;
  const sev = p.severity;
  const severity: LessonRecord['severity'] =
    sev === 'low' || sev === 'medium' || sev === 'high' || sev === 'critical' ? sev : 'medium';
  return {
    id: lessonId,
    eventId: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    title: typeof p.title === 'string' ? p.title : event.summary,
    problem: typeof p.problem === 'string' ? p.problem : event.summary,
    rootCause: typeof p.rootCause === 'string' ? p.rootCause : 'Recorded from workspace stream',
    failedApproaches: Array.isArray(p.failedApproaches)
      ? p.failedApproaches.filter((x): x is string => typeof x === 'string')
      : [],
    resolution: typeof p.resolution === 'string' ? p.resolution : '',
    preventionRule:
      typeof p.preventionRule === 'string'
        ? p.preventionRule
        : typeof p.resolution === 'string'
          ? p.resolution
          : event.summary,
    errorSignatures: Array.isArray(p.errorSignatures)
      ? p.errorSignatures.filter((x): x is string => typeof x === 'string')
      : [],
    affectedPaths: event.affectedPaths,
    tags: event.tags,
    severity,
    verified: Boolean(p.verified),
    appliedCount: usageCount,
    sourceEventIds: Array.isArray(p.sourceEventIds)
      ? p.sourceEventIds.filter((x): x is string => typeof x === 'string')
      : []
  };
}

function extractLessonUsageFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): LessonUsageRecord | undefined {
  if (event.type !== 'lesson.applied') return undefined;
  if (state && Array.isArray(state.lessonUsages)) {
    const existing = state.lessonUsages.find((u) => u.eventId === event.id);
    if (existing) return existing;
  }
  const p = event.payload ?? {};
  const lessonId = typeof p.lessonId === 'string' && p.lessonId ? p.lessonId : '';
  if (!lessonId) return undefined;
  const rawSurface = typeof p.surface === 'string' ? p.surface : 'manual';
  const surface: LessonTriggerSurface = VALID_LESSON_SURFACES.has(rawSurface)
    ? (rawSurface as LessonTriggerSurface)
    : 'manual';
  const rawOutcome = typeof p.outcome === 'string' ? p.outcome : 'applied';
  const outcome: LessonTriggerOutcome = VALID_LESSON_OUTCOMES.has(rawOutcome)
    ? (rawOutcome as LessonTriggerOutcome)
    : 'applied';
  const rawSource =
    typeof p.lessonSource === 'string'
      ? p.lessonSource
      : typeof p.source === 'string'
        ? p.source
        : 'workspace';
  const lessonSource: LessonSourceKind = VALID_LESSON_SOURCES.has(rawSource)
    ? (rawSource as LessonSourceKind)
    : 'workspace';
  return {
    id: typeof p.usageId === 'string' && p.usageId ? p.usageId : event.id,
    eventId: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    lessonId,
    lessonTitle: typeof p.lessonTitle === 'string' && p.lessonTitle ? p.lessonTitle : event.summary,
    lessonSource,
    surface,
    outcome,
    ...(typeof p.score === 'number' && Number.isFinite(p.score) ? { score: Math.round(p.score) } : {}),
    matchReasons: Array.isArray(p.matchReasons)
      ? p.matchReasons.filter((x): x is string => typeof x === 'string')
      : [],
    context: typeof p.context === 'string' && p.context ? p.context : event.summary,
    ...(typeof p.triggerEventId === 'string' && p.triggerEventId
      ? { triggerEventId: p.triggerEventId }
      : event.causationId
        ? { triggerEventId: event.causationId }
        : {}),
    harness: event.harness,
    sessionId: event.sessionId,
    actor: event.actor,
    ...(typeof p.agentId === 'string' && p.agentId ? { agentId: p.agentId } : {}),
    ...(typeof p.taskStreamId === 'string' && p.taskStreamId ? { taskStreamId: p.taskStreamId } : {}),
    affectedPaths: event.affectedPaths,
    tags: event.tags
  };
}

function extractReleaseFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): PropagatedReleaseInfo | undefined {
  const p = event.payload;
  const version =
    typeof p.toVersion === 'string' && p.toVersion
      ? p.toVersion
      : typeof p.version === 'string' && p.version
        ? p.version
        : '';
  const currentVersion = getInstalledNumberOneVersion();

  let base: ReleaseRecord | undefined;
  if (version && state?.releases && Object.prototype.hasOwnProperty.call(state.releases, version)) {
    base = state.releases[version];
  }

  if (!base) {
    if (!version) return undefined;
    const pkgName =
      typeof p.packageName === 'string' && p.packageName ? p.packageName : getInstalledPackageName();
    const isPrerelease = Boolean(p.isPrerelease ?? version.includes('-'));
    const rawSource = typeof p.source === 'string' ? p.source : 'manual';
    const source: ReleaseRecord['source'] =
      rawSource === 'npm' ||
      rawSource === 'github' ||
      rawSource === 'custom-feed' ||
      rawSource === 'manual' ||
      rawSource === 'release-workflow'
        ? rawSource
        : 'manual';
    base = {
      version,
      packageName: pkgName,
      releaseTag: typeof p.releaseTag === 'string' ? p.releaseTag : `v${version}`,
      npmTag: typeof p.npmTag === 'string' ? p.npmTag : isPrerelease ? 'next' : 'latest',
      isPrerelease,
      releaseUrl: typeof p.releaseUrl === 'string' ? p.releaseUrl : undefined,
      tarballUrl: typeof p.tarballUrl === 'string' ? p.tarballUrl : undefined,
      checksumSha256: typeof p.checksumSha256 === 'string' ? p.checksumSha256 : undefined,
      installCommand: `npm install -g ${pkgName}@${version} --ignore-scripts`,
      releaseNotes: typeof p.releaseNotes === 'string' ? p.releaseNotes : undefined,
      source,
      announcedAt: event.timestamp,
      releasedAt: typeof p.releasedAt === 'string' ? p.releasedAt : event.timestamp,
      eventId: event.id,
      seq: event.seq,
      appliedAt: event.type === 'release.applied' ? event.timestamp : undefined,
      appliedEventId: event.type === 'release.applied' ? event.id : undefined
    };
  }

  return {
    ...base,
    currentVersion,
    updateAvailable:
      event.type === 'release.applied'
        ? false
        : isNewerVersion(base.version, currentVersion, { includePrereleases: base.isPrerelease })
  };
}

function extractDirectiveFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): DirectiveRecord | undefined {
  const p = event.payload;
  const directiveId = typeof p.directiveId === 'string' && p.directiveId ? p.directiveId : event.id;
  if (state && Object.prototype.hasOwnProperty.call(state.directives, directiveId)) {
    return state.directives[directiveId];
  }
  return undefined;
}

function extractPromptTraceFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): PromptTraceRecord | undefined {
  if (state && Array.isArray(state.promptTraces)) {
    const existing = state.promptTraces.find((t) => t.eventId === event.id);
    if (existing) return existing;
  }
  if (!hasPromptTracePayload(event)) return undefined;
  const p = event.payload ?? {};
  const input =
    typeof p.input === 'string'
      ? p.input.trim()
      : typeof p.prompt === 'string'
        ? p.prompt.trim()
        : '';
  const inference =
    typeof p.inference === 'string'
      ? p.inference.trim()
      : typeof p.thinking === 'string'
        ? p.thinking.trim()
        : typeof p.thought === 'string'
          ? p.thought.trim()
          : '';
  const output =
    typeof p.output === 'string'
      ? p.output.trim()
      : typeof p.response === 'string'
        ? p.response.trim()
        : '';
  const promptId = typeof p.promptId === 'string' && p.promptId ? p.promptId : event.id;
  const model = typeof p.model === 'string' && p.model.trim() ? p.model.trim() : undefined;
  const latencyMs =
    typeof p.latencyMs === 'number' && Number.isFinite(p.latencyMs) && p.latencyMs >= 0
      ? Math.round(p.latencyMs)
      : undefined;
  const inputBlobHash = event.blobs.find((b) => b.key === 'promptInput')?.sha256;
  const inferenceBlobHash = event.blobs.find((b) => b.key === 'promptInference')?.sha256;
  const outputBlobHash = event.blobs.find((b) => b.key === 'promptOutput')?.sha256;

  return {
    id: promptId,
    eventId: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    harness: event.harness,
    sessionId: event.sessionId,
    actor: event.actor,
    ...(model ? { model } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    input: input.slice(0, 4000),
    inference: inference.slice(0, 4000),
    output: output.slice(0, 4000),
    ...(inputBlobHash ? { inputBlobHash } : {}),
    ...(inferenceBlobHash ? { inferenceBlobHash } : {}),
    ...(outputBlobHash ? { outputBlobHash } : {}),
    affectedPaths: event.affectedPaths,
    tags: event.tags
  };
}

function extractAgentFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): AgentRecord | undefined {
  const rawAgent =
    event.payload.agent && typeof event.payload.agent === 'object' && !Array.isArray(event.payload.agent)
      ? (event.payload.agent as Record<string, unknown>)
      : null;
  if (!rawAgent) return undefined;
  const agentId = typeof rawAgent.id === 'string' && rawAgent.id ? rawAgent.id : '';
  if (!agentId) return undefined;
  if (state?.agents && Object.prototype.hasOwnProperty.call(state.agents, agentId)) {
    return state.agents[agentId];
  }
  const st = typeof rawAgent.status === 'string' ? rawAgent.status : 'running';
  const status: AgentRecord['status'] =
    st === 'starting' ||
    st === 'running' ||
    st === 'idle' ||
    st === 'completed' ||
    st === 'failed' ||
    st === 'crashed' ||
    st === 'stopped'
      ? st
      : 'running';
  const k = typeof rawAgent.kind === 'string' ? rawAgent.kind : 'subprocess';
  const kind: AgentRecord['kind'] =
    k === 'harness' || k === 'subagent' || k === 'chat' || k === 'subprocess' || k === 'worker' || k === 'officer'
      ? k
      : 'subprocess';
  return {
    id: agentId,
    name: typeof rawAgent.name === 'string' && rawAgent.name ? rawAgent.name : agentId,
    role: typeof rawAgent.role === 'string' && rawAgent.role ? rawAgent.role : 'subprocess',
    kind,
    harness: typeof rawAgent.harness === 'string' && rawAgent.harness ? rawAgent.harness : event.harness,
    status,
    ...(typeof rawAgent.parentAgentId === 'string' && rawAgent.parentAgentId
      ? { parentAgentId: rawAgent.parentAgentId }
      : {}),
    rootAgentId:
      typeof rawAgent.rootAgentId === 'string' && rawAgent.rootAgentId ? rawAgent.rootAgentId : agentId,
    sessionId: event.sessionId,
    ...(typeof rawAgent.taskStreamId === 'string' && rawAgent.taskStreamId
      ? { taskStreamId: rawAgent.taskStreamId }
      : {}),
    startedAt: event.timestamp,
    updatedAt: event.timestamp,
    eventCount: 1,
    lastEventId: event.id,
    lastSeq: event.seq,
    tags: event.tags
  };
}

function extractTaskStreamFromEventOrState(
  event: StreamEvent,
  state: WorkspaceProjection | null
): TaskStreamRecord | undefined {
  const rawTask =
    event.payload.taskStream &&
    typeof event.payload.taskStream === 'object' &&
    !Array.isArray(event.payload.taskStream)
      ? (event.payload.taskStream as Record<string, unknown>)
      : null;
  if (!rawTask) return undefined;
  const taskId = typeof rawTask.id === 'string' && rawTask.id ? rawTask.id : event.correlationId ?? '';
  if (!taskId) return undefined;
  if (state?.taskStreams && Object.prototype.hasOwnProperty.call(state.taskStreams, taskId)) {
    return state.taskStreams[taskId];
  }
  const st = typeof rawTask.status === 'string' ? rawTask.status : 'running';
  const status: TaskStreamRecord['status'] =
    st === 'queued' ||
    st === 'running' ||
    st === 'blocked' ||
    st === 'completed' ||
    st === 'failed' ||
    st === 'crashed' ||
    st === 'cancelled'
      ? st
      : 'running';
  const k = typeof rawTask.kind === 'string' ? rawTask.kind : 'subprocess';
  const kind: TaskStreamRecord['kind'] =
    k === 'subprocess' || k === 'subagent' || k === 'chat' || k === 'command' || k === 'workflow'
      ? k
      : 'subprocess';
  const rawAgent =
    event.payload.agent && typeof event.payload.agent === 'object' && !Array.isArray(event.payload.agent)
      ? (event.payload.agent as Record<string, unknown>)
      : null;
  const agentId =
    typeof rawTask.agentId === 'string' && rawTask.agentId
      ? rawTask.agentId
      : typeof rawAgent?.id === 'string' && rawAgent.id
        ? rawAgent.id
        : event.actor.id;
  const agentName =
    typeof rawTask.agentName === 'string' && rawTask.agentName
      ? rawTask.agentName
      : typeof rawAgent?.name === 'string' && rawAgent.name
        ? rawAgent.name
        : agentId;
  return {
    id: taskId,
    title: typeof rawTask.title === 'string' && rawTask.title ? rawTask.title : event.summary,
    kind,
    status,
    agentId,
    agentName,
    ...(typeof rawTask.parentTaskStreamId === 'string' && rawTask.parentTaskStreamId
      ? { parentTaskStreamId: rawTask.parentTaskStreamId }
      : {}),
    ...(typeof rawTask.parentAgentId === 'string' && rawTask.parentAgentId
      ? { parentAgentId: rawTask.parentAgentId }
      : {}),
    rootTaskStreamId:
      typeof rawTask.rootTaskStreamId === 'string' && rawTask.rootTaskStreamId
        ? rawTask.rootTaskStreamId
        : taskId,
    harness: typeof rawTask.harness === 'string' && rawTask.harness ? rawTask.harness : event.harness,
    sessionId: event.sessionId,
    startedAt: event.timestamp,
    updatedAt: event.timestamp,
    affectedPaths: event.affectedPaths,
    tags: event.tags,
    eventCount: 1,
    firstEventId: event.id,
    lastEventId: event.id,
    firstSeq: event.seq,
    lastSeq: event.seq,
    recentEntries: []
  };
}
/**
 * Builds a canonical real-time `BridgeEnvelope` from any `StreamEvent` + hydrated projection.
 */
export function buildBridgeEnvelope(
  event: StreamEvent,
  context: {
    bridgeId: string;
    workspaceId: string;
    workspaceName: string;
    tenantSlug?: string;
    primaryCategory?: string;
    categories?: string[];
    state: WorkspaceProjection | null;
  }
): BridgeEnvelope {
  const classified = classifyEventTopic(event);
  const tenantSlug = context.tenantSlug ?? context.state?.tenant?.slug;
  const primaryCategory = context.primaryCategory ?? context.state?.stream?.primaryCategory;
  const categories = context.categories ?? context.state?.stream?.categories;
  const envelope: BridgeEnvelope = {
    schemaVersion: 1,
    messageId: generateUlid(),
    bridgeId: context.bridgeId,
    workspaceId: context.workspaceId,
    workspaceName: context.workspaceName,
    ...(tenantSlug ? { tenantSlug } : {}),
    ...(primaryCategory ? { primaryCategory } : {}),
    ...(categories && categories.length > 0 ? { categories } : {}),
    topic: classified.topic,
    eventType: event.type,
    seq: event.seq,
    eventId: event.id,
    eventHash: event.hash,
    timestamp: event.timestamp,
    originHarness: event.harness,
    sessionId: event.sessionId,
    summary: event.summary,
    tags: event.tags,
    affectedPaths: event.affectedPaths,
    payload: event.payload
  };

  if (classified.topic === 'lessons') {
    envelope.lessonAction = classified.lessonAction;
    envelope.lesson = extractLessonFromEventOrState(event, context.state);
    if (event.type === 'lesson.applied') {
      envelope.lessonUsage = extractLessonUsageFromEventOrState(event, context.state);
    }
  } else if (classified.topic === 'updates') {
    envelope.releaseAction = classified.releaseAction;
    envelope.release = extractReleaseFromEventOrState(event, context.state);
  } else if (classified.topic === 'directives') {
    envelope.directiveAction = classified.directiveAction;
    envelope.directive = extractDirectiveFromEventOrState(event, context.state);
  } else if (classified.topic === 'prompts') {
    envelope.promptTrace = extractPromptTraceFromEventOrState(event, context.state);
  }

  if (classified.agentAction) {
    envelope.agentAction = classified.agentAction;
    envelope.agent = extractAgentFromEventOrState(event, context.state);
  }
  if (classified.taskAction) {
    envelope.taskAction = classified.taskAction;
    envelope.taskStream = extractTaskStreamFromEventOrState(event, context.state);
  }

  return envelope;
}

export function matchesBridgeFilter(
  envelope: BridgeEnvelope,
  filter: {
    topics: Set<BridgeTopic>;
    tags?: Set<string>;
    pathPrefixes?: string[];
    harness?: string;
    excludeSelfHarness?: boolean;
  }
): boolean {
  // 'stream' topic acts as a wildcard receiving all topics;
  // 'agents' matches any envelope carrying agent metadata; 'tasks' matches any carrying taskStream metadata
  const topicMatched =
    filter.topics.has('stream') ||
    filter.topics.has(envelope.topic) ||
    (filter.topics.has('agents') && Boolean(envelope.agent)) ||
    (filter.topics.has('tasks') && Boolean(envelope.taskStream));
  if (!topicMatched) {
    return false;
  }
  if (filter.excludeSelfHarness && filter.harness && envelope.originHarness === filter.harness) {
    return false;
  }
  if (filter.tags && filter.tags.size > 0) {
    const envTags = new Set(envelope.tags.map((t) => t.toLowerCase()));
    let hit = false;
    for (const t of filter.tags) {
      if (envTags.has(t)) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }
  if (filter.pathPrefixes && filter.pathPrefixes.length > 0) {
    const paths = envelope.affectedPaths;
    const hit = paths.some((p) =>
      filter.pathPrefixes!.some((prefix) => p === prefix || p.startsWith(prefix))
    );
    if (!hit) return false;
  }
  return true;
}

/**
 * Deterministic query returning matching `BridgeEnvelope`s from the event store after `sinceSeq`.
 * Used for catch-up replay on connect and MCP `poll_bridge_updates`.
 */
export function queryBridgeEnvelopes(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: {
    sinceSeq?: number;
    topics?: BridgeTopic[];
    tags?: string[];
    pathPrefixes?: string[];
    harness?: string;
    excludeSelfHarness?: boolean;
    limit?: number;
    bridgeId?: string;
  } = {}
): BridgeEnvelope[] {
  if (!store.isInitialized()) return [];
  const cfg = store.readConfig();
  const state = replayEngine.getCurrentState();
  const topics = new Set<BridgeTopic>(
    options.topics && options.topics.length > 0 ? options.topics : DEFAULT_SUBSCRIBED_TOPICS
  );
  const tags = new Set((options.tags ?? []).map((t) => t.toLowerCase()).filter(Boolean));
  const pathPrefixes = (options.pathPrefixes ?? []).map((p) => p.replace(/\\/g, '/')).filter(Boolean);

  const queryTypes: StreamEvent['type'][] | undefined = topics.has('stream')
    ? undefined
    : Array.from(
        new Set<StreamEvent['type']>([
          ...(topics.has('lessons')
            ? (['lesson.captured', 'lesson.verified', 'lesson.applied', 'lesson.superseded'] as const)
            : []),
          ...(topics.has('updates') ? (['release.published', 'release.applied'] as const) : []),
          ...(topics.has('directives')
            ? (['directive.issued', 'directive.superseded'] as const)
            : []),
          ...(topics.has('prompts') ? (['chat.turn'] as const) : []),
          ...(topics.has('agents') || topics.has('tasks')
            ? ([
                'exec.started',
                'exec.completed',
                'exec.failed',
                'exec.crashed',
                'harness.switched',
                'chat.turn',
                'chat.thinking'
              ] as const)
            : [])
        ])
      );

  const events = store.query({
    sinceSeq: options.sinceSeq !== undefined ? Math.max(1, options.sinceSeq + 1) : 1,
    types: queryTypes
  });

  const bridgeId = options.bridgeId ?? 'direct-query';
  const workspaceId = cfg?.workspaceId ?? 'unknown';
  const workspaceName = cfg?.workspaceName ?? path.basename(store.workspaceRoot);
  const tenantSlug = cfg?.tenant?.slug ?? state.tenant?.slug;
  const primaryCategory = cfg?.stream?.primaryCategory ?? state.stream?.primaryCategory;
  const categories = cfg?.stream?.categories ?? state.stream?.categories;

  const out: BridgeEnvelope[] = [];
  for (const ev of events) {
    // Refuse to surface tampered events in catch-up feeds
    if (store.computeEventHash(ev) !== ev.hash) continue;
    const env = buildBridgeEnvelope(ev, {
      bridgeId,
      workspaceId,
      workspaceName,
      tenantSlug,
      primaryCategory,
      categories,
      state
    });
    if (
      matchesBridgeFilter(env, {
        topics,
        tags,
        pathPrefixes,
        harness: options.harness,
        excludeSelfHarness: options.excludeSelfHarness
      })
    ) {
      out.push(env);
    }
  }

  if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
    return out.slice(-Math.floor(options.limit));
  }
  return out;
}

/**
 * Writes `.numberone/bridge/live-lessons.json`, `live-updates.json`, `live-prompts.json`,
 * `live-agents.json`, `live-tasks.json`, and `feed.md` atomically so file-based and non-MCP
 * harnesses also stay synchronized in real time.
 */
export function syncBridgeLiveFeedFiles(
  store: StreamStore,
  state: WorkspaceProjection
): {
  lessonsJson: string;
  updatesJson: string;
  promptsJson: string;
  agentsJson: string;
  tasksJson: string;
  feedMarkdown: string;
} {
  ensureDir(store.bridgeDir, 0o700);
  const paths = getBridgeLiveFeedPaths(store);
  for (const p of Object.values(paths)) {
    if (!isWritablePathConfinedToRoot(store.bridgeDir, p)) {
      throw new Error(`Refusing to write bridge live feed outside .numberone/bridge/: ${p}`);
    }
  }

  const now = new Date().toISOString();
  const cfg = store.readConfig();
  const tenant = state.tenant ?? cfg?.tenant ?? null;
  const primaryCategory = state.stream?.primaryCategory ?? cfg?.stream?.primaryCategory ?? null;
  const categories = state.stream?.categories ?? cfg?.stream?.categories ?? [];
  const currentVersion = getInstalledNumberOneVersion();
  const packageName = getInstalledPackageName();
  const activeLessons = Object.values(state.lessons)
    .filter((l) => !l.supersededBy)
    .sort((a, b) => a.seq - b.seq);
  const promptTraces = Array.isArray(state.promptTraces) ? state.promptTraces : [];
  const allAgents = Object.values(state.agents ?? {}).sort((a, b) => a.lastSeq - b.lastSeq);
  const activeAgents = allAgents.filter(
    (a) => a.status === 'starting' || a.status === 'running' || a.status === 'idle'
  );
  const allTaskStreams = Object.values(state.taskStreams ?? {}).sort((a, b) => a.lastSeq - b.lastSeq);
  const activeTaskStreams = allTaskStreams.filter(
    (t) => t.status === 'queued' || t.status === 'running' || t.status === 'blocked'
  );
  const latestRelease: PropagatedReleaseInfo | null = state.latestRelease
    ? {
        ...state.latestRelease,
        currentVersion,
        updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
          includePrereleases: state.latestRelease.isPrerelease
        })
      }
    : null;

  const usageCounts = state.lessonUsageCounts ?? {};
  const lessonUsages = Array.isArray(state.lessonUsages) ? state.lessonUsages : [];
  const institutionalLessons = getInstitutionalLessons().map((l) => {
    const count =
      Object.prototype.hasOwnProperty.call(usageCounts, l.id) && typeof usageCounts[l.id] === 'number'
        ? usageCounts[l.id]!
        : l.appliedCount;
    return {
      ...l,
      appliedCount: Math.max(l.appliedCount, count)
    };
  });

  atomicWriteJsonSync(
    paths.lessonsJson,
    {
      schemaVersion: 1,
      updatedAt: now,
      ...(tenant ? { tenantSlug: tenant.slug, primaryCategory, categories } : {}),
      streamHeadSeq: state.lastSeq,
      lessonCount: activeLessons.length,
      usageCount: lessonUsages.length,
      usageCountsByLessonId: usageCounts,
      lessons: activeLessons,
      coreLessons: institutionalLessons,
      recentUsages: lessonUsages.slice(-50)
    },
    0o600
  );

  atomicWriteJsonSync(
    paths.updatesJson,
    {
      schemaVersion: 1,
      updatedAt: now,
      ...(tenant ? { tenantSlug: tenant.slug, primaryCategory, categories } : {}),
      streamHeadSeq: state.lastSeq,
      packageName,
      currentVersion,
      updateAvailable: Boolean(latestRelease?.updateAvailable),
      latestRelease,
      releases: Object.values(state.releases ?? {}).sort((a, b) => a.seq - b.seq)
    },
    0o600
  );

  atomicWriteJsonSync(
    paths.promptsJson,
    {
      schemaVersion: 1,
      updatedAt: now,
      ...(tenant ? { tenantSlug: tenant.slug, primaryCategory, categories } : {}),
      streamHeadSeq: state.lastSeq,
      promptCount: promptTraces.length,
      prompts: promptTraces
    },
    0o600
  );

  atomicWriteJsonSync(
    paths.agentsJson,
    {
      schemaVersion: 1,
      updatedAt: now,
      ...(tenant ? { tenantSlug: tenant.slug, primaryCategory, categories } : {}),
      streamHeadSeq: state.lastSeq,
      activeCount: activeAgents.length,
      totalCount: allAgents.length,
      agents: allAgents
    },
    0o600
  );

  atomicWriteJsonSync(
    paths.tasksJson,
    {
      schemaVersion: 1,
      updatedAt: now,
      ...(tenant ? { tenantSlug: tenant.slug, primaryCategory, categories } : {}),
      streamHeadSeq: state.lastSeq,
      activeCount: activeTaskStreams.length,
      totalCount: allTaskStreams.length,
      taskStreams: allTaskStreams
    },
    0o600
  );

  const mdLines: string[] = [
    '# Number One — Real-Time Bridge Feed',
    '',
    `- Updated At: \`${now}\``,
    ...(tenant
      ? [
          `- Tenant: \`${tenant.slug}\` (${tenant.name})`,
          `- Categories (Bridge Groups): ${categories.map((c) => `\`${c}\`${c === primaryCategory ? ' (primary)' : ''}`).join(', ') || 'none'}`
        ]
      : []),
    `- Stream Sequence: \`#${state.lastSeq}\``,
    `- Installed Number One Version: \`v${currentVersion}\``,
    `- Tracked Agents: ${activeAgents.length} active / ${allAgents.length} total`,
    `- Tracked Task Streams: ${activeTaskStreams.length} active / ${allTaskStreams.length} total`,
    `- Lesson Triggers Recorded: ${lessonUsages.length}`,
    ''
  ];

  if (latestRelease && latestRelease.updateAvailable) {
    mdLines.push('## Number One Update Available');
    mdLines.push(
      `- **New Release**: \`${latestRelease.packageName}@${latestRelease.version}\` (\`${latestRelease.releaseTag}\`, channel: \`${latestRelease.npmTag}\`)`
    );
    mdLines.push(`- **Upgrade Command**: \`${latestRelease.installCommand}\``);
    if (latestRelease.checksumSha256) {
      mdLines.push(`- **Integrity / SHA-256**: \`${latestRelease.checksumSha256}\``);
    }
    if (latestRelease.releaseUrl) {
      mdLines.push(`- **Release URL**: ${latestRelease.releaseUrl}`);
    }
    if (latestRelease.releaseNotes) {
      mdLines.push(`- **Highlights**: ${latestRelease.releaseNotes.split(/\r?\n/)[0]!.slice(0, 200)}`);
    }
    mdLines.push('');
  }

  if (allAgents.length > 0 || allTaskStreams.length > 0) {
    mdLines.push(`## Agents & Task Streams (${activeAgents.length} active agent(s), ${activeTaskStreams.length} active task(s))`);
    for (const a of allAgents.slice(-15).reverse()) {
      const parentNote = a.parentAgentId ? ` | parent: \`${a.parentAgentId}\`` : '';
      const taskNote = a.taskStreamId ? ` | task: \`${a.taskStreamId}\`` : '';
      mdLines.push(
        `- **Agent \`${a.id}\`** (${a.name}, \`${a.kind}\`/\`${a.role}\`, harness: \`${a.harness}\`, status: **${a.status}**${parentNote}${taskNote})`
      );
    }
    for (const t of allTaskStreams.slice(-15).reverse()) {
      const pct = t.progressPct !== undefined ? `, ${t.progressPct}%` : '';
      const enriched = t.enrichment?.applied ? ', enriched' : '';
      const parentNote = t.parentTaskStreamId ? ` | parent: \`${t.parentTaskStreamId}\`` : '';
      mdLines.push(
        `- **Task \`${t.id}\`** [${t.kind} | **${t.status}**${pct}${enriched}]: ${t.title} *(agent: \`${t.agentId}\`${parentNote})*`
      );
    }
    mdLines.push('');
  }

  if (institutionalLessons.length > 0) {
    mdLines.push(`## Core Number One Invariants (${institutionalLessons.length})`);
    for (const inv of institutionalLessons) {
      const usedNote = inv.appliedCount > 0 ? ` — triggered ${inv.appliedCount}x` : '';
      mdLines.push(`### [L1 | ${inv.severity.toUpperCase()}] ${inv.title}${usedNote}`);
      mdLines.push(`- **Prevention Rule**: ${inv.preventionRule}`);
      if (inv.resolution) mdLines.push(`- **Resolution**: ${inv.resolution}`);
      mdLines.push('');
    }
  }

  mdLines.push(`## Propagated Lessons Learned (${activeLessons.length})`);
  if (activeLessons.length === 0) {
    mdLines.push('_No active lessons captured yet._');
  } else {
    for (const l of activeLessons.slice(-25).reverse()) {
      const usedNote = l.appliedCount > 0 ? `, used ${l.appliedCount}x` : '';
      mdLines.push(
        `### [#${l.seq}] ${l.title} (${l.severity}${l.verified ? ', verified' : ''}${usedNote})`
      );
      mdLines.push(`- **Prevention Rule**: ${l.preventionRule}`);
      if (l.resolution) mdLines.push(`- **Resolution**: ${l.resolution}`);
      if (l.failedApproaches.length > 0) {
        mdLines.push(`- **Avoid Dead Ends**: ${l.failedApproaches.join(' | ')}`);
      }
      if (l.affectedPaths.length > 0) {
        mdLines.push(`- **Paths**: \`${l.affectedPaths.join('`, `')}\``);
      }
      mdLines.push('');
    }
  }

  if (lessonUsages.length > 0) {
    mdLines.push(`## Recent Lesson Triggers & Usage (${lessonUsages.length})`);
    for (const u of lessonUsages.slice(-15).reverse()) {
      const scoreNote = u.score !== undefined ? `, score=${u.score}` : '';
      mdLines.push(
        `- [#${u.seq}] **${u.lessonTitle}** (\`${u.lessonId}\`) [${u.surface} | ${u.outcome}${scoreNote}] via \`${u.harness}\`: ${u.context.replace(/\s+/g, ' ').slice(0, 220)}`
      );
    }
    mdLines.push('');
  }

  if (promptTraces.length > 0) {
    mdLines.push(`## Recent Prompt Traces (${promptTraces.length})`);
    for (const pt of promptTraces.slice(-10).reverse()) {
      mdLines.push(`### [#${pt.seq}] ${pt.harness}${pt.model ? ` (${pt.model})` : ''}`);
      if (pt.input) mdLines.push(`- **Input**: ${pt.input.replace(/\s+/g, ' ').slice(0, 240)}`);
      if (pt.inference) mdLines.push(`- **Inference**: ${pt.inference.replace(/\s+/g, ' ').slice(0, 240)}`);
      if (pt.output) mdLines.push(`- **Output**: ${pt.output.replace(/\s+/g, ' ').slice(0, 240)}`);
      mdLines.push('');
    }
  }

  atomicWriteFileSync(paths.feedMarkdown, mdLines.join('\n') + '\n', 0o600);
  return paths;
}

function timingSafeCompareToken(actual: string, expected: string): boolean {
  const aBuf = Buffer.from(actual, 'utf8');
  const bBuf = Buffer.from(expected, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function parseTopicsParam(raw: string | null): BridgeTopic[] {
  if (!raw) return [...DEFAULT_SUBSCRIBED_TOPICS];
  const validSet = new Set<string>(BRIDGE_TOPICS);
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is BridgeTopic => validSet.has(s));
  return parsed.length > 0 ? Array.from(new Set(parsed)) : [...DEFAULT_SUBSCRIBED_TOPICS];
}

function readBoundedHttpBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error(`Request body exceeded maximum allowed size (${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
    req.on('error', (err) => fail(err));
  });
}

/**
 * Real-time Bridge Hub for a Number One workspace stream.
 *
 * Propagates lessons (`lesson.*`), Number One updates (`release.*`), and directives (`directive.*`)
 * in real time the instant they enter `.numberone/stream/` to ALL connected harnesses over:
 *  - In-process pub/sub subscribers
 *  - Local Unix domain socket (0o600 NDJSON) / Windows named pipe
 *  - Optional loopback HTTP + Server-Sent Events (SSE) endpoint with Bearer-protected release webhook
 *  - Atomic live feed files (`.numberone/bridge/live-lessons.json`, `live-updates.json`, `feed.md`)
 */
export class StreamBridge {
  public readonly bridgeId: string;
  private readonly store: StreamStore;
  private readonly replayEngine: ReplayEngine;
  private readonly options: StreamBridgeOptions;
  private readonly persistent: boolean;
  private readonly maxClients: number;
  private readonly authToken: string;

  private readonly subscribers = new Map<string, InternalSubscriber>();
  private tailer: StreamTailWatcher | null = null;
  private releaseMonitor: ReleaseUpdateMonitor | null = null;
  private socketServer: net.Server | null = null;
  private httpServer: http.Server | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private remoteAutoPushTimer: NodeJS.Timeout | null = null;
  private remoteAutoPushInFlight = false;

  private running = false;
  private startedAt: string | null = null;
  private activeSocketPath: string | null = null;
  private activeHttpUrl: string | null = null;
  private lastPropagatedSeq = 0;
  private totalMessagesPropagated = 0;
  private lessonsPropagated = 0;
  private lessonUsagesPropagated = 0;
  private updatesPropagated = 0;
  private directivesPropagated = 0;
  private promptsPropagated = 0;
  private agentsPropagated = 0;
  private tasksPropagated = 0;

  constructor(
    store: StreamStore,
    replayEngine: ReplayEngine,
    options: StreamBridgeOptions = {}
  ) {
    this.store = store;
    this.replayEngine = replayEngine;
    this.options = options;
    this.bridgeId = `bridge-${generateUlid()}`;
    this.persistent = options.persistent ?? false;
    this.maxClients = Math.max(1, Math.min(1024, options.maxClients ?? MAX_CONCURRENT_CLIENTS));
    this.authToken = options.http?.authToken ?? randomBytes(32).toString('hex');
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getAuthToken(): string {
    return this.authToken;
  }

  public getSocketPath(): string | null {
    return this.activeSocketPath;
  }

  public getHttpUrl(): string | null {
    return this.activeHttpUrl;
  }

  public async start(): Promise<BridgeStatus> {
    if (this.running) return this.getStatus();
    if (!this.store.isInitialized()) {
      this.store.init();
    }
    ensureDir(this.store.bridgeDir, 0o700);

    const cfg = this.store.readConfig();
    this.running = true;
    this.startedAt = new Date().toISOString();
    this.lastPropagatedSeq = this.store.getHead().lastSeq;

    try {
      // 1. Start real-time event store tailer (0ms in-process + fs.watch + fallback poll)
      const pollIntervalMs =
        this.options.pollIntervalMs ?? cfg?.bridge?.pollIntervalMs ?? 250;
      this.tailer = new StreamTailWatcher(this.store, {
        startFromSeq: this.lastPropagatedSeq,
        pollIntervalMs,
        persistent: this.persistent,
        verifyEventHash: true,
        onEvent: (ev) => this.handleStreamEvent(ev),
        onError: (err) => this.options.onError?.(err)
      });
      this.tailer.start();

      // 2. Write initial live feed snapshot & Bridge auto-provisioning manifest
      if (this.options.syncLiveFeed !== false && cfg?.bridge?.syncLiveFeed !== false) {
        syncBridgeLiveFeedFiles(this.store, this.replayEngine.getCurrentState());
      }
      if (cfg && cfg.bridge?.autoProvision !== false) {
        writeBridgeBootstrapManifest(this.store, cfg);
      }

      // 3. Start local IPC Unix socket / named pipe server
      if (this.options.enableSocket !== false) {
        await this.startSocketServer(
          this.options.socketPath ?? cfg?.bridge?.socketPath ?? resolveDefaultSocketPath(this.store)
        );
      }

      // 4. Start optional loopback HTTP + SSE server
      const httpCfg = this.options.http ?? cfg?.bridge?.http;
      if (httpCfg?.enabled) {
        await this.startHttpServer({
          host: httpCfg.host ?? '127.0.0.1',
          port: httpCfg.port ?? 0,
          allowRemoteBind: httpCfg.allowRemoteBind === true
        });
      }

      // 5. Publish owner-only endpoint discovery file (.numberone/bridge/endpoint.json)
      this.writeEndpointFile();

      // 6. Start optional continuous Number One release update monitor
      const rwOpts = this.options.releaseWatch;
      if (rwOpts?.enabled) {
        this.releaseMonitor = new ReleaseUpdateMonitor(this.store, this.replayEngine, {
          ...rwOpts,
          persistent: this.persistent
        });
        this.releaseMonitor.start();
      }

      // 7. Start periodic heartbeat for SSE/socket clients
      const hbMs = Math.max(5000, this.options.heartbeatIntervalMs ?? 30_000);
      this.heartbeatTimer = setInterval(() => {
        if (!this.running) return;
        this.sendHeartbeats();
      }, hbMs);
      if (!this.persistent) {
        this.heartbeatTimer.unref();
      }

      return this.getStatus();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.running = false;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.remoteAutoPushTimer) {
      clearTimeout(this.remoteAutoPushTimer);
      this.remoteAutoPushTimer = null;
    }

    if (this.releaseMonitor) {
      this.releaseMonitor.stop();
      this.releaseMonitor = null;
    }

    if (this.tailer) {
      this.tailer.stop();
      this.tailer = null;
    }

    // Close all active subscribers cleanly
    for (const [clientId, sub] of Array.from(this.subscribers.entries())) {
      this.subscribers.delete(clientId);
      try {
        sub.close?.();
      } catch {
        // ignore
      }
      removeHarnessPresence(this.store, clientId);
    }

    // Close Unix socket server & unlink socket file
    const sockServer = this.socketServer;
    const sockPath = this.activeSocketPath;
    this.socketServer = null;
    this.activeSocketPath = null;
    if (sockServer) {
      await new Promise<void>((resolve) => {
        sockServer.close(() => resolve());
      });
    }
    if (sockPath && process.platform !== 'win32') {
      try {
        const st = fs.lstatSync(sockPath);
        if (st.isSocket()) {
          fs.unlinkSync(sockPath);
        }
      } catch {
        // already removed
      }
    }

    // Close HTTP SSE server
    const httpSrv = this.httpServer;
    this.httpServer = null;
    this.activeHttpUrl = null;
    if (httpSrv) {
      await new Promise<void>((resolve) => {
        httpSrv.close(() => resolve());
      });
    }

    // Remove endpoint.json only if still owned by this bridge instance
    try {
      const epPath = getBridgeEndpointPath(this.store);
      const existing = readJsonSafe<BridgeEndpointRecord>(epPath, 64_000, this.store.bridgeDir);
      if (existing?.bridgeId === this.bridgeId) {
        fs.unlinkSync(epPath);
      }
    } catch {
      // ignore
    }
  }

  /**
   * Synchronously drains any new events from disk immediately and fans them out.
   */
  public flush(): StreamEvent[] {
    return this.tailer ? this.tailer.pollNow() : [];
  }

  /**
   * Manually triggers an immediate Number One release check (returns null if release monitor isn't enabled).
   */
  public async checkForUpdatesNow() {
    if (!this.releaseMonitor) return null;
    return this.releaseMonitor.checkNow();
  }

  /**
   * Subscribes an in-process harness callback to real-time propagated lessons and Number One updates.
   * Replays any matching historical events strictly greater than `sinceSeq` immediately upon subscribe.
   */
  public subscribe(
    options: BridgeSubscriberOptions,
    onEnvelope: (envelope: BridgeEnvelope) => void
  ): { clientId: string; unsubscribe: () => void } {
    const clientId = options.clientId?.trim() || `sub-${generateUlid()}`;
    const topics =
      options.topics && options.topics.length > 0
        ? Array.from(new Set(options.topics))
        : [...DEFAULT_SUBSCRIBED_TOPICS];
    const tags = new Set((options.tags ?? []).map((t) => t.toLowerCase()).filter(Boolean));
    const pathPrefixes = (options.pathPrefixes ?? [])
      .map((p) => p.replace(/\\/g, '/'))
      .filter(Boolean);

    const now = new Date().toISOString();
    const info: BridgeClientInfo = {
      clientId,
      harness: redactSecrets(options.harness || 'in-process'),
      transport: options.transport ?? 'in-process',
      pid: process.pid,
      procStartTicks: readProcStartTicks(process.pid),
      connectedAt: now,
      lastSeenAt: now,
      lastDeliveredSeq: Math.max(0, Math.floor(options.sinceSeq ?? this.store.getHead().lastSeq)),
      topics
    };

    const sub: InternalSubscriber = {
      info,
      topics: new Set(topics),
      tags,
      pathPrefixes,
      excludeSelfHarness: Boolean(options.excludeSelfHarness),
      deliver: (env) => {
        if (env.seq <= sub.info.lastDeliveredSeq) return;
        sub.info.lastDeliveredSeq = env.seq;
        sub.info.lastSeenAt = new Date().toISOString();
        onEnvelope(env);
      }
    };

    // Replay catch-up events BEFORE registering live fanout so ordering is strictly monotonic with 0 duplicates
    if (options.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)) {
      const catchUp = queryBridgeEnvelopes(this.store, this.replayEngine, {
        sinceSeq: Math.max(0, Math.floor(options.sinceSeq)),
        topics,
        tags: Array.from(tags),
        pathPrefixes,
        harness: info.harness,
        excludeSelfHarness: sub.excludeSelfHarness,
        bridgeId: this.bridgeId
      });
      for (const env of catchUp) {
        sub.deliver(env);
      }
    }

    this.subscribers.set(clientId, sub);
    if (this.store.isInitialized()) {
      try {
        writeHarnessPresence(this.store, {
          clientId,
          harness: info.harness,
          transport: info.transport,
          topics,
          lastDeliveredSeq: info.lastDeliveredSeq,
          connectedAt: info.connectedAt
        });
      } catch {
        // non-fatal presence write
      }
    }

    return {
      clientId,
      unsubscribe: () => {
        this.subscribers.delete(clientId);
        removeHarnessPresence(this.store, clientId);
      }
    };
  }

  public getStatus(): BridgeStatus {
    const initialized = this.store.isInitialized();
    const cfg = initialized ? this.store.readConfig() : null;
    const state = initialized ? this.replayEngine.getCurrentState() : null;
    const headSeq = initialized ? this.store.getHead().lastSeq : 0;
    const currentVersion = getInstalledNumberOneVersion();
    const packageName = getInstalledPackageName();
    const tenant = state?.tenant ?? cfg?.tenant ?? null;
    const primaryCategory = state?.stream?.primaryCategory ?? cfg?.stream?.primaryCategory ?? null;
    const categories = state?.stream?.categories ?? cfg?.stream?.categories ?? [];

    // Merge in-memory subscribers with cross-process presence registry (MCP servers, CLI subscribers, etc.)
    const harnessMap = new Map<string, BridgeClientInfo>();
    if (initialized) {
      for (const p of listLiveHarnessPresences(this.store)) {
        harnessMap.set(p.clientId, p);
      }
    }
    for (const sub of this.subscribers.values()) {
      harnessMap.set(sub.info.clientId, { ...sub.info });
    }

    const latestRelease: PropagatedReleaseInfo | null = state?.latestRelease
      ? {
          ...state.latestRelease,
          currentVersion,
          updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
            includePrereleases: state.latestRelease.isPrerelease
          })
        }
      : null;

    const activeAgentsCount = state
      ? Object.values(state.agents ?? {}).filter(
          (a) => a.status === 'starting' || a.status === 'running' || a.status === 'idle'
        ).length
      : 0;
    const activeTaskStreamsCount = state
      ? Object.values(state.taskStreams ?? {}).filter(
          (t) => t.status === 'queued' || t.status === 'running' || t.status === 'blocked'
        ).length
      : 0;

    return {
      running: this.running,
      bridgeId: this.running ? this.bridgeId : null,
      pid: this.running ? process.pid : null,
      startedAt: this.startedAt,
      workspaceRoot: this.store.workspaceRoot,
      currentVersion,
      packageName,
      tenant: tenant ? { slug: tenant.slug, name: tenant.name, ownerId: tenant.ownerId } : null,
      primaryCategory,
      categories,
      manifestPath: getBridgeManifestPath(this.store),
      lastPropagatedSeq: this.lastPropagatedSeq,
      streamHeadSeq: headSeq,
      totalMessagesPropagated: this.totalMessagesPropagated,
      lessonsPropagated: this.lessonsPropagated,
      lessonUsagesPropagated: this.lessonUsagesPropagated,
      updatesPropagated: this.updatesPropagated,
      directivesPropagated: this.directivesPropagated,
      promptsPropagated: this.promptsPropagated,
      agentsPropagated: this.agentsPropagated,
      tasksPropagated: this.tasksPropagated,
      activeAgentsCount,
      activeTaskStreamsCount,
      connectedHarnesses: Array.from(harnessMap.values()).sort((a, b) =>
        a.connectedAt.localeCompare(b.connectedAt)
      ),
      socketPath: this.activeSocketPath,
      httpUrl: this.activeHttpUrl,
      liveFeedPaths: getBridgeLiveFeedPaths(this.store),
      latestRelease,
      releaseWatch: this.releaseMonitor ? this.releaseMonitor.getStatus() : null
    };
  }

  private scheduleRemoteAutoPush(): void {
    if (!this.running || this.remoteAutoPushTimer || this.remoteAutoPushInFlight) return;
    if (process.env.N1_OFFLINE === '1') return;
    const cfg = this.store.readConfig();
    const targetUrl = process.env.N1_BRIDGE_URL?.trim() || cfg?.bridge?.remoteUrl?.trim();
    const enabled = Boolean(
      targetUrl && (process.env.N1_AUTO_BRIDGE_PUSH === '1' || cfg?.bridge?.autoPushRemote === true)
    );
    if (!enabled) return;

    this.remoteAutoPushTimer = setTimeout(() => {
      this.remoteAutoPushTimer = null;
      if (!this.running || this.remoteAutoPushInFlight) return;
      this.remoteAutoPushInFlight = true;
      void maybeAutoPushToRemoteBridge(this.store.workspaceRoot, { force: true })
        .catch(() => {
          // Best-effort transparent forwarding; never disrupt local StreamBridge
        })
        .finally(() => {
          this.remoteAutoPushInFlight = false;
        });
    }, 150);
    if (!this.persistent) {
      this.remoteAutoPushTimer.unref();
    }
  }

  private handleStreamEvent(event: StreamEvent): void {
    const cfg = this.store.readConfig();
    const state = this.replayEngine.getCurrentState();
    const envelope = buildBridgeEnvelope(event, {
      bridgeId: this.bridgeId,
      workspaceId: cfg?.workspaceId ?? 'unknown',
      workspaceName: cfg?.workspaceName ?? path.basename(this.store.workspaceRoot),
      tenantSlug: cfg?.tenant?.slug ?? state.tenant?.slug,
      primaryCategory: cfg?.stream?.primaryCategory ?? state.stream?.primaryCategory,
      categories: cfg?.stream?.categories ?? state.stream?.categories,
      state
    });

    this.lastPropagatedSeq = Math.max(this.lastPropagatedSeq, event.seq);

    if (event.type === 'workspace.attached' && cfg && cfg.bridge?.autoProvision !== false) {
      try {
        writeBridgeBootstrapManifest(this.store, cfg);
        this.writeEndpointFile();
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if (
      (envelope.topic === 'lessons' ||
        envelope.topic === 'updates' ||
        envelope.topic === 'prompts' ||
        envelope.topic === 'agents' ||
        envelope.topic === 'tasks' ||
        Boolean(envelope.agent) ||
        Boolean(envelope.taskStream) ||
        event.type === 'workspace.attached') &&
      this.options.syncLiveFeed !== false &&
      cfg?.bridge?.syncLiveFeed !== false
    ) {
      try {
        syncBridgeLiveFeedFiles(this.store, state);
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if (envelope.topic === 'lessons') {
      this.lessonsPropagated += 1;
      if (envelope.lessonAction === 'applied') {
        this.lessonUsagesPropagated += 1;
      }
    } else if (envelope.topic === 'updates') this.updatesPropagated += 1;
    else if (envelope.topic === 'directives') this.directivesPropagated += 1;
    else if (envelope.topic === 'prompts') this.promptsPropagated += 1;
    if (envelope.topic === 'agents' || envelope.agent) this.agentsPropagated += 1;
    if (envelope.topic === 'tasks' || envelope.taskStream) this.tasksPropagated += 1;

    let deliveredCount = 0;
    for (const sub of Array.from(this.subscribers.values())) {
      if (
        !matchesBridgeFilter(envelope, {
          topics: sub.topics,
          tags: sub.tags,
          pathPrefixes: sub.pathPrefixes,
          harness: sub.info.harness,
          excludeSelfHarness: sub.excludeSelfHarness
        })
      ) {
        continue;
      }
      try {
        sub.deliver(envelope);
        deliveredCount += 1;
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if (deliveredCount > 0 || envelope.topic !== 'stream') {
      this.totalMessagesPropagated += 1;
    }

    this.scheduleRemoteAutoPush();
  }

  private writeEndpointFile(): void {
    const cfg = this.store.readConfig();
    const epPath = getBridgeEndpointPath(this.store);
    const record: BridgeEndpointRecord = {
      schemaVersion: 1,
      bridgeId: this.bridgeId,
      pid: process.pid,
      procStartTicks: readProcStartTicks(process.pid),
      workspaceRoot: this.store.workspaceRoot,
      workspaceId: cfg?.workspaceId ?? 'unknown',
      ...(cfg?.tenant?.slug ? { tenantSlug: cfg.tenant.slug } : {}),
      ...(cfg?.stream?.primaryCategory ? { primaryCategory: cfg.stream.primaryCategory } : {}),
      ...(cfg?.stream?.categories && cfg.stream.categories.length > 0
        ? { categories: cfg.stream.categories }
        : {}),
      manifestPath: getBridgeManifestPath(this.store),
      startedAt: this.startedAt ?? new Date().toISOString(),
      socketPath: this.activeSocketPath,
      httpUrl: this.activeHttpUrl,
      authToken: this.activeHttpUrl ? this.authToken : undefined
    };
    atomicWriteJsonSync(epPath, record, 0o600);
  }

  private async startSocketServer(socketPath: string): Promise<void> {
    if (process.platform !== 'win32') {
      ensureDir(path.dirname(socketPath), 0o700);
      if (fs.existsSync(socketPath)) {
        const existingEndpoint = readLiveBridgeEndpoint(this.store);
        if (existingEndpoint && existingEndpoint.socketPath === socketPath) {
          throw new Error(
            `Another live Number One Bridge (PID ${existingEndpoint.pid}) is already listening on ${socketPath}.`
          );
        }
        try {
          const st = fs.lstatSync(socketPath);
          if (st.isSocket()) {
            fs.unlinkSync(socketPath);
          } else {
            throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }
    }

    const server = net.createServer((socket) => this.handleSocketConnection(socket));
    server.on('error', (err) => this.options.onError?.(err));

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(socketPath);
    });

    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // best effort on non-POSIX filesystems
      }
    }

    if (!this.persistent) {
      server.unref();
    }
    this.socketServer = server;
    this.activeSocketPath = socketPath;
  }

  private handleSocketConnection(socket: net.Socket): void {
    if (this.subscribers.size >= this.maxClients) {
      this.writeSocketFrame(socket, {
        type: 'error',
        message: `Bridge subscriber limit reached (${this.maxClients}).`
      });
      socket.end();
      return;
    }

    let registeredClientId: string | null = null;
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let discardingOversized = false;

    const cleanup = () => {
      if (registeredClientId) {
        this.subscribers.delete(registeredClientId);
        removeHarnessPresence(this.store, registeredClientId);
        registeredClientId = null;
      }
    };

    const handleLine = (lineBuf: Buffer | null, oversized: boolean) => {
      if (oversized || lineBuf === null) {
        this.writeSocketFrame(socket, {
          type: 'error',
          message: `Frame exceeds maximum size (${MAX_SOCKET_LINE_BYTES} bytes).`
        });
        return;
      }
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) return;
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(trimmed);
      } catch {
        this.writeSocketFrame(socket, { type: 'error', message: 'Invalid JSON frame.' });
        return;
      }
      const validated = BridgeWireClientMessageSchema.safeParse(parsedRaw);
      if (!validated.success) {
        this.writeSocketFrame(socket, {
          type: 'error',
          message: `Invalid bridge message: ${validated.error.issues[0]?.message ?? 'schema mismatch'}`
        });
        return;
      }

      const msg = validated.data;
      if (msg.type === 'ping') {
        this.writeSocketFrame(socket, {
          type: 'pong',
          timestamp: new Date().toISOString(),
          streamHeadSeq: this.store.isInitialized() ? this.store.getHead().lastSeq : 0
        });
        return;
      }

      if (msg.type === 'ack') {
        if (registeredClientId) {
          const sub = this.subscribers.get(registeredClientId);
          if (sub) {
            sub.info.lastDeliveredSeq = Math.max(sub.info.lastDeliveredSeq, msg.seq);
            sub.info.lastSeenAt = new Date().toISOString();
          }
        }
        return;
      }

      if (msg.type === 'subscribe') {
        cleanup();
        const clientId = msg.clientId?.trim() || `sock-${generateUlid()}`;
        const topics =
          msg.topics && msg.topics.length > 0
            ? Array.from(new Set(msg.topics))
            : [...DEFAULT_SUBSCRIBED_TOPICS];
        const cfg = this.store.readConfig();
        const state = this.store.isInitialized() ? this.replayEngine.getCurrentState() : null;
        const currentVersion = getInstalledNumberOneVersion();
        const latestRelease: PropagatedReleaseInfo | null = state?.latestRelease
          ? {
              ...state.latestRelease,
              currentVersion,
              updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
                includePrereleases: state.latestRelease.isPrerelease
              })
            }
          : null;

        const now = new Date().toISOString();
        const info: BridgeClientInfo = {
          clientId,
          harness: redactSecrets(msg.harness),
          transport: 'socket',
          pid: process.pid,
          procStartTicks: readProcStartTicks(process.pid),
          connectedAt: now,
          lastSeenAt: now,
          lastDeliveredSeq: Math.max(
            0,
            Math.floor(msg.sinceSeq ?? (this.store.isInitialized() ? this.store.getHead().lastSeq : 0))
          ),
          topics
        };

        const tags = new Set((msg.tags ?? []).map((t) => t.toLowerCase()).filter(Boolean));
        const pathPrefixes = (msg.pathPrefixes ?? [])
          .map((p) => p.replace(/\\/g, '/'))
          .filter(Boolean);

        const sub: InternalSubscriber = {
          info,
          topics: new Set(topics),
          tags,
          pathPrefixes,
          excludeSelfHarness: Boolean(msg.excludeSelfHarness),
          deliver: (env) => {
            if (env.seq <= sub.info.lastDeliveredSeq) return;
            sub.info.lastDeliveredSeq = env.seq;
            sub.info.lastSeenAt = new Date().toISOString();
            this.writeSocketFrame(socket, { type: 'event', envelope: env });
          },
          close: () => {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          }
        };

        this.writeSocketFrame(socket, {
          type: 'welcome',
          bridgeId: this.bridgeId,
          clientId,
          workspaceId: cfg?.workspaceId ?? 'unknown',
          workspaceName: cfg?.workspaceName ?? path.basename(this.store.workspaceRoot),
          ...(cfg?.tenant?.slug ? { tenantSlug: cfg.tenant.slug } : {}),
          ...(cfg?.stream?.primaryCategory ? { primaryCategory: cfg.stream.primaryCategory } : {}),
          ...(cfg?.stream?.categories && cfg.stream.categories.length > 0
            ? { categories: cfg.stream.categories }
            : {}),
          currentVersion,
          streamHeadSeq: this.store.isInitialized() ? this.store.getHead().lastSeq : 0,
          topics,
          latestRelease
        });

        // Catch-up replay before live stream fanout
        if (msg.sinceSeq !== undefined) {
          const catchUp = queryBridgeEnvelopes(this.store, this.replayEngine, {
            sinceSeq: Math.max(0, Math.floor(msg.sinceSeq)),
            topics,
            tags: Array.from(tags),
            pathPrefixes,
            harness: info.harness,
            excludeSelfHarness: sub.excludeSelfHarness,
            bridgeId: this.bridgeId
          });
          for (const env of catchUp) {
            sub.deliver(env);
          }
        }

        registeredClientId = clientId;
        this.subscribers.set(clientId, sub);
        try {
          writeHarnessPresence(this.store, {
            clientId,
            harness: info.harness,
            transport: 'socket',
            topics,
            lastDeliveredSeq: info.lastDeliveredSeq,
            connectedAt: info.connectedAt
          });
        } catch {
          // non-fatal
        }
      }
    };

    socket.on('data', (data: Buffer) => {
      let offset = 0;
      while (offset < data.length) {
        const nlIdx = data.indexOf(0x0a, offset);
        const endIdx = nlIdx === -1 ? data.length : nlIdx;
        const segment = data.subarray(offset, endIdx);

        if (discardingOversized) {
          if (nlIdx !== -1) {
            discardingOversized = false;
            handleLine(null, true);
          }
        } else if (bufferedBytes + segment.length > MAX_SOCKET_LINE_BYTES) {
          chunks = [];
          bufferedBytes = 0;
          if (nlIdx !== -1) {
            handleLine(null, true);
          } else {
            discardingOversized = true;
          }
        } else {
          if (segment.length > 0) {
            chunks.push(Buffer.from(segment));
            bufferedBytes += segment.length;
          }
          if (nlIdx !== -1) {
            const lineBuf = Buffer.concat(chunks, bufferedBytes);
            chunks = [];
            bufferedBytes = 0;
            handleLine(lineBuf, false);
          }
        }
        offset = nlIdx === -1 ? data.length : nlIdx + 1;
      }
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private writeSocketFrame(socket: net.Socket, msg: BridgeWireServerMessage): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(JSON.stringify(msg) + '\n');
    } catch {
      // ignore EPIPE
    }
  }

  private async startHttpServer(cfg: {
    host: string;
    port: number;
    allowRemoteBind: boolean;
  }): Promise<void> {
    const rawTrimmed = cfg.host.trim();
    let cleanHost: string;
    if (!rawTrimmed || rawTrimmed === '127.0.0.1') {
      cleanHost = '127.0.0.1';
    } else if (rawTrimmed === 'localhost') {
      cleanHost = 'localhost';
    } else if (rawTrimmed === '::1') {
      cleanHost = '::1';
    } else {
      if (!cfg.allowRemoteBind) {
        throw new Error(
          `Refusing to bind Bridge HTTP server to non-loopback host "${rawTrimmed}" without explicit allowRemoteBind opt-in.`
        );
      }
      const rebuilt = rebuildFromAlphabet(
        rawTrimmed,
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-:',
        253
      );
      if (!rebuilt) {
        throw new Error('Invalid Bridge HTTP bind host');
      }
      cleanHost = rebuilt;
    }

    const listenPort =
      Number.isInteger(cfg.port) && cfg.port >= 0 && cfg.port <= 65535 ? cfg.port : 0;

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    server.on('error', (err) => this.options.onError?.(err));

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(listenPort, cleanHost);
    });

    if (!this.persistent) {
      server.unref();
    }

    const addr = server.address();
    if (!addr || typeof addr !== 'object' || typeof addr.port !== 'number' || addr.port <= 0) {
      throw new Error('Bridge HTTP server failed to obtain a bound TCP port');
    }
    const boundPort = addr.port;
    const hostUrl = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost;
    this.httpServer = server;
    this.activeHttpUrl = `http://${hostUrl}:${boundPort}`;
  }

  private isAuthorizedRequest(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return false;
    const supplied = header.slice('Bearer '.length).trim();
    if (!supplied) return false;
    return timingSafeCompareToken(supplied, this.authToken);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      if (method === 'GET' && pathname === '/health') {
        const status = this.getStatus();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            bridgeId: status.bridgeId,
            currentVersion: status.currentVersion,
            tenant: status.tenant ?? null,
            primaryCategory: status.primaryCategory ?? null,
            categories: status.categories ?? [],
            streamHeadSeq: status.streamHeadSeq,
            connectedHarnessesCount: status.connectedHarnesses.length,
            latestRelease: status.latestRelease
          })
        );
        return;
      }

      if (method === 'GET' && pathname === '/manifest') {
        const cfg = this.store.readConfig();
        if (!cfg) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Workspace not initialized' }));
          return;
        }
        const manifest = readBridgeBootstrapManifest(this.store) ?? buildBridgeBootstrapManifest(this.store, cfg);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(manifest));
        return;
      }

      if (method === 'GET' && pathname === '/lessons') {
        const state = this.replayEngine.getCurrentState();
        const activeLessons = Object.values(state.lessons).filter((l) => !l.supersededBy);
        const usageCounts = state.lessonUsageCounts ?? {};
        const coreLessons = getInstitutionalLessons().map((l) => ({
          ...l,
          appliedCount: Math.max(
            l.appliedCount,
            Object.prototype.hasOwnProperty.call(usageCounts, l.id) &&
              typeof usageCounts[l.id] === 'number'
              ? usageCounts[l.id]!
              : 0
          )
        }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            streamHeadSeq: state.lastSeq,
            lessons: activeLessons,
            coreLessons,
            usageCount: Array.isArray(state.lessonUsages) ? state.lessonUsages.length : 0,
            usageCountsByLessonId: usageCounts
          })
        );
        return;
      }

      if (method === 'GET' && pathname === '/lessons/usage') {
        const state = this.replayEngine.getCurrentState();
        const lessonIdFilter = parsedUrl.searchParams.get('lessonId')?.trim() || undefined;
        const surfaceRaw = parsedUrl.searchParams.get('surface')?.trim() || undefined;
        const outcomeRaw = parsedUrl.searchParams.get('outcome')?.trim() || undefined;
        const sourceRaw = parsedUrl.searchParams.get('source')?.trim() || undefined;
        const harnessFilter = parsedUrl.searchParams.get('harness')?.trim() || undefined;
        const rawLimit = parsedUrl.searchParams.get('limit')?.trim();
        const limit =
          rawLimit && /^\d+$/.test(rawLimit)
            ? Math.max(1, Math.min(200, Number.parseInt(rawLimit, 10)))
            : undefined;
        const report = buildLessonUsageReport(this.store, state, {
          lessonId: lessonIdFilter,
          surface:
            surfaceRaw && VALID_LESSON_SURFACES.has(surfaceRaw)
              ? (surfaceRaw as LessonTriggerSurface)
              : undefined,
          outcome:
            outcomeRaw && VALID_LESSON_OUTCOMES.has(outcomeRaw)
              ? (outcomeRaw as LessonTriggerOutcome)
              : undefined,
          source:
            sourceRaw && VALID_LESSON_SOURCES.has(sourceRaw)
              ? (sourceRaw as LessonSourceKind)
              : undefined,
          harness: harnessFilter,
          limit
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(report));
        return;
      }

      if (method === 'GET' && pathname === '/releases') {
        const state = this.replayEngine.getCurrentState();
        const currentVersion = getInstalledNumberOneVersion();
        const latestRelease: PropagatedReleaseInfo | null = state.latestRelease
          ? {
              ...state.latestRelease,
              currentVersion,
              updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
                includePrereleases: state.latestRelease.isPrerelease
              })
            }
          : null;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            packageName: getInstalledPackageName(),
            currentVersion,
            updateAvailable: Boolean(latestRelease?.updateAvailable),
            latestRelease,
            releases: Object.values(state.releases ?? {})
          })
        );
        return;
      }

      if (method === 'GET' && pathname === '/agents') {
        const state = this.replayEngine.getCurrentState();
        const statusFilter = parsedUrl.searchParams.get('status')?.trim().toLowerCase();
        const allAgents = Object.values(state.agents ?? {}).sort((a, b) => a.lastSeq - b.lastSeq);
        const agents =
          statusFilter === 'active'
            ? allAgents.filter((a) => a.status === 'starting' || a.status === 'running' || a.status === 'idle')
            : statusFilter
              ? allAgents.filter((a) => a.status === statusFilter)
              : allAgents;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            streamHeadSeq: state.lastSeq,
            totalCount: allAgents.length,
            count: agents.length,
            agents
          })
        );
        return;
      }

      if (method === 'GET' && pathname === '/tasks') {
        const state = this.replayEngine.getCurrentState();
        const statusFilter = parsedUrl.searchParams.get('status')?.trim().toLowerCase();
        const agentIdFilter = parsedUrl.searchParams.get('agentId')?.trim();
        let tasks = Object.values(state.taskStreams ?? {}).sort((a, b) => a.lastSeq - b.lastSeq);
        if (statusFilter === 'active') {
          tasks = tasks.filter((t) => t.status === 'queued' || t.status === 'running' || t.status === 'blocked');
        } else if (statusFilter) {
          tasks = tasks.filter((t) => t.status === statusFilter);
        }
        if (agentIdFilter) {
          tasks = tasks.filter((t) => t.agentId === agentIdFilter);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            streamHeadSeq: state.lastSeq,
            count: tasks.length,
            taskStreams: tasks
          })
        );
        return;
      }

      if (method === 'GET' && pathname === '/enrichment') {
        const cfg = this.store.readConfig();
        const state = this.replayEngine.getCurrentState();
        const focusPaths = (parsedUrl.searchParams.get('paths') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const intent = parsedUrl.searchParams.get('intent')?.trim() || undefined;
        const lessonEngine = new LessonEngine(this.store);
        const authority = new AuthorityEngine(this.store, lessonEngine);
        const authoritativeBrief = authority.compileAuthoritativeBrief(state, focusPaths);
        const activeDirectives = Object.values(state.directives).filter((d) => d.active);
        const relevantLessons =
          intent || focusPaths.length > 0
            ? lessonEngine
                .findRelevantLessons(state, { intent, targetPaths: focusPaths })
                .slice(0, 15)
                .map((m) => m.lesson)
            : Object.values(state.lessons)
                .filter((l) => !l.supersededBy)
                .slice(-15);
        const activeAgents = Object.values(state.agents ?? {}).filter(
          (a) => a.status === 'starting' || a.status === 'running' || a.status === 'idle'
        );
        const activeTaskStreams = Object.values(state.taskStreams ?? {}).filter(
          (t) => t.status === 'queued' || t.status === 'running' || t.status === 'blocked'
        );
        const body = {
          schemaVersion: 1,
          contract: 'numberone-subprocess-enrichment/v1',
          generatedAt: new Date().toISOString(),
          workspace: {
            workspaceId: cfg?.workspaceId ?? 'unknown',
            workspaceName: cfg?.workspaceName ?? path.basename(this.store.workspaceRoot),
            workspaceRoot: this.store.workspaceRoot,
            streamHeadSeq: state.lastSeq,
            streamHeadHash: state.lastEventHash,
            currentBranch: state.currentBranch,
            lastCommitSha: state.lastCommitSha
          },
          topology: {
            tenant: state.tenant
              ? { slug: state.tenant.slug, name: state.tenant.name, ownerId: state.tenant.ownerId }
              : cfg?.tenant
                ? { slug: cfg.tenant.slug, name: cfg.tenant.name, ownerId: cfg.tenant.ownerId }
                : null,
            primaryCategory: state.stream?.primaryCategory ?? cfg?.stream?.primaryCategory ?? null,
            categories: state.stream?.categories ?? cfg?.stream?.categories ?? []
          },
          bridge: {
            manifestPath: getBridgeManifestPath(this.store),
            socketPath: this.activeSocketPath,
            httpUrl: this.activeHttpUrl,
            remoteUrl: cfg?.bridge?.remoteUrl ?? null,
            liveFeedPaths: getBridgeLiveFeedPaths(this.store)
          },
          authoritativeBrief,
          activeDirectives,
          relevantLessons,
          failedAttempts: state.failedAttempts.slice(-15),
          activeDecisions: Object.values(state.decisions)
            .filter((d) => d.status === 'active')
            .slice(-10),
          unresolvedCrashes: state.crashes.filter((c) => !c.resolvedByEventId).slice(-10),
          activeAgents,
          activeTaskStreams
        };
        const enrichmentDigest = hashObject({
          workspaceId: body.workspace.workspaceId,
          streamHeadSeq: body.workspace.streamHeadSeq,
          streamHeadHash: body.workspace.streamHeadHash,
          directiveIds: activeDirectives.map((d) => d.id),
          lessonIds: relevantLessons.map((l) => l.id),
          activeAgentIds: activeAgents.map((a) => a.id),
          activeTaskIds: activeTaskStreams.map((t) => t.id)
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ...body, enrichmentDigest }));
        return;
      }

      if (method === 'GET' && pathname === '/events') {
        if (this.subscribers.size >= this.maxClients) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Bridge subscriber capacity reached' }));
          return;
        }

        const topics = parseTopicsParam(parsedUrl.searchParams.get('topics'));
        const harness = redactSecrets(parsedUrl.searchParams.get('harness') || 'sse-client').slice(
          0,
          128
        );
        const clientId =
          parsedUrl.searchParams.get('clientId')?.trim().slice(0, 96) || `sse-${generateUlid()}`;
        const rawSince =
          parsedUrl.searchParams.get('sinceSeq') ??
          (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null);
        const sinceSeq =
          rawSince !== null && /^\d+$/.test(rawSince.trim())
            ? Number.parseInt(rawSince.trim(), 10)
            : undefined;
        const tags = new Set(
          (parsedUrl.searchParams.get('tags') ?? '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        );
        const pathPrefixes = (parsedUrl.searchParams.get('paths') ?? '')
          .split(',')
          .map((s) => s.trim().replace(/\\/g, '/'))
          .filter(Boolean);
        const excludeSelfHarness = parsedUrl.searchParams.get('excludeSelf') === '1';

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });

        const cfg = this.store.readConfig();
        const state = this.replayEngine.getCurrentState();
        const currentVersion = getInstalledNumberOneVersion();
        const latestRelease: PropagatedReleaseInfo | null = state.latestRelease
          ? {
              ...state.latestRelease,
              currentVersion,
              updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
                includePrereleases: state.latestRelease.isPrerelease
              })
            }
          : null;

        const writeSse = (eventName: string, data: unknown, id?: number) => {
          if (res.destroyed || !res.writable) return;
          try {
            if (id !== undefined) res.write(`id: ${id}\n`);
            res.write(`event: ${eventName}\n`);
            res.write(`data: ${JSON.stringify(data)}\n\n`);
          } catch {
            // ignore broken pipe
          }
        };

        writeSse('welcome', {
          bridgeId: this.bridgeId,
          clientId,
          workspaceId: cfg?.workspaceId ?? 'unknown',
          workspaceName: cfg?.workspaceName ?? path.basename(this.store.workspaceRoot),
          ...(cfg?.tenant?.slug ? { tenantSlug: cfg.tenant.slug } : {}),
          ...(cfg?.stream?.primaryCategory ? { primaryCategory: cfg.stream.primaryCategory } : {}),
          ...(cfg?.stream?.categories && cfg.stream.categories.length > 0
            ? { categories: cfg.stream.categories }
            : {}),
          currentVersion,
          streamHeadSeq: state.lastSeq,
          topics,
          latestRelease
        });

        const now = new Date().toISOString();
        const info: BridgeClientInfo = {
          clientId,
          harness,
          transport: 'sse',
          pid: process.pid,
          procStartTicks: readProcStartTicks(process.pid),
          connectedAt: now,
          lastSeenAt: now,
          lastDeliveredSeq: Math.max(0, sinceSeq ?? state.lastSeq),
          topics
        };

        const sub: InternalSubscriber = {
          info,
          topics: new Set(topics),
          tags,
          pathPrefixes,
          excludeSelfHarness,
          deliver: (env) => {
            if (env.seq <= sub.info.lastDeliveredSeq) return;
            sub.info.lastDeliveredSeq = env.seq;
            sub.info.lastSeenAt = new Date().toISOString();
            writeSse(env.eventType, env, env.seq);
          },
          heartbeat: () => {
            if (!res.destroyed && res.writable) {
              try {
                res.write(`: heartbeat ${Date.now()}\n\n`);
              } catch {
                // ignore broken pipe
              }
            }
          },
          close: () => {
            try {
              res.end();
            } catch {
              // ignore
            }
          }
        };

        // Replay missed events if client provided sinceSeq or Last-Event-ID
        if (sinceSeq !== undefined) {
          const catchUp = queryBridgeEnvelopes(this.store, this.replayEngine, {
            sinceSeq,
            topics,
            tags: Array.from(tags),
            pathPrefixes,
            harness,
            excludeSelfHarness,
            bridgeId: this.bridgeId
          });
          for (const env of catchUp) {
            sub.deliver(env);
          }
        }

        this.subscribers.set(clientId, sub);
        try {
          writeHarnessPresence(this.store, {
            clientId,
            harness,
            transport: 'sse',
            topics,
            lastDeliveredSeq: info.lastDeliveredSeq,
            connectedAt: info.connectedAt
          });
        } catch {
          // non-fatal
        }

        const onClose = () => {
          this.subscribers.delete(clientId);
          removeHarnessPresence(this.store, clientId);
        };
        req.on('close', onClose);
        res.on('close', onClose);
        return;
      }

      if (method === 'POST' && pathname === '/releases/announce') {
        if (!this.isAuthorizedRequest(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Unauthorized: valid Bearer bridge token required' }));
          return;
        }
        const rawText = await readBoundedHttpBody(req, MAX_HTTP_BODY_BYTES);
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid JSON request body' }));
          return;
        }
        const validated = ReleaseManifestSchema.safeParse(parsedBody);
        if (!validated.success) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid release manifest' }));
          return;
        }
        const manifest = validated.data;
        const result = announceNumberOneRelease(this.store, this.replayEngine, {
          version: manifest.version,
          packageName: manifest.packageName,
          releaseTag: manifest.releaseTag,
          npmTag: manifest.npmTag,
          isPrerelease: manifest.isPrerelease,
          releaseUrl: manifest.releaseUrl,
          tarballUrl: manifest.tarballUrl,
          checksumSha256: manifest.checksumSha256,
          releaseNotes: manifest.releaseNotes,
          releasedAt: manifest.releasedAt,
          source: 'release-workflow',
          harness: 'bridge-http',
          force: (parsedBody as { force?: unknown })?.force === true
        });
        res.writeHead(result.announced ? 201 : 200, {
          'Content-Type': 'application/json; charset=utf-8'
        });
        res.end(JSON.stringify(result));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: 'Internal bridge error' }));
      }
    }
  }

  private sendHeartbeats(): void {
    for (const sub of Array.from(this.subscribers.values())) {
      if (sub.info.transport === 'in-process') continue;
      try {
        sub.heartbeat?.();
      } catch {
        // ignore broken connection
      }
      // Keep presence fresh while connected
      try {
        writeHarnessPresence(this.store, {
          clientId: sub.info.clientId,
          harness: sub.info.harness,
          transport: sub.info.transport,
          topics: sub.info.topics,
          lastDeliveredSeq: sub.info.lastDeliveredSeq,
          connectedAt: sub.info.connectedAt
        });
      } catch {
        // non-fatal
      }
    }
  }
}
