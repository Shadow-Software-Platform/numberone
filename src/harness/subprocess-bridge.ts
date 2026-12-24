import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  removeHarnessPresence,
  writeHarnessPresence
} from '../bridge/presence.js';
import {
  maybeAutoPushToRemoteBridge,
  RemoteIncrementalPushResult
} from '../bridge/remote-bridge-sync.js';
import { filterToAlphabet } from '../bridge/semver.js';
import {
  getBridgeLiveFeedPaths,
  readLiveBridgeEndpoint,
  syncBridgeLiveFeedFiles
} from '../bridge/stream-bridge.js';
import { AuthorityEngine } from '../core/authority-engine.js';
import { getInstitutionalLessons } from '../core/core-lessons.js';
import { hashObject } from '../core/hash.js';
import { reportLessonUsed, ReportLessonUsedResult } from '../core/lesson-consumer.js';
import { LessonEngine } from '../core/lesson-engine.js';
import { collectConsumedLessons } from '../core/lesson-usage.js';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import { getBridgeManifestPath } from '../core/tenant.js';
import {
  Actor,
  AgentKind,
  AgentRecord,
  AgentStatus,
  LESSON_TRIGGER_OUTCOMES,
  LessonTriggerOutcome,
  StreamEvent,
  SubprocessEnrichmentPack,
  TaskStreamEnrichmentMeta,
  TaskStreamKind,
  TaskStreamPhase,
  TaskStreamRecord,
  TaskStreamStatus
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readTextFileSafe
} from '../utils/fs-helpers.js';
import { redactObjectDeep, redactSecrets } from '../utils/redactor.js';
import { shellSingleQuote } from '../watchers/git-hooks.js';

const SAFE_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
const MAX_CONTEXT_BUNDLE_FILES = 100;
const DEFAULT_MAX_SUBPROCESS_DEPTH = 8;
const TASK_MARKER_PREFIX = '::n1-task::';
const LESSON_USED_MARKER_PREFIX = '::n1-lesson-used::';
const VALID_LESSON_OUTCOMES = new Set<string>(LESSON_TRIGGER_OUTCOMES);
const INTERCEPTOR_BYPASS_KEY = Symbol.for('numberone.subprocess.interceptor.bypass');

export function isSubprocessInterceptorBypassed(): boolean {
  const g = globalThis as Record<symbol, number | undefined>;
  return (g[INTERCEPTOR_BYPASS_KEY] ?? 0) > 0;
}

export function withSubprocessInterceptorBypass<T>(fn: () => T): T {
  const g = globalThis as Record<symbol, number | undefined>;
  g[INTERCEPTOR_BYPASS_KEY] = (g[INTERCEPTOR_BYPASS_KEY] ?? 0) + 1;
  try {
    return fn();
  } finally {
    g[INTERCEPTOR_BYPASS_KEY] = Math.max(0, (g[INTERCEPTOR_BYPASS_KEY] ?? 1) - 1);
  }
}

export function sanitizeStreamIdentifier(raw: string, fallbackPrefix: string): string {
  const cleaned = filterToAlphabet(redactSecrets(raw).trim(), SAFE_ID_ALPHABET, 96, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `${fallbackPrefix}-${generateUlid()}`;
  }
  return cleaned;
}

export function resolveSubprocessPreloadPath(): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, './subprocess-preload.js'),
    path.resolve(thisDir, '../../dist/harness/subprocess-preload.js')
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function resolveNumberOneCliInvocation(): string[] {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '../cli.js'),
    path.resolve(thisDir, '../../dist/cli.js')
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink()) {
        return [process.execPath, candidate];
      }
    } catch {
      // try next candidate
    }
  }
  return ['numberone'];
}

