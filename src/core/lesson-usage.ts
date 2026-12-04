import {
  CORE_NUMBER_ONE_LESSONS,
  getInstitutionalLessons,
  normalizeLessonKey,
  readGlobalLessonRegistry,
  globalEntryToLessonRecord
} from './core-lessons.js';
import { ConsultationQuery, LessonEngine } from './lesson-engine.js';
import { StreamStore } from './stream-store.js';
import {
  ConsumedLesson,
  EventType,
  LessonRecord,
  LessonSourceKind,
  LessonTriggerOutcome,
  LessonTriggerSurface,
  LessonUsageRecord,
  StreamEvent,
  WorkspaceProjection
} from './types.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';

export interface CollectConsumedLessonsOptions {
  profileDir?: string;
  includeGlobalProfile?: boolean;
  includeCore?: boolean;
  extraLessons?: ConsumedLesson[];
  source?: LessonSourceKind;
  verifiedOnly?: boolean;
  tag?: string;
}

export interface LessonUsageSummaryEntry {
  lessonId: string;
  title: string;
  source: LessonSourceKind;
  severity: LessonRecord['severity'];
  verified: boolean;
  preventionRule: string;
  appliedCount: number;
  lastAppliedAt?: string;
  lastSurface?: LessonTriggerSurface;
  lastOutcome?: LessonTriggerOutcome;
  surfaces: Record<string, number>;
  outcomes: Record<string, number>;
}

export interface LessonUsageReportOptions {
  lessonId?: string;
  surface?: LessonTriggerSurface;
  outcome?: LessonTriggerOutcome;
  source?: LessonSourceKind;
  harness?: string;
  sinceSeq?: number;
  limit?: number;
  profileDir?: string;
  extraLessons?: ConsumedLesson[];
}

export interface LessonUsageReport {
  generatedAt: string;
  workspaceRoot: string;
  streamHeadSeq: number;
  totalLessonsConsumed: number;
  totalTriggers: number;
  uniqueLessonsTriggered: number;
  bySurface: Record<string, number>;
  byOutcome: Record<string, number>;
  bySource: Record<string, number>;
  lessons: LessonUsageSummaryEntry[];
  neverTriggeredLessons: LessonUsageSummaryEntry[];
  recentUsages: LessonUsageRecord[];
  markdown: string;
}

export interface EvaluatedLessonTrigger {
  lesson: ConsumedLesson;
  score: number;
  reasons: string[];
  surface: LessonTriggerSurface;
  outcome: LessonTriggerOutcome;
  context: string;
}

export interface EvaluateEventOptions {
  minScore?: number;
  maxTriggers?: number;
  defaultSurface?: LessonTriggerSurface;
}

const NON_TRIGGERABLE_EVENT_TYPES = new Set<EventType>([
  'lesson.captured',
  'lesson.verified',
  'lesson.applied',
  'lesson.superseded',
  'workspace.attached',
  'workspace.snapshot',
  'workspace.detached',
  'arbitration.decided',
  'sync.pushed',
  'sync.pulled',
  'sync.reconciled',
  'release.published',
  'release.applied',
  'whitepaper.synced',
  'whitepaper.verified',
  'officer.kpi.measured',
  'officer.knowledge.proposed',
  'officer.knowledge.rejected',
  'officer.knowledge.updated',
  'officer.knowledge.reverted',
  'crew.assembled',
  'crew.opinion',
  'crew.challenge',
  'crew.consensus',
  'crew.veto'
]);

function getUsageCountFromState(state: WorkspaceProjection, lessonId: string, fallback = 0): number {
  const counts = state.lessonUsageCounts;
  if (
    counts &&
    isSafeRecordKey(lessonId) &&
    Object.prototype.hasOwnProperty.call(counts, lessonId) &&
    typeof counts[lessonId] === 'number'
  ) {
    return Math.max(fallback, counts[lessonId]!);
  }
  return fallback;
}

function getLatestUsageForLesson(
  state: WorkspaceProjection,
  lessonId: string
): LessonUsageRecord | undefined {
  const usages = Array.isArray(state.lessonUsages) ? state.lessonUsages : [];
  for (let i = usages.length - 1; i >= 0; i -= 1) {
    if (usages[i]!.lessonId === lessonId) {
      return usages[i];
    }
  }
  return undefined;
}

