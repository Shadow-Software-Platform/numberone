import { z } from 'zod';
import {
  AgentRecord,
  DirectiveRecord,
  EventType,
  LessonRecord,
  LessonUsageRecord,
  PromptTraceRecord,
  ReleaseRecord,
  StreamEvent,
  TaskStreamRecord
} from '../core/types.js';

export const BRIDGE_TOPICS = ['lessons', 'updates', 'directives', 'prompts', 'agents', 'tasks', 'stream'] as const;
export type BridgeTopic = (typeof BRIDGE_TOPICS)[number];

export const BridgeTopicSchema = z.enum(BRIDGE_TOPICS);

export type BridgeTransportKind = 'in-process' | 'mcp' | 'socket' | 'sse' | 'cli' | 'subprocess';

export type LessonPropagationAction = 'captured' | 'verified' | 'applied' | 'superseded';
export type ReleasePropagationAction = 'available' | 'applied';
export type DirectivePropagationAction = 'issued' | 'superseded';
export type AgentPropagationAction = 'spawned' | 'updated' | 'completed' | 'failed' | 'crashed';
export type TaskStreamPropagationAction =
  | 'started'
  | 'progress'
  | 'output'
  | 'completed'
  | 'failed'
  | 'crashed';

export interface PropagatedReleaseInfo extends ReleaseRecord {
  currentVersion: string;
  updateAvailable: boolean;
}

export interface BridgeEnvelope {
  schemaVersion: 1;
  messageId: string;
  bridgeId: string;
  workspaceId: string;
  workspaceName: string;
  tenantSlug?: string;
  primaryCategory?: string;
  categories?: string[];
  topic: BridgeTopic;
  eventType: EventType;
  seq: number;
  eventId: string;
  eventHash: string;
  timestamp: string;
  originHarness: string;
  sessionId: string;
  summary: string;
  tags: string[];
  affectedPaths: string[];
  lesson?: LessonRecord;
  lessonAction?: LessonPropagationAction;
  lessonUsage?: LessonUsageRecord;
  release?: PropagatedReleaseInfo;
  releaseAction?: ReleasePropagationAction;
  directive?: DirectiveRecord;
  directiveAction?: DirectivePropagationAction;
  promptTrace?: PromptTraceRecord;
  agent?: AgentRecord;
  agentAction?: AgentPropagationAction;
  taskStream?: TaskStreamRecord;
  taskAction?: TaskStreamPropagationAction;
  payload: Record<string, unknown>;
}

export interface BridgeClientInfo {
  clientId: string;
  harness: string;
  transport: BridgeTransportKind;
  pid: number;
  procStartTicks?: string | null;
  connectedAt: string;
  lastSeenAt: string;
  lastDeliveredSeq: number;
  topics: BridgeTopic[];
  agentId?: string;
  parentAgentId?: string;
  taskStreamId?: string;
}

export const BridgeEndpointRecordSchema = z.object({
  schemaVersion: z.literal(1),
  bridgeId: z.string().min(1),
  pid: z.number().int().positive(),
  procStartTicks: z.string().nullable().optional(),
  workspaceRoot: z.string().min(1),
  workspaceId: z.string().min(1),
  tenantSlug: z.string().min(1).optional(),
  primaryCategory: z.string().min(1).optional(),
  categories: z.array(z.string().min(1)).optional(),
  manifestPath: z.string().min(1).optional(),
  startedAt: z.string().min(1),
  socketPath: z.string().min(1).nullable().optional(),
  httpUrl: z.string().min(1).nullable().optional(),
  authToken: z.string().min(16).optional()
});

export type BridgeEndpointRecord = z.infer<typeof BridgeEndpointRecordSchema>;

export interface ReleaseWatchStatus {
  enabled: boolean;
  running: boolean;
  packageName: string;
  githubRepo: string;
  channel: 'latest' | 'next' | 'beta' | 'rc';
  includePrereleases: boolean;
  pollIntervalMs: number;
  checksCompleted: number;
  lastCheckedAt: string | null;
  lastError: string | null;
  latestKnownVersion: string | null;
}

export interface BridgeStatus {
  running: boolean;
  bridgeId: string | null;
  pid: number | null;
  startedAt: string | null;
  workspaceRoot: string;
  currentVersion: string;
  packageName: string;
  tenant?: {
    slug: string;
    name: string;
    ownerId: string;
  } | null;
  primaryCategory?: string | null;
  categories?: string[];
  manifestPath?: string;
  lastPropagatedSeq: number;
  streamHeadSeq: number;
  totalMessagesPropagated: number;
  lessonsPropagated: number;
  lessonUsagesPropagated?: number;
  updatesPropagated: number;
  directivesPropagated: number;
  promptsPropagated: number;
  agentsPropagated?: number;
  tasksPropagated?: number;
  activeAgentsCount?: number;
  activeTaskStreamsCount?: number;
  connectedHarnesses: BridgeClientInfo[];
  socketPath: string | null;
  httpUrl: string | null;
  liveFeedPaths: {
    lessonsJson: string;
    updatesJson: string;
    promptsJson: string;
    agentsJson: string;
    tasksJson: string;
    feedMarkdown: string;
  };
  latestRelease: PropagatedReleaseInfo | null;
  releaseWatch: ReleaseWatchStatus | null;
}