function isInitializedWorkspace(dirPath: string): boolean {
  try {
    const cfg = fs.lstatSync(path.join(dirPath, '.numberone', 'config.json'));
    const ev = fs.lstatSync(path.join(dirPath, '.numberone', 'stream', 'events'));
    return cfg.isFile() && !cfg.isSymbolicLink() && ev.isDirectory() && !ev.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves the nearest initialized `.numberone/` workspace root starting from `startDir`
 * (or `env.N1_WORKSPACE`), walking upward without following symlinks.
 */
export function findNumberOneWorkspaceRoot(
  startDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const envWs = env.N1_WORKSPACE?.trim();
  if (envWs) {
    const resolvedEnvWs = path.resolve(envWs);
    if (isInitializedWorkspace(resolvedEnvWs)) {
      return resolvedEnvWs;
    }
  }

  let current = path.resolve(startDir ?? process.cwd());
  for (let depth = 0; depth < 32; depth += 1) {
    if (isInitializedWorkspace(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface InheritedLineage {
  parentAgentId?: string;
  rootAgentId?: string;
  parentTaskStreamId?: string;
  rootTaskStreamId?: string;
  sessionId?: string;
  harness?: string;
  depth: number;
}

export function resolveInheritedLineage(env: NodeJS.ProcessEnv = process.env): InheritedLineage {
  const rawDepth = Number.parseInt(env.N1_SUBPROCESS_DEPTH ?? '0', 10);
  const depth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.min(64, rawDepth) : 0;
  const parentAgentId = env.N1_AGENT_ID?.trim() || undefined;
  const rootAgentId = env.N1_ROOT_AGENT_ID?.trim() || parentAgentId || undefined;
  const parentTaskStreamId = env.N1_TASK_STREAM_ID?.trim() || undefined;
  const rootTaskStreamId = env.N1_ROOT_TASK_STREAM_ID?.trim() || parentTaskStreamId || undefined;
  const sessionId = env.N1_SESSION_ID?.trim() || undefined;
  const harness = env.N1_HARNESS?.trim() || undefined;

  return {
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(rootAgentId ? { rootAgentId } : {}),
    ...(parentTaskStreamId ? { parentTaskStreamId } : {}),
    ...(rootTaskStreamId ? { rootTaskStreamId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(harness ? { harness } : {}),
    depth
  };
}

export interface EnrichmentBuildOptions {
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  agentKind?: AgentKind;
  parentAgentId?: string;
  rootAgentId?: string;
  taskStreamId?: string;
  taskTitle?: string;
  taskKind?: TaskStreamKind;
  parentTaskStreamId?: string;
  rootTaskStreamId?: string;
  sessionId?: string;
  harness?: string;
  intent?: string;
  command?: string;
  focusPaths?: string[];
  tags?: string[];
  parentEnv?: NodeJS.ProcessEnv;
}

export interface MaterializedEnrichmentFiles {
  contextDir: string;
  jsonPath: string;
  markdownPath: string;
  latestJsonPath: string;
  latestMarkdownPath: string;
}

function buildCompactPromptPreamble(pack: Omit<SubprocessEnrichmentPack, 'promptPreamble'>): string {
  const lines: string[] = [
    `<!-- NUMBERONE:ENRICHMENT:BEGIN digest=${pack.enrichmentDigest.slice(0, 16)} seq=${pack.workspace.streamHeadSeq} -->`,
    `# Number One Context Enrichment (${pack.workspace.workspaceName})`,
    '',
    `- **Workspace**: \`${pack.workspace.workspaceRoot}\` (stream seq \`#${pack.workspace.streamHeadSeq}\`)`,
    ...(pack.topology.tenant
      ? [
          `- **Tenant / Category**: \`${pack.topology.tenant.slug}\` / \`${pack.topology.primaryCategory ?? 'general'}\` (groups: ${pack.topology.categories.join(', ') || 'none'})`
        ]
      : []),
    `- **Agent**: \`${pack.lineage.agentId}\` (${pack.lineage.agentName}, role: \`${pack.lineage.agentRole}\`, kind: \`${pack.lineage.agentKind}\`, harness: \`${pack.lineage.harness}\`${pack.lineage.parentAgentId ? `, parent: \`${pack.lineage.parentAgentId}\`` : ''})`,
    `- **Task Stream**: \`${pack.lineage.taskStreamId}\` (${pack.lineage.taskTitle}${pack.lineage.parentTaskStreamId ? `, parent: \`${pack.lineage.parentTaskStreamId}\`` : ''})`,
    `- **Bridge Manifest**: \`${pack.bridge.manifestPath}\`${pack.bridge.remoteUrl ? ` | Remote Bridge: \`${pack.bridge.remoteUrl}\`` : ''}`,
    ''
  ];

  if (pack.activeDirectives.length > 0) {
    lines.push(`## Authoritative Directives (${pack.activeDirectives.length}) — Supersede Local Context`);
    for (const d of pack.activeDirectives.slice(0, 10)) {
      lines.push(`- **[${d.severity.toUpperCase()} | ${d.issuedBy}] ${d.title}**: ${d.directive}`);
      if (d.forbiddenPatterns.length > 0) {
        lines.push(`  - Forbidden: \`${d.forbiddenPatterns.join('`, `')}\``);
      }
      if (d.requiredPatterns.length > 0) {
        lines.push(`  - Required: \`${d.requiredPatterns.join('`, `')}\``);
      }
    }
    lines.push('');
  }

  if (pack.relevantLessons.length > 0) {
    lines.push(`## Relevant Lessons Learned (${pack.relevantLessons.length})`);
    for (const l of pack.relevantLessons.slice(0, 10)) {
      lines.push(
        `- **${l.title}** (\`${l.id}\`) [${l.severity}${l.verified ? ', verified' : ''}]: ${l.preventionRule}`
      );
      if (l.failedApproaches.length > 0) {
        lines.push(`  - Avoid dead ends: ${l.failedApproaches.join(' | ')}`);
      }
    }
    lines.push('');
  }

  const coreInvariants = getInstitutionalLessons();
  if (coreInvariants.length > 0) {
    lines.push(`## Core Number One Invariants (${coreInvariants.length})`);
    for (const inv of coreInvariants.slice(0, 8)) {
      lines.push(
        `- **[L1 | ${inv.severity.toUpperCase()}] ${inv.title}** (\`${inv.id}\`): ${inv.preventionRule}`
      );
    }
    lines.push('');
  }

  if (pack.failedAttempts.length > 0) {
    lines.push(`## Recent Dead Ends to Avoid (${pack.failedAttempts.length})`);
    for (const f of pack.failedAttempts.slice(-5)) {
      lines.push(`- [seq #${f.seq}] ${f.approach} — *failed: ${f.reason}*`);
    }
    lines.push('');
  }

  if (pack.activeDecisions.length > 0) {
    lines.push(`## Active Decisions (${pack.activeDecisions.length})`);
    for (const dec of pack.activeDecisions.slice(-5)) {
      lines.push(`- **${dec.title}**: ${dec.decision}`);
    }
    lines.push('');
  }

  if (pack.activeAgents.length > 0 || pack.activeTaskStreams.length > 0) {
    lines.push(
      `## Active Sibling Agents & Task Streams (${pack.activeAgents.length} agent(s), ${pack.activeTaskStreams.length} task(s))`
    );
    for (const a of pack.activeAgents.slice(-8)) {
      lines.push(`- Agent \`${a.id}\` (${a.name}, ${a.role}, ${a.status})`);
    }
    for (const t of pack.activeTaskStreams.slice(-8)) {
      const pct = t.progressPct !== undefined ? `, ${t.progressPct}%` : '';
      lines.push(`- Task \`${t.id}\` [${t.status}${pct}]: ${t.title} (agent: \`${t.agentId}\`)`);
    }
    lines.push('');
  }

  lines.push(
    `> Full context JSON is available at \`$N1_CONTEXT_FILE\` and live Bridge feed at \`${pack.bridge.liveFeedPaths.feedMarkdown}\`.`
  );
  lines.push(
    `> Whenever you apply or trigger a lesson above, report it via \`n1 lesson used --id <lessonId> --context "..."\`, MCP \`report_lesson_used\`, or an inline \`::n1-lesson-used::{"lessonId":"<id>","outcome":"applied","context":"..."}\` line.`
  );
  lines.push('<!-- NUMBERONE:ENRICHMENT:END -->');
  return redactSecrets(lines.join('\n'));
}

/**
 * Compiles a deterministic, secret-redacted Number One enrichment bundle containing
 * workspace topology, authoritative SoR brief, active directives, relevant lessons,
 * dead ends, active agents/task streams, Bridge endpoints, and inherited parent-child lineage.
 */
export function buildSubprocessEnrichment(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: EnrichmentBuildOptions = {}
): SubprocessEnrichmentPack {
  const cfg = store.isInitialized() ? store.readConfig() : null;
  const state = replayEngine.getCurrentState();
  const lessonEngine = new LessonEngine(store);
  const authority = new AuthorityEngine(store, lessonEngine);
  const inherited = resolveInheritedLineage(options.parentEnv ?? process.env);

  const agentId = sanitizeStreamIdentifier(options.agentId ?? `agent-${generateUlid()}`, 'agent');
  const taskStreamId = sanitizeStreamIdentifier(
    options.taskStreamId ?? `task-${generateUlid()}`,
    'task'
  );
  const parentAgentId = options.parentAgentId?.trim() || inherited.parentAgentId;
  const rootAgentId = options.rootAgentId?.trim() || inherited.rootAgentId || agentId;
  const parentTaskStreamId = options.parentTaskStreamId?.trim() || inherited.parentTaskStreamId;
  const rootTaskStreamId = options.rootTaskStreamId?.trim() || inherited.rootTaskStreamId || taskStreamId;
  const sessionId =
    options.sessionId?.trim() || inherited.sessionId || `sess-${generateUlid().slice(0, 12)}`;
  const harness = redactSecrets(options.harness?.trim() || inherited.harness || 'cli').slice(0, 128);
  const agentKind: AgentKind = options.agentKind ?? (parentAgentId ? 'subagent' : 'subprocess');
  const agentRole = redactSecrets(options.agentRole?.trim() || agentKind).slice(0, 80);
  const agentName = redactSecrets(
    options.agentName?.trim() ||
      (options.command ? path.basename(options.command.split(/\s+/)[0] || agentId) : agentId)
  ).slice(0, 160);
  const taskKind: TaskStreamKind =
    options.taskKind ?? (agentKind === 'chat' ? 'chat' : agentKind === 'subagent' ? 'subagent' : 'subprocess');
  const taskTitle = redactSecrets(
    options.taskTitle?.trim() ||
      options.intent?.trim() ||
      options.command?.trim() ||
      `${agentName} task`
  ).slice(0, 240);
  const depth = parentAgentId || parentTaskStreamId ? inherited.depth + 1 : inherited.depth;

  const focusPaths = options.focusPaths ?? [];
  const authoritativeBrief = redactSecrets(authority.compileAuthoritativeBrief(state, focusPaths));
  const activeDirectives = Object.values(state.directives).filter((d) => d.active);
  const hasQuery = Boolean(
    options.intent?.trim() || options.command?.trim() || focusPaths.length > 0 || (options.tags?.length ?? 0) > 0
  );
  const matchedLessons = hasQuery
    ? lessonEngine
        .findRelevantLessons(state, {
          intent: options.intent,
          targetPaths: focusPaths,
          command: options.command,
          tags: options.tags
        })
        .slice(0, 15)
        .map((m) => m.lesson)
    : [];
  const matchedLessonIds = new Set(matchedLessons.map((l) => l.id));
  const fallbackLessons = Object.values(state.lessons)
    .filter((l) => !l.supersededBy && !matchedLessonIds.has(l.id))
    .slice(-15)
    .reverse();
  const relevantLessons = [...matchedLessons, ...fallbackLessons].slice(0, 15);

  const matchedFailedAttempts = hasQuery
    ? lessonEngine
        .findRelevantFailedAttempts(state, {
          intent: options.intent,
          targetPaths: focusPaths,
          command: options.command,
          tags: options.tags
        })
        .slice(-10)
    : [];
  const matchedFailedIds = new Set(matchedFailedAttempts.map((f) => f.eventId));
  const fallbackFailedAttempts = state.failedAttempts
    .filter((f) => !matchedFailedIds.has(f.eventId))
    .slice(-10);
  const failedAttempts = [...matchedFailedAttempts, ...fallbackFailedAttempts].slice(0, 10);
  const activeDecisions = Object.values(state.decisions)
    .filter((d) => d.status === 'active')
    .slice(-10);
  const unresolvedCrashes = state.crashes.filter((c) => !c.resolvedByEventId).slice(-10);
  const activeAgents = Object.values(state.agents ?? {})
    .filter((a) => a.status === 'starting' || a.status === 'running' || a.status === 'idle')
    .slice(-20);
  const activeTaskStreams = Object.values(state.taskStreams ?? {})
    .filter((t) => t.status === 'queued' || t.status === 'running' || t.status === 'blocked')
    .slice(-20);

  const liveEndpoint = store.isInitialized() ? readLiveBridgeEndpoint(store) : null;
  const tenant = state.tenant ?? cfg?.tenant ?? null;
  const primaryCategory = state.stream?.primaryCategory ?? cfg?.stream?.primaryCategory ?? null;
  const categories = state.stream?.categories ?? cfg?.stream?.categories ?? [];
  const remoteUrl =
    process.env.N1_BRIDGE_URL?.trim() || cfg?.bridge?.remoteUrl?.trim() || null;

  const workspace = {
    workspaceId: cfg?.workspaceId ?? 'uninitialized',
    workspaceName: cfg?.workspaceName ?? path.basename(store.workspaceRoot),
    workspaceRoot: store.workspaceRoot,
    streamHeadSeq: state.lastSeq,
    streamHeadHash: state.lastEventHash,
    currentBranch: state.currentBranch,
    lastCommitSha: state.lastCommitSha
  };

  const lineage: SubprocessEnrichmentPack['lineage'] = {
    agentId,
    agentName,
    agentRole,
    agentKind,
    ...(parentAgentId ? { parentAgentId } : {}),
    rootAgentId,
    taskStreamId,
    taskTitle,
    taskKind,
    ...(parentTaskStreamId ? { parentTaskStreamId } : {}),
    rootTaskStreamId,
    sessionId,
    harness,
    depth
  };

  const enrichmentDigest = hashObject({
    workspaceId: workspace.workspaceId,
    streamHeadSeq: workspace.streamHeadSeq,
    streamHeadHash: workspace.streamHeadHash,
    lineage,
    directiveIds: activeDirectives.map((d) => d.id),
    lessonIds: relevantLessons.map((l) => l.id),
    decisionIds: activeDecisions.map((d) => d.id),
    activeAgentIds: activeAgents.map((a) => a.id),
    activeTaskIds: activeTaskStreams.map((t) => t.id)
  });

  const partialPack: Omit<SubprocessEnrichmentPack, 'promptPreamble'> = {
    schemaVersion: 1,
    contract: 'numberone-subprocess-enrichment/v1',
    generatedAt: new Date().toISOString(),
    enrichmentDigest,
    workspace,
    topology: {
      tenant: tenant ? { slug: tenant.slug, name: tenant.name, ownerId: tenant.ownerId } : null,
      primaryCategory,
      categories
    },
    bridge: {
      manifestPath: getBridgeManifestPath(store),
      socketPath: liveEndpoint?.socketPath ?? null,
      httpUrl: liveEndpoint?.httpUrl ?? null,
      remoteUrl,
      liveFeedPaths: getBridgeLiveFeedPaths(store)
    },
    lineage,
    authoritativeBrief,
    activeDirectives,
    relevantLessons,
    failedAttempts,
    activeDecisions,
    unresolvedCrashes,
    activeAgents,
    activeTaskStreams
  };

  const promptPreamble = buildCompactPromptPreamble(partialPack);
  return {
    ...partialPack,
    promptPreamble
  };
}

export function getBridgeContextDir(store: StreamStore): string {
  return path.join(store.bridgeDir, 'context');
}

function pruneOldContextBundles(contextDir: string): void {
  try {
    const entries = fs
      .readdirSync(contextDir)
      .filter((f) => (f.endsWith('.json') || f.endsWith('.md')) && f !== 'latest.json' && f !== 'latest.md');
    if (entries.length <= MAX_CONTEXT_BUNDLE_FILES * 2) return;
    const withMtime: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of entries) {
      const full = path.join(contextDir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && !st.isSymbolicLink()) {
          withMtime.push({ name, mtimeMs: st.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
    withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = withMtime.length - MAX_CONTEXT_BUNDLE_FILES * 2;
    for (let i = 0; i < excess; i += 1) {
      const target = path.join(contextDir, withMtime[i]!.name);
      try {
        fs.unlinkSync(target);
      } catch {
        // ignore
      }
    }
  } catch {
    // non-fatal pruning
  }
}

/**
 * Atomically materializes an owner-only (`0o600`) enrichment JSON & Markdown context bundle
 * under `.numberone/bridge/context/` confined strictly within the workspace's bridge directory.
 */
export function materializeEnrichmentBundle(
  store: StreamStore,
  pack: SubprocessEnrichmentPack
): MaterializedEnrichmentFiles {
  const contextDir = getBridgeContextDir(store);
  ensureDir(store.bridgeDir, 0o700);
  ensureDir(contextDir, 0o700);

  const safeTaskId = sanitizeStreamIdentifier(pack.lineage.taskStreamId, 'task');
  const jsonPath = path.join(contextDir, `${safeTaskId}.json`);
  const markdownPath = path.join(contextDir, `${safeTaskId}.md`);
  const latestJsonPath = path.join(contextDir, 'latest.json');
  const latestMarkdownPath = path.join(contextDir, 'latest.md');

  for (const target of [jsonPath, markdownPath, latestJsonPath, latestMarkdownPath]) {
    if (!isWritablePathConfinedToRoot(contextDir, target)) {
      throw new Error(`Refusing to write enrichment bundle outside .numberone/bridge/context/: ${target}`);
    }
  }

  const redactedPack = redactObjectDeep(pack) as SubprocessEnrichmentPack;
  const combinedMarkdown = `${pack.promptPreamble}\n\n---\n\n${pack.authoritativeBrief}\n`;

  atomicWriteJsonSync(jsonPath, redactedPack, 0o600);
  atomicWriteFileSync(markdownPath, redactSecrets(combinedMarkdown), 0o600);
  atomicWriteJsonSync(latestJsonPath, redactedPack, 0o600);
  atomicWriteFileSync(latestMarkdownPath, redactSecrets(combinedMarkdown), 0o600);
  pruneOldContextBundles(contextDir);

  return {
    contextDir,
    jsonPath,
    markdownPath,
    latestJsonPath,
    latestMarkdownPath
  };
}

export function buildEnrichmentMeta(
  pack: SubprocessEnrichmentPack,
  materialized?: MaterializedEnrichmentFiles
): TaskStreamEnrichmentMeta {
  return {
    applied: true,
    sourceSeq: pack.workspace.streamHeadSeq,
    digest: pack.enrichmentDigest,
    ...(materialized ? { contextFilePath: materialized.jsonPath, briefFilePath: materialized.markdownPath } : {}),
    briefIncluded: pack.authoritativeBrief.length > 0,
    lessonsCount: pack.relevantLessons.length,
    directivesCount: pack.activeDirectives.length,
    decisionsCount: pack.activeDecisions.length,
    failedAttemptsCount: pack.failedAttempts.length,
    activeAgentsCount: pack.activeAgents.length,
    activeTaskStreamsCount: pack.activeTaskStreams.length
  };
}

export function appendPreloadToNodeOptions(
  existingNodeOptions: string | undefined,
  preloadPath: string
): string {
  const preloadUrl = pathToFileURL(path.resolve(preloadPath)).href;
  const flag = `--import=${preloadUrl}`;
  const current = (existingNodeOptions ?? '').trim();
  if (!current) return flag;
  if (current.includes(flag) || current.includes('subprocess-preload.js')) {
    return current;
  }
  return `${current} ${flag}`;
}

export interface BuildEnrichedEnvOptions {
  propagateInterception?: boolean;
  preloadPath?: string | null;
  autoPushBridge?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
}

/**
 * Produces a cloned child environment populated with canonical `N1_*` enrichment,
 * lineage, and Bridge coordinates (without mutating `baseEnv` or leaking host secrets).
 */
export function buildEnrichedSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv,
  pack: SubprocessEnrichmentPack,
  materialized?: MaterializedEnrichmentFiles,
  options: BuildEnrichedEnvOptions = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...(options.extraEnv ?? {}) };

  env.N1_ENRICHED = '1';
  env.N1_WORKSPACE = pack.workspace.workspaceRoot;
  env.N1_WORKSPACE_ID = pack.workspace.workspaceId;
  if (pack.topology.tenant?.slug) {
    env.N1_TENANT = pack.topology.tenant.slug;
  }
  if (pack.topology.primaryCategory) {
    env.N1_PRIMARY_CATEGORY = pack.topology.primaryCategory;
  }
  env.N1_AGENT_ID = pack.lineage.agentId;
  env.N1_AGENT_NAME = pack.lineage.agentName;
  env.N1_AGENT_ROLE = pack.lineage.agentRole;
  env.N1_AGENT_KIND = pack.lineage.agentKind;
  env.N1_ROOT_AGENT_ID = pack.lineage.rootAgentId;
  if (pack.lineage.parentAgentId) {
    env.N1_PARENT_AGENT_ID = pack.lineage.parentAgentId;
  }
  env.N1_TASK_STREAM_ID = pack.lineage.taskStreamId;
  env.N1_ROOT_TASK_STREAM_ID = pack.lineage.rootTaskStreamId;
  if (pack.lineage.parentTaskStreamId) {
    env.N1_PARENT_TASK_STREAM_ID = pack.lineage.parentTaskStreamId;
  }
  env.N1_SESSION_ID = pack.lineage.sessionId;
  env.N1_HARNESS = pack.lineage.harness;
  env.N1_STREAM_HEAD_SEQ = String(pack.workspace.streamHeadSeq);
  env.N1_ENRICHMENT_DIGEST = pack.enrichmentDigest;
  env.N1_SUBPROCESS_DEPTH = String(pack.lineage.depth);
  env.N1_BRIDGE_MANIFEST = pack.bridge.manifestPath;

  if (materialized) {
    env.N1_CONTEXT_FILE = materialized.jsonPath;
    env.N1_BRIEF_FILE = materialized.markdownPath;
  }
  if (pack.bridge.socketPath) {
    env.N1_BRIDGE_SOCKET = pack.bridge.socketPath;
  }
  if (pack.bridge.httpUrl) {
    env.N1_BRIDGE_HTTP_URL = pack.bridge.httpUrl;
  }
  if (pack.bridge.remoteUrl && !env.N1_BRIDGE_URL) {
    env.N1_BRIDGE_URL = pack.bridge.remoteUrl;
  }
  if (options.autoPushBridge === true) {
    env.N1_AUTO_BRIDGE_PUSH = '1';
  }
  if (options.propagateInterception === true && env.N1_SUBPROCESS_INTERCEPT !== '0') {
    const preload = options.preloadPath ?? resolveSubprocessPreloadPath();
    if (preload) {
      env.NODE_OPTIONS = appendPreloadToNodeOptions(env.NODE_OPTIONS, preload);
      env.N1_SUBPROCESS_INTERCEPT = '1';
    }
  }

  return env;
}

export interface RegisterAgentTaskOptions extends EnrichmentBuildOptions {
  actor?: Actor;
  cwd?: string;
  pid?: number;
  eventType?: 'exec.started' | 'harness.switched' | 'chat.turn';
  materializeContext?: boolean;
  registerPresence?: boolean;
  syncLiveFeed?: boolean;
  propagateInterception?: boolean;
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
}

export interface RegisterAgentTaskResult {
  agent: AgentRecord;
  taskStream: TaskStreamRecord;
  enrichment: SubprocessEnrichmentPack;
  materialized?: MaterializedEnrichmentFiles;
  env: NodeJS.ProcessEnv;
  event: StreamEvent;
  presenceClientId?: string;
}

/**
 * Registers a starting agent/subagent/chat/subprocess and its correlated task stream
 * into `.numberone/stream/events/` while compiling and materializing Number One enrichment data.
 */
export function registerAgentAndTaskStream(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: RegisterAgentTaskOptions = {}
): RegisterAgentTaskResult {
  if (!store.isInitialized()) {
    store.init();
  }

  const pack = buildSubprocessEnrichment(store, replayEngine, options);
  const materialized =
    options.materializeContext !== false ? materializeEnrichmentBundle(store, pack) : undefined;
  const enrichmentMeta = buildEnrichmentMeta(pack, materialized);
  const env = buildEnrichedSubprocessEnv(options.parentEnv ?? process.env, pack, materialized, {
    propagateInterception: options.propagateInterception,
    autoPushBridge: options.pushToBridge
  });

  const actor: Actor = options.actor ?? {
    kind: pack.lineage.agentKind === 'subprocess' ? 'human' : 'ai-agent',
    id: pack.lineage.agentId,
    name: pack.lineage.agentName
  };
  const eventType =
    options.eventType ??
    (pack.lineage.agentKind === 'subprocess' || pack.lineage.agentKind === 'worker'
      ? 'exec.started'
      : 'harness.switched');

  const safeCommand = options.command ? redactSecrets(options.command) : undefined;
  const safeCwd = options.cwd ?? store.workspaceRoot;

  const tags = Array.from(
    new Set([
      'agent',
      'task-stream',
      `agent:${pack.lineage.agentId}`,
      `task-stream:${pack.lineage.taskStreamId}`,
      `agent-kind:${pack.lineage.agentKind}`,
      ...(pack.lineage.parentAgentId ? [`parent-agent:${pack.lineage.parentAgentId}`] : []),
      ...(pack.lineage.parentTaskStreamId ? [`parent-task:${pack.lineage.parentTaskStreamId}`] : []),
      ...(pack.topology.tenant ? [`tenant:${pack.topology.tenant.slug}`] : []),
      ...(pack.topology.primaryCategory ? [`category:${pack.topology.primaryCategory}`] : []),
      ...(options.tags ?? [])
    ])
  );

  const event = store.append({
    type: eventType,
    actor,
    harness: pack.lineage.harness,
    sessionId: pack.lineage.sessionId,
    correlationId: pack.lineage.taskStreamId,
    summary:
      eventType === 'exec.started' && safeCommand
        ? `[${pack.lineage.agentName}] Running task "${pack.lineage.taskTitle}": ${safeCommand.slice(0, 140)}`
        : `Agent "${pack.lineage.agentName}" (${pack.lineage.agentRole}) started task stream: ${pack.lineage.taskTitle}`,
    affectedPaths: options.focusPaths ?? [],
    tags,
    payload: {
      action: 'agent.spawned',
      ...(safeCommand ? { command: safeCommand } : {}),
      cwd: safeCwd,
      ...(options.pid ? { pid: options.pid } : {}),
      agent: {
        id: pack.lineage.agentId,
        name: pack.lineage.agentName,
        role: pack.lineage.agentRole,
        kind: pack.lineage.agentKind,
        harness: pack.lineage.harness,
        status: 'running',
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootAgentId: pack.lineage.rootAgentId,
        taskStreamId: pack.lineage.taskStreamId,
        ...(pack.lineage.parentTaskStreamId
          ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
          : {}),
        ...(options.pid ? { pid: options.pid } : {}),
        ...(safeCommand ? { command: safeCommand } : {}),
        cwd: safeCwd
      },
      taskStream: {
        id: pack.lineage.taskStreamId,
        title: pack.lineage.taskTitle,
        kind: pack.lineage.taskKind,
        phase: 'spawn',
        status: 'running',
        agentId: pack.lineage.agentId,
        agentName: pack.lineage.agentName,
        agentRole: pack.lineage.agentRole,
        ...(pack.lineage.parentTaskStreamId
          ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
          : {}),
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootTaskStreamId: pack.lineage.rootTaskStreamId,
        harness: pack.lineage.harness,
        ...(safeCommand ? { command: safeCommand } : {}),
        cwd: safeCwd,
        ...(options.pid ? { pid: options.pid } : {}),
        ...(pack.topology.tenant ? { tenantSlug: pack.topology.tenant.slug } : {}),
        ...(pack.topology.primaryCategory ? { primaryCategory: pack.topology.primaryCategory } : {})
      },
      enrichment: enrichmentMeta
    }
  });

  const nextState = replayEngine.getCurrentState();
  const cfg = store.readConfig();
  if (options.syncLiveFeed !== false && cfg?.bridge?.syncLiveFeed !== false) {
    try {
      syncBridgeLiveFeedFiles(store, nextState);
    } catch {
      // Non-fatal live feed refresh
    }
  }

  if (options.pushToBridge !== false) {
    void maybeAutoPushToRemoteBridge(store.workspaceRoot, {
      bridgeUrl: options.bridgeUrl,
      allowPrivateHosts: options.allowPrivateHosts,
      force: options.pushToBridge === true
    }).catch(() => {
      // Best-effort live registration forwarding to remote Bridge
    });
  }

  let presenceClientId: string | undefined;
  if (options.registerPresence) {
    presenceClientId = sanitizeStreamIdentifier(`subproc-${pack.lineage.agentId}`, 'subproc');
    try {
      writeHarnessPresence(store, {
        clientId: presenceClientId,
        harness: pack.lineage.harness,
        transport: 'subprocess',
        topics: ['agents', 'tasks', 'lessons', 'updates'],
        lastDeliveredSeq: event.seq,
        pid: options.pid ?? process.pid,
        agentId: pack.lineage.agentId,
        parentAgentId: pack.lineage.parentAgentId,
        taskStreamId: pack.lineage.taskStreamId
      });
    } catch {
      // Non-fatal presence registration
    }
  }

  const agent = nextState.agents[pack.lineage.agentId]!;
  const taskStream = nextState.taskStreams[pack.lineage.taskStreamId]!;

  return {
    agent,
    taskStream,
    enrichment: pack,
    materialized,
    env,
    event,
    presenceClientId
  };
}

export interface EmitTaskStreamEventOptions {
  taskStreamId: string;
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  phase?: TaskStreamPhase;
  status?: TaskStreamStatus;
  agentStatus?: AgentStatus;
  summary: string;
  excerpt?: string;
  progressPct?: number;
  streamChannel?: 'stdout' | 'stderr' | 'status' | 'chat';
  affectedPaths?: string[];
  tags?: string[];
  harness?: string;
  sessionId?: string;
  causationId?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  errorSignature?: string;
  actor?: Actor;
  syncLiveFeed?: boolean;
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
}

export interface EmitTaskStreamEventResult {
  event: StreamEvent;
  agent?: AgentRecord;
  taskStream?: TaskStreamRecord;
  bridgePush?: RemoteIncrementalPushResult;
}

/**
 * Appends a progress, output, chat, or completion event to an active task stream
 * using canonical Bridge-compatible `chat.turn` events, refreshing live Bridge feeds
 * and optionally shipping incrementally to remote NumberOne Bridge.
 */
export async function emitTaskStreamEvent(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: EmitTaskStreamEventOptions
): Promise<EmitTaskStreamEventResult> {
  if (!store.isInitialized()) {
    store.init();
  }

  const state = replayEngine.getCurrentState();
  const safeTaskId = sanitizeStreamIdentifier(options.taskStreamId, 'task');
  const existingTask = Object.prototype.hasOwnProperty.call(state.taskStreams ?? {}, safeTaskId)
    ? state.taskStreams[safeTaskId]
    : undefined;
  const agentId = sanitizeStreamIdentifier(
    options.agentId ?? existingTask?.agentId ?? `agent-${generateUlid()}`,
    'agent'
  );
  const existingAgent = Object.prototype.hasOwnProperty.call(state.agents ?? {}, agentId)
    ? state.agents[agentId]
    : undefined;

  const phase: TaskStreamPhase = options.phase ?? 'progress';
  const taskStatus: TaskStreamStatus =
    options.status ??
    (phase === 'complete'
      ? 'completed'
      : phase === 'fail'
        ? 'failed'
        : phase === 'crash'
          ? 'crashed'
          : existingTask?.status ?? 'running');
  const agentStatus: AgentStatus =
    options.agentStatus ??
    (taskStatus === 'completed'
      ? 'completed'
      : taskStatus === 'failed'
        ? 'failed'
        : taskStatus === 'crashed'
          ? 'crashed'
          : taskStatus === 'cancelled'
            ? 'stopped'
            : existingAgent?.status ?? 'running');

  const harness = options.harness ?? existingTask?.harness ?? existingAgent?.harness ?? 'cli';
  const sessionId = options.sessionId ?? existingTask?.sessionId ?? existingAgent?.sessionId;
  const actor: Actor = options.actor ?? {
    kind: 'ai-agent',
    id: agentId,
    name: options.agentName ?? existingAgent?.name ?? agentId
  };

  const safeSummary = redactSecrets(options.summary).slice(0, 300);
  const safeExcerpt = options.excerpt ? redactSecrets(options.excerpt).slice(0, 1200) : undefined;
  const tags = Array.from(
    new Set([
      'task-stream',
      `agent:${agentId}`,
      `task-stream:${safeTaskId}`,
      `phase:${phase}`,
      ...(options.tags ?? [])
    ])
  );

  const event = store.append({
    type: 'chat.turn',
    actor,
    harness,
    sessionId,
    causationId: options.causationId ?? existingTask?.lastEventId,
    correlationId: safeTaskId,
    summary: safeSummary,
    affectedPaths: options.affectedPaths ?? [],
    tags,
    payload: {
      role: 'agent',
      action: `task_stream.${phase}`,
      ...(safeExcerpt ? { excerpt: safeExcerpt } : {}),
      ...(options.streamChannel ? { streamChannel: options.streamChannel } : {}),
      ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
      ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.errorSignature ? { errorSignature: redactSecrets(options.errorSignature) } : {}),
      agent: {
        id: agentId,
        name: options.agentName ?? existingAgent?.name ?? agentId,
        role: options.agentRole ?? existingAgent?.role ?? 'subagent',
        kind: existingAgent?.kind ?? 'subagent',
        harness,
        status: agentStatus,
        ...(existingAgent?.parentAgentId ? { parentAgentId: existingAgent.parentAgentId } : {}),
        rootAgentId: existingAgent?.rootAgentId ?? agentId,
        taskStreamId: safeTaskId
      },
      taskStream: {
        id: safeTaskId,
        title: existingTask?.title ?? safeSummary,
        kind: existingTask?.kind ?? 'subagent',
        phase,
        status: taskStatus,
        agentId,
        agentName: options.agentName ?? existingAgent?.name ?? agentId,
        ...(existingTask?.parentTaskStreamId
          ? { parentTaskStreamId: existingTask.parentTaskStreamId }
          : {}),
        ...(existingTask?.parentAgentId ? { parentAgentId: existingTask.parentAgentId } : {}),
        rootTaskStreamId: existingTask?.rootTaskStreamId ?? safeTaskId,
        harness,
        ...(options.progressPct !== undefined ? { progressPct: options.progressPct } : {}),
        ...(options.streamChannel ? { streamChannel: options.streamChannel } : {}),
        ...(safeExcerpt ? { excerpt: safeExcerpt } : {}),
        ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
        ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {})
      }
    }
  });

  const nextState = replayEngine.getCurrentState();
  const cfg = store.readConfig();
  if (options.syncLiveFeed !== false && cfg?.bridge?.syncLiveFeed !== false) {
    try {
      syncBridgeLiveFeedFiles(store, nextState);
    } catch {
      // Non-fatal
    }
  }

  const isTerminal =
    taskStatus === 'completed' ||
    taskStatus === 'failed' ||
    taskStatus === 'crashed' ||
    taskStatus === 'cancelled';
  if (isTerminal) {
    removeHarnessPresence(store, sanitizeStreamIdentifier(`subproc-${agentId}`, 'subproc'));
  }

  let bridgePush: RemoteIncrementalPushResult | undefined;
  if (options.pushToBridge !== false) {
    bridgePush = await maybeAutoPushToRemoteBridge(store.workspaceRoot, {
      bridgeUrl: options.bridgeUrl,
      allowPrivateHosts: options.allowPrivateHosts,
      force: options.pushToBridge === true
    });
  }

  return {
    event,
    agent: nextState.agents[agentId],
    taskStream: nextState.taskStreams[safeTaskId],
    bridgePush
  };
}

class BoundedStreamBuffer {
  private readonly maxBytes: number;
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private overflowed = false;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(4096, maxBytes);
    this.headLimit = Math.floor(this.maxBytes * 0.4);
    this.tailLimit = this.maxBytes - this.headLimit;
  }

  public appendBuffer(buf: Buffer): void {
    if (buf.length === 0) return;
    this.totalBytes += buf.length;
    if (!this.overflowed) {
      if (this.headBytes + buf.length <= this.maxBytes) {
        this.headChunks.push(buf);
        this.headBytes += buf.length;
        return;
      }
      this.overflowed = true;
      const combined = Buffer.concat([...this.headChunks, buf], this.headBytes + buf.length);
      const headSlice = combined.subarray(0, this.headLimit);
      const tailSlice = combined.subarray(Math.max(this.headLimit, combined.length - this.tailLimit));
      this.headChunks = [Buffer.from(headSlice)];
      this.headBytes = headSlice.length;
      this.tailChunks = [Buffer.from(tailSlice)];
      this.tailBytes = tailSlice.length;
      return;
    }
    this.tailChunks.push(buf);
    this.tailBytes += buf.length;
    if (this.tailBytes > this.tailLimit * 2) {
      const merged = Buffer.concat(this.tailChunks, this.tailBytes);
      const trimmed = Buffer.from(merged.subarray(merged.length - this.tailLimit));
      this.tailChunks = [trimmed];
      this.tailBytes = trimmed.length;
    }
  }

  public appendText(text: string): void {
    if (!text) return;
    this.appendBuffer(Buffer.from(text, 'utf8'));
  }

  public get omittedBytes(): number {
    if (!this.overflowed) return 0;
    const keptTail = Math.min(this.tailBytes, this.tailLimit);
    return Math.max(0, this.totalBytes - (this.headBytes + keptTail));
  }

  public toString(): string {
    const decoder = new StringDecoder('utf8');
    if (!this.overflowed) {
      const buf = Buffer.concat(this.headChunks, this.headBytes);
      return decoder.write(buf) + decoder.end();
    }
    const headBuf = Buffer.concat(this.headChunks, this.headBytes);
    const tailFull = Buffer.concat(this.tailChunks, this.tailBytes);
    const tailBuf =
      tailFull.length > this.tailLimit
        ? tailFull.subarray(tailFull.length - this.tailLimit)
        : tailFull;
    const headText = new StringDecoder('utf8').end(headBuf);
    const tailText = new StringDecoder('utf8').end(tailBuf);
    return `${headText}\n... [${this.omittedBytes} bytes omitted due to capture limit] ...\n${tailText}`;
  }
}

function extractErrorSig(stderr: string, stdout: string, command: string): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hit = lines.find((l) =>
    /(error|exception|failed|fatal|panic|syntaxerror|typeerror|referenceerror|enoent|eaddrinuse|assertion)/i.test(
      l
    )
  );
  return (hit ?? lines[lines.length - 1] ?? `Command failed: ${command}`).slice(0, 200);
}

