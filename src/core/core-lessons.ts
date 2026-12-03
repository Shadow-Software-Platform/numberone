import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { resolveProfileDir } from './tenant.js';
import { LessonRecord } from './types.js';
import { generateUlid } from './ulid.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import { withFileLockSync } from '../utils/lock.js';
import { redactSecrets } from '../utils/redactor.js';

export const CORE_LESSON_TESTING_SUITES_ID = 'n1-core-test-suites-required-before-release';

/**
 * Immutable built-in Number One L1 institutional lessons shipped with every
 * Number One installation and automatically propagated to every harness,
 * brief, consultation, subprocess enrichment preamble, and live Bridge feed.
 */
export const CORE_NUMBER_ONE_LESSONS: ReadonlyArray<LessonRecord> = Object.freeze([
  Object.freeze({
    id: CORE_LESSON_TESTING_SUITES_ID,
    eventId: 'n1-core-invariant-001',
    seq: 0,
    timestamp: '2026-12-03T00:00:00.000Z',
    title: 'Never release or deploy features without automated testing suites',
    problem:
      'Features released or deployed without committed automated testing suites covering domain logic, HTTP/SSE endpoints, UI interactions, and service upgrade/restart paths allow regressions (such as stale service processes after upgrade or broken interactive controls) to reach production undetected.',
    rootCause:
      'Relying on ad-hoc manual smoke checks or partial unit coverage instead of committed end-to-end automated verification wired into CI.',
    failedApproaches: [
      'releasing features without automated test suites',
      'deploying features without test suites',
      'releasing without tests',
      'shipping features without tests',
      'skipping test suite before release',
      'relying on manual smoke tests instead of committed test suites'
    ],
    resolution:
      'Always ship every feature and bug fix with committed automated testing suites covering domain logic, API/SSE contracts, real UI interactions, and service/deployment upgrade paths, and verify all suites pass in CI before merging or deploying.',
    preventionRule:
      'Do not release, merge, or deploy features without committed automated testing suites verifying end-to-end behavior across API, UI, and deployment/upgrade paths.',
    errorSignatures: ['Route not found:', 'untested feature release', 'missing test suite'],
    affectedPaths: [],
    tags: ['testing', 'test-suite', 'release', 'deploy', 'ci', 'e2e', 'core-invariant'],
    severity: 'critical' as const,
    verified: true,
    appliedCount: 0,
    source: 'core' as const,
    sourceEventIds: ['n1-core-invariant-001']
  })
]);

export const GlobalLessonEntrySchema = z.object({
  id: z.string().min(2).max(160),
  title: z.string().min(2).max(240),
  problem: z.string().max(4000).default(''),
  rootCause: z.string().max(4000).default(''),
  resolution: z.string().max(4000).default(''),
  preventionRule: z.string().min(2).max(4000),
  failedApproaches: z.array(z.string().max(500)).max(32).default([]),
  errorSignatures: z.array(z.string().max(300)).max(32).default([]),
  affectedPaths: z.array(z.string().max(500)).max(64).default([]),
  tags: z.array(z.string().max(80)).max(32).default([]),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('high'),
  verified: z.boolean().default(true),
  sourceWorkspace: z.string().max(500).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1)
});

export type GlobalLessonEntry = z.infer<typeof GlobalLessonEntrySchema>;

export const GlobalLessonRegistrySchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  knownWorkspaces: z.array(z.string().min(1).max(1000)).max(512).default([]),
  lessons: z.array(GlobalLessonEntrySchema).max(512).default([])
});

export type GlobalLessonRegistry = z.infer<typeof GlobalLessonRegistrySchema>;

export interface SaveGlobalLessonInput {
  id?: string;
  title: string;
  problem?: string;
  rootCause?: string;
  resolution?: string;
  preventionRule: string;
  failedApproaches?: string[];
  errorSignatures?: string[];
  affectedPaths?: string[];
  tags?: string[];
  severity?: 'low' | 'medium' | 'high' | 'critical';
  verified?: boolean;
  sourceWorkspace?: string;
}

