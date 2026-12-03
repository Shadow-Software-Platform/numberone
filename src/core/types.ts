import { z } from 'zod';

export const EVENT_TYPES = [
  // Workspace lifecycle
  'workspace.attached',
  'workspace.snapshot',
  'workspace.detached',
  // Filesystem changes
  'fs.created',
  'fs.modified',
  'fs.deleted',
  'fs.renamed',
  // Git lifecycle
  'git.commit',
  'git.checkout',
  'git.merge',
  'git.rebase',
  'git.push',
  'git.tag',
  // Execution, tests, crashes
  'exec.started',
  'exec.completed',
  'exec.failed',
  'exec.crashed',
  // AI/Human conversation, thinking, context transitions
  'chat.turn',
  'chat.thinking',
  'attempt.failed',
  'context.compacted',
  'harness.switched',
  // Issues / Scrum work items
  'issue.opened',
  'issue.updated',
  'issue.resolved',
  'issue.reopened',
  // Institutional memory & decisions
  'lesson.captured',
  'lesson.verified',
  'lesson.applied',
  'lesson.superseded',
  'decision.recorded',
  // Authoritative oversight
  'directive.issued',
  'directive.superseded',
  'arbitration.decided',
  // Bridge Crew orchestration
  'crew.assembled',
  'crew.opinion',
  'crew.challenge',
  'crew.consensus',
  'crew.veto',
  // Continuous empirically-verified KPI evolution
  'officer.kpi.measured',
  'officer.knowledge.proposed',
  'officer.knowledge.rejected',
  'officer.knowledge.updated',
  'officer.knowledge.reverted',
  // Distributed persistence
  'sync.pushed',
  'sync.pulled',
  'sync.reconciled',
  // Living whitepaper evidence synchronization & cryptographic ledger sealing
  'whitepaper.synced',
  'whitepaper.verified',
  // Real-time Number One release updates & propagation
  'release.published',
  'release.applied'
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const ActorKindSchema = z.enum([
  'human',
  'ai-agent',
  'numberone',
  'officer',
  'watcher',
  'git-hook',
  'external-sync'
]);

export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorSchema = z.object({
  kind: ActorKindSchema,
  id: z.string().min(1),
  name: z.string().optional()
});

export type Actor = z.infer<typeof ActorSchema>;

export const BlobRefSchema = z.object({
  key: z.string().min(1),
  sha256: z.string().length(64),
  uri: z.string().startsWith('n1://fallback/'),
  sizeBytes: z.number().int().nonnegative(),
  contentType: z.string().min(1)
});

export type BlobRef = z.infer<typeof BlobRefSchema>;

export const PersistenceBackendKindSchema = z.enum(['github', 'jira', 'directory', 'git']);
export type PersistenceBackendKind = z.infer<typeof PersistenceBackendKindSchema>;

export const RemoteRecordRefSchema = z.object({
  backend: PersistenceBackendKindSchema,
  externalId: z.string().min(1),
  externalKey: z.string().optional(),
  entityType: z.string().min(1),
  url: z.string().optional(),
  syncedAt: z.string(),
  syncedHash: z.string().length(64),
  fallbackFields: z.array(z.string()).default([])
});

export type RemoteRecordRef = z.infer<typeof RemoteRecordRefSchema>;

export const StorageManifestSchema = z.object({
  local: z.literal(true),
  fallbackBlobHashes: z.array(z.string()).default([]),
  remotes: z.record(z.string(), RemoteRecordRefSchema).default({})
});

export type StorageManifest = z.infer<typeof StorageManifestSchema>;

export const StreamEventSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(10),
  seq: z.number().int().positive(),
  timestamp: z.string(),
  type: z.enum(EVENT_TYPES),
  actor: ActorSchema,
  harness: z.string().min(1),
  sessionId: z.string().min(1),
  causationId: z.string().optional(),
  correlationId: z.string().optional(),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  affectedPaths: z.array(z.string()).default([]),
  payload: z.record(z.string(), z.unknown()).default({}),
  blobs: z.array(BlobRefSchema).default([]),
  storageManifest: StorageManifestSchema,
  prevHash: z.string().length(64),
  hash: z.string().length(64)
});

export type StreamEvent = z.infer<typeof StreamEventSchema>;

export interface AppendEventInput {
  type: EventType;
  actor: Actor;
  harness?: string;
  sessionId?: string;
  causationId?: string;
  correlationId?: string;
  summary: string;
  tags?: string[];
  affectedPaths?: string[];
  payload?: Record<string, unknown>;
  fallbackBlobs?: Array<{
    key: string;
    content: string | Buffer;
    contentType?: string;
  }>;
  timestamp?: string;
}