function extractPathsFromOutput(output: string): string[] {
  const matches =
    output.match(
      /(?:^|[\s("'])([a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|yml|yaml|json|sh|dockerfile))/gi
    ) ?? [];
  const cleaned = matches
    .map((m) => m.replace(/^[\s("']+/, '').replace(/^\.\//, ''))
    .filter((p) => !p.startsWith('node_modules/') && !p.startsWith('/usr/') && !p.startsWith('/opt/'));
  return Array.from(new Set(cleaned)).slice(0, 15);
}

function parseInlineTaskMarkers(
  text: string
): Array<{ phase?: TaskStreamPhase; summary: string; progressPct?: number; tags?: string[] }> {
  const results: Array<{
    phase?: TaskStreamPhase;
    summary: string;
    progressPct?: number;
    tags?: string[];
  }> = [];
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(TASK_MARKER_PREFIX);
    if (idx === -1) continue;
    const rawJson = line.slice(idx + TASK_MARKER_PREFIX.length).trim();
    if (!rawJson || rawJson.length > 4096) continue;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? redactSecrets(parsed.summary.trim()).slice(0, 240)
          : '';
      if (!summary) continue;
      const rawPhase = parsed.phase;
      const phase: TaskStreamPhase | undefined =
        rawPhase === 'progress' || rawPhase === 'output' || rawPhase === 'chat'
          ? rawPhase
          : 'progress';
      const progressPct =
        typeof parsed.progressPct === 'number' && Number.isFinite(parsed.progressPct)
          ? Math.max(0, Math.min(100, Math.round(parsed.progressPct)))
          : undefined;
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.filter((t): t is string => typeof t === 'string').slice(0, 10)
        : undefined;
      results.push({ phase, summary, progressPct, tags });
    } catch {
      // ignore malformed markers
    }
  }
  return results;
}

export interface InlineLessonUsedMarker {
  lessonId?: string;
  lessonTitle?: string;
  outcome: LessonTriggerOutcome;
  context?: string;
  affectedPaths?: string[];
  tags?: string[];
}

function parseInlineLessonUsedMarkers(text: string): InlineLessonUsedMarker[] {
  const results: InlineLessonUsedMarker[] = [];
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(LESSON_USED_MARKER_PREFIX);
    if (idx === -1) continue;
    const rawJson = line.slice(idx + LESSON_USED_MARKER_PREFIX.length).trim();
    if (!rawJson || rawJson.length > 4096) continue;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rawLessonId =
        typeof parsed.lessonId === 'string' && parsed.lessonId.trim()
          ? parsed.lessonId.trim()
          : typeof parsed.id === 'string' && parsed.id.trim()
            ? parsed.id.trim()
            : undefined;
      const rawLessonTitle =
        typeof parsed.lessonTitle === 'string' && parsed.lessonTitle.trim()
          ? parsed.lessonTitle.trim()
          : typeof parsed.title === 'string' && parsed.title.trim()
            ? parsed.title.trim()
            : undefined;
      if (!rawLessonId && !rawLessonTitle) continue;
      const rawOutcome = typeof parsed.outcome === 'string' ? parsed.outcome.trim() : 'applied';
      const outcome: LessonTriggerOutcome = VALID_LESSON_OUTCOMES.has(rawOutcome)
        ? (rawOutcome as LessonTriggerOutcome)
        : 'applied';
      const context =
        typeof parsed.context === 'string' && parsed.context.trim()
          ? redactSecrets(parsed.context.trim()).slice(0, 600)
          : undefined;
      const affectedPaths = Array.isArray(parsed.affectedPaths)
        ? parsed.affectedPaths
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            .slice(0, 20)
        : undefined;
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .slice(0, 10)
        : undefined;
      results.push({
        lessonId: rawLessonId ? redactSecrets(rawLessonId).slice(0, 160) : undefined,
        lessonTitle: rawLessonTitle ? redactSecrets(rawLessonTitle).slice(0, 240) : undefined,
        outcome,
        context,
        affectedPaths,
        tags
      });
    } catch {
      // ignore malformed markers
    }
  }
  return results;
}

export interface SubprocessSpawnOptions extends EnrichmentBuildOptions {
  command: string;
  argv?: string[];
  cwd?: string;
  actorId?: string;
  silent?: boolean;
  env?: NodeJS.ProcessEnv;
  maxCaptureBytes?: number;
  timeoutMs?: number;
  /** Enrich subprocess env & materialize Number One context bundle (default true). */
  enrich?: boolean;
  /** Emit throttled stdout/stderr chunks & inline ::n1-task:: markers to the task stream (default true). */
  streamOutput?: boolean;
  /** Minimum interval in ms between emitted stdout/stderr chunk events (default 400). */
  streamFlushIntervalMs?: number;
  /** Maximum streamed output chunk events per subprocess (default 40). */
  maxChunkEvents?: number;
  /** Write compact Number One prompt preamble to child stdin when starting chat/agent CLI. */
  injectBriefToStdin?: boolean;
  /** Propagate transparent Node.js child_process preload hook into spawned child via NODE_OPTIONS. */
  propagateInterception?: boolean;
  /** Transparently push agent & task stream events to configured remote NumberOne Bridge. */
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
}

export interface SubprocessRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncatedBytes: number;
  stderrTruncatedBytes: number;
  agent: AgentRecord;
  taskStream: TaskStreamRecord;
  enrichment?: SubprocessEnrichmentPack;
  materialized?: MaterializedEnrichmentFiles;
  startEvent: StreamEvent;
  chunkEvents: StreamEvent[];
  endEvent: StreamEvent;
  autoCapturedLesson?: StreamEvent;
  triggeredLessons: ReportLessonUsedResult[];
  bridgePush?: RemoteIncrementalPushResult;
}

/**
 * Spawns ANY subprocess transparently enriched with Number One System of Record data,
 * tracking it as a first-class Agent + Task Stream with parent-child lineage, live
 * chunk/progress streaming, crash-to-fix lesson correlation, and seamless local + remote
 * Bridge production.
 */
export async function spawnEnrichedSubprocess(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: SubprocessSpawnOptions
): Promise<SubprocessRunResult> {
  if (!store.isInitialized()) {
    store.init();
  }

  const cwd = options.cwd ?? store.workspaceRoot;
  const safeCommand = redactSecrets(options.command);
  const maxCaptureBytes = options.maxCaptureBytes ?? 2_000_000;
  const shouldEnrich = options.enrich !== false;
  const shouldStreamOutput = options.streamOutput !== false;
  const streamFlushIntervalMs = Math.max(50, options.streamFlushIntervalMs ?? 400);
  const maxChunkEvents = Math.max(0, Math.min(200, options.maxChunkEvents ?? 40));

  const pack = buildSubprocessEnrichment(store, replayEngine, {
    ...options,
    command: safeCommand,
    parentEnv: options.env ?? process.env
  });
  const materialized = shouldEnrich ? materializeEnrichmentBundle(store, pack) : undefined;
  const enrichmentMeta = shouldEnrich ? buildEnrichmentMeta(pack, materialized) : undefined;

  const baseEnv = options.env ?? process.env;
  const cfg = store.readConfig();
  const propagateInterception =
    options.propagateInterception ??
    (cfg?.subprocess?.propagateInterception === true || baseEnv.N1_SUBPROCESS_INTERCEPT === '1');
  const childEnv = shouldEnrich
    ? buildEnrichedSubprocessEnv(baseEnv, pack, materialized, {
        propagateInterception,
        autoPushBridge: options.pushToBridge
      })
    : { ...baseEnv };

  const actor: Actor = {
    kind: options.agentKind === 'subagent' || options.agentKind === 'chat' ? 'ai-agent' : 'human',
    id: options.actorId ?? pack.lineage.agentId,
    name: pack.lineage.agentName
  };

  const baseTags = Array.from(
    new Set([
      'exec',
      'agent',
      'task-stream',
      `agent:${pack.lineage.agentId}`,
      `task-stream:${pack.lineage.taskStreamId}`,
      `agent-kind:${pack.lineage.agentKind}`,
      ...(pack.lineage.parentAgentId ? [`parent-agent:${pack.lineage.parentAgentId}`] : []),
      ...(pack.lineage.parentTaskStreamId ? [`parent-task:${pack.lineage.parentTaskStreamId}`] : []),
      ...(pack.topology.tenant ? [`tenant:${pack.topology.tenant.slug}`] : []),
      ...(pack.topology.primaryCategory ? [`category:${pack.topology.primaryCategory}`] : []),
      ...(options.tags ?? [])
    ])
  );

  const startEvent = store.append({
    type: 'exec.started',
    actor,
    harness: pack.lineage.harness,
    sessionId: pack.lineage.sessionId,
    correlationId: pack.lineage.taskStreamId,
    summary: `[${pack.lineage.agentName}] Running command: ${safeCommand}`,
    affectedPaths: options.focusPaths ?? [],
    tags: baseTags,
    payload: {
      command: safeCommand,
      cwd,
      agent: {
        id: pack.lineage.agentId,
        name: pack.lineage.agentName,
        role: pack.lineage.agentRole,
        kind: pack.lineage.agentKind,
        harness: pack.lineage.harness,
        status: 'running',
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootAgentId: pack.lineage.rootAgentId,
        taskStreamId: pack.lineage.taskStreamId,
        ...(pack.lineage.parentTaskStreamId
          ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
          : {}),
        command: safeCommand,
        cwd
      },
      taskStream: {
        id: pack.lineage.taskStreamId,
        title: pack.lineage.taskTitle,
        kind: pack.lineage.taskKind,
        phase: 'spawn',
        status: 'running',
        agentId: pack.lineage.agentId,
        agentName: pack.lineage.agentName,
        agentRole: pack.lineage.agentRole,
        ...(pack.lineage.parentTaskStreamId
          ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
          : {}),
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootTaskStreamId: pack.lineage.rootTaskStreamId,
        harness: pack.lineage.harness,
        command: safeCommand,
        cwd,
        ...(pack.topology.tenant ? { tenantSlug: pack.topology.tenant.slug } : {}),
        ...(pack.topology.primaryCategory ? { primaryCategory: pack.topology.primaryCategory } : {})
      },
      ...(enrichmentMeta ? { enrichment: enrichmentMeta } : {})
    }
  });

  if (cfg?.bridge?.syncLiveFeed !== false) {
    try {
      syncBridgeLiveFeedFiles(store, replayEngine.getCurrentState());
    } catch {
      // non-fatal
    }
  }

  let livePushChain: Promise<unknown> = Promise.resolve();
  let livePushQueued = false;
  let livePushAccepted = 0;
  let livePushDuplicate = 0;
  let livePushUsedFullProvision = false;
  let livePushLastSeq = 0;
  const triggerLiveBridgePush = () => {
    if (options.pushToBridge === false || livePushQueued) return;
    livePushQueued = true;
    livePushChain = livePushChain
      .catch(() => undefined)
      .then(async () => {
        livePushQueued = false;
        const res = await maybeAutoPushToRemoteBridge(store.workspaceRoot, {
          bridgeUrl: options.bridgeUrl,
          allowPrivateHosts: options.allowPrivateHosts,
          force: options.pushToBridge === true
        });
        if (res.attempted && res.ok) {
          livePushAccepted += res.eventsAccepted;
          livePushDuplicate += res.eventsDuplicate;
          livePushLastSeq = Math.max(livePushLastSeq, res.lastPushedSeq);
          if (!res.usedIncrementalFastPath) {
            livePushUsedFullProvision = true;
          }
        }
      })
      .catch(() => {
        // Best-effort live streaming to remote Bridge while child is running
      });
  };
  triggerLiveBridgePush();

  const presenceClientId = sanitizeStreamIdentifier(`subproc-${pack.lineage.agentId}`, 'subproc');
  const startedAt = Date.now();
  const stdoutBuf = new BoundedStreamBuffer(maxCaptureBytes);
  const stderrBuf = new BoundedStreamBuffer(maxCaptureBytes);
  const chunkEvents: StreamEvent[] = [];
  const triggeredLessons: ReportLessonUsedResult[] = [];
  const reportedInlineMarkerKeys = new Set<string>();
  const reportedTriggerLessonIds = new Set<string>();
  let pendingStdout = '';
  let pendingStderr = '';
  let lastFlushMs = startedAt;
  let timedOut = false;
  let childPid: number | undefined;

  const recordInlineLessonMarkers = (rawText: string) => {
    const lessonMarkers = parseInlineLessonUsedMarkers(rawText);
    for (const lm of lessonMarkers) {
      const dedupeKey = `${lm.lessonId ?? ''}|${lm.lessonTitle ?? ''}|${lm.outcome}|${lm.context ?? ''}`;
      if (reportedInlineMarkerKeys.has(dedupeKey)) continue;
      reportedInlineMarkerKeys.add(dedupeKey);
      try {
        const reported = reportLessonUsed(store, replayEngine, {
          lessonId: lm.lessonId,
          lessonTitle: lm.lessonTitle,
          surface: 'exec',
          outcome: lm.outcome,
          context:
            lm.context ??
            `Inline subprocess marker from ${pack.lineage.agentName} (${safeCommand.slice(0, 120)})`,
          triggerEventId: startEvent.id,
          triggerEventType: startEvent.type,
          affectedPaths: lm.affectedPaths ?? options.focusPaths,
          tags: Array.from(new Set(['inline-marker', ...(lm.tags ?? [])])),
          harness: pack.lineage.harness,
          sessionId: pack.lineage.sessionId,
          agentId: pack.lineage.agentId,
          taskStreamId: pack.lineage.taskStreamId,
          actor,
          syncLiveFeed: false,
          pushToBridge: false
        });
        reportedTriggerLessonIds.add(reported.lesson.id);
        triggeredLessons.push(reported);
      } catch {
        // Ignore unknown lesson references emitted by child output
      }
    }
  };

  const emitPendingChunks = (force = false) => {
    if (!shouldStreamOutput || chunkEvents.length >= maxChunkEvents) return;
    const now = Date.now();
    if (!force && now - lastFlushMs < streamFlushIntervalMs) return;
    const prevChunkCount = chunkEvents.length;
    const prevTriggerCount = triggeredLessons.length;

    const flushChannel = (channel: 'stdout' | 'stderr', raw: string) => {
      const trimmed = redactSecrets(raw).trim();
      if (!trimmed) return;

      // Capture structured inline ::n1-lesson-used:: markers regardless of chunk budget
      recordInlineLessonMarkers(trimmed);

      if (chunkEvents.length >= maxChunkEvents) return;

      // Check for structured inline ::n1-task:: progress markers
      const markers = parseInlineTaskMarkers(trimmed);
      for (const m of markers) {
        if (chunkEvents.length >= maxChunkEvents) break;
        const ev = store.append({
          type: 'chat.turn',
          actor,
          harness: pack.lineage.harness,
          sessionId: pack.lineage.sessionId,
          causationId: startEvent.id,
          correlationId: pack.lineage.taskStreamId,
          summary: `[${pack.lineage.agentName}] ${m.summary}`,
          tags: Array.from(new Set([...baseTags, 'task-progress', ...(m.tags ?? [])])),
          payload: {
            role: 'agent',
            streamChannel: 'status',
            agent: {
              id: pack.lineage.agentId,
              name: pack.lineage.agentName,
              role: pack.lineage.agentRole,
              kind: pack.lineage.agentKind,
              harness: pack.lineage.harness,
              status: 'running',
              ...(childPid ? { pid: childPid } : {}),
              taskStreamId: pack.lineage.taskStreamId
            },
            taskStream: {
              id: pack.lineage.taskStreamId,
              title: pack.lineage.taskTitle,
              kind: pack.lineage.taskKind,
              phase: m.phase ?? 'progress',
              status: 'running',
              agentId: pack.lineage.agentId,
              agentName: pack.lineage.agentName,
              ...(m.progressPct !== undefined ? { progressPct: m.progressPct } : {}),
              streamChannel: 'status',
              excerpt: m.summary
            }
          }
        });
        chunkEvents.push(ev);
      }

      // Emit bounded output stream chunk (skipping pure marker-only lines)
      const nonMarkerLines = trimmed
        .split(/\r?\n/)
        .filter((l) => !l.includes(TASK_MARKER_PREFIX) && !l.includes(LESSON_USED_MARKER_PREFIX))
        .join('\n')
        .trim();
      if (!nonMarkerLines || chunkEvents.length >= maxChunkEvents) return;
      const excerpt = nonMarkerLines.slice(-800);
      const firstLine = nonMarkerLines.split(/\r?\n/)[0]!.slice(0, 120);
      const ev = store.append({
        type: 'chat.turn',
        actor,
        harness: pack.lineage.harness,
        sessionId: pack.lineage.sessionId,
        causationId: startEvent.id,
        correlationId: pack.lineage.taskStreamId,
        summary: `[${pack.lineage.agentName} ${channel}] ${firstLine}`,
        tags: [...baseTags, 'stream-output', channel],
        payload: {
          role: 'agent',
          streamChannel: channel,
          excerpt,
          agent: {
            id: pack.lineage.agentId,
            name: pack.lineage.agentName,
            role: pack.lineage.agentRole,
            kind: pack.lineage.agentKind,
            harness: pack.lineage.harness,
            status: 'running',
            ...(childPid ? { pid: childPid } : {}),
            taskStreamId: pack.lineage.taskStreamId
          },
          taskStream: {
            id: pack.lineage.taskStreamId,
            title: pack.lineage.taskTitle,
            kind: pack.lineage.taskKind,
            phase: 'output',
            status: 'running',
            agentId: pack.lineage.agentId,
            agentName: pack.lineage.agentName,
            streamChannel: channel,
            excerpt
          }
        }
      });
      chunkEvents.push(ev);
    };

    if (pendingStdout) {
      const s = pendingStdout;
      pendingStdout = '';
      flushChannel('stdout', s);
    }
    if (pendingStderr) {
      const s = pendingStderr;
      pendingStderr = '';
      flushChannel('stderr', s);
    }
    lastFlushMs = now;
    if (chunkEvents.length > prevChunkCount || triggeredLessons.length > prevTriggerCount) {
      if (cfg?.bridge?.syncLiveFeed !== false) {
        try {
          syncBridgeLiveFeedFiles(store, replayEngine.getCurrentState());
        } catch {
          // non-fatal
        }
      }
      if (!force) {
        triggerLiveBridgePush();
      }
    }
  };

  const useProcessGroup = Boolean(
    options.timeoutMs && options.timeoutMs > 0 && process.platform !== 'win32'
  );
  const useDirectArgv = Boolean(options.argv && options.argv.length > 0);
  const stdinMode: 'pipe' | 'ignore' | 'inherit' = options.injectBriefToStdin
    ? 'pipe'
    : useProcessGroup
      ? 'ignore'
      : 'inherit';

  const { exitCode, signal } = await new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolve) => {
      const spawnOpts = {
        cwd,
        detached: useProcessGroup,
        env: childEnv,
        stdio: [stdinMode, 'pipe', 'pipe'] as ['pipe' | 'ignore' | 'inherit', 'pipe', 'pipe']
      };
      const child = withSubprocessInterceptorBypass(() =>
        useDirectArgv
          ? spawn(options.argv![0]!, options.argv!.slice(1), { ...spawnOpts, shell: false })
          : spawn(options.command, { ...spawnOpts, shell: true })
      );

      childPid = child.pid;
      if (child.pid) {
        try {
          writeHarnessPresence(store, {
            clientId: presenceClientId,
            harness: pack.lineage.harness,
            transport: 'subprocess',
            topics: ['agents', 'tasks', 'lessons', 'updates'],
            lastDeliveredSeq: startEvent.seq,
            pid: child.pid,
            agentId: pack.lineage.agentId,
            parentAgentId: pack.lineage.parentAgentId,
            taskStreamId: pack.lineage.taskStreamId
          });
        } catch {
          // Non-fatal
        }
      }

      if (options.injectBriefToStdin && child.stdin) {
        try {
          child.stdin.write(`${pack.promptPreamble}\n`);
          child.stdin.end();
        } catch {
          // Child may close stdin early
        }
      }

      const killTree = (sig: NodeJS.Signals) => {
        if (useProcessGroup && child.pid) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // fall through
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };

      const onParentSigInt = () => killTree('SIGINT');
      const onParentSigTerm = () => killTree('SIGTERM');
      process.on('SIGINT', onParentSigInt);
      process.on('SIGTERM', onParentSigTerm);

      let timeoutHandle: NodeJS.Timeout | null = null;
      let killHandle: NodeJS.Timeout | null = null;
      let postExitPipeHandle: NodeJS.Timeout | null = null;
      let settled = false;

      if (options.timeoutMs && options.timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          killTree('SIGTERM');
          killHandle = setTimeout(() => {
            killTree('SIGKILL');
          }, 1500);
        }, options.timeoutMs);
      }

      const cleanup = () => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (killHandle) clearTimeout(killHandle);
        if (postExitPipeHandle) clearTimeout(postExitPipeHandle);
        process.removeListener('SIGINT', onParentSigInt);
        process.removeListener('SIGTERM', onParentSigTerm);
      };

      const finish = (code: number | null, sig: string | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ exitCode: code, signal: sig });
      };

      const safeWriteStream = (stream: NodeJS.WriteStream, chunk: Buffer) => {
        try {
          if (!stream.destroyed && stream.writable) {
            stream.write(chunk);
          }
        } catch {
          // Ignore broken pipe
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf.appendBuffer(chunk);
        if (!options.silent) safeWriteStream(process.stdout, chunk);
        if (shouldStreamOutput && chunkEvents.length < maxChunkEvents) {
          pendingStdout = (pendingStdout + chunk.toString('utf8')).slice(-4096);
          emitPendingChunks(false);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf.appendBuffer(chunk);
        if (!options.silent) safeWriteStream(process.stderr, chunk);
        if (shouldStreamOutput && chunkEvents.length < maxChunkEvents) {
          pendingStderr = (pendingStderr + chunk.toString('utf8')).slice(-4096);
          emitPendingChunks(false);
        }
      });

      child.on('exit', (code, sig) => {
        postExitPipeHandle = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code, sig);
        }, 500);
        postExitPipeHandle.unref();
      });

      child.on('close', (code, sig) => {
        finish(code, sig);
      });

      child.on('error', (err) => {
        stderrBuf.appendText(`\nSpawn error: ${err.message}`);
        finish(127, null);
      });
    }
  );

  emitPendingChunks(true);
  removeHarnessPresence(store, presenceClientId);

  const durationMs = Date.now() - startedAt;
  const stdout = redactSecrets(stdoutBuf.toString());
  const stderr = redactSecrets(stderrBuf.toString());
  const succeeded = exitCode === 0 && !signal && !timedOut;
  const crashed = timedOut || Boolean(signal) || (exitCode !== null && exitCode >= 128);
  const type = succeeded ? 'exec.completed' : crashed ? 'exec.crashed' : 'exec.failed';
  const finalStatus: TaskStreamStatus = succeeded ? 'completed' : crashed ? 'crashed' : 'failed';
  const finalPhase: TaskStreamPhase = succeeded ? 'complete' : crashed ? 'crash' : 'fail';
  const affectedPaths = Array.from(
    new Set([...(options.focusPaths ?? []), ...extractPathsFromOutput(`${stderr}\n${stdout}`)])
  );
  const errorSignature = succeeded
    ? ''
    : timedOut
      ? `Command timed out after ${options.timeoutMs}ms: ${safeCommand}`
      : extractErrorSig(stderr, stdout, safeCommand);

  const fallbackBlobs: Array<{ key: string; content: string; contentType: string }> = [];
  if (stdout.length > 2000) {
    fallbackBlobs.push({ key: 'stdout', content: stdout, contentType: 'text/plain; charset=utf-8' });
  }
  if (stderr.length > 1000) {
    fallbackBlobs.push({ key: 'stderr', content: stderr, contentType: 'text/plain; charset=utf-8' });
  }

  const endEvent = store.append({
    type,
    actor,
    harness: pack.lineage.harness,
    sessionId: pack.lineage.sessionId,
    causationId: startEvent.id,
    correlationId: pack.lineage.taskStreamId,
    summary: succeeded
      ? `[${pack.lineage.agentName}] Succeeded (${durationMs}ms): ${safeCommand}`
      : `[${pack.lineage.agentName}] ${crashed ? 'Crashed' : 'Failed'} (exit ${exitCode ?? signal ?? 'timeout'}, ${durationMs}ms): ${safeCommand} — ${errorSignature.slice(0, 100)}`,
    affectedPaths,
    tags: Array.from(
      new Set([
        ...baseTags,
        succeeded ? 'success' : crashed ? 'crash' : 'failure',
        ...(timedOut ? ['timeout'] : [])
      ])
    ),
    payload: {
      command: safeCommand,
      exitCode,
      signal,
      ...(childPid ? { pid: childPid } : {}),
      timedOut: timedOut || undefined,
      durationMs,
      stdoutBytes: Buffer.byteLength(stdout, 'utf8'),
      stderrBytes: Buffer.byteLength(stderr, 'utf8'),
      stdoutTruncatedBytes: stdoutBuf.omittedBytes || undefined,
      stderrTruncatedBytes: stderrBuf.omittedBytes || undefined,
      errorSignature: errorSignature || undefined,
      stdoutExcerpt: stdout.slice(-1500),
      stderrExcerpt: stderr.slice(-1500),
      agent: {
        id: pack.lineage.agentId,
        name: pack.lineage.agentName,
        role: pack.lineage.agentRole,
        kind: pack.lineage.agentKind,
        harness: pack.lineage.harness,
        status: finalStatus,
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootAgentId: pack.lineage.rootAgentId,
        taskStreamId: pack.lineage.taskStreamId,
        ...(childPid ? { pid: childPid } : {}),
        exitCode,
        signal
      },
      taskStream: {
        id: pack.lineage.taskStreamId,
        title: pack.lineage.taskTitle,
        kind: pack.lineage.taskKind,
        phase: finalPhase,
        status: finalStatus,
        agentId: pack.lineage.agentId,
        agentName: pack.lineage.agentName,
        agentRole: pack.lineage.agentRole,
        ...(pack.lineage.parentTaskStreamId
          ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
          : {}),
        ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
        rootTaskStreamId: pack.lineage.rootTaskStreamId,
        harness: pack.lineage.harness,
        ...(childPid ? { pid: childPid } : {}),
        durationMs,
        exitCode,
        signal,
        ...(succeeded ? { progressPct: 100 } : {}),
        ...(errorSignature ? { errorSignature } : {})
      },
      ...(enrichmentMeta ? { enrichment: enrichmentMeta } : {})
    },
    fallbackBlobs
  });

  // Capture any ::n1-lesson-used:: markers emitted when streamOutput was disabled or split across chunks
  recordInlineLessonMarkers(`${stdout}\n${stderr}`);

  let autoCapturedLesson: StreamEvent | undefined;
  const lessonEngine = new LessonEngine(store);
  if (succeeded) {
    const correlation = lessonEngine.detectFailureToFixCorrelation(endEvent);
    if (correlation) {
      autoCapturedLesson = store.append({
        type: 'lesson.captured',
        actor: { kind: 'numberone', id: 'lesson-engine', name: 'Number One Curator' },
        harness: pack.lineage.harness,
        sessionId: pack.lineage.sessionId,
        causationId: endEvent.id,
        correlationId: correlation.crashEvent.id,
        summary: correlation.suggestedLesson.title,
        affectedPaths: correlation.suggestedLesson.affectedPaths,
        tags: correlation.suggestedLesson.tags,
        payload: {
          ...correlation.suggestedLesson,
          severity: 'medium',
          verified: true
        }
      });
    }
  } else if (cfg?.lessons?.autoReportTriggers !== false) {
    try {
      const preState = replayEngine.getCurrentState();
      const consumed = collectConsumedLessons(store, preState, {
        includeGlobalProfile: cfg?.lessons?.consumeGlobalProfile !== false,
        includeCore: true
      });
      const matches = lessonEngine.findRelevantLessons(
        preState,
        {
          command: safeCommand,
          errorText: `${errorSignature}\n${stderr.slice(-1500)}`.trim(),
          targetPaths: affectedPaths,
          tags: options.tags
        },
        consumed
      );
      const minScore = cfg?.lessons?.minAutoTriggerScore ?? 45;
      const qualifying = matches
        .filter(
          (m) =>
            !reportedTriggerLessonIds.has(m.lesson.id) &&
            (m.reasons.some((r) => r.startsWith('Matched error signature')) || m.score >= minScore)
        )
        .slice(0, 3);
      for (const m of qualifying) {
        const consumedMatch = consumed.find((c) => c.id === m.lesson.id);
        const reported = reportLessonUsed(store, replayEngine, {
          lesson: m.lesson,
          lessonSource: consumedMatch?.source ?? m.lesson.source ?? 'workspace',
          surface: 'exec',
          outcome: 'matched_error',
          score: m.score,
          matchReasons: m.reasons,
          context: `Command "${safeCommand.slice(0, 120)}" ${crashed ? 'crashed' : 'failed'}: ${errorSignature.slice(0, 180)}`,
          triggerEventId: endEvent.id,
          triggerEventType: endEvent.type,
          affectedPaths,
          tags: ['auto-triggered', crashed ? 'crash' : 'failure'],
          harness: pack.lineage.harness,
          sessionId: pack.lineage.sessionId,
          agentId: pack.lineage.agentId,
          taskStreamId: pack.lineage.taskStreamId,
          syncLiveFeed: false,
          pushToBridge: false
        });
        reportedTriggerLessonIds.add(reported.lesson.id);
        triggeredLessons.push(reported);
      }
    } catch {
      // Non-fatal auto-trigger evaluation
    }
  }

  const finalState = replayEngine.getCurrentState();
  if (cfg?.bridge?.syncLiveFeed !== false) {
    try {
      syncBridgeLiveFeedFiles(store, finalState);
    } catch {
      // non-fatal
    }
  }

  let bridgePush: RemoteIncrementalPushResult | undefined;
  if (options.pushToBridge !== false) {
    await livePushChain.catch(() => undefined);
    const finalPush = await maybeAutoPushToRemoteBridge(store.workspaceRoot, {
      bridgeUrl: options.bridgeUrl,
      allowPrivateHosts: options.allowPrivateHosts,
      force: options.pushToBridge === true
    });
    bridgePush = {
      ...finalPush,
      eventsAccepted: livePushAccepted + finalPush.eventsAccepted,
      eventsDuplicate: livePushDuplicate + finalPush.eventsDuplicate,
      lastPushedSeq: Math.max(livePushLastSeq, finalPush.lastPushedSeq),
      usedIncrementalFastPath: !livePushUsedFullProvision && finalPush.usedIncrementalFastPath
    };
  }

  return {
    exitCode,
    signal,
    timedOut,
    durationMs,
    stdout,
    stderr,
    stdoutTruncatedBytes: stdoutBuf.omittedBytes,
    stderrTruncatedBytes: stderrBuf.omittedBytes,
    agent: finalState.agents[pack.lineage.agentId]!,
    taskStream: finalState.taskStreams[pack.lineage.taskStreamId]!,
    enrichment: shouldEnrich ? pack : undefined,
    materialized,
    startEvent,
    chunkEvents,
    endEvent,
    autoCapturedLesson,
    triggeredLessons,
    bridgePush
  };
}

