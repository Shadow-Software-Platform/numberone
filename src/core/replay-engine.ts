import path from 'node:path';
import {
  compareSemver,
  getInstalledPackageName,
  isValidPackageName,
  parseSemver
} from '../bridge/semver.js';
import { GENESIS_HASH, hashObject } from './hash.js';
import { StreamStore } from './stream-store.js';
import {
  CategoryDefinitionSchema,
  StreamRegistrationConfigSchema,
  TenantDefinitionSchema
} from './tenant.js';
import {
  AgentKind,
  AgentStatus,
  CategoryDefinition,
  DecisionRecord,
  DirectiveRecord,
  EVENT_TYPES,
  EventType,
  IssueRecord,
  KnowledgePractice,
  LESSON_SOURCE_KINDS,
  LESSON_TRIGGER_OUTCOMES,
  LESSON_TRIGGER_SURFACES,
  LessonRecord,
  LessonSourceKind,
  LessonTriggerOutcome,
  LessonTriggerSurface,
  LessonUsageRecord,
  OfficerRole,
  OfficerStateProjection,
  PromptTraceRecord,
  ReleaseRecord,
  StreamEvent,
  TaskStreamEnrichmentMeta,
  TaskStreamEventEntry,
  TaskStreamKind,
  TaskStreamPhase,
  TaskStreamStatus,
  WorkspaceProjection
} from './types.js';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs-helpers.js';
import { isSafeRecordKey } from '../utils/redactor.js';

export interface ReplayOptions {
  untilSeq?: number;
  untilTimestamp?: string;
  persistSnapshot?: boolean;
}

const OFFICER_DEFAULT_KPIS: Record<OfficerRole, string> = {
  engineering: 'runtime_readiness_score',
  security: 'security_posture_score',
  bridge: 'continuous_delivery_score'
};

export const PROJECTION_VERSION = 8;

const MAX_THINKING_RECORDS = 250;
const MAX_PROMPT_TRACES = 250;
const MAX_FAILED_ATTEMPTS = 250;
const MAX_RESOLVED_CRASHES = 250;
const MAX_KPI_HISTORY = 250;
const MAX_SESSIONS_SEEN = 500;
const MAX_RELATED_EVENT_IDS = 100;
const MAX_TASK_STREAM_ENTRIES = 50;
const MAX_AGENT_RECORDS = 500;
const MAX_TASK_STREAM_RECORDS = 500;
const MAX_LESSON_USAGES = 500;

const VALID_LESSON_SOURCES = new Set<string>(LESSON_SOURCE_KINDS);
const VALID_LESSON_SURFACES = new Set<string>(LESSON_TRIGGER_SURFACES);
const VALID_LESSON_OUTCOMES = new Set<string>(LESSON_TRIGGER_OUTCOMES);
const VALID_EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function hydrateNullRecord<T>(src: unknown): Record<string, T> {
  const out = nullRecord<T>();
  if (src && typeof src === 'object' && !Array.isArray(src)) {
    for (const [k, v] of Object.entries(src as Record<string, T>)) {
      if (isSafeRecordKey(k)) {
        out[k] = v;
      }
    }
  }
  return out;
}

function hasOwnSafe<T>(map: Record<string, T>, key: string): boolean {
  return isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(map, key);
}

function createEmptyOfficerProjection(role: OfficerRole): OfficerStateProjection {
  return {
    role,
    knowledgeVersion: 1,
    mainKpiName: OFFICER_DEFAULT_KPIS[role],
    currentKpiScore: null,
    kpiHistory: [],
    practices: nullRecord<KnowledgePractice>(),
    rejectedProposalsCount: 0
  };
}

export function createInitialProjection(workspaceRoot: string, rebuiltAt?: string): WorkspaceProjection {
  return {
    projectionVersion: PROJECTION_VERSION,
    workspaceRoot,
    rebuiltAt: rebuiltAt ?? new Date().toISOString(),
    lastSeq: 0,
    lastEventId: null,
    lastEventHash: GENESIS_HASH,
    eventCountsByType: nullRecord<number>(),
    harnessesSeen: [],
    actorsSeen: [],
    sessionsSeen: [],
    currentBranch: null,
    lastCommitSha: null,
    tenant: null,
    categories: [],
    stream: null,
    files: nullRecord(),
    lessons: nullRecord(),
    lessonUsages: [],
    lessonUsageCounts: nullRecord<number>(),
    decisions: nullRecord(),
    directives: nullRecord(),
    issues: nullRecord(),
    crashes: [],
    recentExecutions: [],
    failedAttempts: [],
    intermediateThinking: [],
    promptTraces: [],
    agents: nullRecord(),
    taskStreams: nullRecord(),
    officers: {
      engineering: createEmptyOfficerProjection('engineering'),
      security: createEmptyOfficerProjection('security'),
      bridge: createEmptyOfficerProjection('bridge')
    },
    partySessions: nullRecord(),
    releases: nullRecord(),
    latestRelease: null,
    syncState: nullRecord()
  };
}

export function computeProjectionDigest(state: WorkspaceProjection): string {
  const { snapshotDigest: _ignored, ...rest } = state;
  return hashObject(rest);
}

function hydrateCachedProjection(raw: WorkspaceProjection): WorkspaceProjection {
  return {
    ...raw,
    tenant: raw.tenant ?? null,
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    stream: raw.stream ?? null,
    eventCountsByType: hydrateNullRecord(raw.eventCountsByType),
    files: hydrateNullRecord(raw.files),
    lessons: hydrateNullRecord(raw.lessons),
    lessonUsages: Array.isArray(raw.lessonUsages) ? raw.lessonUsages : [],
    lessonUsageCounts: hydrateNullRecord(raw.lessonUsageCounts),
    decisions: hydrateNullRecord(raw.decisions),
    directives: hydrateNullRecord(raw.directives),
    issues: hydrateNullRecord(raw.issues),
    promptTraces: Array.isArray(raw.promptTraces) ? raw.promptTraces : [],
    agents: hydrateNullRecord(raw.agents),
    taskStreams: hydrateNullRecord(raw.taskStreams),
    partySessions: hydrateNullRecord(raw.partySessions),
    releases: hydrateNullRecord(raw.releases),
    latestRelease: raw.latestRelease ?? null,
    syncState: hydrateNullRecord(raw.syncState),
    officers: {
      engineering: {
        ...raw.officers.engineering,
        practices: hydrateNullRecord(raw.officers.engineering?.practices)
      },
      security: {
        ...raw.officers.security,
        practices: hydrateNullRecord(raw.officers.security?.practices)
      },
      bridge: {
        ...raw.officers.bridge,
        practices: hydrateNullRecord(raw.officers.bridge?.practices)
      }
    }
  };
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isOfficerRole(value: unknown): value is OfficerRole {
  return value === 'engineering' || value === 'security' || value === 'bridge';
}

function normalizeAgentKind(value: unknown, fallback: AgentKind = 'subprocess'): AgentKind {
  if (
    value === 'harness' ||
    value === 'subagent' ||
    value === 'chat' ||
    value === 'subprocess' ||
    value === 'worker' ||
    value === 'officer'
  ) {
    return value;
  }
  return fallback;
}

function normalizeAgentStatus(value: unknown, fallback: AgentStatus): AgentStatus {
  if (
    value === 'starting' ||
    value === 'running' ||
    value === 'idle' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'crashed' ||
    value === 'stopped'
  ) {
    return value;
  }
  return fallback;
}

function normalizeTaskStreamKind(value: unknown, fallback: TaskStreamKind = 'subprocess'): TaskStreamKind {
  if (
    value === 'subprocess' ||
    value === 'subagent' ||
    value === 'chat' ||
    value === 'command' ||
    value === 'workflow'
  ) {
    return value;
  }
  return fallback;
}

function normalizeTaskStreamStatus(value: unknown, fallback: TaskStreamStatus): TaskStreamStatus {
  if (
    value === 'queued' ||
    value === 'running' ||
    value === 'blocked' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'crashed' ||
    value === 'cancelled'
  ) {
    return value;
  }
  return fallback;
}

function normalizeTaskStreamPhase(value: unknown, fallback: TaskStreamPhase): TaskStreamPhase {
  if (
    value === 'spawn' ||
    value === 'enrich' ||
    value === 'progress' ||
    value === 'output' ||
    value === 'chat' ||
    value === 'complete' ||
    value === 'fail' ||
    value === 'crash'
  ) {
    return value;
  }
  return fallback;
}

function isTerminalAgentStatus(status: AgentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'crashed' || status === 'stopped';
}

function isTerminalTaskStatus(status: TaskStreamStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'crashed' || status === 'cancelled';
}

function parseEnrichmentMeta(raw: unknown): TaskStreamEnrichmentMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const digest = asString(rec.digest);
  if (!digest) return undefined;
  return {
    applied: rec.applied !== false,
    sourceSeq: Math.max(0, Math.floor(asNumber(rec.sourceSeq, 0))),
    digest,
    contextFilePath: asString(rec.contextFilePath) || undefined,
    briefFilePath: asString(rec.briefFilePath) || undefined,
    briefIncluded: rec.briefIncluded !== false,
    lessonsCount: Math.max(0, Math.floor(asNumber(rec.lessonsCount, 0))),
    directivesCount: Math.max(0, Math.floor(asNumber(rec.directivesCount, 0))),
    decisionsCount: Math.max(0, Math.floor(asNumber(rec.decisionsCount, 0))),
    failedAttemptsCount: Math.max(0, Math.floor(asNumber(rec.failedAttemptsCount, 0))),
    activeAgentsCount: Math.max(0, Math.floor(asNumber(rec.activeAgentsCount, 0))),
    activeTaskStreamsCount: Math.max(0, Math.floor(asNumber(rec.activeTaskStreamsCount, 0)))
  };
}