function tryResolveProfileDirSafe(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return resolveProfileDir(overrideDir, env);
  } catch {
    return null;
  }
}

export function normalizeLessonKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function getGlobalLessonsPath(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveProfileDir(overrideDir, env), 'global-lessons.json');
}

export function readGlobalLessonRegistry(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): GlobalLessonRegistry | null {
  const dir = tryResolveProfileDirSafe(overrideDir, env);
  if (!dir) return null;
  const registryPath = path.join(dir, 'global-lessons.json');
  if (!fs.existsSync(registryPath)) return null;
  const raw = readJsonSafe<unknown>(registryPath, 2_000_000, dir);
  if (!raw) return null;
  const parsed = GlobalLessonRegistrySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function withGlobalRegistryLock<T>(
  overrideDir: string | undefined,
  env: NodeJS.ProcessEnv,
  fn: (dir: string, current: GlobalLessonRegistry) => { next: GlobalLessonRegistry; result: T }
): T {
  const dir = resolveProfileDir(overrideDir, env);
  ensureDir(dir, 0o700);
  const registryPath = path.join(dir, 'global-lessons.json');
  const lockPath = path.join(dir, '.global-lessons.lock');
  if (!isWritablePathConfinedToRoot(dir, registryPath)) {
    throw new Error(`Refusing to write global lessons outside profile directory: ${registryPath}`);
  }
  return withFileLockSync(lockPath, () => {
    const existing = readGlobalLessonRegistry(overrideDir, env) ?? {
      schemaVersion: 1 as const,
      updatedAt: new Date().toISOString(),
      knownWorkspaces: [],
      lessons: []
    };
    const { next, result } = fn(dir, existing);
    const validated = GlobalLessonRegistrySchema.parse({
      ...next,
      schemaVersion: 1,
      updatedAt: new Date().toISOString()
    });
    atomicWriteJsonSync(registryPath, validated, 0o600);
    return result;
  });
}

function sanitizeStringArray(values: string[] | undefined, maxLen: number, maxItemLen: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values ?? []) {
    const cleaned = redactSecrets(String(raw)).trim().slice(0, maxItemLen);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxLen) break;
  }
  return out;
}

/**
 * Registers an initialized workspace root in `~/.numberone/global-lessons.json` so future
 * fleet-wide lesson propagation (`n1 lesson --propagate-all`) can deliver lessons to it.
 */
export function registerKnownWorkspace(
  workspaceRoot: string,
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): string[] {
  const resolved = path.resolve(workspaceRoot);
  return withGlobalRegistryLock(options.profileDir, options.env ?? process.env, (_dir, current) => {
    const set = new Set(current.knownWorkspaces.map((p) => path.resolve(p)));
    set.add(resolved);
    const knownWorkspaces = Array.from(set).sort().slice(0, 512);
    return {
      next: { ...current, knownWorkspaces },
      result: knownWorkspaces
    };
  });
}

/**
 * Lists all known workspace roots recorded in `~/.numberone/global-lessons.json`.
 */
export function listKnownWorkspaces(
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): string[] {
  const reg = readGlobalLessonRegistry(options.profileDir, options.env ?? process.env);
  return reg?.knownWorkspaces ? [...reg.knownWorkspaces] : [];
}

/**
 * Saves or updates a lesson in `~/.numberone/global-lessons.json` (deduplicated by `id` or normalized `title`).
 */