export type HarnessHookEventName =
  | 'session-start'
  | 'chat-start'
  | 'subagent-start'
  | 'subprocess-start'
  | 'task-progress'
  | 'subagent-stop'
  | 'subprocess-end'
  | 'task-completed'
  | 'session-end';

export interface HarnessHookDispatchInput {
  eventName: HarnessHookEventName;
  harness?: string;
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  agentKind?: AgentKind;
  parentAgentId?: string;
  taskStreamId?: string;
  taskTitle?: string;
  parentTaskStreamId?: string;
  sessionId?: string;
  summary?: string;
  command?: string;
  intent?: string;
  focusPaths?: string[];
  tags?: string[];
  progressPct?: number;
  status?: TaskStreamStatus;
  exitCode?: number | null;
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
  rawHookPayload?: Record<string, unknown>;
}

export interface HarnessHookDispatchResult {
  ok: boolean;
  eventName: HarnessHookEventName;
  harness: string;
  agent?: AgentRecord;
  taskStream?: TaskStreamRecord;
  enrichment?: SubprocessEnrichmentPack;
  contextFilePath?: string;
  briefFilePath?: string;
  additionalContext?: string;
  env?: Record<string, string>;
  event?: StreamEvent;
  bridgePush?: RemoteIncrementalPushResult;
  /** Claude Code compatible hook output contract (automatically injects context into starting sessions/subagents). */
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext: string;
  };
}