function trimBoundedRecordMap<T extends { lastSeq: number; status: string }>(
  map: Record<string, T>,
  maxSize: number,
  isTerminal: (status: string) => boolean
): void {
  const entries = Object.entries(map);
  if (entries.length <= maxSize) return;
  const terminalSorted = entries
    .filter(([, rec]) => isTerminal(rec.status))
    .sort((a, b) => a[1].lastSeq - b[1].lastSeq);
  let excess = entries.length - maxSize;
  for (const [k] of terminalSorted) {
    if (excess <= 0) break;
    delete map[k];
    excess -= 1;
  }
}

function applyAgentAndTaskStreamPayload(state: WorkspaceProjection, event: StreamEvent): void {
  const p = event.payload;
  const rawAgent =
    p.agent && typeof p.agent === 'object' && !Array.isArray(p.agent)
      ? (p.agent as Record<string, unknown>)
      : null;
  const rawTask =
    p.taskStream && typeof p.taskStream === 'object' && !Array.isArray(p.taskStream)
      ? (p.taskStream as Record<string, unknown>)
      : null;

  if (!rawAgent && !rawTask) return;

  const privileged = isPrivilegedActor(event.actor.kind);
  const enrichmentMeta = parseEnrichmentMeta(p.enrichment ?? rawTask?.enrichment);

  const defaultAgentStatus: AgentStatus =
    event.type === 'exec.completed'
      ? 'completed'
      : event.type === 'exec.failed'
        ? 'failed'
        : event.type === 'exec.crashed'
          ? 'crashed'
          : 'running';

  const defaultTaskStatus: TaskStreamStatus =
    event.type === 'exec.completed'
      ? 'completed'
      : event.type === 'exec.failed'
        ? 'failed'
        : event.type === 'exec.crashed'
          ? 'crashed'
          : 'running';

  const defaultPhase: TaskStreamPhase =
    event.type === 'exec.started' || event.type === 'harness.switched'
      ? 'spawn'
      : event.type === 'exec.completed'
        ? 'complete'
        : event.type === 'exec.failed'
          ? 'fail'
          : event.type === 'exec.crashed'
            ? 'crash'
            : 'progress';

  let resolvedAgentId = '';
  let resolvedAgentName = '';
  let resolvedAgentRole = '';

  if (rawAgent) {
    const agentId = asString(rawAgent.id).slice(0, 128);
    if (agentId && isSafeRecordKey(agentId)) {
      resolvedAgentId = agentId;
      const existing = hasOwnSafe(state.agents, agentId) ? state.agents[agentId] : undefined;
      // L4 guard: unprivileged ai-agent cannot mutate an already-terminated agent owned by another actor
      const lockedByTerminal =
        !privileged && existing !== undefined && isTerminalAgentStatus(existing.status);
      if (!lockedByTerminal) {
        const nextStatus = normalizeAgentStatus(rawAgent.status, defaultAgentStatus);
        const nextName = asString(rawAgent.name, existing?.name ?? agentId).slice(0, 160);
        const nextRole = asString(rawAgent.role, existing?.role ?? 'subprocess').slice(0, 80);
        resolvedAgentName = nextName;
        resolvedAgentRole = nextRole;
        const nextKind = normalizeAgentKind(rawAgent.kind, existing?.kind ?? 'subprocess');
        const nextParentAgentId =
          asString(rawAgent.parentAgentId, existing?.parentAgentId ?? '').slice(0, 128) || undefined;
        const nextRootAgentId =
          asString(rawAgent.rootAgentId, existing?.rootAgentId ?? nextParentAgentId ?? agentId).slice(0, 128) ||
          agentId;
        const nextTaskStreamId =
          asString(rawAgent.taskStreamId, asString(rawTask?.id, existing?.taskStreamId ?? '')).slice(0, 128) ||
          undefined;
        const nextParentTaskStreamId =
          asString(
            rawAgent.parentTaskStreamId,
            asString(rawTask?.parentTaskStreamId, existing?.parentTaskStreamId ?? '')
          ).slice(0, 128) || undefined;
        const pidVal =
          typeof rawAgent.pid === 'number' && Number.isInteger(rawAgent.pid) && rawAgent.pid > 0
            ? rawAgent.pid
            : typeof p.pid === 'number' && Number.isInteger(p.pid) && p.pid > 0
              ? p.pid
              : existing?.pid;
        const exitCode =
          typeof p.exitCode === 'number' || p.exitCode === null
            ? (p.exitCode as number | null)
            : typeof rawAgent.exitCode === 'number' || rawAgent.exitCode === null
              ? (rawAgent.exitCode as number | null)
              : existing?.exitCode;
        const signal =
          typeof p.signal === 'string' || p.signal === null
            ? (p.signal as string | null)
            : typeof rawAgent.signal === 'string' || rawAgent.signal === null
              ? (rawAgent.signal as string | null)
              : existing?.signal;
        const mergedTags = Array.from(
          new Set([...(existing?.tags ?? []), ...asStringArray(rawAgent.tags), ...event.tags])
        ).slice(0, 40);

        state.agents[agentId] = {
          id: agentId,
          name: nextName,
          role: nextRole,
          kind: nextKind,
          harness: asString(rawAgent.harness, existing?.harness ?? event.harness).slice(0, 128),
          status: nextStatus,
          ...(nextParentAgentId ? { parentAgentId: nextParentAgentId } : {}),
          rootAgentId: nextRootAgentId,
          sessionId: existing?.sessionId ?? event.sessionId,
          ...(nextTaskStreamId ? { taskStreamId: nextTaskStreamId } : {}),
          ...(nextParentTaskStreamId ? { parentTaskStreamId: nextParentTaskStreamId } : {}),
          ...(pidVal !== undefined ? { pid: pidVal } : {}),
          ...(asString(rawAgent.command, asString(p.command, existing?.command ?? ''))
            ? { command: asString(rawAgent.command, asString(p.command, existing?.command ?? '')).slice(0, 500) }
            : {}),
          ...(asString(rawAgent.cwd, asString(p.cwd, existing?.cwd ?? ''))
            ? { cwd: asString(rawAgent.cwd, asString(p.cwd, existing?.cwd ?? '')).slice(0, 500) }
            : {}),
          ...(enrichmentMeta?.digest || existing?.enrichmentDigest
            ? { enrichmentDigest: enrichmentMeta?.digest ?? existing?.enrichmentDigest }
            : {}),
          ...(enrichmentMeta?.sourceSeq !== undefined || existing?.enrichmentSeq !== undefined
            ? { enrichmentSeq: enrichmentMeta?.sourceSeq ?? existing?.enrichmentSeq }
            : {}),
          startedAt: existing?.startedAt ?? event.timestamp,
          updatedAt: event.timestamp,
          ...(isTerminalAgentStatus(nextStatus)
            ? { endedAt: event.timestamp }
            : existing?.endedAt
              ? { endedAt: existing.endedAt }
              : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(signal !== undefined ? { signal } : {}),
          eventCount: (existing?.eventCount ?? 0) + 1,
          lastEventId: event.id,
          lastSeq: event.seq,
          tags: mergedTags
        };
        trimBoundedRecordMap(state.agents, MAX_AGENT_RECORDS, (st) =>
          isTerminalAgentStatus(st as AgentStatus)
        );
      }
    }
  }

  if (rawTask) {
    const taskId = asString(rawTask.id, event.correlationId ?? '').slice(0, 128);
    if (taskId && isSafeRecordKey(taskId)) {
      const existing = hasOwnSafe(state.taskStreams, taskId) ? state.taskStreams[taskId] : undefined;
      const lockedByTerminal =
        !privileged && existing !== undefined && isTerminalTaskStatus(existing.status);
      if (!lockedByTerminal) {
        const nextStatus = normalizeTaskStreamStatus(rawTask.status, defaultTaskStatus);
        const phase = normalizeTaskStreamPhase(rawTask.phase ?? p.phase, defaultPhase);
        const agentId =
          resolvedAgentId ||
          asString(rawTask.agentId, existing?.agentId ?? event.actor.id).slice(0, 128);
        const agentName =
          resolvedAgentName ||
          asString(rawTask.agentName, existing?.agentName ?? event.actor.name ?? agentId).slice(0, 160);
        const agentRole =
          resolvedAgentRole ||
          asString(rawTask.agentRole, existing?.agentRole ?? '').slice(0, 80) ||
          undefined;
        const parentTaskStreamId =
          asString(rawTask.parentTaskStreamId, existing?.parentTaskStreamId ?? '').slice(0, 128) ||
          undefined;
        const parentAgentId =
          asString(
            rawTask.parentAgentId,
            asString(rawAgent?.parentAgentId, existing?.parentAgentId ?? '')
          ).slice(0, 128) || undefined;
        const rootTaskStreamId =
          asString(
            rawTask.rootTaskStreamId,
            existing?.rootTaskStreamId ?? parentTaskStreamId ?? taskId
          ).slice(0, 128) || taskId;
        const progressPct =
          typeof rawTask.progressPct === 'number' && Number.isFinite(rawTask.progressPct)
            ? Math.max(0, Math.min(100, Math.round(rawTask.progressPct)))
            : nextStatus === 'completed'
              ? 100
              : existing?.progressPct;
        const rawChannel = rawTask.streamChannel ?? p.streamChannel;
        const streamChannel: TaskStreamEventEntry['streamChannel'] =
          rawChannel === 'stdout' ||
          rawChannel === 'stderr' ||
          rawChannel === 'status' ||
          rawChannel === 'chat'
            ? rawChannel
            : undefined;
        const excerpt = asString(rawTask.excerpt, asString(p.excerpt)).slice(0, 600) || undefined;

        const entry: TaskStreamEventEntry = {
          eventId: event.id,
          seq: event.seq,
          timestamp: event.timestamp,
          eventType: event.type,
          phase,
          summary: event.summary.slice(0, 300),
          ...(progressPct !== undefined ? { progressPct } : {}),
          ...(streamChannel ? { streamChannel } : {}),
          ...(excerpt ? { excerpt } : {})
        };

        const recentEntries = [...(existing?.recentEntries ?? []), entry].slice(-MAX_TASK_STREAM_ENTRIES);
        const affectedPaths = Array.from(
          new Set([...(existing?.affectedPaths ?? []), ...event.affectedPaths])
        ).slice(0, 50);
        const mergedTags = Array.from(
          new Set([...(existing?.tags ?? []), ...asStringArray(rawTask.tags), ...event.tags])
        ).slice(0, 40);
        const pidVal =
          typeof rawTask.pid === 'number' && Number.isInteger(rawTask.pid) && rawTask.pid > 0
            ? rawTask.pid
            : typeof p.pid === 'number' && Number.isInteger(p.pid) && p.pid > 0
              ? p.pid
              : existing?.pid;
        const durationMs =
          typeof p.durationMs === 'number' && Number.isFinite(p.durationMs)
            ? Math.max(0, Math.round(p.durationMs))
            : typeof rawTask.durationMs === 'number' && Number.isFinite(rawTask.durationMs)
              ? Math.max(0, Math.round(rawTask.durationMs))
              : existing?.durationMs;
        const exitCode =
          typeof p.exitCode === 'number' || p.exitCode === null
            ? (p.exitCode as number | null)
            : typeof rawTask.exitCode === 'number' || rawTask.exitCode === null
              ? (rawTask.exitCode as number | null)
              : existing?.exitCode;
        const signal =
          typeof p.signal === 'string' || p.signal === null
            ? (p.signal as string | null)
            : typeof rawTask.signal === 'string' || rawTask.signal === null
              ? (rawTask.signal as string | null)
              : existing?.signal;
        const errorSignature =
          asString(p.errorSignature, asString(rawTask.errorSignature, existing?.errorSignature ?? ''))
            .slice(0, 300) || undefined;

        state.taskStreams[taskId] = {
          id: taskId,
          title: asString(rawTask.title, existing?.title ?? event.summary).slice(0, 240),
          kind: normalizeTaskStreamKind(rawTask.kind, existing?.kind ?? 'subprocess'),
          status: nextStatus,
          agentId,
          agentName,
          ...(agentRole ? { agentRole } : {}),
          ...(parentTaskStreamId ? { parentTaskStreamId } : {}),
          ...(parentAgentId ? { parentAgentId } : {}),
          rootTaskStreamId,
          harness: asString(rawTask.harness, existing?.harness ?? event.harness).slice(0, 128),
          sessionId: existing?.sessionId ?? event.sessionId,
          ...(asString(rawTask.command, asString(p.command, existing?.command ?? ''))
            ? { command: asString(rawTask.command, asString(p.command, existing?.command ?? '')).slice(0, 500) }
            : {}),
          ...(asString(rawTask.cwd, asString(p.cwd, existing?.cwd ?? ''))
            ? { cwd: asString(rawTask.cwd, asString(p.cwd, existing?.cwd ?? '')).slice(0, 500) }
            : {}),
          ...(pidVal !== undefined ? { pid: pidVal } : {}),
          ...(asString(rawTask.tenantSlug, existing?.tenantSlug ?? state.tenant?.slug ?? '')
            ? { tenantSlug: asString(rawTask.tenantSlug, existing?.tenantSlug ?? state.tenant?.slug ?? '') }
            : {}),
          ...(asString(rawTask.primaryCategory, existing?.primaryCategory ?? state.stream?.primaryCategory ?? '')
            ? {
                primaryCategory: asString(
                  rawTask.primaryCategory,
                  existing?.primaryCategory ?? state.stream?.primaryCategory ?? ''
                )
              }
            : {}),
          ...(enrichmentMeta || existing?.enrichment
            ? { enrichment: enrichmentMeta ?? existing?.enrichment }
            : {}),
          startedAt: existing?.startedAt ?? event.timestamp,
          updatedAt: event.timestamp,
          ...(isTerminalTaskStatus(nextStatus)
            ? { endedAt: event.timestamp }
            : existing?.endedAt
              ? { endedAt: existing.endedAt }
              : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(progressPct !== undefined ? { progressPct } : {}),
          ...(errorSignature ? { errorSignature } : {}),
          affectedPaths,
          tags: mergedTags,
          eventCount: (existing?.eventCount ?? 0) + 1,
          firstEventId: existing?.firstEventId ?? event.id,
          lastEventId: event.id,
          firstSeq: existing?.firstSeq ?? event.seq,
          lastSeq: event.seq,
          recentEntries
        };
        trimBoundedRecordMap(state.taskStreams, MAX_TASK_STREAM_RECORDS, (st) =>
          isTerminalTaskStatus(st as TaskStreamStatus)
        );
      }
    }
  }
}

function addUnique(list: string[], item: string, maxLen?: number): void {
  if (item && !list.includes(item)) {
    list.push(item);
    if (maxLen && list.length > maxLen) {
      list.splice(0, list.length - maxLen);
    }
  }
}

const MAX_UNRESOLVED_CRASHES = 500;

function isPrivilegedActor(kind: StreamEvent['actor']['kind']): boolean {
  return kind === 'numberone' || kind === 'officer' || kind === 'human';
}

function trimCrashesWindow(crashes: WorkspaceProjection['crashes']): void {
  const resolved = crashes.filter((c) => Boolean(c.resolvedByEventId));
  const unresolved = crashes.filter((c) => !c.resolvedByEventId);
  if (resolved.length <= MAX_RESOLVED_CRASHES && unresolved.length <= MAX_UNRESOLVED_CRASHES) return;
  const keptResolved = resolved.slice(-MAX_RESOLVED_CRASHES);
  const keptUnresolved = unresolved.slice(-MAX_UNRESOLVED_CRASHES);
  crashes.length = 0;
  crashes.push(...[...keptUnresolved, ...keptResolved].sort((a, b) => a.seq - b.seq));
}

const GENERIC_DIRECTIVE_TAGS = new Set(['directive', 'advisory', 'mandatory', 'blocking']);

/**
 * Pure deterministic reducer: applies a single atomic StreamEvent to a WorkspaceProjection.
 * Enforces prototype-pollution guards (`isSafeRecordKey` + `Object.hasOwn`) and actor privilege boundaries.
 */
export function applyEventToProjection(state: WorkspaceProjection, event: StreamEvent): WorkspaceProjection {
  state.lastSeq = event.seq;
  state.lastEventId = event.id;
  state.lastEventHash = event.hash;
  if (isSafeRecordKey(event.type)) {
    state.eventCountsByType[event.type] =
      (hasOwnSafe(state.eventCountsByType, event.type) ? state.eventCountsByType[event.type]! : 0) + 1;
  }
  addUnique(state.harnessesSeen, event.harness, 100);
  addUnique(state.actorsSeen, `${event.actor.kind}:${event.actor.id}`, 200);
  addUnique(state.sessionsSeen, event.sessionId, MAX_SESSIONS_SEEN);

  applyAgentAndTaskStreamPayload(state, event);

  const p = event.payload;
  const snapshotBlob = event.blobs.find((b) => b.key === 'snapshot');

  switch (event.type) {
    case 'workspace.attached': {
      // Security (L4 boundary): only privileged local actors may mutate workspace tenant/category topology
      if (!isPrivilegedActor(event.actor.kind)) break;
      if (p.tenant !== undefined) {
        const parsedTenant = TenantDefinitionSchema.safeParse(p.tenant);
        if (parsedTenant.success) {
          state.tenant = parsedTenant.data;
        }
      }
      if (Array.isArray(p.categories)) {
        const validCategories: CategoryDefinition[] = [];
        const seenSlugs = new Set<string>();
        for (const item of p.categories) {
          const parsedCat = CategoryDefinitionSchema.safeParse(item);
          if (parsedCat.success && !seenSlugs.has(parsedCat.data.slug)) {
            seenSlugs.add(parsedCat.data.slug);
            validCategories.push(parsedCat.data);
          }
        }
        if (validCategories.length > 0) {
          state.categories = validCategories;
        }
      }
      if (p.stream !== undefined) {
        const parsedStream = StreamRegistrationConfigSchema.safeParse(p.stream);
        if (parsedStream.success) {
          state.stream = parsedStream.data;
        }
      }
      break;
    }

    case 'workspace.snapshot': {
      if (Array.isArray(p.files)) {
        const seenPaths = new Set<string>();
        for (const item of p.files) {
          if (item && typeof item === 'object') {
            const rec = item as {
              path?: unknown;
              contentHash?: unknown;
              snapshotBlobHash?: unknown;
            };
            const filePath = asString(rec.path);
            if (!isSafeRecordKey(filePath)) continue;
            seenPaths.add(filePath);
            const existing = hasOwnSafe(state.files, filePath) ? state.files[filePath] : undefined;
            const nextHash = asString(rec.contentHash) || undefined;
            const unchanged = existing && existing.status === 'exists' && existing.lastHash === nextHash;
            state.files[filePath] = {
              path: filePath,
              status: 'exists',
              lastHash: nextHash ?? existing?.lastHash,
              lastSnapshotBlobHash: asString(rec.snapshotBlobHash) || existing?.lastSnapshotBlobHash,
              lastModifiedAt: unchanged ? existing.lastModifiedAt : event.timestamp,
              lastModifiedBy: unchanged ? existing.lastModifiedBy : event.actor,
              changeCount: unchanged ? existing.changeCount : (existing?.changeCount ?? 0) + 1,
              recentEventIds: unchanged
                ? existing.recentEventIds
                : existing
                  ? [...existing.recentEventIds, event.id].slice(-20)
                  : [event.id]
            };
          }
        }
        // Mark previously existing files absent from the new full snapshot as deleted
        for (const [existingPath, rec] of Object.entries(state.files)) {
          if (rec.status === 'exists' && !seenPaths.has(existingPath)) {
            rec.status = 'deleted';
            rec.lastModifiedAt = event.timestamp;
            rec.recentEventIds = [...rec.recentEventIds, event.id].slice(-20);
          }
        }
      }
      break;
    }

    case 'fs.created':
    case 'fs.modified': {
      const filePath = asString(p.path, event.affectedPaths[0] ?? '');
      if (isSafeRecordKey(filePath)) {
        const existing = hasOwnSafe(state.files, filePath) ? state.files[filePath] : undefined;
        const recent = existing ? [...existing.recentEventIds, event.id].slice(-20) : [event.id];
        state.files[filePath] = {
          path: filePath,
          status: 'exists',
          lastHash: asString(p.contentHash) || existing?.lastHash,
          lastSnapshotBlobHash: snapshotBlob?.sha256 ?? existing?.lastSnapshotBlobHash,
          lastModifiedAt: event.timestamp,
          lastModifiedBy: event.actor,
          changeCount: (existing?.changeCount ?? 0) + 1,
          recentEventIds: recent
        };
      }
      break;
    }

    case 'fs.deleted': {
      const filePath = asString(p.path, event.affectedPaths[0] ?? '');
      if (isSafeRecordKey(filePath)) {
        const existing = hasOwnSafe(state.files, filePath) ? state.files[filePath] : undefined;
        state.files[filePath] = {
          path: filePath,
          status: 'deleted',
          lastHash: existing?.lastHash,
          lastSnapshotBlobHash: existing?.lastSnapshotBlobHash,
          lastModifiedAt: event.timestamp,
          lastModifiedBy: event.actor,
          changeCount: (existing?.changeCount ?? 0) + 1,
          recentEventIds: existing ? [...existing.recentEventIds, event.id].slice(-20) : [event.id]
        };
      }
      break;
    }

    case 'fs.renamed': {
      const fromPath = asString(p.fromPath);
      const toPath = asString(p.toPath);
      const prevEntry = isSafeRecordKey(fromPath) && hasOwnSafe(state.files, fromPath) ? state.files[fromPath] : undefined;
      if (fromPath && prevEntry) {
        prevEntry.status = 'deleted';
        prevEntry.lastModifiedAt = event.timestamp;
        prevEntry.recentEventIds = [...prevEntry.recentEventIds, event.id].slice(-20);
      }
      if (isSafeRecordKey(toPath)) {
        const existing = hasOwnSafe(state.files, toPath) ? state.files[toPath] : undefined;
        state.files[toPath] = {
          path: toPath,
          status: 'exists',
          lastHash: asString(p.contentHash) || prevEntry?.lastHash || existing?.lastHash,
          lastSnapshotBlobHash:
            snapshotBlob?.sha256 ?? prevEntry?.lastSnapshotBlobHash ?? existing?.lastSnapshotBlobHash,
          lastModifiedAt: event.timestamp,
          lastModifiedBy: event.actor,
          changeCount: (existing?.changeCount ?? 0) + 1,
          recentEventIds: existing ? [...existing.recentEventIds, event.id].slice(-20) : [event.id]
        };
      }
      break;
    }

    case 'git.commit': {
      const sha = asString(p.sha);
      const branch = asString(p.branch);
      if (sha) state.lastCommitSha = sha;
      if (branch) state.currentBranch = branch;
      break;
    }

    case 'git.checkout':
    case 'git.merge':
    case 'git.rebase': {
      const branch = asString(p.branch, asString(p.toBranch));
      if (branch) state.currentBranch = branch;
      break;
    }

    case 'exec.failed':
    case 'exec.crashed': {
      state.crashes.push({
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        command: asString(p.command, event.summary),
        exitCode: typeof p.exitCode === 'number' ? p.exitCode : null,
        signal: typeof p.signal === 'string' ? p.signal : null,
        errorSignature: asString(p.errorSignature, asString(p.stderrExcerpt, event.summary).slice(0, 180)),
        excerpt: asString(p.stderrExcerpt, asString(p.stdoutExcerpt, event.summary)).slice(0, 500),
        affectedPaths: event.affectedPaths
      });
      trimCrashesWindow(state.crashes);
      if (!state.recentExecutions) state.recentExecutions = [];
      state.recentExecutions.push({ seq: event.seq, ok: false });
      if (state.recentExecutions.length > 50) {
        state.recentExecutions.splice(0, state.recentExecutions.length - 50);
      }
      break;
    }

    case 'exec.completed': {
      // Only privileged actors (numberone, officer, human) may resolve crashes via exec.completed
      if (!isPrivilegedActor(event.actor.kind)) break;
      if (!state.recentExecutions) state.recentExecutions = [];
      state.recentExecutions.push({ seq: event.seq, ok: true });
      if (state.recentExecutions.length > 50) {
        state.recentExecutions.splice(0, state.recentExecutions.length - 50);
      }
      const command = asString(p.command);
      if (command) {
        // Resolve ALL preceding unresolved crashes for this command (stopping at any prior resolved entry)
        for (let i = state.crashes.length - 1; i >= 0; i--) {
          const c = state.crashes[i]!;
          if (c.command !== command) continue;
          if (c.resolvedByEventId) break;
          c.resolvedByEventId = event.id;
        }
        trimCrashesWindow(state.crashes);
      }
      break;
    }

    case 'attempt.failed': {
      state.failedAttempts.push({
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        approach: asString(p.approach, event.summary).slice(0, 500),
        reason: asString(p.reason, 'Failed without explicit reason').slice(0, 500),
        affectedPaths: event.affectedPaths,
        tags: event.tags
      });
      if (state.failedAttempts.length > MAX_FAILED_ATTEMPTS) {
        state.failedAttempts.splice(0, state.failedAttempts.length - MAX_FAILED_ATTEMPTS);
      }
      break;
    }

    case 'chat.turn': {
      const inputText = asString(p.input, asString(p.prompt)).trim();
      const inferenceText = asString(p.inference, asString(p.thinking, asString(p.thought))).trim();
      const outputText = asString(p.output, asString(p.response)).trim();
      if (inputText || inferenceText || outputText) {
        const promptId = asString(p.promptId, event.id);
        const model = asString(p.model).trim() || undefined;
        const latencyMs =
          typeof p.latencyMs === 'number' && Number.isFinite(p.latencyMs) && p.latencyMs >= 0
            ? Math.round(p.latencyMs)
            : undefined;
        const inputBlobHash = event.blobs.find((b) => b.key === 'promptInput')?.sha256;
        const inferenceBlobHash = event.blobs.find((b) => b.key === 'promptInference')?.sha256;
        const outputBlobHash = event.blobs.find((b) => b.key === 'promptOutput')?.sha256;

        const record: PromptTraceRecord = {
          id: promptId,
          eventId: event.id,
          seq: event.seq,
          timestamp: event.timestamp,
          harness: event.harness,
          sessionId: event.sessionId,
          actor: event.actor,
          ...(model ? { model } : {}),
          ...(latencyMs !== undefined ? { latencyMs } : {}),
          input: inputText.slice(0, 4000),
          inference: inferenceText.slice(0, 4000),
          output: outputText.slice(0, 4000),
          ...(inputBlobHash ? { inputBlobHash } : {}),
          ...(inferenceBlobHash ? { inferenceBlobHash } : {}),
          ...(outputBlobHash ? { outputBlobHash } : {}),
          affectedPaths: event.affectedPaths,
          tags: event.tags
        };
        state.promptTraces.push(record);
        if (state.promptTraces.length > MAX_PROMPT_TRACES) {
          state.promptTraces.splice(0, state.promptTraces.length - MAX_PROMPT_TRACES);
        }
      }
      break;
    }

    case 'chat.thinking': {
      state.intermediateThinking.push({
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        harness: event.harness,
        sessionId: event.sessionId,
        thought: asString(p.thought, event.summary).slice(0, 600),
        tags: event.tags
      });
      if (state.intermediateThinking.length > MAX_THINKING_RECORDS) {
        state.intermediateThinking.splice(0, state.intermediateThinking.length - MAX_THINKING_RECORDS);
      }
      break;
    }

    case 'lesson.captured': {
      const lessonId = asString(p.lessonId, event.id);
      if (!isSafeRecordKey(lessonId)) break;
      const privileged = isPrivilegedActor(event.actor.kind);
      // Unprivileged actors (e.g., L4 AI sessions) cannot overwrite existing lessons or self-verify
      if (!privileged && hasOwnSafe(state.lessons, lessonId)) break;
      const sev = p.severity;
      const severity: LessonRecord['severity'] =
        sev === 'low' || sev === 'medium' || sev === 'high' || sev === 'critical' ? sev : 'medium';
      const priorAppliedCount = hasOwnSafe(state.lessonUsageCounts, lessonId)
        ? state.lessonUsageCounts[lessonId]!
        : 0;
      const rawSource = asString(p.lessonSource, asString(p.source));
      const source: LessonSourceKind = VALID_LESSON_SOURCES.has(rawSource)
        ? (rawSource as LessonSourceKind)
        : 'workspace';
      state.lessons[lessonId] = {
        id: lessonId,
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        title: asString(p.title, event.summary),
        problem: asString(p.problem, event.summary),
        rootCause: asString(p.rootCause, 'Recorded from workspace stream'),
        failedApproaches: asStringArray(p.failedApproaches),
        resolution: asString(p.resolution, ''),
        preventionRule: asString(p.preventionRule, asString(p.resolution, event.summary)),
        errorSignatures: asStringArray(p.errorSignatures),
        affectedPaths: event.affectedPaths,
        tags: event.tags,
        severity,
        verified: privileged ? Boolean(p.verified) : false,
        appliedCount: priorAppliedCount,
        source,
        sourceEventIds: asStringArray(p.sourceEventIds)
      };
      break;
    }

    case 'lesson.verified': {
      if (!isPrivilegedActor(event.actor.kind)) break;
      const lessonId = asString(p.lessonId);
      if (hasOwnSafe(state.lessons, lessonId)) {
        state.lessons[lessonId]!.verified = true;
      }
      break;
    }

    case 'lesson.applied': {
      const lessonId = asString(p.lessonId).slice(0, 160);
      if (!lessonId || !isSafeRecordKey(lessonId)) break;

      const existingLesson = hasOwnSafe(state.lessons, lessonId) ? state.lessons[lessonId] : undefined;
      const rawSurface = asString(p.surface);
      const surface: LessonTriggerSurface = VALID_LESSON_SURFACES.has(rawSurface)
        ? (rawSurface as LessonTriggerSurface)
        : 'manual';
      const rawOutcome = asString(p.outcome);
      const outcome: LessonTriggerOutcome = VALID_LESSON_OUTCOMES.has(rawOutcome)
        ? (rawOutcome as LessonTriggerOutcome)
        : 'applied';
      const rawSource = asString(p.lessonSource, asString(p.source));
      const lessonSource: LessonSourceKind = VALID_LESSON_SOURCES.has(rawSource)
        ? (rawSource as LessonSourceKind)
        : existingLesson
          ? (existingLesson.source ?? 'workspace')
          : lessonId.startsWith('n1-core-')
            ? 'core'
            : lessonId.startsWith('glesson-')
              ? 'global'
              : 'workspace';

      state.lessonUsageCounts[lessonId] =
        (hasOwnSafe(state.lessonUsageCounts, lessonId) ? state.lessonUsageCounts[lessonId]! : 0) + 1;

      if (existingLesson) {
        existingLesson.appliedCount += 1;
        existingLesson.lastAppliedAt = event.timestamp;
        existingLesson.lastAppliedEventId = event.id;
        existingLesson.lastTriggerSurface = surface;
        existingLesson.lastTriggerOutcome = outcome;
      }

      const rawTriggerType = asString(p.triggerEventType);
      const triggerEventType: EventType | undefined = VALID_EVENT_TYPE_SET.has(rawTriggerType)
        ? (rawTriggerType as EventType)
        : undefined;
      const rawScore =
        typeof p.score === 'number' && Number.isFinite(p.score) ? Math.round(p.score) : undefined;
      const rawAgentObj =
        p.agent && typeof p.agent === 'object' && !Array.isArray(p.agent)
          ? (p.agent as Record<string, unknown>)
          : null;
      const rawTaskObj =
        p.taskStream && typeof p.taskStream === 'object' && !Array.isArray(p.taskStream)
          ? (p.taskStream as Record<string, unknown>)
          : null;
      const agentId = asString(p.agentId, asString(rawAgentObj?.id)).slice(0, 128) || undefined;
      const taskStreamId =
        asString(p.taskStreamId, asString(rawTaskObj?.id)).slice(0, 128) || undefined;
      const triggerEventId =
        asString(p.triggerEventId, event.causationId ?? '').slice(0, 128) || undefined;

      const usageRecord: LessonUsageRecord = {
        id: asString(p.usageId, event.id).slice(0, 128),
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        lessonId,
        lessonTitle: asString(p.lessonTitle, existingLesson?.title ?? event.summary).slice(0, 240),
        lessonSource,
        surface,
        outcome,
        ...(rawScore !== undefined ? { score: rawScore } : {}),
        matchReasons: asStringArray(p.matchReasons).slice(0, 12),
        context: asString(p.context, event.summary).slice(0, 1000),
        ...(triggerEventId ? { triggerEventId } : {}),
        ...(triggerEventType ? { triggerEventType } : {}),
        harness: event.harness,
        sessionId: event.sessionId,
        actor: event.actor,
        ...(agentId ? { agentId } : {}),
        ...(taskStreamId ? { taskStreamId } : {}),
        affectedPaths: event.affectedPaths.slice(0, 40),
        tags: event.tags.slice(0, 32)
      };

      state.lessonUsages.push(usageRecord);
      if (state.lessonUsages.length > MAX_LESSON_USAGES) {
        state.lessonUsages.splice(0, state.lessonUsages.length - MAX_LESSON_USAGES);
      }
      break;
    }

    case 'lesson.superseded': {
      if (!isPrivilegedActor(event.actor.kind)) break;
      const lessonId = asString(p.lessonId);
      const supersededBy = asString(p.supersededBy, event.id);
      if (hasOwnSafe(state.lessons, lessonId)) {
        state.lessons[lessonId]!.supersededBy = supersededBy;
      }
      break;
    }

    case 'decision.recorded': {
      const isL4Agent = event.actor.kind === 'ai-agent';
      const decisionId = asString(p.decisionId, event.id);
      if (!isSafeRecordKey(decisionId)) break;
      // L4 AI sessions cannot overwrite an existing recorded ADR or supersede prior human/SoR ADRs
      if (isL4Agent && hasOwnSafe(state.decisions, decisionId)) break;
      const supersedes = asString(p.supersedes);
      if (!isL4Agent && hasOwnSafe(state.decisions, supersedes)) {
        state.decisions[supersedes]!.status = 'superseded';
        state.decisions[supersedes]!.supersededBy = decisionId;
      }
      const record: DecisionRecord = {
        id: decisionId,
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        title: asString(p.title, event.summary),
        decision: asString(p.decision, event.summary),
        rationale: asString(p.rationale, ''),
        alternativesRejected: asStringArray(p.alternativesRejected),
        consequences: asStringArray(p.consequences),
        affectedPaths: event.affectedPaths,
        tags: event.tags,
        owner: asString(p.owner, event.actor.id),
        status: 'active'
      };
      state.decisions[decisionId] = record;
      break;
    }

    case 'directive.issued': {
      const directiveId = asString(p.directiveId, event.id);
      if (!isSafeRecordKey(directiveId)) break;
      const isPrivileged = isPrivilegedActor(event.actor.kind);
      // L4 AI sessions cannot overwrite an existing directive
      if (!isPrivileged && hasOwnSafe(state.directives, directiveId)) break;
      const supersedes = asString(p.supersedes);
      if (isPrivileged && hasOwnSafe(state.directives, supersedes)) {
        state.directives[supersedes]!.active = false;
        state.directives[supersedes]!.supersededBy = directiveId;
      }
      const sev = p.severity;
      let severity: DirectiveRecord['severity'] =
        sev === 'advisory' || sev === 'mandatory' || sev === 'blocking' ? sev : 'mandatory';
      if (!isPrivileged) {
        // L4 sessions cannot escalate to mandatory/blocking L2 directives
        severity = 'advisory';
      }
      const issuedBy: DirectiveRecord['issuedBy'] = isOfficerRole(p.issuedBy) ? p.issuedBy : 'numberone';
      const explicitScopeTags = p.scopeTags !== undefined ? asStringArray(p.scopeTags) : null;
      const fallbackTags = event.tags.filter((t) => !GENERIC_DIRECTIVE_TAGS.has(t.toLowerCase()));
      state.directives[directiveId] = {
        id: directiveId,
        eventId: event.id,
        seq: event.seq,
        timestamp: event.timestamp,
        title: asString(p.title, event.summary),
        directive: asString(p.directive, event.summary),
        rationale: asString(p.rationale, ''),
        scopePaths: asStringArray(p.scopePaths).length > 0 ? asStringArray(p.scopePaths) : event.affectedPaths,
        scopeTags: explicitScopeTags !== null ? explicitScopeTags : fallbackTags,
        forbiddenPatterns: asStringArray(p.forbiddenPatterns),
        requiredPatterns: asStringArray(p.requiredPatterns),
        severity,
        issuedBy,
        active: true,
        supportingEventIds: asStringArray(p.supportingEventIds)
      };
      break;
    }

    case 'directive.superseded': {
      // Only privileged actors may disable Number One / officer directives
      if (!isPrivilegedActor(event.actor.kind)) break;
      const directiveId = asString(p.directiveId);
      if (hasOwnSafe(state.directives, directiveId)) {
        state.directives[directiveId]!.active = false;
        state.directives[directiveId]!.supersededBy = asString(p.supersededBy, event.id);
      }
      break;
    }

    case 'issue.opened': {
      const issueId = asString(p.issueId, event.id);
      if (!isSafeRecordKey(issueId)) break;
      // L4 AI sessions cannot overwrite an existing issue record
      if (event.actor.kind === 'ai-agent' && hasOwnSafe(state.issues, issueId)) break;
      const kindRaw = p.kind;
      const kind: IssueRecord['kind'] =
        kindRaw === 'bug' ||
        kindRaw === 'crash' ||
        kindRaw === 'story' ||
        kindRaw === 'epic' ||
        kindRaw === 'task' ||
        kindRaw === 'debt' ||
        kindRaw === 'security' ||
        kindRaw === 'infra' ||
        kindRaw === 'release'
          ? kindRaw
          : 'task';
      const prioRaw = p.priority;
      const priority: IssueRecord['priority'] =
        prioRaw === 'low' || prioRaw === 'medium' || prioRaw === 'high' || prioRaw === 'critical'
          ? prioRaw
          : 'medium';
      state.issues[issueId] = {
        id: issueId,
        eventId: event.id,
        seq: event.seq,
        title: asString(p.title, event.summary),
        description: asString(p.description, event.summary),
        kind,
        status: 'open',
        priority,
        ownerOfficer: isOfficerRole(p.ownerOfficer) ? p.ownerOfficer : undefined,
        affectedPaths: event.affectedPaths,
        tags: event.tags,
        openedAt: event.timestamp,
        updatedAt: event.timestamp,
        relatedEventIds: [
          ...asStringArray(p.relatedEventIds).slice(-(MAX_RELATED_EVENT_IDS - 1)),
          event.id
        ],
        externalRefs: hydrateNullRecord(event.storageManifest.remotes)
      };
      break;
    }

    case 'issue.updated': {
      const issueId = asString(p.issueId);
      const existing = hasOwnSafe(state.issues, issueId) ? state.issues[issueId] : undefined;
      if (existing) {
        const statusRaw = p.status;
        if (
          statusRaw === 'open' ||
          statusRaw === 'in_progress' ||
          statusRaw === 'blocked' ||
          statusRaw === 'resolved' ||
          statusRaw === 'reopened'
        ) {
          // L4 AI sessions cannot resolve issues via issue.updated (issue.resolved is privileged)
          if (!(event.actor.kind === 'ai-agent' && statusRaw === 'resolved')) {
            existing.status = statusRaw;
          }
        }
        if (typeof p.title === 'string') existing.title = p.title;
        if (typeof p.description === 'string') existing.description = p.description;
        if (isOfficerRole(p.ownerOfficer)) existing.ownerOfficer = p.ownerOfficer;
        existing.updatedAt = event.timestamp;
        existing.relatedEventIds = [...existing.relatedEventIds, event.id].slice(-MAX_RELATED_EVENT_IDS);
      }
      break;
    }

    case 'issue.resolved': {
      const issueId = asString(p.issueId);
      if (!isSafeRecordKey(issueId)) break;
      const existing = hasOwnSafe(state.issues, issueId) ? state.issues[issueId] : undefined;
      if (existing) {
        existing.status = 'resolved';
        existing.resolvedAt = event.timestamp;
        existing.updatedAt = event.timestamp;
        existing.resolution = asString(p.resolution, event.summary);
        existing.relatedEventIds = [...existing.relatedEventIds, event.id].slice(-MAX_RELATED_EVENT_IDS);
      } else if (typeof p.title === 'string') {
        // Materialize externally pulled already-closed issues so they are never silently dropped
        state.issues[issueId] = {
          id: issueId,
          eventId: event.id,
          seq: event.seq,
          title: p.title,
          description: asString(p.description, event.summary),
          kind: 'task',
          status: 'resolved',
          priority: 'medium',
          affectedPaths: event.affectedPaths,
          tags: event.tags,
          openedAt: event.timestamp,
          updatedAt: event.timestamp,
          resolvedAt: event.timestamp,
          resolution: asString(p.resolution, 'Closed externally'),
          relatedEventIds: [event.id],
          externalRefs: hydrateNullRecord(event.storageManifest.remotes)
        };
      }
      break;
    }

    case 'issue.reopened': {
      const issueId = asString(p.issueId);
      const existing = hasOwnSafe(state.issues, issueId) ? state.issues[issueId] : undefined;
      if (existing) {
        existing.status = 'reopened';
        existing.updatedAt = event.timestamp;
        existing.relatedEventIds = [...existing.relatedEventIds, event.id].slice(-MAX_RELATED_EVENT_IDS);
      }
      break;
    }

    case 'crew.assembled': {
      const partyId = asString(p.partySessionId, event.correlationId ?? event.id);
      if (!isSafeRecordKey(partyId)) break;
      if (!isPrivilegedActor(event.actor.kind) && hasOwnSafe(state.partySessions, partyId)) break;
      const officers = asStringArray(p.officers).filter(isOfficerRole);
      const modeRaw = p.mode;
      const mode: 'roundtable' | 'specialist' | 'auto-triage' =
        modeRaw === 'roundtable' || modeRaw === 'specialist' || modeRaw === 'auto-triage'
          ? modeRaw
          : 'roundtable';
      state.partySessions[partyId] = {
        sessionId: partyId,
        topic: asString(p.topic, event.summary),
        assembledAt: event.timestamp,
        seq: event.seq,
        officers,
        mode,
        consensusReached: false,
        opinionCount: 0,
        challengeCount: 0,
        vetoCount: 0,
        vetoOfficers: []
      };
      break;
    }

    case 'crew.opinion': {
      const partyId = asString(p.partySessionId, event.correlationId ?? '');
      if (hasOwnSafe(state.partySessions, partyId)) {
        state.partySessions[partyId]!.opinionCount += 1;
      }
      break;
    }

    case 'crew.challenge': {
      const partyId = asString(p.partySessionId, event.correlationId ?? '');
      if (hasOwnSafe(state.partySessions, partyId)) {
        state.partySessions[partyId]!.challengeCount += 1;
      }
      break;
    }

    case 'crew.veto': {
      if (event.actor.kind !== 'officer' && event.actor.kind !== 'numberone') break;
      const partyId = asString(p.partySessionId, event.correlationId ?? '');
      if (hasOwnSafe(state.partySessions, partyId)) {
        const ps = state.partySessions[partyId]!;
        ps.vetoCount = (ps.vetoCount ?? 0) + 1;
        ps.vetoOfficers = ps.vetoOfficers ?? [];
        if (isOfficerRole(p.officer) && !ps.vetoOfficers.includes(p.officer)) {
          ps.vetoOfficers.push(p.officer);
        }
      }
      break;
    }

    case 'crew.consensus': {
      if (event.actor.kind !== 'numberone') break;
      const partyId = asString(p.partySessionId, event.correlationId ?? '');
      if (hasOwnSafe(state.partySessions, partyId)) {
        state.partySessions[partyId]!.consensusReached = Boolean(p.consensusReached ?? true);
        state.partySessions[partyId]!.ruling = asString(p.ruling, event.summary);
        if (typeof p.directiveId === 'string') {
          state.partySessions[partyId]!.directiveId = p.directiveId;
        }
      }
      break;
    }

    case 'officer.kpi.measured': {
      if (event.actor.kind !== 'officer' && event.actor.kind !== 'numberone') break;
      if (isOfficerRole(p.officer)) {
        const officer = state.officers[p.officer];
        const score = Math.max(0, Math.min(100, asNumber(p.score, 0)));
        const breakdown =
          p.breakdown && typeof p.breakdown === 'object' && !Array.isArray(p.breakdown)
            ? (p.breakdown as Record<string, number>)
            : {};
        officer.currentKpiScore = score;
        if (typeof p.kpiName === 'string') officer.mainKpiName = p.kpiName;
        officer.kpiHistory.push({
          seq: event.seq,
          timestamp: event.timestamp,
          score,
          breakdown
        });
        if (officer.kpiHistory.length > MAX_KPI_HISTORY) {
          officer.kpiHistory.splice(0, officer.kpiHistory.length - MAX_KPI_HISTORY);
        }
      }
      break;
    }

    case 'officer.knowledge.updated': {
      // Only Number One / EvolutionEngine may promote officer practices
      if (event.actor.kind !== 'numberone' && event.actor.kind !== 'officer') break;
      if (isOfficerRole(p.officer) && p.practice && typeof p.practice === 'object') {
        const officer = state.officers[p.officer];
        const practice = p.practice as KnowledgePractice;
        if (isSafeRecordKey(practice.id)) {
          const clampedWeight =
            typeof practice.weight === 'number' && Number.isFinite(practice.weight)
              ? Math.max(1, Math.min(100, practice.weight))
              : 15;
          officer.practices[practice.id] = {
            ...practice,
            weight: clampedWeight,
            active: true
          };
          officer.knowledgeVersion += 1;
        }
      }
      break;
    }

    case 'officer.knowledge.rejected': {
      if (event.actor.kind !== 'numberone' && event.actor.kind !== 'officer') break;
      if (isOfficerRole(p.officer)) {
        state.officers[p.officer].rejectedProposalsCount += 1;
      }
      break;
    }

    case 'officer.knowledge.reverted': {
      if (event.actor.kind !== 'numberone' && event.actor.kind !== 'officer') break;
      if (isOfficerRole(p.officer)) {
        const officer = state.officers[p.officer];
        const practiceId = asString(p.practiceId);
        if (hasOwnSafe(officer.practices, practiceId)) {
          officer.practices[practiceId]!.active = false;
          officer.practices[practiceId]!.revertedReason = asString(p.reason, 'KPI regression detected');
          officer.knowledgeVersion += 1;
        }
      }
      break;
    }

    case 'sync.pushed':
    case 'sync.reconciled': {
      const backend = asString(p.backend);
      if (isSafeRecordKey(backend)) {
        const prev = hasOwnSafe(state.syncState, backend) ? state.syncState[backend] : undefined;
        state.syncState[backend] = {
          lastSyncedSeq: Math.max(prev?.lastSyncedSeq ?? 0, asNumber(p.syncedUpToSeq, event.seq)),
          lastSyncedAt: event.timestamp,
          lastPulledAt: prev?.lastPulledAt,
          remoteMappingsCount: asNumber(p.remoteMappingsCount, prev?.remoteMappingsCount ?? 0)
        };
      }
      break;
    }

    case 'sync.pulled': {
      const backend = asString(p.backend);
      if (isSafeRecordKey(backend)) {
        const prev = hasOwnSafe(state.syncState, backend) ? state.syncState[backend] : undefined;
        state.syncState[backend] = {
          lastSyncedSeq: prev?.lastSyncedSeq ?? 0,
          lastSyncedAt: prev?.lastSyncedAt ?? event.timestamp,
          lastPulledAt: event.timestamp,
          remoteMappingsCount: asNumber(p.remoteMappingsCount, prev?.remoteMappingsCount ?? 0)
        };
      }
      break;
    }

    case 'release.published': {
      // Security (L4 boundary): untrusted AI sessions cannot forge Number One release announcements
      if (!isPrivilegedActor(event.actor.kind)) break;
      const parsedVer = parseSemver(asString(p.version));
      if (!parsedVer || !isSafeRecordKey(parsedVer.normalized)) break;
      const version = parsedVer.normalized;
      const rawPkg = asString(p.packageName, getInstalledPackageName()).trim();
      const packageName = isValidPackageName(rawPkg) ? rawPkg : getInstalledPackageName();
      const rawSource = asString(p.source);
      const source: ReleaseRecord['source'] =
        rawSource === 'npm' ||
        rawSource === 'github' ||
        rawSource === 'custom-feed' ||
        rawSource === 'manual' ||
        rawSource === 'release-workflow'
          ? rawSource
          : 'manual';
      const existing = hasOwnSafe(state.releases, version) ? state.releases[version] : undefined;
      const releaseTag = asString(p.releaseTag, `v${version}`);
      const npmTag = asString(p.npmTag, parsedVer.isPrerelease ? 'next' : 'latest');
      const record: ReleaseRecord = {
        version,
        packageName,
        releaseTag,
        npmTag,
        isPrerelease: Boolean(p.isPrerelease ?? parsedVer.isPrerelease),
        releaseUrl: typeof p.releaseUrl === 'string' && p.releaseUrl ? p.releaseUrl : existing?.releaseUrl,
        tarballUrl: typeof p.tarballUrl === 'string' && p.tarballUrl ? p.tarballUrl : existing?.tarballUrl,
        checksumSha256:
          typeof p.checksumSha256 === 'string' && p.checksumSha256
            ? p.checksumSha256
            : existing?.checksumSha256,
        installCommand: `npm install -g ${packageName}@${version} --ignore-scripts`,
        releaseNotes:
          typeof p.releaseNotes === 'string' && p.releaseNotes
            ? p.releaseNotes.slice(0, 4000)
            : existing?.releaseNotes,
        source,
        announcedAt: event.timestamp,
        releasedAt: typeof p.releasedAt === 'string' && p.releasedAt ? p.releasedAt : existing?.releasedAt,
        eventId: event.id,
        seq: event.seq,
        appliedAt: existing?.appliedAt,
        appliedEventId: existing?.appliedEventId
      };
      state.releases[version] = record;
      if (
        !state.latestRelease ||
        compareSemver(record.version, state.latestRelease.version) >= 0
      ) {
        state.latestRelease = record;
      }
      break;
    }

    case 'release.applied': {
      if (!isPrivilegedActor(event.actor.kind)) break;
      const parsedVer = parseSemver(asString(p.toVersion, asString(p.version)));
      if (!parsedVer || !isSafeRecordKey(parsedVer.normalized)) break;
      const version = parsedVer.normalized;
      const existing = hasOwnSafe(state.releases, version) ? state.releases[version] : undefined;
      if (existing) {
        existing.appliedAt = event.timestamp;
        existing.appliedEventId = event.id;
        if (state.latestRelease && state.latestRelease.version === version) {
          state.latestRelease = { ...existing };
        }
      } else {
        const rawPkg = asString(p.packageName, getInstalledPackageName()).trim();
        const packageName = isValidPackageName(rawPkg) ? rawPkg : getInstalledPackageName();
        const record: ReleaseRecord = {
          version,
          packageName,
          releaseTag: `v${version}`,
          npmTag: parsedVer.isPrerelease ? 'next' : 'latest',
          isPrerelease: parsedVer.isPrerelease,
          installCommand: `npm install -g ${packageName}@${version} --ignore-scripts`,
          source: 'manual',
          announcedAt: event.timestamp,
          eventId: event.id,
          seq: event.seq,
          appliedAt: event.timestamp,
          appliedEventId: event.id
        };
        state.releases[version] = record;
        if (
          !state.latestRelease ||
          compareSemver(record.version, state.latestRelease.version) >= 0
        ) {
          state.latestRelease = record;
        }
      }
      break;
    }

    default:
      break;
  }

  return state;
}

/**
 * Deterministic event-sourced replay engine with tamper-checked projection caching.
 */
export class ReplayEngine {
  private readonly store: StreamStore;
  private readonly snapshotPath: string;

  constructor(store: StreamStore) {
    this.store = store;
    this.snapshotPath = path.join(store.projectionsDir, 'state.json');
  }

  private persistState(state: WorkspaceProjection): void {
    state.snapshotDigest = computeProjectionDigest(state);
    atomicWriteJsonSync(this.snapshotPath, state, 0o600);
  }

  public replay(options: ReplayOptions = {}): WorkspaceProjection {
    const events = this.store.query({
      untilSeq: options.untilSeq,
      untilTimestamp: options.untilTimestamp
    });

    const lastTs = events.length > 0 ? events[events.length - 1]!.timestamp : new Date(0).toISOString();
    const state = createInitialProjection(this.store.workspaceRoot, lastTs);
    for (const event of events) {
      applyEventToProjection(state, event);
    }
    state.snapshotDigest = computeProjectionDigest(state);

    if (
      options.persistSnapshot &&
      options.untilSeq === undefined &&
      !options.untilTimestamp &&
      this.store.isInitialized()
    ) {
      this.persistState(state);
    }

    return state;
  }

  public getCurrentState(): WorkspaceProjection {
    if (!this.store.isInitialized()) {
      return createInitialProjection(this.store.workspaceRoot);
    }

    const head = this.store.getHead();
    const rawCached = readJsonSafe<WorkspaceProjection>(
      this.snapshotPath,
      50 * 1024 * 1024,
      this.store.projectionsDir
    );
    if (
      rawCached &&
      typeof rawCached === 'object' &&
      !Array.isArray(rawCached) &&
      rawCached.projectionVersion === PROJECTION_VERSION &&
      rawCached.workspaceRoot === this.store.workspaceRoot &&
      Number.isSafeInteger(rawCached.lastSeq) &&
      rawCached.lastSeq >= 0 &&
      rawCached.lastSeq <= head.lastSeq &&
      typeof rawCached.lastEventHash === 'string' &&
      /^[a-f0-9]{64}$/.test(rawCached.lastEventHash) &&
      typeof rawCached.snapshotDigest === 'string' &&
      rawCached.officers &&
      typeof rawCached.officers === 'object' &&
      Boolean(rawCached.officers.engineering) &&
      Boolean(rawCached.officers.security) &&
      Boolean(rawCached.officers.bridge)
    ) {
      try {
        const digestMatches = rawCached.snapshotDigest === computeProjectionDigest(rawCached);
        let anchorValid = false;
        if (digestMatches) {
          if (rawCached.lastSeq === 0) {
            anchorValid = rawCached.lastEventHash === GENESIS_HASH && rawCached.lastEventId === null;
          } else if (typeof rawCached.lastEventId === 'string' && rawCached.lastEventId.length > 0) {
            const anchorEvent = this.store.getEventById(rawCached.lastEventId);
            anchorValid =
              anchorEvent !== null &&
              anchorEvent.seq === rawCached.lastSeq &&
              anchorEvent.hash === rawCached.lastEventHash;
          }
        }
        if (anchorValid) {
          const cached = hydrateCachedProjection(rawCached);
          if (cached.lastSeq === head.lastSeq) {
            return cached;
          }
          const tail = this.store.query({ sinceSeq: cached.lastSeq + 1, untilSeq: head.lastSeq });
          for (const ev of tail) {
            applyEventToProjection(cached, ev);
          }
          if (tail.length > 0) {
            cached.rebuiltAt = tail[tail.length - 1]!.timestamp;
          }
          this.persistState(cached);
          return cached;
        }
      } catch {
        // Fall through to deterministic full replay on corrupt or malformed cache
      }
    }

    return this.replay({ persistSnapshot: true });
  }
}