/**
 * Collects the unified, deduplicated catalog of active lessons across workspace stream,
 * global profile (`~/.numberone/global-lessons.json`), built-in core Number One invariants,
 * and any extra continuously-consumed lessons (peer workspaces / Bridge), hydrated with
 * live `appliedCount` and last-trigger telemetry from the workspace projection.
 */
export function collectConsumedLessons(
  _store: StreamStore,
  state: WorkspaceProjection,
  options: CollectConsumedLessonsOptions = {}
): ConsumedLesson[] {
  const now = new Date().toISOString();
  const byId = new Map<string, ConsumedLesson>();
  const seenTitleKeys = new Set<string>();
  const seenEventIds = new Set<string>();

  const register = (
    lesson: LessonRecord,
    source: LessonSourceKind,
    meta?: { consumedAt?: string; sourceWorkspace?: string; sourceBridgeUrl?: string }
  ) => {
    if (lesson.supersededBy) return;
    const titleKey = normalizeLessonKey(lesson.title);
    const eventIds = [
      ...(lesson.eventId ? [lesson.eventId] : []),
      ...(lesson.sourceEventIds ?? [])
    ];
    if (
      byId.has(lesson.id) ||
      (titleKey.length > 0 && seenTitleKeys.has(titleKey)) ||
      eventIds.some((id) => seenEventIds.has(id))
    ) {
      return;
    }

    const latestUsage = getLatestUsageForLesson(state, lesson.id);
    const appliedCount = getUsageCountFromState(state, lesson.id, lesson.appliedCount);

    const consumed: ConsumedLesson = {
      ...lesson,
      source,
      appliedCount,
      lastAppliedAt: lesson.lastAppliedAt ?? latestUsage?.timestamp,
      lastAppliedEventId: lesson.lastAppliedEventId ?? latestUsage?.eventId,
      lastTriggerSurface: lesson.lastTriggerSurface ?? latestUsage?.surface,
      lastTriggerOutcome: lesson.lastTriggerOutcome ?? latestUsage?.outcome,
      consumedAt: meta?.consumedAt ?? lesson.timestamp ?? now,
      ...(meta?.sourceWorkspace ? { sourceWorkspace: meta.sourceWorkspace } : {}),
      ...(meta?.sourceBridgeUrl ? { sourceBridgeUrl: meta.sourceBridgeUrl } : {})
    };
    byId.set(consumed.id, consumed);
    if (titleKey.length > 0) seenTitleKeys.add(titleKey);
    for (const id of eventIds) seenEventIds.add(id);
  };

  // 1. Workspace-native lessons (highest precedence)
  const workspaceLessons = Object.values(state.lessons)
    .filter((l) => !l.supersededBy)
    .sort((a, b) => a.seq - b.seq);
  for (const l of workspaceLessons) {
    register(l, l.source ?? 'workspace', { consumedAt: l.timestamp });
  }

  // 2. Extra continuously-consumed lessons (peer workspaces / local or remote Bridge)
  for (const extra of options.extraLessons ?? []) {
    register(extra, extra.source ?? 'bridge', {
      consumedAt: extra.consumedAt,
      sourceWorkspace: extra.sourceWorkspace,
      sourceBridgeUrl: extra.sourceBridgeUrl
    });
  }

  // 3. Global profile lessons (~/.numberone/global-lessons.json)
  if (options.includeGlobalProfile !== false) {
    const reg = readGlobalLessonRegistry(options.profileDir);
    if (reg) {
      for (const entry of reg.lessons) {
        register(globalEntryToLessonRecord(entry), 'global', {
          consumedAt: entry.updatedAt,
          sourceWorkspace: entry.sourceWorkspace
        });
      }
    }
  }

  // 4. Built-in core Number One invariants
  if (options.includeCore !== false) {
    for (const core of CORE_NUMBER_ONE_LESSONS) {
      register(core, 'core', { consumedAt: core.timestamp });
    }
  }

  let list = Array.from(byId.values());
  if (options.source) {
    list = list.filter((l) => l.source === options.source);
  }
  if (options.verifiedOnly) {
    list = list.filter((l) => l.verified);
  }
  if (options.tag) {
    const targetTag = options.tag.trim().toLowerCase();
    list = list.filter((l) => l.tags.some((t) => t.toLowerCase() === targetTag));
  }
  return list;
}