function mapHookEventToClaudeName(eventName: HarnessHookEventName): string {
  switch (eventName) {
    case 'session-start':
    case 'chat-start':
      return 'SessionStart';
    case 'subagent-start':
    case 'subprocess-start':
      return 'SubagentStart';
    case 'subagent-stop':
    case 'subprocess-end':
      return 'SubagentStop';
    case 'task-completed':
      return 'TaskCompleted';
    case 'session-end':
      return 'Stop';
    default:
      return 'PostToolUse';
  }
}

/**
 * Universal lifecycle hook dispatcher for Claude Code (`SessionStart`, `SubagentStart`,
 * `SubagentStop`, `TaskCompleted`), Cursor, Codex, Antigravity, and generic harnesses.
 * Enriches starting chats/subagents/subprocesses with Number One SoR data and produces
 * agent + task stream events seamlessly to local and remote Bridge.
 */
export async function dispatchHarnessHook(
  store: StreamStore,
  replayEngine: ReplayEngine,
  input: HarnessHookDispatchInput
): Promise<HarnessHookDispatchResult> {
  if (!store.isInitialized()) {
    store.init();
  }

  const raw = input.rawHookPayload ?? {};
  const harness =
    input.harness ??
    (typeof raw.harness === 'string' && raw.harness.trim() ? raw.harness.trim() : 'harness-hook');
  const sessionId =
    input.sessionId ??
    (typeof raw.session_id === 'string' && raw.session_id.trim()
      ? raw.session_id.trim()
      : typeof raw.sessionId === 'string' && raw.sessionId.trim()
        ? raw.sessionId.trim()
        : undefined);
  const agentId =
    input.agentId ??
    (typeof raw.agent_id === 'string' && raw.agent_id.trim()
      ? raw.agent_id.trim()
      : typeof raw.agentId === 'string' && raw.agentId.trim()
        ? raw.agentId.trim()
        : undefined);
  const agentRole =
    input.agentRole ??
    (typeof raw.agent_type === 'string' && raw.agent_type.trim()
      ? raw.agent_type.trim()
      : typeof raw.role === 'string' && raw.role.trim()
        ? raw.role.trim()
        : undefined);
  const taskTitle =
    input.taskTitle ??
    (typeof raw.task_subject === 'string' && raw.task_subject.trim()
      ? raw.task_subject.trim()
      : typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : typeof raw.prompt === 'string' && raw.prompt.trim()
          ? raw.prompt.trim().slice(0, 160)
          : undefined);
  const taskStreamId =
    input.taskStreamId ??
    (typeof raw.task_id === 'string' && raw.task_id.trim()
      ? raw.task_id.trim()
      : typeof raw.taskStreamId === 'string' && raw.taskStreamId.trim()
        ? raw.taskStreamId.trim()
        : undefined);

  const isStartEvent =
    input.eventName === 'session-start' ||
    input.eventName === 'chat-start' ||
    input.eventName === 'subagent-start' ||
    input.eventName === 'subprocess-start';

  if (isStartEvent) {
    const inferredKind: AgentKind =
      input.agentKind ??
      (input.eventName === 'session-start' || input.eventName === 'chat-start'
        ? 'chat'
        : input.eventName === 'subagent-start'
          ? 'subagent'
          : 'subprocess');
    const inferredTaskKind: TaskStreamKind =
      inferredKind === 'chat' ? 'chat' : inferredKind === 'subagent' ? 'subagent' : 'subprocess';

    const reg = registerAgentAndTaskStream(store, replayEngine, {
      harness,
      sessionId,
      agentId,
      agentName: input.agentName ?? agentRole ?? `${harness}-${inferredKind}`,
      agentRole: agentRole ?? inferredKind,
      agentKind: inferredKind,
      parentAgentId: input.parentAgentId,
      taskStreamId,
      taskTitle: taskTitle ?? `${harness} ${inferredKind} session`,
      taskKind: inferredTaskKind,
      parentTaskStreamId: input.parentTaskStreamId,
      command: input.command,
      intent: input.intent ?? taskTitle,
      focusPaths: input.focusPaths,
      tags: ['hook', input.eventName, ...(input.tags ?? [])],
      eventType: input.eventName === 'subprocess-start' ? 'exec.started' : 'harness.switched',
      materializeContext: true,
      registerPresence: false,
      syncLiveFeed: true,
      pushToBridge: input.pushToBridge
    });

    const bridgePush =
      input.pushToBridge !== false
        ? await maybeAutoPushToRemoteBridge(store.workspaceRoot, {
            bridgeUrl: input.bridgeUrl,
            allowPrivateHosts: input.allowPrivateHosts,
            force: input.pushToBridge === true
          })
        : undefined;

    const exportedN1Env: Record<string, string> = {};
    for (const key of PUBLIC_ENRICHMENT_ENV_KEYS) {
      const val = reg.env[key];
      if (typeof val === 'string' && val.length > 0) {
        exportedN1Env[key] = val;
      }
    }

    return {
      ok: true,
      eventName: input.eventName,
      harness,
      agent: reg.agent,
      taskStream: reg.taskStream,
      enrichment: reg.enrichment,
      contextFilePath: reg.materialized?.jsonPath,
      briefFilePath: reg.materialized?.markdownPath,
      additionalContext: reg.enrichment.promptPreamble,
      env: exportedN1Env,
      event: reg.event,
      bridgePush,
      hookSpecificOutput: {
        hookEventName: mapHookEventToClaudeName(input.eventName),
        additionalContext: reg.enrichment.promptPreamble
      }
    };
  }

  // Progress or terminal hook event
  const state = replayEngine.getCurrentState();
  let targetTaskId = taskStreamId;
  const safeAgentLookupId = agentId ? sanitizeStreamIdentifier(agentId, 'agent') : undefined;
  if (
    !targetTaskId &&
    safeAgentLookupId &&
    Object.prototype.hasOwnProperty.call(state.agents ?? {}, safeAgentLookupId) &&
    state.agents[safeAgentLookupId]?.taskStreamId
  ) {
    targetTaskId = state.agents[safeAgentLookupId]!.taskStreamId;
  }
  if (!targetTaskId) {
    const activeMatching = Object.values(state.taskStreams ?? {})
      .filter(
        (t) =>
          (t.status === 'running' || t.status === 'queued') &&
          (!sessionId || t.sessionId === sessionId)
      )
      .sort((a, b) => b.lastSeq - a.lastSeq)[0];
    targetTaskId = activeMatching?.id ?? `task-${generateUlid()}`;
  }

  const isTerminal = input.eventName !== 'task-progress';
  const resolvedStatus: TaskStreamStatus =
    input.status ??
    (isTerminal
      ? input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 0
        ? 'failed'
        : 'completed'
      : 'running');
  const resolvedPhase: TaskStreamPhase =
    resolvedStatus === 'completed'
      ? 'complete'
      : resolvedStatus === 'failed'
        ? 'fail'
        : resolvedStatus === 'crashed'
          ? 'crash'
          : 'progress';

  const emitted = await emitTaskStreamEvent(store, replayEngine, {
    taskStreamId: targetTaskId,
    agentId,
    agentName: input.agentName,
    agentRole,
    phase: resolvedPhase,
    status: resolvedStatus,
    summary:
      input.summary ??
      `${harness} hook ${input.eventName}: ${resolvedStatus}${taskTitle ? ` (${taskTitle})` : ''}`,
    progressPct: input.progressPct ?? (resolvedStatus === 'completed' ? 100 : undefined),
    exitCode: input.exitCode,
    affectedPaths: input.focusPaths,
    tags: ['hook', input.eventName, ...(input.tags ?? [])],
    harness,
    sessionId,
    pushToBridge: input.pushToBridge,
    bridgeUrl: input.bridgeUrl,
    allowPrivateHosts: input.allowPrivateHosts
  });

  return {
    ok: true,
    eventName: input.eventName,
    harness,
    agent: emitted.agent,
    taskStream: emitted.taskStream,
    event: emitted.event,
    bridgePush: emitted.bridgePush
  };
}