export function saveGlobalLesson(
  input: SaveGlobalLessonInput,
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): { entry: GlobalLessonEntry; registryPath: string; created: boolean } {
  const env = options.env ?? process.env;
  const now = new Date().toISOString();
  const cleanTitle = redactSecrets(input.title).trim().slice(0, 240);
  const cleanPrevention = redactSecrets(input.preventionRule).trim().slice(0, 4000);
  const normalizedKey = normalizeLessonKey(cleanTitle);

  return withGlobalRegistryLock(options.profileDir, env, (dir, current) => {
    const registryPath = path.join(dir, 'global-lessons.json');
    const existingIdx = current.lessons.findIndex(
      (l) => (input.id && l.id === input.id) || normalizeLessonKey(l.title) === normalizedKey
    );
    const prev = existingIdx >= 0 ? current.lessons[existingIdx] : undefined;
    const entry: GlobalLessonEntry = GlobalLessonEntrySchema.parse({
      id: prev?.id ?? input.id ?? `glesson-${generateUlid()}`,
      title: cleanTitle,
      problem: redactSecrets(input.problem ?? prev?.problem ?? cleanTitle).trim().slice(0, 4000),
      rootCause: redactSecrets(input.rootCause ?? prev?.rootCause ?? 'Documented root cause').trim().slice(0, 4000),
      resolution: redactSecrets(input.resolution ?? prev?.resolution ?? cleanPrevention).trim().slice(0, 4000),
      preventionRule: cleanPrevention,
      failedApproaches: sanitizeStringArray(
        [...(prev?.failedApproaches ?? []), ...(input.failedApproaches ?? [])],
        32,
        500
      ),
      errorSignatures: sanitizeStringArray(
        [...(prev?.errorSignatures ?? []), ...(input.errorSignatures ?? [])],
        32,
        300
      ),
      affectedPaths: sanitizeStringArray(
        [...(prev?.affectedPaths ?? []), ...(input.affectedPaths ?? [])],
        64,
        500
      ),
      tags: sanitizeStringArray(
        ['global-lesson', ...(prev?.tags ?? []), ...(input.tags ?? [])],
        32,
        80
      ),
      severity: input.severity ?? prev?.severity ?? 'high',
      verified: input.verified ?? prev?.verified ?? true,
      sourceWorkspace: input.sourceWorkspace
        ? path.resolve(input.sourceWorkspace)
        : prev?.sourceWorkspace,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now
    });

    const nextLessons = [...current.lessons];
    if (existingIdx >= 0) {
      nextLessons[existingIdx] = entry;
    } else {
      nextLessons.push(entry);
    }

    const knownSet = new Set(current.knownWorkspaces.map((p) => path.resolve(p)));
    if (input.sourceWorkspace) {
      knownSet.add(path.resolve(input.sourceWorkspace));
    }

    return {
      next: {
        ...current,
        knownWorkspaces: Array.from(knownSet).sort().slice(0, 512),
        lessons: nextLessons.slice(-512)
      },
      result: { entry, registryPath, created: existingIdx === -1 }
    };
  });
}

export function globalEntryToLessonRecord(entry: GlobalLessonEntry): LessonRecord {
  return {
    id: entry.id,
    eventId: `global:${entry.id}`,
    seq: 0,
    timestamp: entry.updatedAt,
    title: entry.title,
    problem: entry.problem,
    rootCause: entry.rootCause,
    failedApproaches: [...entry.failedApproaches],
    resolution: entry.resolution,
    preventionRule: entry.preventionRule,
    errorSignatures: [...entry.errorSignatures],
    affectedPaths: [...entry.affectedPaths],
    tags: [...entry.tags],
    severity: entry.severity,
    verified: entry.verified,
    appliedCount: 0,
    source: 'global',
    sourceEventIds: [`global:${entry.id}`]
  };
}

/**
 * Returns the combined list of built-in Number One core lessons plus any user/fleet
 * global lessons persisted in `~/.numberone/global-lessons.json` (deduplicated by title/id).
 */
export function getInstitutionalLessons(
  options: { profileDir?: string; includeGlobalProfile?: boolean; env?: NodeJS.ProcessEnv } = {}
): LessonRecord[] {
  const byKey = new Map<string, LessonRecord>();
  for (const core of CORE_NUMBER_ONE_LESSONS) {
    byKey.set(normalizeLessonKey(core.title), core);
  }
  if (options.includeGlobalProfile !== false) {
    const reg = readGlobalLessonRegistry(options.profileDir, options.env ?? process.env);
    if (reg) {
      for (const entry of reg.lessons) {
        const key = normalizeLessonKey(entry.title);
        if (!byKey.has(key)) {
          byKey.set(key, globalEntryToLessonRecord(entry));
        }
      }
    }
  }
  return Array.from(byKey.values());
}