/**
 * Resolves a lesson by exact ID or case-insensitive title match across all consumed lessons.
 */
export function resolveLessonReference(
  store: StreamStore,
  state: WorkspaceProjection,
  ref: { lessonId?: string; lessonTitle?: string },
  options: { profileDir?: string; extraLessons?: ConsumedLesson[] } = {}
): ConsumedLesson | null {
  const all = collectConsumedLessons(store, state, {
    profileDir: options.profileDir,
    extraLessons: options.extraLessons,
    includeGlobalProfile: true,
    includeCore: true
  });

  const cleanId = ref.lessonId?.trim();
  if (cleanId) {
    const byId = all.find((l) => l.id === cleanId);
    if (byId) return byId;
    // Also check superseded workspace lessons if referenced explicitly by ID
    if (isSafeRecordKey(cleanId) && Object.prototype.hasOwnProperty.call(state.lessons, cleanId)) {
      const l = state.lessons[cleanId]!;
      return {
        ...l,
        source: l.source ?? 'workspace',
        consumedAt: l.timestamp
      };
    }
  }

  const cleanTitle = ref.lessonTitle?.trim();
  if (cleanTitle) {
    const targetKey = normalizeLessonKey(cleanTitle);
    const exactTitle = all.find((l) => normalizeLessonKey(l.title) === targetKey);
    if (exactTitle) return exactTitle;
    const partialTitle = all.find((l) => normalizeLessonKey(l.title).includes(targetKey));
    if (partialTitle) return partialTitle;
  }

  // Fallback: if lessonId was passed as a title string
  if (cleanId) {
    const targetKey = normalizeLessonKey(cleanId);
    const exactTitle = all.find((l) => normalizeLessonKey(l.title) === targetKey);
    if (exactTitle) return exactTitle;
  }

  return null;
}

/**
 * Checks whether a particular `(triggerEventId, lessonId)` pair has already been reported
 * in `state.lessonUsages` so duplicate triggers are never emitted for the same source event.
 */
export function hasReportedLessonForTriggerEvent(
  state: WorkspaceProjection,
  triggerEventId: string,
  lessonId: string
): boolean {
  if (!triggerEventId || !lessonId) return false;
  const usages = Array.isArray(state.lessonUsages) ? state.lessonUsages : [];
  for (let i = usages.length - 1; i >= 0; i -= 1) {
    const u = usages[i]!;
    if (u.triggerEventId === triggerEventId && u.lessonId === lessonId) {
      return true;
    }
  }
  return false;
}

/**
 * Pure deterministic evaluator that scores an incoming workspace StreamEvent against
 * the current consumed lesson catalog and returns high-confidence lesson triggers.
 *
 * Guarantees:
 *  - Never evaluates `lesson.*`, `arbitration.decided`, `sync.*`, `release.*`, or `workspace.*`
 *    events, making infinite feedback loops impossible.
 */