const PUBLIC_ENRICHMENT_ENV_KEYS = [
  'N1_ENRICHED',
  'N1_WORKSPACE',
  'N1_WORKSPACE_ID',
  'N1_TENANT',
  'N1_PRIMARY_CATEGORY',
  'N1_AGENT_ID',
  'N1_AGENT_NAME',
  'N1_AGENT_ROLE',
  'N1_AGENT_KIND',
  'N1_PARENT_AGENT_ID',
  'N1_ROOT_AGENT_ID',
  'N1_TASK_STREAM_ID',
  'N1_PARENT_TASK_STREAM_ID',
  'N1_ROOT_TASK_STREAM_ID',
  'N1_SESSION_ID',
  'N1_HARNESS',
  'N1_STREAM_HEAD_SEQ',
  'N1_ENRICHMENT_DIGEST',
  'N1_SUBPROCESS_DEPTH',
  'N1_CONTEXT_FILE',
  'N1_BRIEF_FILE',
  'N1_BRIDGE_MANIFEST',
  'N1_BRIDGE_SOCKET',
  'N1_BRIDGE_HTTP_URL',
  'N1_BRIDGE_URL',
  'N1_AUTO_BRIDGE_PUSH',
  'N1_SUBPROCESS_INTERCEPT'
] as const;