export type OfficerRole = 'engineering' | 'security' | 'bridge';

export const LESSON_SOURCE_KINDS = ['workspace', 'core', 'global', 'bridge'] as const;
export type LessonSourceKind = (typeof LESSON_SOURCE_KINDS)[number];

export const LESSON_TRIGGER_SURFACES = [
  'consult',
  'arbitrate',
  'exec',
  'enrichment',
  'watcher',
  'manual',
  'mcp',
  'hook'
] as const;
export type LessonTriggerSurface = (typeof LESSON_TRIGGER_SURFACES)[number];

export const LESSON_TRIGGER_OUTCOMES = [
  'applied',
  'prevented_dead_end',
  'blocked',
  'overridden',
  'matched_error',
  'advised',
  'enriched'
] as const;
export type LessonTriggerOutcome = (typeof LESSON_TRIGGER_OUTCOMES)[number];

export interface LessonRecord {
  id: string;
  eventId: string;
  seq: number;
  timestamp: string;
  title: string;
  problem: string;
  rootCause: string;
  failedApproaches: string[];
  resolution: string;
  preventionRule: string;
  errorSignatures: string[];
  affectedPaths: string[];
  tags: string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  verified: boolean;
  appliedCount: number;
  lastAppliedAt?: string;
  lastAppliedEventId?: string;
  lastTriggerSurface?: LessonTriggerSurface;
  lastTriggerOutcome?: LessonTriggerOutcome;
  source?: LessonSourceKind;
  supersededBy?: string;
  sourceEventIds: string[];
}

export interface ConsumedLesson extends LessonRecord {
  source: LessonSourceKind;
  consumedAt: string;
  sourceWorkspace?: string;
  sourceBridgeUrl?: string;
}

export interface LessonUsageRecord {
  id: string;
  eventId: string;
  seq: number;
  timestamp: string;
  lessonId: string;
  lessonTitle: string;
  lessonSource: LessonSourceKind;
  surface: LessonTriggerSurface;
  outcome: LessonTriggerOutcome;
  score?: number;
  matchReasons: string[];
  context: string;
  triggerEventId?: string;
  triggerEventType?: EventType;
  harness: string;
  sessionId: string;
  actor: Actor;
  agentId?: string;
  taskStreamId?: string;
  affectedPaths: string[];
  tags: string[];
}

export interface DecisionRecord {
  id: string;
  eventId: string;
  seq: number;
  timestamp: string;
  title: string;
  decision: string;
  rationale: string;
  alternativesRejected: string[];
  consequences: string[];
  affectedPaths: string[];
  tags: string[];
  owner: string;
  status: 'active' | 'superseded';
  supersededBy?: string;
}

export interface DirectiveRecord {
  id: string;
  eventId: string;
  seq: number;
  timestamp: string;
  title: string;
  directive: string;
  rationale: string;
  scopePaths: string[];
  scopeTags: string[];
  forbiddenPatterns: string[];
  requiredPatterns: string[];
  severity: 'advisory' | 'mandatory' | 'blocking';
  issuedBy: 'numberone' | OfficerRole;
  active: boolean;
  supersededBy?: string;
  supportingEventIds: string[];
}

export interface IssueRecord {
  id: string;
  eventId: string;
  seq: number;
  title: string;
  description: string;
  kind: 'bug' | 'crash' | 'story' | 'epic' | 'task' | 'debt' | 'security' | 'infra' | 'release';
  status: 'open' | 'in_progress' | 'blocked' | 'resolved' | 'reopened';
  priority: 'low' | 'medium' | 'high' | 'critical';
  ownerOfficer?: OfficerRole;
  affectedPaths: string[];
  tags: string[];
  openedAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolution?: string;
  relatedEventIds: string[];
  externalRefs: Record<string, RemoteRecordRef>;
}

export interface CrashRecord {
  eventId: string;
  seq: number;
  timestamp: string;
  command: string;
  exitCode: number | null;
  signal: string | null;
  errorSignature: string;
  excerpt: string;
  affectedPaths: string[];
  resolvedByEventId?: string;
}

export interface FileHistoryRecord {
  path: string;
  status: 'exists' | 'deleted';
  lastHash?: string;
  lastSnapshotBlobHash?: string;
  lastModifiedAt: string;
  lastModifiedBy: Actor;
  changeCount: number;
  recentEventIds: string[];
}