export interface BridgeSubscriberOptions {
  harness: string;
  clientId?: string;
  transport?: BridgeTransportKind;
  topics?: BridgeTopic[];
  /** Replay matching events strictly greater than `sinceSeq` on subscribe before live push. */
  sinceSeq?: number;
  tags?: string[];
  pathPrefixes?: string[];
  /** If true, omit events whose `originHarness === harness`. Default false. */
  excludeSelfHarness?: boolean;
}

export const ReleaseManifestSchema = z.object({
  schemaVersion: z.literal(1).optional(),
  packageName: z.string().min(1).max(214).optional(),
  version: z.string().min(1).max(128),
  releaseTag: z.string().min(1).max(128).optional(),
  npmTag: z.string().min(1).max(64).optional(),
  isPrerelease: z.boolean().optional(),
  releaseUrl: z.string().max(2048).optional(),
  tarballUrl: z.string().max(2048).optional(),
  checksumSha256: z.string().max(128).optional(),
  releaseNotes: z.string().max(16_000).optional(),
  releasedAt: z.string().max(128).optional()
});

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export interface ReleaseCheckOptions {
  packageName?: string;
  githubRepo?: string;
  npmRegistryUrl?: string;
  githubApiBaseUrl?: string;
  customFeedUrl?: string;
  /** Optional local JSON manifest file confined to a trusted directory (air-gapped environments). */
  customFeedFile?: string;
  channel?: 'latest' | 'next' | 'beta' | 'rc';
  includePrereleases?: boolean;
  /** Default true: append `release.published` to the event store when a newer version is found. */
  recordEvent?: boolean;
  /** Force recording even if this version was previously recorded. */
  forceRecord?: boolean;
  /** Allow loopback/private HTTP hosts (default false for SSRF CWE-918 safety). */
  allowPrivateHosts?: boolean;
  requireHttps?: boolean;
  timeoutMs?: number;
  currentVersionOverride?: string;
  harness?: string;
}

export interface ReleaseCheckResult {
  currentVersion: string;
  packageName: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  release: PropagatedReleaseInfo | null;
  checkedSources: string[];
  errors: string[];
  recordedEvent?: StreamEvent;
  alreadyAnnounced: boolean;
  checkedAt: string;
}

export interface AnnounceReleaseInput {
  version: string;
  packageName?: string;
  releaseTag?: string;
  npmTag?: string;
  isPrerelease?: boolean;
  releaseUrl?: string;
  tarballUrl?: string;
  checksumSha256?: string;
  releaseNotes?: string;
  source?: ReleaseRecord['source'];
  releasedAt?: string;
  harness?: string;
  force?: boolean;
  actor?: StreamEvent['actor'];
}

export interface AnnounceReleaseResult {
  announced: boolean;
  alreadyAnnounced: boolean;
  release: PropagatedReleaseInfo;
  event?: StreamEvent;
}

export interface UpdateApplyOptions {
  version?: string;
  packageName?: string;
  registryUrl?: string;
  allowPrivateHosts?: boolean;
  dryRun?: boolean;
  harness?: string;
  npmExecutable?: string;
  timeoutMs?: number;
}

export interface UpdateApplyResult {
  applied: boolean;
  dryRun: boolean;
  fromVersion: string;
  toVersion: string;
  packageName: string;
  command: string;
  argv: string[];
  stdout?: string;
  stderr?: string;
  exitCode: number | null;
  recordedEvent?: StreamEvent;
  error?: string;
}

export const BridgeWireClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    harness: z.string().min(1).max(128).default('unknown'),
    clientId: z.string().min(1).max(128).optional(),
    topics: z.array(BridgeTopicSchema).min(1).max(BRIDGE_TOPICS.length).optional(),
    sinceSeq: z.number().int().nonnegative().optional(),
    tags: z.array(z.string().max(128)).max(32).optional(),
    pathPrefixes: z.array(z.string().max(512)).max(32).optional(),
    excludeSelfHarness: z.boolean().optional()
  }),
  z.object({
    type: z.literal('ack'),
    seq: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal('ping')
  })
]);

export type BridgeWireClientMessage = z.infer<typeof BridgeWireClientMessageSchema>;

export type BridgeWireServerMessage =
  | {
      type: 'welcome';
      bridgeId: string;
      clientId: string;
      workspaceId: string;
      workspaceName: string;
      tenantSlug?: string;
      primaryCategory?: string;
      categories?: string[];
      currentVersion: string;
      streamHeadSeq: number;
      topics: BridgeTopic[];
      latestRelease: PropagatedReleaseInfo | null;
    }
  | {
      type: 'event';
      envelope: BridgeEnvelope;
    }
  | {
      type: 'pong';
      timestamp: string;
      streamHeadSeq: number;
    }
  | {
      type: 'error';
      message: string;
    };