/**
 * Generates injection-safe POSIX shell `export` statements enabling transparent
 * Number One enrichment and optional Node.js subprocess interception (`NODE_OPTIONS=--import=...`).
 */
export function generateHarnessEnvExports(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: EnrichmentBuildOptions & {
    intercept?: boolean;
    autoPushBridge?: boolean;
    bridgeUrl?: string;
  } = {}
): { script: string; env: Record<string, string>; materialized: MaterializedEnrichmentFiles; pack: SubprocessEnrichmentPack } {
  if (!store.isInitialized()) {
    store.init();
  }
  const pack = buildSubprocessEnrichment(store, replayEngine, options);
  const materialized = materializeEnrichmentBundle(store, pack);
  const fullEnv = buildEnrichedSubprocessEnv(process.env, pack, materialized, {
    propagateInterception: options.intercept,
    autoPushBridge: options.autoPushBridge,
    extraEnv: options.bridgeUrl ? { N1_BRIDGE_URL: options.bridgeUrl } : undefined
  });

  const exportKeys: readonly string[] = [
    ...PUBLIC_ENRICHMENT_ENV_KEYS,
    ...(options.intercept ? ['NODE_OPTIONS'] : [])
  ];

  const envMap: Record<string, string> = {};
  const lines: string[] = [
    '# Number One — Transparent Subprocess & Chat Enrichment Environment',
    '# Usage: eval "$(n1 hook env --intercept)"'
  ];
  for (const key of exportKeys) {
    const val = fullEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      envMap[key] = val;
      lines.push(`export ${key}=${shellSingleQuote(val)}`);
    }
  }

  return {
    script: lines.join('\n') + '\n',
    env: envMap,
    materialized,
    pack
  };
}