export interface KnowledgePractice {
  id: string;
  title: string;
  category: string;
  description: string;
  ruleType: 'check' | 'tool' | 'methodology' | 'process' | 'control';
  targetKpi: string;
  weight?: number;
  provenKpiDelta?: number;
  evidenceSummary: string;
  evidenceSources: string[];
  matcher?: {
    fileGlob?: string;
    contentRegex?: string;
    missingFile?: string;
    requiredContentRegex?: string;
    severity?: 'low' | 'medium' | 'high' | 'critical';
  };
  addedAt?: string;
  version: number;
  active: boolean;
  revertedReason?: string;
}

export interface OfficerStateProjection {
  role: OfficerRole;
  knowledgeVersion: number;
  mainKpiName: string;
  currentKpiScore: number | null;
  kpiHistory: Array<{
    seq: number;
    timestamp: string;
    score: number;
    breakdown: Record<string, number>;
  }>;
  practices: Record<string, KnowledgePractice>;
  rejectedProposalsCount: number;
}

export interface PartySessionSummary {
  sessionId: string;
  topic: string;
  assembledAt: string;
  seq: number;
  officers: OfficerRole[];
  mode: 'roundtable' | 'specialist' | 'auto-triage';
  ruling?: string;
  directiveId?: string;
  consensusReached: boolean;
  opinionCount: number;
  challengeCount: number;
  vetoCount?: number;
  vetoOfficers?: OfficerRole[];
}

export interface ReleaseRecord {
  version: string;
  packageName: string;
  releaseTag: string;
  npmTag: string;
  isPrerelease: boolean;
  releaseUrl?: string;
  tarballUrl?: string;
  checksumSha256?: string;
  installCommand: string;
  releaseNotes?: string;
  source: 'npm' | 'github' | 'custom-feed' | 'manual' | 'release-workflow';
  announcedAt: string;
  releasedAt?: string;
  eventId: string;
  seq: number;
  appliedAt?: string;
  appliedEventId?: string;
}