export function evaluateEventAgainstLessons(
  store: StreamStore,
  state: WorkspaceProjection,
  event: StreamEvent,
  consumedLessons: ConsumedLesson[],
  options: EvaluateEventOptions = {}
): EvaluatedLessonTrigger[] {
  if (NON_TRIGGERABLE_EVENT_TYPES.has(event.type)) {
    return [];
  }
  if (consumedLessons.length === 0) {
    return [];
  }

  const minScore = Math.max(10, Math.floor(options.minScore ?? 40));
  const maxTriggers = Math.max(1, Math.min(20, Math.floor(options.maxTriggers ?? 3)));
  const p = event.payload ?? {};

  const query: ConsultationQuery = {
    targetPaths: event.affectedPaths,
    tags: event.tags
  };
  let surface: LessonTriggerSurface;
  let contextExcerpt: string;

  switch (event.type) {
    case 'fs.created':
    case 'fs.modified':
    case 'fs.deleted':
    case 'fs.renamed': {
      surface = options.defaultSurface ?? 'watcher';
      const diffText = typeof p.diff === 'string' ? p.diff.slice(0, 2000) : '';
      query.intent = [event.summary, diffText].filter(Boolean).join('\n');
      contextExcerpt = `File event ${event.type} on ${event.affectedPaths.join(', ') || 'workspace'}: ${event.summary}`;
      break;
    }

    case 'exec.failed':
    case 'exec.crashed': {
      surface = 'exec';
      const cmd = typeof p.command === 'string' ? p.command : '';
      const errSig = typeof p.errorSignature === 'string' ? p.errorSignature : '';
      const stderr = typeof p.stderrExcerpt === 'string' ? p.stderrExcerpt : '';
      const stdout = typeof p.stdoutExcerpt === 'string' ? p.stdoutExcerpt : '';
      query.command = cmd;
      query.errorText = [errSig, stderr, stdout].filter(Boolean).join('\n').slice(0, 3000);
      query.intent = event.summary;
      contextExcerpt = `Execution failure (${cmd || event.type}): ${(errSig || event.summary).slice(0, 220)}`;
      break;
    }

    case 'exec.started':
    case 'exec.completed': {
      surface = 'exec';
      const cmd = typeof p.command === 'string' ? p.command : '';
      query.command = cmd;
      query.intent = event.summary;
      contextExcerpt = `Execution ${event.type}: ${(cmd || event.summary).slice(0, 220)}`;
      break;
    }

    case 'attempt.failed': {
      surface = options.defaultSurface ?? 'watcher';
      const approach = typeof p.approach === 'string' ? p.approach : '';
      const reason = typeof p.reason === 'string' ? p.reason : '';
      query.intent = [approach, reason, event.summary].filter(Boolean).join('\n');
      contextExcerpt = `Failed attempt: ${(approach || event.summary).slice(0, 220)}`;
      break;
    }

    case 'chat.thinking': {
      surface = options.defaultSurface ?? 'watcher';
      const thought = typeof p.thought === 'string' ? p.thought : '';
      query.intent = [thought, event.summary].filter(Boolean).join('\n').slice(0, 3000);
      contextExcerpt = `Session thinking matched lesson: ${(thought || event.summary).slice(0, 220)}`;
      break;
    }

    case 'chat.turn': {
      surface = options.defaultSurface ?? 'watcher';
      const parts = [
        typeof p.input === 'string' ? p.input : '',
        typeof p.inference === 'string' ? p.inference : '',
        typeof p.output === 'string' ? p.output : '',
        typeof p.contentExcerpt === 'string' ? p.contentExcerpt : '',
        typeof p.excerpt === 'string' ? p.excerpt : '',
        event.summary
      ].filter(Boolean);
      query.intent = parts.join('\n').slice(0, 3500);
      contextExcerpt = `Chat turn matched lesson: ${event.summary.slice(0, 220)}`;
      break;
    }

    case 'git.commit':
    case 'git.push':
    case 'git.merge':
    case 'git.rebase': {
      surface = options.defaultSurface ?? 'watcher';
      const msg = typeof p.message === 'string' ? p.message : '';
      query.intent = [msg, event.summary].filter(Boolean).join('\n');
      contextExcerpt = `Git event ${event.type}: ${(msg || event.summary).slice(0, 220)}`;
      break;
    }

    default: {
      surface = options.defaultSurface ?? 'watcher';
      query.intent = event.summary;
      contextExcerpt = `Stream event ${event.type}: ${event.summary.slice(0, 220)}`;
      break;
    }
  }

  const lessonEngine = new LessonEngine(store);
  const matches = lessonEngine.findRelevantLessons(state, query, consumedLessons);
  const consumedById = new Map(consumedLessons.map((l) => [l.id, l]));

  const triggers: EvaluatedLessonTrigger[] = [];
  for (const m of matches) {
    if (m.score < minScore) continue;
    const consumed = consumedById.get(m.lesson.id);
    if (!consumed || consumed.supersededBy) continue;

    // Determine the most accurate trigger outcome from match reasons & event type
    const hasDirectRef = m.reasons.some((r) => r.startsWith('Direct lesson reference:'));
    const hasErrorSig = m.reasons.some((r) => r.startsWith('Matched historical error signature:'));
    const hasFailedApproach = m.reasons.some((r) => r.startsWith('Matched recorded failed approach:'));

    let outcome: LessonTriggerOutcome = 'advised';
    if (hasDirectRef) {
      outcome = 'applied';
    } else if (hasErrorSig || event.type === 'exec.failed' || event.type === 'exec.crashed') {
      outcome = hasErrorSig ? 'matched_error' : hasFailedApproach ? 'prevented_dead_end' : 'matched_error';
    } else if (hasFailedApproach || event.type === 'attempt.failed') {
      outcome = 'prevented_dead_end';
    }

    triggers.push({
      lesson: consumed,
      score: m.score,
      reasons: m.reasons,
      surface,
      outcome,
      context: redactSecrets(contextExcerpt).slice(0, 600)
    });

    if (triggers.length >= maxTriggers) break;
  }

  return triggers;
}