/**
 * Non-destructively installs Claude Code lifecycle hooks (`SessionStart`, `SubagentStart`,
 * `SubagentStop`, `TaskCompleted`) into `.claude/settings.json` so starting chats and
 * spawned subagents are automatically enriched with Number One data and reported to Bridge.
 */
export function installClaudeHarnessHooks(
  workspaceRoot: string,
  options: { cliCommand?: string[] } = {}
): { settingsPath: string; installedHooks: string[] } {
  const resolvedRoot = path.resolve(workspaceRoot);
  const settingsPath = path.join(resolvedRoot, '.claude', 'settings.json');
  if (!isWritablePathConfinedToRoot(resolvedRoot, settingsPath)) {
    throw new Error(`Refusing to write Claude hooks through symlink or outside workspace: ${settingsPath}`);
  }
  ensureDir(path.dirname(settingsPath), 0o700);

  let existing: Record<string, unknown> = {};
  const existingRaw = readTextFileSafe(settingsPath, 512_000, resolvedRoot);
  if (existingRaw !== null) {
    try {
      const parsed = JSON.parse(existingRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const cliParts = options.cliCommand ?? resolveNumberOneCliInvocation();
  const safeCli = cliParts.map((p) => shellSingleQuote(p)).join(' ');
  const safeWs = shellSingleQuote(resolvedRoot);

  const hooksSection: Record<string, unknown[]> =
    existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)
      ? { ...(existing.hooks as Record<string, unknown[]>) }
      : {};

  const hookSpecs: Array<{ claudeEvent: string; n1Event: HarnessHookEventName }> = [
    { claudeEvent: 'SessionStart', n1Event: 'session-start' },
    { claudeEvent: 'SubagentStart', n1Event: 'subagent-start' },
    { claudeEvent: 'SubagentStop', n1Event: 'subagent-stop' },
    { claudeEvent: 'TaskCompleted', n1Event: 'task-completed' }
  ];

  const installedHooks: string[] = [];
  for (const spec of hookSpecs) {
    const command = `${safeCli} hook dispatch --workspace ${safeWs} --harness claude-code --event ${spec.n1Event} --json`;
    const marker = `--event ${spec.n1Event}`;
    const currentEntries = Array.isArray(hooksSection[spec.claudeEvent])
      ? [...hooksSection[spec.claudeEvent]!]
      : [];

    const filtered = currentEntries.filter((entry) => {
      if (!entry || typeof entry !== 'object') return true;
      const entryHooks = (entry as { hooks?: unknown[] }).hooks;
      if (!Array.isArray(entryHooks)) return true;
      return !entryHooks.some(
        (h) =>
          h &&
          typeof h === 'object' &&
          typeof (h as { command?: unknown }).command === 'string' &&
          (h as { command: string }).command.includes('hook dispatch') &&
          (h as { command: string }).command.includes(marker)
      );
    });

    filtered.push({
      matcher: '',
      hooks: [
        {
          type: 'command',
          command
        }
      ]
    });
    hooksSection[spec.claudeEvent] = filtered;
    installedHooks.push(spec.claudeEvent);
  }

  existing.hooks = hooksSection;
  atomicWriteJsonSync(settingsPath, existing, 0o600);
  return { settingsPath, installedHooks };
}

export function getDefaultMaxSubprocessDepth(): number {
  const raw = Number.parseInt(process.env.N1_SUBPROCESS_MAX_DEPTH ?? '', 10);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(32, raw);
  }
  return DEFAULT_MAX_SUBPROCESS_DEPTH;
}