export interface TenantDefinition {
  slug: string;
  name: string;
  description: string;
  ownerId: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CategoryDefinition {
  slug: string;
  name: string;
  description: string;
  ownerId?: string;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface StreamRegistrationConfig {
  slug: string;
  name: string;
  description: string;
  ownerId: string;
  primaryCategory: string;
  categories: string[];
  defaultBranch: string;
  remoteUrl?: string;
  tags: string[];
}

export interface BridgeBootstrapManifest {
  schemaVersion: 1;
  contract: 'numberone-bridge-bootstrap/v1';
  generatedAt: string;
  manifestDigest: string;
  workspace: {
    workspaceId: string;
    workspaceName: string;
    workspaceRoot: string;
    eventsDir: string;
    headPath: string;
    configPath: string;
  };
  tenant: TenantDefinition;
  categories: CategoryDefinition[];
  stream: StreamRegistrationConfig & {
    workspaceId: string;
  };
  bridgeBootstrap: {
    autoCreateTenant: boolean;
    autoCreateGroups: boolean;
    autoRegisterRepo: boolean;
    bridgeUrl: string | null;
    tenant: {
      slug: string;
      name: string;
      description: string;
      ownerId: string;
    };
    groups: Array<{
      slug: string;
      name: string;
      description: string;
      ownerId: string;
    }>;
    repo: {
      groupSlug: string;
      slug: string;
      name: string;
      description: string;
      ownerId: string;
      workspaceId: string;
      defaultBranch: string;
      remoteUrl?: string;
      tags: string[];
    };
  };
}

export type AgentKind = 'harness' | 'subagent' | 'chat' | 'subprocess' | 'worker' | 'officer';

export type AgentStatus =
  | 'starting'
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'crashed'
  | 'stopped';

export interface AgentRecord {
  id: string;
  name: string;
  role: string;
  kind: AgentKind;
  harness: string;
  status: AgentStatus;
  parentAgentId?: string;
  rootAgentId?: string;
  sessionId: string;
  taskStreamId?: string;
  parentTaskStreamId?: string;
  pid?: number;
  command?: string;
  cwd?: string;
  enrichmentDigest?: string;
  enrichmentSeq?: number;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  eventCount: number;
  lastEventId: string;
  lastSeq: number;
  tags: string[];
  metadata?: Record<string, unknown>;
}

export type TaskStreamKind = 'subprocess' | 'subagent' | 'chat' | 'command' | 'workflow';

export type TaskStreamStatus =
  | 'queued'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'crashed'
  | 'cancelled';

export type TaskStreamPhase =
  | 'spawn'
  | 'enrich'
  | 'progress'
  | 'output'
  | 'chat'
  | 'complete'
  | 'fail'
  | 'crash';

export interface TaskStreamEnrichmentMeta {
  applied: boolean;
  sourceSeq: number;
  digest: string;
  contextFilePath?: string;
  briefFilePath?: string;
  briefIncluded: boolean;
  lessonsCount: number;
  directivesCount: number;
  decisionsCount: number;
  failedAttemptsCount: number;
  activeAgentsCount: number;
  activeTaskStreamsCount: number;
}

export interface TaskStreamEventEntry {
  eventId: string;
  seq: number;
  timestamp: string;
  eventType: EventType;
  phase: TaskStreamPhase;
  summary: string;
  progressPct?: number;
  streamChannel?: 'stdout' | 'stderr' | 'status' | 'chat';
  excerpt?: string;
}

export interface TaskStreamRecord {
  id: string;
  title: string;
  kind: TaskStreamKind;
  status: TaskStreamStatus;
  agentId: string;
  agentName: string;
  agentRole?: string;
  parentTaskStreamId?: string;
  parentAgentId?: string;
  rootTaskStreamId?: string;
  harness: string;
  sessionId: string;
  command?: string;
  cwd?: string;
  pid?: number;
  tenantSlug?: string;
  primaryCategory?: string;
  enrichment?: TaskStreamEnrichmentMeta;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  progressPct?: number;
  errorSignature?: string;
  affectedPaths: string[];
  tags: string[];
  eventCount: number;
  firstEventId: string;
  lastEventId: string;
  firstSeq: number;
  lastSeq: number;
  recentEntries: TaskStreamEventEntry[];
}

export interface SubprocessEnrichmentPack {
  schemaVersion: 1;
  contract: 'numberone-subprocess-enrichment/v1';
  generatedAt: string;
  enrichmentDigest: string;
  workspace: {
    workspaceId: string;
    workspaceName: string;
    workspaceRoot: string;
    streamHeadSeq: number;
    streamHeadHash: string;
    currentBranch: string | null;
    lastCommitSha: string | null;
  };
  topology: {
    tenant: {
      slug: string;
      name: string;
      ownerId: string;
    } | null;
    primaryCategory: string | null;
    categories: string[];
  };
  bridge: {
    manifestPath: string;
    socketPath: string | null;
    httpUrl: string | null;
    remoteUrl: string | null;
    liveFeedPaths: {
      lessonsJson: string;
      updatesJson: string;
      promptsJson: string;
      agentsJson: string;
      tasksJson: string;
      feedMarkdown: string;
    };
  };
  lineage: {
    agentId: string;
    agentName: string;
    agentRole: string;
    agentKind: AgentKind;
    parentAgentId?: string;
    rootAgentId: string;
    taskStreamId: string;
    taskTitle: string;
    taskKind: TaskStreamKind;
    parentTaskStreamId?: string;
    rootTaskStreamId: string;
    sessionId: string;
    harness: string;
    depth: number;
  };
  authoritativeBrief: string;
  promptPreamble: string;
  activeDirectives: DirectiveRecord[];
  relevantLessons: LessonRecord[];
  failedAttempts: WorkspaceProjection['failedAttempts'];
  activeDecisions: DecisionRecord[];
  unresolvedCrashes: CrashRecord[];
  activeAgents: AgentRecord[];
  activeTaskStreams: TaskStreamRecord[];
}

export interface BridgeConfig {
  enabled: boolean;
  socketPath?: string;
  remoteUrl?: string;
  autoProvision?: boolean;
  /** When true (or N1_AUTO_BRIDGE_PUSH=1), automatically push subprocess/agent/task events to remote Bridge. */
  autoPushRemote?: boolean;
  http?: {
    enabled: boolean;
    host: string;
    port: number;
    allowRemoteBind?: boolean;
  };
  pollIntervalMs?: number;
  syncLiveFeed?: boolean;
  releaseWatch?: {
    enabled: boolean;
    packageName?: string;
    githubRepo?: string;
    npmRegistryUrl?: string;
    githubApiBaseUrl?: string;
    customFeedUrl?: string;
    channel?: 'latest' | 'next' | 'beta' | 'rc';
    pollIntervalMs?: number;
    includePrereleases?: boolean;
    allowPrivateHosts?: boolean;
  };
}

export interface PromptTraceRecord {
  id: string;
  eventId: string;
  seq: number;
  timestamp: string;
  harness: string;
  sessionId: string;
  actor: Actor;
  model?: string;
  latencyMs?: number;
  input: string;
  inference: string;
  output: string;
  inputBlobHash?: string;
  inferenceBlobHash?: string;
  outputBlobHash?: string;
  affectedPaths: string[];
  tags: string[];
}

export interface WorkspaceProjection {
  projectionVersion: number;
  snapshotDigest?: string;
  workspaceRoot: string;
  rebuiltAt: string;
  lastSeq: number;
  lastEventId: string | null;
  lastEventHash: string;
  eventCountsByType: Record<string, number>;
  harnessesSeen: string[];
  actorsSeen: string[];
  sessionsSeen: string[];
  currentBranch: string | null;
  lastCommitSha: string | null;
  tenant: TenantDefinition | null;
  categories: CategoryDefinition[];
  stream: StreamRegistrationConfig | null;
  files: Record<string, FileHistoryRecord>;
  lessons: Record<string, LessonRecord>;
  lessonUsages: LessonUsageRecord[];
  lessonUsageCounts: Record<string, number>;
  decisions: Record<string, DecisionRecord>;
  directives: Record<string, DirectiveRecord>;
  issues: Record<string, IssueRecord>;
  crashes: CrashRecord[];
  recentExecutions?: Array<{
    seq: number;
    ok: boolean;
  }>;
  failedAttempts: Array<{
    eventId: string;
    seq: number;
    timestamp: string;
    approach: string;
    reason: string;
    affectedPaths: string[];
    tags: string[];
  }>;
  intermediateThinking: Array<{
    eventId: string;
    seq: number;
    timestamp: string;
    harness: string;
    sessionId: string;
    thought: string;
    tags: string[];
  }>;
  promptTraces: PromptTraceRecord[];
  agents: Record<string, AgentRecord>;
  taskStreams: Record<string, TaskStreamRecord>;
  officers: Record<OfficerRole, OfficerStateProjection>;
  partySessions: Record<string, PartySessionSummary>;
  releases: Record<string, ReleaseRecord>;
  latestRelease: ReleaseRecord | null;
  syncState: Record<
    string,
    {
      lastSyncedSeq: number;
      lastSyncedAt: string;
      lastPulledAt?: string;
      remoteMappingsCount: number;
    }
  >;
}

export interface NumberOneConfig {
  schemaVersion: 1;
  workspaceId: string;
  workspaceName: string;
  attachedAt: string;
  authoritativeMode: 'strict' | 'advisory';
  tenant?: TenantDefinition;
  categories?: CategoryDefinition[];
  stream?: StreamRegistrationConfig;
  watcher: {
    debounceMs: number;
    ignore: string[];
    maxInlineDiffBytes: number;
  };
  bridge?: BridgeConfig;
  subprocess?: {
    enrichByDefault?: boolean;
    streamOutput?: boolean;
    propagateInterception?: boolean;
    maxDepth?: number;
  };
  lessons?: {
    continuousConsume?: boolean;
    autoReportTriggers?: boolean;
    consumeGlobalProfile?: boolean;
    consumeRemoteBridge?: boolean;
    ingestExternalLessons?: boolean;
    pollIntervalMs?: number;
    minAutoTriggerScore?: number;
    triggerCooldownMs?: number;
  };
  persistence: {
    directory?: {
      enabled: boolean;
      targetDir: string;
      projectKey?: string;
    };
    git?: {
      enabled: boolean;
      ref?: string;
      remote?: string;
      pushRemote?: boolean;
      requireRemotePush?: boolean;
      includeBlobs?: boolean;
      maxBlobBytes?: number;
    };
    github?: {
      enabled: boolean;
      owner: string;
      repo: string;
      projectNumber?: number;
      apiBaseUrl?: string;
      tokenEnvVar?: string;
      useGhCli?: boolean;
      issueSyncMode?: 'issues-only' | 'governance' | 'all-legacy';
      persistStreamInGit?: boolean;
      gitStreamRef?: string;
      gitRemote?: string;
      pushGitStream?: boolean;
    };
    jira?: {
      enabled: boolean;
      baseUrl: string;
      projectKey: string;
      boardId?: number;
      emailEnvVar?: string;
      apiTokenEnvVar?: string;
    };
  };
  llm?: {
    provider: 'none' | 'openai-compatible' | 'anthropic' | 'gemini';
    baseUrl?: string;
    model?: string;
    apiKeyEnvVar?: string;
  };
  crew: {
    enabledOfficers: OfficerRole[];
    autoTriageOnCrash: boolean;
    autoTriageOnSecurityFinding: boolean;
  };
}
