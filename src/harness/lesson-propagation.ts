import fs from 'node:fs';
import path from 'node:path';
import { syncBridgeLiveFeedFiles } from '../bridge/stream-bridge.js';
import {
  GlobalLessonEntry,
  listKnownWorkspaces,
  normalizeLessonKey,
  registerKnownWorkspace,
  saveGlobalLesson
} from '../core/core-lessons.js';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import { AppendEventInput, StreamEvent } from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import { installHarnessShims } from './shims.js';

export interface PropagateLessonInput {
  title: string;
  problem: string;
  rootCause: string;
  resolution: string;
  preventionRule: string;
  failedApproaches?: string[];
  errorSignatures?: string[];
  affectedPaths?: string[];
  tags?: string[];
  severity?: 'low' | 'medium' | 'high' | 'critical';
  verified?: boolean;
  actor?: AppendEventInput['actor'];
  harness?: string;
  sessionId?: string;
}

export interface PropagateLessonOptions {
  /** Additional workspace roots to propagate this lesson into. */
  workspaceRoots?: string[];
  /** Include all known workspaces registered in `~/.numberone/global-lessons.json` (default true). */
  includeKnownWorkspaces?: boolean;
  /** Persist lesson into `~/.numberone/global-lessons.json` for all future workspaces/harnesses (default true). */
  saveToProfile?: boolean;
  /** Refresh managed Number One sections in existing harness shims (`AGENTS.md`, `CLAUDE.md`, Cursor, Copilot). */
  refreshExistingShims?: boolean;
  /** Optional profile directory override (defaults to `$N1_PROFILE_DIR` or `~/.numberone`). */
  profileDir?: string;
  /** Source workspace root (optional; included in propagation targets if initialized). */
  sourceWorkspaceRoot?: string;
}

export interface WorkspacePropagationOutcome {
  workspaceRoot: string;
  status: 'propagated' | 'already_present' | 'skipped_uninitialized' | 'error';
  eventId?: string;
  seq?: number;
  refreshedShims?: string[];
  error?: string;
}

export interface LessonPropagationReport {
  lessonTitle: string;
  savedToProfile: boolean;
  registryPath?: string;
  globalEntry?: GlobalLessonEntry;
  propagatedCount: number;
  alreadyPresentCount: number;
  skippedCount: number;
  errorCount: number;
  outcomes: WorkspacePropagationOutcome[];
}

function detectExistingShimTargets(
  workspaceRoot: string
): Array<'agents' | 'claude' | 'cursor' | 'copilot'> {
  const targets: Array<'agents' | 'claude' | 'cursor' | 'copilot'> = [];
  if (fs.existsSync(path.join(workspaceRoot, 'AGENTS.md'))) targets.push('agents');
  if (fs.existsSync(path.join(workspaceRoot, 'CLAUDE.md'))) targets.push('claude');
  if (fs.existsSync(path.join(workspaceRoot, '.cursor', 'rules', 'numberone.mdc'))) {
    targets.push('cursor');
  }
  if (fs.existsSync(path.join(workspaceRoot, '.github', 'copilot-instructions.md'))) {
    targets.push('copilot');
  }
  return targets;
}

/**
 * Saves an institutional lesson into the global Number One profile (`~/.numberone/global-lessons.json`)
 * and idempotently propagates it across all target & known Number One workspaces (stream event,
 * live Bridge feed `live-lessons.json` + `feed.md`, and optionally existing harness shims).
 */