/**
 * Formats a `LessonUsageReport` into concise, readable Markdown.
 */
export function formatLessonUsageMarkdown(report: Omit<LessonUsageReport, 'markdown'>): string {
  const lines: string[] = [
    '# Number One — Lesson Consumption & Trigger Usage Report',
    '',
    `- Workspace: \`${report.workspaceRoot}\``,
    `- Stream Position: seq #${report.streamHeadSeq}`,
    `- Consumed Active Lessons: ${report.totalLessonsConsumed}`,
    `- Total Lesson Triggers / Uses Recorded: ${report.totalTriggers}`,
    `- Unique Lessons Triggered: ${report.uniqueLessonsTriggered} / ${report.totalLessonsConsumed}`,
    ''
  ];

  const surfaceEntries = Object.entries(report.bySurface).sort((a, b) => b[1] - a[1]);
  if (surfaceEntries.length > 0) {
    lines.push(
      `- By Surface: ${surfaceEntries.map(([k, v]) => `\`${k}\`=${v}`).join(', ')}`
    );
  }
  const outcomeEntries = Object.entries(report.byOutcome).sort((a, b) => b[1] - a[1]);
  if (outcomeEntries.length > 0) {
    lines.push(
      `- By Outcome: ${outcomeEntries.map(([k, v]) => `\`${k}\`=${v}`).join(', ')}`
    );
  }
  if (surfaceEntries.length > 0 || outcomeEntries.length > 0) {
    lines.push('');
  }

  const triggeredLessons = report.lessons.filter((l) => l.appliedCount > 0);
  if (triggeredLessons.length > 0) {
    lines.push(`## Triggered / Used Lessons (${triggeredLessons.length})`);
    for (const l of triggeredLessons) {
      const lastNote = l.lastAppliedAt
        ? `, last: ${l.lastAppliedAt} via \`${l.lastSurface ?? 'manual'}\` (${l.lastOutcome ?? 'applied'})`
        : '';
      lines.push(
        `- **${l.title}** (\`${l.lessonId}\`, ${l.source}, ${l.severity}) — **${l.appliedCount}x**${lastNote}`
      );
      lines.push(`  - Prevention Rule: ${l.preventionRule}`);
    }
    lines.push('');
  }

  if (report.recentUsages.length > 0) {
    lines.push(`## Recent Lesson Triggers (${report.recentUsages.length})`);
    for (const u of report.recentUsages.slice(-20).reverse()) {
      const scoreNote = u.score !== undefined ? `, score=${u.score}` : '';
      lines.push(
        `- [#${u.seq} ${u.timestamp}] **${u.lessonTitle}** (\`${u.lessonId}\`) [${u.surface} | ${u.outcome}${scoreNote}] via \`${u.harness}\`: ${u.context}`
      );
    }
    lines.push('');
  }

  if (report.neverTriggeredLessons.length > 0) {
    lines.push(`## Consumed Lessons Not Yet Triggered (${report.neverTriggeredLessons.length})`);
    for (const l of report.neverTriggeredLessons.slice(0, 15)) {
      lines.push(`- **${l.title}** (\`${l.lessonId}\`, ${l.source}, ${l.severity})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Builds an aggregated Lesson Consumption & Trigger Usage Report across all consumed
 * active lessons (workspace, global profile, built-in core, bridged) and `lesson.applied` history.
 */
export function buildLessonUsageReport(
  store: StreamStore,
  state: WorkspaceProjection,
  options: LessonUsageReportOptions = {}
): LessonUsageReport {
  const consumed = collectConsumedLessons(store, state, {
    profileDir: options.profileDir,
    extraLessons: options.extraLessons,
    includeGlobalProfile: true,
    includeCore: true
  });

  const allUsages = Array.isArray(state.lessonUsages) ? state.lessonUsages : [];
  let filteredUsages = allUsages.filter((u) => {
    if (options.lessonId && u.lessonId !== options.lessonId) return false;
    if (options.surface && u.surface !== options.surface) return false;
    if (options.outcome && u.outcome !== options.outcome) return false;
    if (options.source && u.lessonSource !== options.source) return false;
    if (options.harness && u.harness !== options.harness) return false;
    if (options.sinceSeq !== undefined && u.seq <= options.sinceSeq) return false;
    return true;
  });

  const bySurface: Record<string, number> = {};
  const byOutcome: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  const perLessonMap = new Map<string, LessonUsageSummaryEntry>();

  for (const l of consumed) {
    if (options.lessonId && l.id !== options.lessonId) continue;
    if (options.source && l.source !== options.source) continue;
    perLessonMap.set(l.id, {
      lessonId: l.id,
      title: l.title,
      source: l.source,
      severity: l.severity,
      verified: l.verified,
      preventionRule: l.preventionRule,
      appliedCount: 0,
      surfaces: {},
      outcomes: {}
    });
  }

  for (const u of filteredUsages) {
    bySurface[u.surface] = (bySurface[u.surface] ?? 0) + 1;
    byOutcome[u.outcome] = (byOutcome[u.outcome] ?? 0) + 1;
    bySource[u.lessonSource] = (bySource[u.lessonSource] ?? 0) + 1;

    let entry = perLessonMap.get(u.lessonId);
    if (!entry) {
      const institutional = getInstitutionalLessons({ profileDir: options.profileDir }).find(
        (il) => il.id === u.lessonId
      );
      entry = {
        lessonId: u.lessonId,
        title: u.lessonTitle,
        source: u.lessonSource,
        severity: institutional?.severity ?? 'medium',
        verified: institutional?.verified ?? false,
        preventionRule: institutional?.preventionRule ?? u.context,
        appliedCount: 0,
        surfaces: {},
        outcomes: {}
      };
      perLessonMap.set(u.lessonId, entry);
    }

    entry.appliedCount += 1;
    entry.lastAppliedAt = u.timestamp;
    entry.lastSurface = u.surface;
    entry.lastOutcome = u.outcome;
    entry.surfaces[u.surface] = (entry.surfaces[u.surface] ?? 0) + 1;
    entry.outcomes[u.outcome] = (entry.outcomes[u.outcome] ?? 0) + 1;
  }

  // If no narrow filter was applied, reflect total historical counts from state.lessonUsageCounts
  // in case > MAX_LESSON_USAGES triggers occurred over the workspace lifetime.
  const hasUsageFilter = Boolean(
    options.surface || options.outcome || options.harness || options.sinceSeq !== undefined
  );
  if (!hasUsageFilter) {
    for (const entry of perLessonMap.values()) {
      const totalCount = getUsageCountFromState(state, entry.lessonId, entry.appliedCount);
      entry.appliedCount = Math.max(entry.appliedCount, totalCount);
    }
  }

  const lessons = Array.from(perLessonMap.values()).sort((a, b) => {
    if (b.appliedCount !== a.appliedCount) return b.appliedCount - a.appliedCount;
    return a.title.localeCompare(b.title);
  });
  const neverTriggeredLessons = lessons.filter((l) => l.appliedCount === 0);
  const uniqueLessonsTriggered = lessons.filter((l) => l.appliedCount > 0).length;

  if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
    filteredUsages = filteredUsages.slice(-Math.floor(options.limit));
  }

  const totalTriggers = hasUsageFilter
    ? Object.values(bySurface).reduce((acc, n) => acc + n, 0)
    : Object.values(state.lessonUsageCounts ?? {}).reduce((acc, n) => acc + (typeof n === 'number' ? n : 0), 0);

  const partial = {
    generatedAt: new Date().toISOString(),
    workspaceRoot: store.workspaceRoot,
    streamHeadSeq: state.lastSeq,
    totalLessonsConsumed: consumed.length,
    totalTriggers: Math.max(totalTriggers, filteredUsages.length),
    uniqueLessonsTriggered,
    bySurface,
    byOutcome,
    bySource,
    lessons,
    neverTriggeredLessons,
    recentUsages: filteredUsages
  };

  return {
    ...partial,
    markdown: formatLessonUsageMarkdown(partial)
  };
}