export function propagateLessonToWorkspaces(
  input: PropagateLessonInput,
  options: PropagateLessonOptions = {}
): LessonPropagationReport {
  const shouldSaveProfile = options.saveToProfile !== false;
  const includeKnown = options.includeKnownWorkspaces !== false;
  const refreshShims = Boolean(options.refreshExistingShims);

  let savedToProfile = false;
  let registryPath: string | undefined;
  let globalEntry: GlobalLessonEntry | undefined;

  if (shouldSaveProfile) {
    const saved = saveGlobalLesson(
      {
        title: input.title,
        problem: input.problem,
        rootCause: input.rootCause,
        resolution: input.resolution,
        preventionRule: input.preventionRule,
        failedApproaches: input.failedApproaches,
        errorSignatures: input.errorSignatures,
        affectedPaths: input.affectedPaths,
        tags: input.tags,
        severity: input.severity ?? 'high',
        verified: input.verified ?? true,
        sourceWorkspace: options.sourceWorkspaceRoot
      },
      { profileDir: options.profileDir }
    );
    savedToProfile = true;
    registryPath = saved.registryPath;
    globalEntry = saved.entry;
  }

  const targetSet = new Set<string>();
  if (options.sourceWorkspaceRoot) {
    targetSet.add(path.resolve(options.sourceWorkspaceRoot));
  }
  for (const ws of options.workspaceRoots ?? []) {
    if (ws.trim()) targetSet.add(path.resolve(ws));
  }
  if (includeKnown) {
    for (const known of listKnownWorkspaces({ profileDir: options.profileDir })) {
      targetSet.add(path.resolve(known));
    }
  }

  const normalizedKey = normalizeLessonKey(input.title);
  const outcomes: WorkspacePropagationOutcome[] = [];

  for (const wsRoot of Array.from(targetSet).sort()) {
    const store = new StreamStore(wsRoot);
    if (!store.isInitialized()) {
      outcomes.push({
        workspaceRoot: wsRoot,
        status: 'skipped_uninitialized'
      });
      continue;
    }

    try {
      if (shouldSaveProfile) {
        registerKnownWorkspace(wsRoot, { profileDir: options.profileDir });
      }
      const replay = new ReplayEngine(store);
      let state = replay.getCurrentState();
      const existing = Object.values(state.lessons).find(
        (l) => !l.supersededBy && normalizeLessonKey(l.title) === normalizedKey
      );

      let appended: StreamEvent | null = null;
      if (!existing) {
        const lessonId = globalEntry?.id ?? `lesson-${generateUlid()}`;
        appended = store.append({
          type: 'lesson.captured',
          actor: input.actor ?? { kind: 'numberone', id: 'numberone', name: 'Number One' },
          harness: input.harness ?? 'cli',
          sessionId: input.sessionId,
          summary: `Lesson: ${input.title}`,
          affectedPaths: input.affectedPaths,
          tags: Array.from(new Set(['lesson', 'propagated', ...(input.tags ?? [])])),
          payload: {
            lessonId,
            title: input.title,
            problem: input.problem,
            rootCause: input.rootCause,
            resolution: input.resolution,
            preventionRule: input.preventionRule,
            failedApproaches: input.failedApproaches ?? [],
            errorSignatures: input.errorSignatures ?? [],
            severity: input.severity ?? 'high',
            verified: input.verified ?? true,
            propagatedFrom: options.sourceWorkspaceRoot
              ? path.resolve(options.sourceWorkspaceRoot)
              : 'numberone-global'
          }
        });
        state = replay.replay({ persistSnapshot: true });
      }

      syncBridgeLiveFeedFiles(store, state);

      let refreshedShims: string[] | undefined;
      if (refreshShims) {
        const shimTargets = detectExistingShimTargets(wsRoot);
        if (shimTargets.length > 0) {
          const cfg = store.readConfig();
          const wsName = cfg?.workspaceName ?? path.basename(wsRoot);
          refreshedShims = installHarnessShims(wsRoot, wsName, shimTargets).updatedFiles;
        }
      }

      outcomes.push({
        workspaceRoot: wsRoot,
        status: appended ? 'propagated' : 'already_present',
        ...(appended ? { eventId: appended.id, seq: appended.seq } : {}),
        ...(refreshedShims && refreshedShims.length > 0 ? { refreshedShims } : {})
      });
    } catch (err) {
      outcomes.push({
        workspaceRoot: wsRoot,
        status: 'error',
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return {
    lessonTitle: input.title,
    savedToProfile,
    ...(registryPath ? { registryPath } : {}),
    ...(globalEntry ? { globalEntry } : {}),
    propagatedCount: outcomes.filter((o) => o.status === 'propagated').length,
    alreadyPresentCount: outcomes.filter((o) => o.status === 'already_present').length,
    skippedCount: outcomes.filter((o) => o.status === 'skipped_uninitialized').length,
    errorCount: outcomes.filter((o) => o.status === 'error').length,
    outcomes
  };
}
