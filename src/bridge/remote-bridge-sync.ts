import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { StreamStore } from '../core/stream-store.js';
import {
  buildBridgeBootstrapManifest,
  canonicalizeBridgeSlug,
  normalizeBridgeUrl,
  normalizeEntityNameKey,
  normalizeRemoteUrlForMatch,
  readBridgeBootstrapManifest,
  readUserTenantProfile,
  writeBridgeBootstrapManifest
} from '../core/tenant.js';
import { BridgeBootstrapManifest, StreamEvent } from '../core/types.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import {
  readResponseJsonBounded,
  readResponseTextBounded,
  resilientFetch,
  validateHttpUrl
} from '../utils/http.js';
import { withFileLockSync } from '../utils/lock.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';
import { resolveStoredBridgeAuth } from './credentials.js';
import { filterToAlphabet, rebuildFromAlphabet, stripTrailingSlashes } from './semver.js';

const SKIP_DISCOVERY_DIRS = new Set([
  'node_modules',
  '.git',
  '.numberone',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  'target',
  'vendor',
  '.cache'
]);

const SAFE_HOST_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-:[]';
const SAFE_PATH_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/._~-';
const SAFE_BRIDGE_ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-';
const SAFE_BRIDGE_SLUG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789._-';
const SAFE_BRIDGE_PRINCIPAL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:._@-';
const SAFE_BRIDGE_BRANCH_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/._+-';
const SAFE_BRIDGE_URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:/?#@!$&\'()*+,;=-._~%';
const SAFE_BRIDGE_TEXT_ALPHABET =
  ' !#$%&()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~\'"';

function sanitizeBridgeId(raw: unknown, maxLen = 128): string | null {
  if (typeof raw !== 'string') return null;
  return rebuildFromAlphabet(raw.trim(), SAFE_BRIDGE_ID_ALPHABET, maxLen);
}

function sanitizeBridgeSlug(raw: unknown, fallback?: string): string | null {
  if (typeof raw !== 'string') return fallback ?? null;
  return rebuildFromAlphabet(raw.trim().toLowerCase(), SAFE_BRIDGE_SLUG_ALPHABET, 64) ?? fallback ?? null;
}

function sanitizeBridgePrincipal(raw: unknown, fallback = 'user:operator'): string {
  if (typeof raw !== 'string') return fallback;
  return rebuildFromAlphabet(raw.trim(), SAFE_BRIDGE_PRINCIPAL_ALPHABET, 128) ?? fallback;
}

function sanitizeBridgeBranch(raw: unknown, fallback = 'main'): string {
  if (typeof raw !== 'string') return fallback;
  return rebuildFromAlphabet(raw.trim(), SAFE_BRIDGE_BRANCH_ALPHABET, 80) ?? fallback;
}

function sanitizeBridgeRemoteUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const normalized = normalizeBridgeUrl(raw);
  if (!normalized) return undefined;
  return rebuildFromAlphabet(normalized, SAFE_BRIDGE_URL_ALPHABET, 2048) ?? undefined;
}

function sanitizeBridgeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return filterToAlphabet(redactSecrets(raw).replace(/[\r\n\t]+/g, ' '), SAFE_BRIDGE_TEXT_ALPHABET, maxLen).trim();
}

/**
 * Core 47 event types supported by `@shadow-software-platform/numberone-bridge` v1.0+.
 * Used only as a graceful fallback if an older deployed Bridge rejects newer v1.1/v1.2 event types
 * (e.g. `whitepaper.*` or `release.*`) with HTTP 400 VALIDATION_ERROR.
 */
const BRIDGE_CORE_EVENT_TYPES = new Set<string>([
  'workspace.attached',
  'workspace.snapshot',
  'workspace.detached',
  'fs.created',
  'fs.modified',
  'fs.deleted',
  'fs.renamed',
  'git.commit',
  'git.checkout',
  'git.merge',
  'git.rebase',
  'git.push',
  'git.tag',
  'exec.started',
  'exec.completed',
  'exec.failed',
  'exec.crashed',
  'chat.turn',
  'chat.thinking',
  'attempt.failed',
  'context.compacted',
  'harness.switched',
  'issue.opened',
  'issue.updated',
  'issue.resolved',
  'issue.reopened',
  'lesson.captured',
  'lesson.verified',
  'lesson.applied',
  'lesson.superseded',
  'decision.recorded',
  'directive.issued',
  'directive.superseded',
  'arbitration.decided',
  'crew.assembled',
  'crew.opinion',
  'crew.challenge',
  'crew.consensus',
  'crew.veto',
  'officer.kpi.measured',
  'officer.knowledge.proposed',
  'officer.knowledge.rejected',
  'officer.knowledge.updated',
  'officer.knowledge.reverted',
  'sync.pushed',
  'sync.pulled',
  'sync.reconciled'
]);

export interface RemoteBridgeAuthOptions {
  bridgeUrl?: string;
  token?: string;
  principal?: string;
  allowPrivateHosts?: boolean;
  timeoutMs?: number;
  profileDir?: string;
}

export interface RemoteBridgePushOptions extends RemoteBridgeAuthOptions {
  batchSize?: number;
  dryRun?: boolean;
  /** Skip shipping events; only auto-provision / verify existing state on the Bridge. */
  provisionOnly?: boolean;
}

export const DEFAULT_BRIDGE_MAX_RESPONSE_BYTES = 32 * 1024 * 1024; // 32 MiB decompressed cap
export const DEFAULT_BRIDGE_MAX_BATCH_BYTES = 1_500_000; // ~1.5 MB uncompressed per ingestion batch
const BRIDGE_REQUEST_GZIP_THRESHOLD_BYTES = 1024;
const bridgeRequestCompressionSupport = new Map<string, boolean>();

function rememberBridgeCompressionSupport(cleanBase: string, supported: boolean): void {
  if (bridgeRequestCompressionSupport.size >= 128 && !bridgeRequestCompressionSupport.has(cleanBase)) {
    bridgeRequestCompressionSupport.clear();
  }
  bridgeRequestCompressionSupport.set(cleanBase, supported);
}

export function getBridgeMaxResponseBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.N1_BRIDGE_MAX_RESPONSE_BYTES?.trim();
  if (!raw) return DEFAULT_BRIDGE_MAX_RESPONSE_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1_048_576) return DEFAULT_BRIDGE_MAX_RESPONSE_BYTES;
  return Math.min(256 * 1024 * 1024, parsed);
}

export function getBridgeMaxBatchBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.N1_BRIDGE_MAX_BATCH_BYTES?.trim();
  if (!raw) return DEFAULT_BRIDGE_MAX_BATCH_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 65_536) return DEFAULT_BRIDGE_MAX_BATCH_BYTES;
  return Math.min(16 * 1024 * 1024, parsed);
}

/**
 * Splits stream events into deterministic batches bounded by BOTH event count and serialized
 * UTF-8 byte budget, always guaranteeing at least one event per batch so large individual
 * events are shipped cleanly (with gzip compression) instead of exceeding payload limits.
 */
export function splitEventBatchesBySize<T>(
  events: readonly T[],
  maxCount = 200,
  maxBytes = getBridgeMaxBatchBytes()
): T[][] {
  if (events.length === 0) return [];
  const safeMaxCount = Math.max(1, Math.min(500, Math.floor(maxCount)));
  const safeMaxBytes = Math.max(1024, Math.floor(maxBytes));

  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 16; // JSON envelope `{"events":[]}`

  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= safeMaxCount || currentBytes + evBytes > safeMaxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(ev);
    currentBytes += evBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export interface RemoteBridgeHealthInfo {
  ok: boolean;
  status: string;
  service: string;
  version: string | null;
  viewer: string | null;
  journalLastSeq: number;
  sseActiveClients: number;
  compressionSupported?: boolean;
}

export interface RemoteBridgeActorInfo {
  principalId: string;
  displayName: string;
  isSystemAdmin: boolean;
  authMethod: string;
}

export interface RemoteBridgeProjectSyncResult {
  workspaceRoot: string;
  workspaceId: string;
  workspaceName: string;
  ok: boolean;
  tenantSlug: string;
  tenantId: string | null;
  tenantCreated: boolean;
  primaryCategory: string;
  categories: string[];
  groupIds: Record<string, string>;
  groupsCreated: string[];
  repoSlug: string;
  repoId: string | null;
  repoCreated: boolean;
  localEventsTotal: number;
  eventsAttempted: number;
  eventsAccepted: number;
  eventsDuplicate: number;
  eventsSkippedUnsupported: number;
  remoteTotalEvents: number;
  remoteLastSourceSeq: number;
  remoteChainIntegrity: string | null;
  remoteActivityStatus: string | null;
  inAggregations: boolean;
  inSseSnapshot: boolean;
  liveProbeEventId: string | null;
  liveProbeReceivedViaSse: boolean | null;
  warnings: string[];
  error?: string;
}

export interface BridgeFleetFlowOptions extends RemoteBridgeAuthOptions {
  /** Explicit workspace directories to inspect and sync. */
  workspaces?: string[];
  /** Parent directories scanned recursively for `.numberone/` workspaces. */
  projectsDirs?: string[];
  /** Maximum directory traversal depth when scanning `projectsDirs` (default 4). */
  maxDepth?: number;
  /** Maximum number of discovered workspaces (default 200). */
  maxWorkspaces?: number;
  /** If true, do not push local events; only verify existing remote Bridge state & SSE snapshot. */
  noPush?: boolean;
  /** If true, append & ship a live `sync.pushed` probe event on each project and assert real-time `stream.growth` SSE delivery. */
  liveProbe?: boolean;
  /** Per-request event batch size (default 200, max 500). */
  batchSize?: number;
  /** Dry-run mode (validates health/auth/manifests without mutating remote Bridge). */
  dryRun?: boolean;
}

export interface BridgeFleetFlowReport {
  ok: boolean;
  bridgeUrl: string;
  bridgeHealth: RemoteBridgeHealthInfo | null;
  actor: RemoteBridgeActorInfo | null;
  sseSnapshotVerified: boolean;
  sseVisibleStreamCount: number;
  liveProbeVerified: boolean | null;
  discoveredProjectsCount: number;
  syncedProjectsCount: number;
  failedProjectsCount: number;
  totals: {
    tenantsProvisioned: number;
    groupsProvisioned: number;
    reposRegistered: number;
    eventsAccepted: number;
    eventsDuplicate: number;
    localEventsTotal: number;
    remoteEventsTotal: number;
  };
  projects: RemoteBridgeProjectSyncResult[];
  errors: string[];
  checkedAt: string;
}

interface RemoteTenantSummary {
  tenantId: string;
  slug: string;
  name: string;
  status: string;
  ownerId: string;
  createdAt?: string;
}

interface RemoteGroupSummary {
  groupId: string;
  tenantId: string;
  slug: string;
  name: string;
  status: string;
  systemCategory?: string;
  createdAt?: string;
}

interface RemoteRepoSummary {
  repoId: string;
  tenantId: string;
  groupId: string;
  slug: string;
  name: string;
  workspaceId?: string;
  remoteUrl?: string;
  tags?: string[];
  status: string;
  createdAt?: string;
  metrics?: {
    totalEvents?: number;
    lastSourceSeq?: number;
    chainIntegrity?: string;
    activityStatus?: string;
  };
}

function isInitializedWorkspaceDir(dirPath: string): boolean {
  try {
    const configPath = path.join(dirPath, '.numberone', 'config.json');
    const eventsDir = path.join(dirPath, '.numberone', 'stream', 'events');
    const cfgSt = fs.lstatSync(configPath);
    const evSt = fs.lstatSync(eventsDir);
    return cfgSt.isFile() && !cfgSt.isSymbolicLink() && evSt.isDirectory() && !evSt.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Safely discovers all initialized `.numberone/` workspaces across explicit paths and/or
 * parent project directories without following symlinks (CWE-59) or descending into build caches.
 */
export function discoverNumberOneWorkspaces(options: {
  workspaces?: string[];
  projectsDirs?: string[];
  maxDepth?: number;
  maxWorkspaces?: number;
}): string[] {
  const maxDepth = Math.max(0, Math.min(10, Math.floor(options.maxDepth ?? 4)));
  const maxWorkspaces = Math.max(1, Math.min(1000, Math.floor(options.maxWorkspaces ?? 200)));

  const seenReal = new Set<string>();
  const found: string[] = [];

  const registerIfValid = (candidate: string): boolean => {
    if (found.length >= maxWorkspaces) return false;
    const resolved = path.resolve(candidate);
    if (!isInitializedWorkspaceDir(resolved)) return false;
    let canonical: string;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      return false;
    }
    if (seenReal.has(canonical)) return false;
    seenReal.add(canonical);
    found.push(canonical);
    return true;
  };

  for (const ws of options.workspaces ?? []) {
    if (ws.trim()) {
      registerIfValid(ws);
    }
  }

  for (const rawDir of options.projectsDirs ?? []) {
    if (!rawDir.trim() || found.length >= maxWorkspaces) continue;
    const rootDir = path.resolve(rawDir);
    const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

    while (stack.length > 0 && found.length < maxWorkspaces) {
      const current = stack.pop()!;
      if (registerIfValid(current.dir)) {
        // Still allow nested monorepo sub-workspaces if depth permits, except never enter .numberone
      }
      if (current.depth >= maxDepth) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const nextDirs: string[] = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || SKIP_DISCOVERY_DIRS.has(entry.name)) continue;
        nextDirs.push(path.join(current.dir, entry.name));
      }
      for (let i = nextDirs.length - 1; i >= 0; i -= 1) {
        stack.push({ dir: nextDirs[i]!, depth: current.depth + 1 });
      }
    }
  }

  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function buildAuthHeaders(auth: RemoteBridgeAuthOptions, bridgeUrl?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Encoding': 'br, gzip, deflate',
    'User-Agent': 'numberone-remote-sync/1.2'
  };
  const resolved = resolveStoredBridgeAuth({
    bridgeUrl: bridgeUrl ?? auth.bridgeUrl,
    token: auth.token,
    principal: auth.principal,
    allowPrivateHosts: auth.allowPrivateHosts,
    profileDir: auth.profileDir
  });
  if (resolved.token) {
    headers.Authorization = `Bearer ${resolved.token}`;
  } else if (resolved.principal) {
    headers['X-Bridge-Principal'] = resolved.principal;
  }
  return headers;
}

function resolveAllowPrivateHosts(
  opt?: boolean,
  bridgeUrl?: string,
  profileDir?: string
): boolean {
  return resolveStoredBridgeAuth({
    bridgeUrl,
    allowPrivateHosts: opt,
    profileDir
  }).allowPrivateHosts;
}

function resolveTargetBridgeUrl(
  explicitUrl: string | undefined,
  manifest?: BridgeBootstrapManifest | null,
  profileDir?: string
): string {
  const stored = resolveStoredBridgeAuth({ bridgeUrl: explicitUrl, profileDir });
  const profileDefaultUrl = readUserTenantProfile(profileDir).defaultBridgeUrl;
  const candidate =
    explicitUrl?.trim() ||
    process.env.N1_BRIDGE_URL?.trim() ||
    manifest?.bridgeBootstrap.bridgeUrl ||
    stored.bridgeUrl ||
    profileDefaultUrl ||
    undefined;
  if (!candidate) {
    throw new Error(
      'No NumberOne Bridge URL specified. Run `n1 bridge login --bridge-url http://<host>:8080`, pass --bridge-url, or set N1_BRIDGE_URL.'
    );
  }
  const normalized = normalizeBridgeUrl(candidate);
  if (!normalized) {
    throw new Error('Invalid NumberOne Bridge URL.');
  }
  return stripTrailingSlashes(normalized);
}

async function resolveBridgeRequestCompressionSupport(
  cleanBase: string,
  auth: RemoteBridgeAuthOptions
): Promise<boolean> {
  const cached = bridgeRequestCompressionSupport.get(cleanBase);
  if (cached !== undefined) return cached;
  try {
    const health = await fetchRemoteBridgeHealth(cleanBase, auth);
    const supported = health.compressionSupported === true;
    rememberBridgeCompressionSupport(cleanBase, supported);
    return supported;
  } catch {
    rememberBridgeCompressionSupport(cleanBase, false);
    return false;
  }
}

async function bridgeApiRequest<T>(
  baseUrl: string,
  apiPath: string,
  options: {
    method?: string;
    body?: unknown;
    auth: RemoteBridgeAuthOptions;
    compress?: boolean;
  }
): Promise<{ status: number; data: T | null; rawText: string }> {
  const allowPrivateHosts = resolveAllowPrivateHosts(
    options.auth.allowPrivateHosts,
    baseUrl,
    options.auth.profileDir
  );
  const cleanBase = stripTrailingSlashes(baseUrl);
  const fullUrl = `${cleanBase}${apiPath}`;
  const baseHeaders = buildAuthHeaders(options.auth, baseUrl);
  let serializedBody: string | undefined;
  let gzipBody: Buffer | undefined;

  if (options.body !== undefined) {
    baseHeaders['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
    const rawBytes = Buffer.byteLength(serializedBody, 'utf8');
    if (options.compress !== false && rawBytes >= BRIDGE_REQUEST_GZIP_THRESHOLD_BYTES) {
      const canCompress =
        options.compress === true
          ? bridgeRequestCompressionSupport.get(cleanBase) !== false
          : await resolveBridgeRequestCompressionSupport(cleanBase, options.auth);
      if (canCompress) {
        const compressed = zlib.gzipSync(Buffer.from(serializedBody, 'utf8'), { level: 6 });
        if (compressed.length < rawBytes) {
          gzipBody = compressed;
        }
      }
    }
  }

  const maxResponseBytes = getBridgeMaxResponseBytes();
  const timeoutMs = options.auth.timeoutMs ?? 15_000;

  const executeAttempt = async (useGzip: boolean): Promise<{ status: number; data: T | null; rawText: string }> => {
    const headers = { ...baseHeaders };
    let bodyPayload: string | Buffer | undefined = serializedBody;
    if (useGzip && gzipBody) {
      headers['Content-Encoding'] = 'gzip';
      bodyPayload = gzipBody;
    }

    let res: Response;
    try {
      res = await resilientFetch(fullUrl, {
        method: options.method ?? 'GET',
        headers,
        body: bodyPayload,
        timeoutMs,
        allowPrivateHosts,
        requireHttps: !allowPrivateHosts
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Blocked SSRF') || msg.includes('Cleartext HTTP is disallowed')) {
        throw new Error(
          `${msg}. For a LAN or loopback NumberOne Bridge, pass --allow-private-hosts or set N1_ALLOW_PRIVATE_HOSTS=1.`
        );
      }
      throw err;
    }

    const rawText = await readResponseTextBounded(res, maxResponseBytes, timeoutMs);
    let data: T | null = null;
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = null;
      }
    }
    return { status: res.status, data, rawText };
  };

  const firstResult = await executeAttempt(Boolean(gzipBody));
  if (
    gzipBody &&
    (firstResult.status === 415 ||
      (firstResult.status === 400 && firstResult.rawText.includes('INVALID_JSON')))
  ) {
    rememberBridgeCompressionSupport(cleanBase, false);
    return executeAttempt(false);
  }
  return firstResult;
}

function extractApiErrorMessage(status: number, data: unknown, rawText: string): string {
  if (data && typeof data === 'object' && 'error' in data) {
    const errObj = (data as { error?: unknown }).error;
    if (typeof errObj === 'string') return `HTTP ${status}: ${redactSecrets(errObj)}`;
    if (errObj && typeof errObj === 'object' && 'message' in errObj) {
      const errRec = errObj as { code?: unknown; message?: unknown };
      const code = typeof errRec.code === 'string' ? `${errRec.code} — ` : '';
      return `HTTP ${status}: ${code}${redactSecrets(String(errRec.message ?? ''))}`;
    }
  }
  return `HTTP ${status}: ${redactSecrets(rawText.slice(0, 300))}`;
}

export async function fetchRemoteBridgeHealth(
  bridgeUrl: string,
  auth: RemoteBridgeAuthOptions
): Promise<RemoteBridgeHealthInfo> {
  const { status, data, rawText } = await bridgeApiRequest<Record<string, unknown>>(
    bridgeUrl,
    '/api/v1/health',
    { auth }
  );
  if (status < 200 || status >= 300 || !data) {
    throw new Error(`Bridge health check failed (${extractApiErrorMessage(status, data, rawText)})`);
  }
  const journal = (data.journal && typeof data.journal === 'object'
    ? (data.journal as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const sse = (data.sse && typeof data.sse === 'object'
    ? (data.sse as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const capabilities = (data.capabilities && typeof data.capabilities === 'object'
    ? (data.capabilities as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const compressionSupported = capabilities.compression === true;
  rememberBridgeCompressionSupport(stripTrailingSlashes(bridgeUrl), compressionSupported);

  return {
    ok: data.status === 'ok' || data.status === 'alive' || data.status === 'ready',
    status: typeof data.status === 'string' ? data.status : 'unknown',
    service: typeof data.service === 'string' ? data.service : 'numberone-bridge',
    version: typeof data.version === 'string' ? data.version : null,
    viewer: typeof data.viewer === 'string' ? data.viewer : null,
    journalLastSeq: typeof journal.lastSeq === 'number' ? journal.lastSeq : 0,
    sseActiveClients: typeof sse.activeClients === 'number' ? sse.activeClients : 0,
    compressionSupported
  };
}

export async function fetchRemoteBridgeActor(
  bridgeUrl: string,
  auth: RemoteBridgeAuthOptions
): Promise<RemoteBridgeActorInfo> {
  const { status, data, rawText } = await bridgeApiRequest<{ actor?: RemoteBridgeActorInfo }>(
    bridgeUrl,
    '/api/v1/me',
    { auth }
  );
  if (status < 200 || status >= 300 || !data?.actor) {
    throw new Error(`Bridge authentication failed (${extractApiErrorMessage(status, data, rawText)})`);
  }
  return data.actor;
}

interface SseCheckHandle {
  waitForSnapshot: () => Promise<{ repoIds: Set<string>; bridgeSeq: number }>;
  waitForStreamGrowth: (sourceEventId: string, timeoutMs?: number) => Promise<boolean>;
  close: () => void;
}

function rebuildSafeHost(hostname: string): string | null {
  if (hostname === '127.0.0.1' || hostname === 'localhost') return hostname;
  if (hostname === '::1' || hostname === '[::1]') return '::1';
  const stripped =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return rebuildFromAlphabet(stripped, SAFE_HOST_ALPHABET, 253);
}

function rebuildSafePath(pathname: string): string | null {
  if (!pathname.startsWith('/')) return null;
  return rebuildFromAlphabet(pathname, SAFE_PATH_ALPHABET, 256);
}

/**
 * Connects to NumberOne Bridge's live `GET /api/v1/sse?groupBy=tenant` endpoint to verify
 * that `event: snapshot` and (optionally) real-time `event: stream.growth` frames flow cleanly.
 */
function openRemoteBridgeSseCheck(
  bridgeUrl: string,
  auth: RemoteBridgeAuthOptions
): SseCheckHandle {
  const allowPrivateHosts = resolveAllowPrivateHosts(
    auth.allowPrivateHosts,
    bridgeUrl,
    auth.profileDir
  );
  const parsed = validateHttpUrl(`${stripTrailingSlashes(bridgeUrl)}/api/v1/sse?groupBy=tenant`, {
    allowPrivateHosts,
    requireHttps: !allowPrivateHosts
  });
  const cleanHost = rebuildSafeHost(parsed.hostname);
  if (!cleanHost) {
    throw new Error('Bridge SSE hostname failed strict allowlist validation');
  }
  const isHttps = parsed.protocol === 'https:';
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Bridge SSE port failed validation');
  }
  const cleanPath = rebuildSafePath(parsed.pathname) ?? '/api/v1/sse';
  const requestPath = `${cleanPath}?groupBy=tenant&compact=true`;

  const headers = buildAuthHeaders(auth, bridgeUrl);
  headers.Accept = 'text/event-stream';
  headers['Accept-Encoding'] = 'gzip, deflate, br';

  let req: http.ClientRequest | null = null;
  let res: http.IncomingMessage | null = null;
  let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  let snapshotResolved: { repoIds: Set<string>; bridgeSeq: number } | null = null;
  let snapshotError: Error | null = null;
  const snapshotWaiters: Array<{
    resolve: (v: { repoIds: Set<string>; bridgeSeq: number }) => void;
    reject: (e: Error) => void;
  }> = [];
  const seenGrowthSourceEventIds = new Set<string>();
  const growthWaiters = new Map<string, Array<(ok: boolean) => void>>();

  const failSnapshot = (err: Error) => {
    if (!snapshotError) snapshotError = err;
    while (snapshotWaiters.length > 0) {
      snapshotWaiters.shift()!.reject(err);
    }
  };

  const resolveSnapshot = (val: { repoIds: Set<string>; bridgeSeq: number }) => {
    snapshotResolved = val;
    while (snapshotWaiters.length > 0) {
      snapshotWaiters.shift()!.resolve(val);
    }
  };

  const extractRepoIdsFromSnapshot = (payload: Record<string, unknown>): Set<string> => {
    const ids = new Set<string>();
    const aggregated = payload.aggregated as { buckets?: unknown[] } | undefined;
    if (Array.isArray(aggregated?.buckets)) {
      for (const bucket of aggregated.buckets) {
        if (!bucket || typeof bucket !== 'object') continue;
        const b = bucket as { streams?: unknown[]; subgroups?: unknown[] };
        if (Array.isArray(b.streams)) {
          for (const s of b.streams) {
            if (s && typeof s === 'object' && typeof (s as { repoId?: unknown }).repoId === 'string') {
              ids.add((s as { repoId: string }).repoId);
            }
          }
        }
        if (Array.isArray(b.subgroups)) {
          for (const sg of b.subgroups) {
            if (!sg || typeof sg !== 'object') continue;
            const sgStreams = (sg as { streams?: unknown[] }).streams;
            if (Array.isArray(sgStreams)) {
              for (const s of sgStreams) {
                if (s && typeof s === 'object' && typeof (s as { repoId?: unknown }).repoId === 'string') {
                  ids.add((s as { repoId: string }).repoId);
                }
              }
            }
          }
        }
      }
    }
    return ids;
  };

  const transportMod = isHttps ? https : http;
  req = transportMod.request(
    {
      hostname: cleanHost,
      port,
      path: requestPath,
      method: 'GET',
      headers
    },
    (response) => {
      res = response;
      if (response.statusCode !== 200) {
        response.resume();
        failSnapshot(new Error(`Bridge SSE returned HTTP ${response.statusCode ?? 'unknown'}`));
        return;
      }

      let buffer = '';
      let currentEvent = 'message';
      let dataLines: string[] = [];

      const dispatchFrame = () => {
        if (dataLines.length === 0) return;
        const raw = dataLines.join('\n');
        const evName = currentEvent;
        currentEvent = 'message';
        dataLines = [];
        try {
          const parsedData = JSON.parse(raw) as Record<string, unknown>;
          if (evName === 'snapshot' || evName === 'resync') {
            resolveSnapshot({
              repoIds: extractRepoIdsFromSnapshot(parsedData),
              bridgeSeq: typeof parsedData.bridgeSeq === 'number' ? parsedData.bridgeSeq : 0
            });
          } else if (evName === 'stream.growth') {
            const se = parsedData.streamEvent as { sourceEventId?: unknown } | undefined;
            if (typeof se?.sourceEventId === 'string' && se.sourceEventId) {
              seenGrowthSourceEventIds.add(se.sourceEventId);
              const waiters = growthWaiters.get(se.sourceEventId);
              if (waiters) {
                growthWaiters.delete(se.sourceEventId);
                for (const fn of waiters) fn(true);
              }
            }
          }
        } catch {
          // Ignore malformed SSE JSON frame
        }
      };

      const maxSseBufferBytes = getBridgeMaxResponseBytes();
      const rawEncodingHeader = response.headers['content-encoding'];
      const contentEncoding = (
        Array.isArray(rawEncodingHeader) ? rawEncodingHeader[0] : rawEncodingHeader ?? ''
      )
        .split(',')[0]!
        .trim()
        .toLowerCase();

      let textStream: NodeJS.ReadableStream = response;
      if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
        decompressor = zlib.createGunzip();
        textStream = response.pipe(decompressor);
      } else if (contentEncoding === 'deflate') {
        decompressor = zlib.createInflate();
        textStream = response.pipe(decompressor);
      } else if (contentEncoding === 'br') {
        decompressor = zlib.createBrotliDecompress();
        textStream = response.pipe(decompressor);
      }

      textStream.setEncoding('utf8');
      textStream.on('data', (chunk: string) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer, 'utf8') > maxSseBufferBytes) {
          buffer = '';
          failSnapshot(
            new Error(
              `Bridge SSE frame exceeded maximum allowed buffer size (${maxSseBufferBytes} bytes).`
            )
          );
          try {
            decompressor?.destroy();
            response.destroy();
          } catch {
            // Ignore cleanup errors
          }
          return;
        }
        let nlIdx: number;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          if (rawLine === '') {
            dispatchFrame();
          } else if (rawLine.startsWith('event:')) {
            currentEvent = rawLine.slice(6).trim();
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart());
          }
        }
      });

      if (decompressor) {
        decompressor.on('error', (err) => failSnapshot(err));
      }
      response.on('error', (err) => failSnapshot(err));
      response.on('close', () => {
        if (!snapshotResolved) {
          failSnapshot(new Error('Bridge SSE connection closed before snapshot event'));
        }
      });
    }
  );

  req.on('error', (err) => failSnapshot(err));
  req.end();

  return {
    waitForSnapshot: () => {
      if (snapshotResolved) return Promise.resolve(snapshotResolved);
      if (snapshotError) return Promise.reject(snapshotError);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Timed out waiting for Bridge SSE snapshot frame'));
        }, Math.min(10_000, auth.timeoutMs ?? 8_000));
        snapshotWaiters.push({
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          }
        });
      });
    },
    waitForStreamGrowth: (sourceEventId: string, timeoutMs = 5_000) => {
      if (seenGrowthSourceEventIds.has(sourceEventId)) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          const list = growthWaiters.get(sourceEventId);
          if (list) {
            growthWaiters.delete(sourceEventId);
          }
          resolve(false);
        }, timeoutMs);
        const existing = growthWaiters.get(sourceEventId) ?? [];
        existing.push((ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
        growthWaiters.set(sourceEventId, existing);
      });
    },
    close: () => {
      try {
        decompressor?.destroy();
      } catch {
        // Ignore close errors
      }
      try {
        res?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.socket?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.destroy();
      } catch {
        // ignore
      }
    }
  };
}

const workspacePushQueues = new Map<string, Promise<unknown>>();

function runSerializedForWorkspace<T>(workspaceRoot: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(workspaceRoot);
  const prev = workspacePushQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = next.finally(() => {
    if (workspacePushQueues.get(key) === cleanup) {
      workspacePushQueues.delete(key);
    }
  });
  workspacePushQueues.set(key, cleanup);
  return next;
}

function saveLocalRemoteSyncState(
  store: StreamStore,
  record: {
    bridgeUrl: string;
    tenantSlug: string;
    tenantId: string;
    primaryCategory: string;
    groupIds: Record<string, string>;
    repoId: string;
    repoSlug: string;
    lastPushedSeq: number;
    lastSyncedAt: string;
  }
): void {
  ensureDir(store.bridgeDir, 0o700);
  const filePath = path.join(store.bridgeDir, 'remote-sync.json');
  const lockPath = path.join(store.bridgeDir, '.remote-sync.lock');
  if (
    !isWritablePathConfinedToRoot(store.bridgeDir, filePath) ||
    !isWritablePathConfinedToRoot(store.bridgeDir, lockPath)
  ) {
    throw new Error(`Refusing to write remote-sync.json outside .numberone/bridge/: ${filePath}`);
  }
  withFileLockSync(lockPath, () => {
    const existing = readLocalRemoteSyncState(store);
    const monotonicSeq =
      existing && existing.bridgeUrl === record.bridgeUrl && existing.repoId === record.repoId
        ? Math.max(existing.lastPushedSeq, record.lastPushedSeq)
        : record.lastPushedSeq;
    atomicWriteJsonSync(filePath, { schemaVersion: 1, ...record, lastPushedSeq: monotonicSeq }, 0o600);
  });
}

function matchActiveTenantRecord(
  tenants: RemoteTenantSummary[],
  spec: { slug: string; name: string },
  cachedTenantId?: string
): RemoteTenantSummary | undefined {
  const active = tenants.filter((t) => t.status === 'active');
  if (cachedTenantId) {
    const byId = active.find((t) => t.tenantId === cachedTenantId);
    if (byId) return byId;
  }
  const byExactSlug = active.find((t) => t.slug === spec.slug);
  if (byExactSlug) return byExactSlug;
  const specSlugKey = canonicalizeBridgeSlug(spec.slug);
  if (specSlugKey) {
    const byCanonicalSlug = active.find((t) => canonicalizeBridgeSlug(t.slug) === specSlugKey);
    if (byCanonicalSlug) return byCanonicalSlug;
  }
  const specNameKey = normalizeEntityNameKey(spec.name);
  if (specNameKey) {
    const byName = active.find((t) => normalizeEntityNameKey(t.name) === specNameKey);
    if (byName) return byName;
  }
  return undefined;
}

function matchActiveGroupRecord(
  groups: RemoteGroupSummary[],
  spec: { slug: string; name: string },
  cachedGroupId?: string
): RemoteGroupSummary | undefined {
  const active = groups.filter((g) => g.status === 'active');
  if (cachedGroupId) {
    const byId = active.find((g) => g.groupId === cachedGroupId);
    if (byId) return byId;
  }
  const specSlugKey = canonicalizeBridgeSlug(spec.slug);
  if (specSlugKey === 'archived') {
    const archivedSys = active.find(
      (g) => g.systemCategory === 'archived' || canonicalizeBridgeSlug(g.slug) === 'archived'
    );
    if (archivedSys) return archivedSys;
  }
  const byExactSlug = active.find((g) => g.slug === spec.slug);
  if (byExactSlug) return byExactSlug;
  if (specSlugKey) {
    const byCanonicalSlug = active.find((g) => canonicalizeBridgeSlug(g.slug) === specSlugKey);
    if (byCanonicalSlug) return byCanonicalSlug;
  }
  const specNameKey = normalizeEntityNameKey(spec.name);
  if (specNameKey) {
    const byName = active.find((g) => normalizeEntityNameKey(g.name) === specNameKey);
    if (byName) return byName;
  }
  return undefined;
}

function matchRepoByStrongIdentity(
  candidates: RemoteRepoSummary[],
  spec: { workspaceId?: string; remoteUrl?: string },
  cachedRepoId?: string
): RemoteRepoSummary | undefined {
  const active = candidates.filter((r) => r.status === 'active');
  if (cachedRepoId) {
    const byId = active.find((r) => r.repoId === cachedRepoId);
    if (byId) return byId;
  }
  if (spec.workspaceId) {
    const byWorkspace = active.find((r) => r.workspaceId === spec.workspaceId);
    if (byWorkspace) return byWorkspace;
  }
  const remoteKey = normalizeRemoteUrlForMatch(spec.remoteUrl);
  if (remoteKey) {
    const byRemote = active.find((r) => normalizeRemoteUrlForMatch(r.remoteUrl) === remoteKey);
    if (byRemote) return byRemote;
  }
  return undefined;
}

function matchRepoWithinTenant(
  candidates: RemoteRepoSummary[],
  tenantId: string,
  spec: { slug: string; name: string; workspaceId?: string; remoteUrl?: string },
  preferredGroupId?: string,
  cachedRepoId?: string
): RemoteRepoSummary | undefined {
  const active = candidates.filter(
    (r) => r.status === 'active' && (!r.tenantId || r.tenantId === tenantId)
  );
  const strong = matchRepoByStrongIdentity(active, spec, cachedRepoId);
  if (strong) return strong;

  const targetRemoteKey = normalizeRemoteUrlForMatch(spec.remoteUrl);
  const targetSlugKey = canonicalizeBridgeSlug(spec.slug);
  const targetNameKey = normalizeEntityNameKey(spec.name);

  const hasConflictingIdentity = (r: RemoteRepoSummary): boolean => {
    if (spec.workspaceId && r.workspaceId && r.workspaceId !== spec.workspaceId) return true;
    const rRemoteKey = normalizeRemoteUrlForMatch(r.remoteUrl);
    if (targetRemoteKey && rRemoteKey && rRemoteKey !== targetRemoteKey) return true;
    return false;
  };

  if (preferredGroupId) {
    const byPrimaryExact = active.find(
      (r) => r.groupId === preferredGroupId && r.slug === spec.slug && !hasConflictingIdentity(r)
    );
    if (byPrimaryExact) return byPrimaryExact;
    const byPrimaryCanonical = active.find(
      (r) =>
        r.groupId === preferredGroupId &&
        !hasConflictingIdentity(r) &&
        (canonicalizeBridgeSlug(r.slug) === targetSlugKey ||
          (targetNameKey && normalizeEntityNameKey(r.name) === targetNameKey))
    );
    if (byPrimaryCanonical) return byPrimaryCanonical;
  }

  const byTenantExact = active.find((r) => r.slug === spec.slug && !hasConflictingIdentity(r));
  if (byTenantExact) return byTenantExact;

  return active.find(
    (r) =>
      !hasConflictingIdentity(r) &&
      (canonicalizeBridgeSlug(r.slug) === targetSlugKey ||
        (targetNameKey && normalizeEntityNameKey(r.name) === targetNameKey))
  );
}

/**
 * Auto-provisions a workspace's Tenant, Categories (Bridge Groups), and Repo Stream on a
 * remote/LAN `@shadow-software-platform/numberone-bridge` server from `.numberone/bridge/manifest.json`
 * and ships all hash-chained `.numberone/stream/events/*.json` records idempotently.
 */
export async function pushWorkspaceToRemoteBridge(
  workspaceRoot: string,
  options: RemoteBridgePushOptions = {},
  preloadedContext?: { actor?: RemoteBridgeActorInfo }
): Promise<RemoteBridgeProjectSyncResult> {
  return runSerializedForWorkspace(workspaceRoot, () =>
    pushWorkspaceToRemoteBridgeUnlocked(workspaceRoot, options, preloadedContext)
  );
}

async function pushWorkspaceToRemoteBridgeUnlocked(
  workspaceRoot: string,
  options: RemoteBridgePushOptions = {},
  preloadedContext?: { actor?: RemoteBridgeActorInfo }
): Promise<RemoteBridgeProjectSyncResult> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const store = new StreamStore(resolvedRoot);
  if (!store.isInitialized()) {
    throw new Error(`Workspace is not initialized at ${resolvedRoot}. Run \`n1 attach\` first.`);
  }
  const config = store.readConfig();
  if (!config) {
    throw new Error(`Unable to read .numberone/config.json in ${resolvedRoot}.`);
  }

  let manifest = readBridgeBootstrapManifest(store);
  if (!manifest) {
    manifest = options.dryRun
      ? buildBridgeBootstrapManifest(store, config)
      : writeBridgeBootstrapManifest(store, config).manifest;
  }

  const bridgeUrl = resolveTargetBridgeUrl(options.bridgeUrl, manifest, options.profileDir);
  const boot = manifest.bridgeBootstrap;
  const warnings: string[] = [];

  const localEvents = store.readAllEvents();
  const validLocalEvents: StreamEvent[] = [];
  for (const ev of localEvents) {
    if (store.computeEventHash(ev) !== ev.hash) {
      warnings.push(`Skipped locally tampered event seq #${ev.seq} (${ev.id}).`);
      continue;
    }
    validLocalEvents.push(ev);
  }

  const result: RemoteBridgeProjectSyncResult = {
    workspaceRoot: resolvedRoot,
    workspaceId: config.workspaceId,
    workspaceName: config.workspaceName,
    ok: false,
    tenantSlug: boot.tenant.slug,
    tenantId: null,
    tenantCreated: false,
    primaryCategory: boot.repo.groupSlug,
    categories: boot.groups.map((g) => g.slug),
    groupIds: {},
    groupsCreated: [],
    repoSlug: boot.repo.slug,
    repoId: null,
    repoCreated: false,
    localEventsTotal: validLocalEvents.length,
    eventsAttempted: 0,
    eventsAccepted: 0,
    eventsDuplicate: 0,
    eventsSkippedUnsupported: 0,
    remoteTotalEvents: 0,
    remoteLastSourceSeq: 0,
    remoteChainIntegrity: null,
    remoteActivityStatus: null,
    inAggregations: false,
    inSseSnapshot: false,
    liveProbeEventId: null,
    liveProbeReceivedViaSse: null,
    warnings
  };

  try {
    const actor =
      preloadedContext?.actor ?? (await fetchRemoteBridgeActor(bridgeUrl, options));
    const effectiveOwnerId = (desiredOwnerId: string): string =>
      actor.isSystemAdmin ? desiredOwnerId : actor.principalId;

    const rawCached = readLocalRemoteSyncState(store);
    const activeCached = rawCached && rawCached.bridgeUrl === bridgeUrl ? rawCached : null;

    // 1. Fetch active tenants & global accessible active repos upfront to prevent cross-tenant duplicates
    const tenantsRes = await bridgeApiRequest<{ tenants?: RemoteTenantSummary[] }>(
      bridgeUrl,
      '/api/v1/tenants',
      { auth: options }
    );
    if (tenantsRes.status !== 200 || !tenantsRes.data) {
      throw new Error(
        `Failed listing tenants (${extractApiErrorMessage(tenantsRes.status, tenantsRes.data, tenantsRes.rawText)})`
      );
    }

    const activeTenants = (tenantsRes.data.tenants ?? []).filter((t) => t.status === 'active');
    const activeTenantById = new Map<string, RemoteTenantSummary>(
      activeTenants.map((t) => [t.tenantId, t])
    );

    const fetchGlobalActiveRepos = async (
      tenantMap: Map<string, RemoteTenantSummary>
    ): Promise<RemoteRepoSummary[]> => {
      const globalReposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
        bridgeUrl,
        '/api/v1/repos?compact=true',
        { auth: options }
      );
      if (globalReposRes.status === 200 && globalReposRes.data) {
        return (globalReposRes.data.repos ?? []).filter(
          (r) => r.status === 'active' && tenantMap.has(r.tenantId)
        );
      }
      return [];
    };

    const globalActiveRepos = await fetchGlobalActiveRepos(activeTenantById);

    const syncGroupBindingsFromList = (activeGroups: RemoteGroupSummary[]): void => {
      for (const groupSpec of boot.groups) {
        const cachedGroupId =
          activeCached &&
          isSafeRecordKey(groupSpec.slug) &&
          Object.prototype.hasOwnProperty.call(activeCached.groupIds, groupSpec.slug)
            ? activeCached.groupIds[groupSpec.slug]
            : undefined;
        const matched = matchActiveGroupRecord(activeGroups, groupSpec, cachedGroupId);
        if (matched) {
          if (isSafeRecordKey(groupSpec.slug)) result.groupIds[groupSpec.slug] = matched.groupId;
          if (isSafeRecordKey(matched.slug)) result.groupIds[matched.slug] = matched.groupId;
        }
      }
    };

    let tenant: RemoteTenantSummary | undefined;
    let repo: RemoteRepoSummary | undefined;

    // 1a. Cross-tenant strong-identity adoption: if this repo already exists in ANY active tenant
    //     (matched by cached repoId, workspaceId, or normalized remoteUrl), adopt it directly so we
    //     NEVER create a duplicate tenant, duplicate stream, or resurrect deleted categories!
    const adoptedGlobalRepo = matchRepoByStrongIdentity(
      globalActiveRepos,
      boot.repo,
      activeCached?.repoId
    );
    if (adoptedGlobalRepo) {
      const ownerTenant = activeTenantById.get(adoptedGlobalRepo.tenantId);
      if (ownerTenant) {
        tenant = ownerTenant;
        repo = adoptedGlobalRepo;
        result.tenantId = tenant.tenantId;
        result.tenantSlug = tenant.slug;
        result.repoId = repo.repoId;
        result.repoSlug = repo.slug;

        const adoptedGroupsRes = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
          bridgeUrl,
          `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
          { auth: options }
        );
        if (adoptedGroupsRes.status === 200 && adoptedGroupsRes.data) {
          const activeGroups = (adoptedGroupsRes.data.groups ?? []).filter((g) => g.status === 'active');
          syncGroupBindingsFromList(activeGroups);
          const currentGroup = activeGroups.find((g) => g.groupId === repo!.groupId);
          if (currentGroup) {
            result.primaryCategory = currentGroup.slug;
            if (isSafeRecordKey(currentGroup.slug)) {
              result.groupIds[currentGroup.slug] = currentGroup.groupId;
            }
          }
        }
      }
    }

    // 1b. If not already matched cross-tenant, resolve or auto-create Tenant using cached ID,
    //     exact slug, canonical slug, and normalized display name.
    if (!tenant) {
      tenant = matchActiveTenantRecord(activeTenants, boot.tenant, activeCached?.tenantId);
    }

    if (!tenant) {
      if (options.dryRun) {
        warnings.push(`Dry-run: would auto-create tenant "${boot.tenant.slug}".`);
        result.ok = true;
        return result;
      }
      if (!boot.autoCreateTenant) {
        throw new Error(
          `Tenant "${boot.tenant.slug}" does not exist on Bridge and autoCreateTenant is disabled.`
        );
      }
      const tenantSlugOut = sanitizeBridgeSlug(boot.tenant.slug, 'default')!;
      const createTenantRes = await bridgeApiRequest<{ tenant?: RemoteTenantSummary }>(
        bridgeUrl,
        '/api/v1/tenants',
        {
          method: 'POST',
          auth: options,
          body: {
            slug: tenantSlugOut,
            name: sanitizeBridgeText(boot.tenant.name, 120) || tenantSlugOut,
            description: sanitizeBridgeText(boot.tenant.description, 500),
            ownerId: sanitizeBridgePrincipal(effectiveOwnerId(boot.tenant.ownerId))
          }
        }
      );
      if (createTenantRes.status === 201 && createTenantRes.data?.tenant) {
        tenant = createTenantRes.data.tenant;
        result.tenantCreated = true;
        activeTenantById.set(tenant.tenantId, tenant);
      } else if (createTenantRes.status === 409) {
        // Concurrent creator or canonical slug/name collision won; re-fetch and run full matcher
        const refetch = await bridgeApiRequest<{ tenants?: RemoteTenantSummary[] }>(
          bridgeUrl,
          '/api/v1/tenants',
          { auth: options }
        );
        const refetchedActive = (refetch.data?.tenants ?? []).filter((t) => t.status === 'active');
        for (const t of refetchedActive) activeTenantById.set(t.tenantId, t);
        tenant = matchActiveTenantRecord(refetchedActive, boot.tenant, activeCached?.tenantId);
      } else {
        throw new Error(
          `Failed auto-creating tenant "${boot.tenant.slug}" (${extractApiErrorMessage(
            createTenantRes.status,
            createTenantRes.data,
            createTenantRes.rawText
          )})`
        );
      }
    }

    if (!tenant) {
      throw new Error(`Unable to resolve tenant "${boot.tenant.slug}" on Bridge.`);
    }
    result.tenantId = tenant.tenantId;
    result.tenantSlug = tenant.slug;

    // 2. If repo wasn't already adopted globally, inspect tenant groups & existing repos BEFORE
    //    creating any missing categories so moving a stream & deleting old categories never resurrects them!
    if (!repo) {
      const groupsRes = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
        bridgeUrl,
        `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
        { auth: options }
      );
      if (groupsRes.status !== 200 || !groupsRes.data) {
        throw new Error(
          `Failed listing groups for tenant "${tenant.slug}" (${extractApiErrorMessage(
            groupsRes.status,
            groupsRes.data,
            groupsRes.rawText
          )})`
        );
      }

      let activeGroups = (groupsRes.data.groups ?? []).filter((g) => g.status === 'active');
      syncGroupBindingsFromList(activeGroups);

      const listTenantCandidateRepos = async (fallbackGroupId?: string): Promise<RemoteRepoSummary[]> => {
        const tenantReposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
          bridgeUrl,
          `/api/v1/repos?tenantId=${encodeURIComponent(tenant!.tenantId)}&compact=true`,
          { auth: options }
        );
        if (tenantReposRes.status === 200 && tenantReposRes.data) {
          return tenantReposRes.data.repos ?? [];
        }
        if (tenantReposRes.status !== 404) {
          throw new Error(
            `Failed listing repos in tenant "${tenant!.slug}" (${extractApiErrorMessage(
              tenantReposRes.status,
              tenantReposRes.data,
              tenantReposRes.rawText
            )})`
          );
        }
        if (!fallbackGroupId) return [];
        const groupReposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
          bridgeUrl,
          `/api/v1/groups/${encodeURIComponent(fallbackGroupId)}/repos?compact=true`,
          { auth: options }
        );
        if (groupReposRes.status !== 200 || !groupReposRes.data) {
          throw new Error(
            `Failed listing repos in group "${boot.repo.groupSlug}" (${extractApiErrorMessage(
              groupReposRes.status,
              groupReposRes.data,
              groupReposRes.rawText
            )})`
          );
        }
        return groupReposRes.data.repos ?? [];
      };

      const preExistingPrimaryGroupId =
        isSafeRecordKey(boot.repo.groupSlug) &&
        Object.prototype.hasOwnProperty.call(result.groupIds, boot.repo.groupSlug)
          ? result.groupIds[boot.repo.groupSlug]
          : undefined;

      repo = matchRepoWithinTenant(
        await listTenantCandidateRepos(preExistingPrimaryGroupId),
        tenant.tenantId,
        boot.repo,
        preExistingPrimaryGroupId,
        activeCached?.repoId
      );

      if (repo) {
        const currentGroup = activeGroups.find((g) => g.groupId === repo!.groupId);
        if (currentGroup) {
          result.primaryCategory = currentGroup.slug;
          if (isSafeRecordKey(currentGroup.slug)) {
            result.groupIds[currentGroup.slug] = currentGroup.groupId;
          }
        }
      } else {
        // 2b. Repo does not exist yet — provision required Categories (Bridge Groups) idempotently
        for (const groupSpec of boot.groups) {
          const cachedGroupId =
            activeCached &&
            isSafeRecordKey(groupSpec.slug) &&
            Object.prototype.hasOwnProperty.call(activeCached.groupIds, groupSpec.slug)
              ? activeCached.groupIds[groupSpec.slug]
              : undefined;
          let group = matchActiveGroupRecord(activeGroups, groupSpec, cachedGroupId);
          if (!group) {
            if (options.dryRun) {
              warnings.push(`Dry-run: would auto-create group "${groupSpec.slug}".`);
              continue;
            }
            if (!boot.autoCreateGroups) {
              throw new Error(
                `Group "${groupSpec.slug}" does not exist in tenant "${tenant.slug}" and autoCreateGroups is disabled.`
              );
            }
            const groupSlugOut = sanitizeBridgeSlug(groupSpec.slug, 'general')!;
            const createGroupRes = await bridgeApiRequest<{ group?: RemoteGroupSummary }>(
              bridgeUrl,
              `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
              {
                method: 'POST',
                auth: options,
                body: {
                  slug: groupSlugOut,
                  name: sanitizeBridgeText(groupSpec.name, 120) || groupSlugOut,
                  description: sanitizeBridgeText(groupSpec.description, 500),
                  ownerId: sanitizeBridgePrincipal(effectiveOwnerId(groupSpec.ownerId))
                }
              }
            );
            if (createGroupRes.status === 201 && createGroupRes.data?.group) {
              group = createGroupRes.data.group;
              result.groupsCreated.push(group.slug);
              activeGroups.push(group);
            } else if (createGroupRes.status === 409) {
              const refetch = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
                bridgeUrl,
                `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
                { auth: options }
              );
              activeGroups = (refetch.data?.groups ?? []).filter((g) => g.status === 'active');
              group = matchActiveGroupRecord(activeGroups, groupSpec, cachedGroupId);
            } else {
              throw new Error(
                `Failed auto-creating group "${groupSpec.slug}" (${extractApiErrorMessage(
                  createGroupRes.status,
                  createGroupRes.data,
                  createGroupRes.rawText
                )})`
              );
            }
          }
          if (group) {
            if (isSafeRecordKey(groupSpec.slug)) result.groupIds[groupSpec.slug] = group.groupId;
            if (isSafeRecordKey(group.slug)) result.groupIds[group.slug] = group.groupId;
          }
        }

        const primaryGroupId =
          isSafeRecordKey(boot.repo.groupSlug) &&
          Object.prototype.hasOwnProperty.call(result.groupIds, boot.repo.groupSlug)
            ? result.groupIds[boot.repo.groupSlug]
            : undefined;
        if (!primaryGroupId) {
          if (options.dryRun) {
            result.ok = true;
            return result;
          }
          throw new Error(
            `Primary category/group "${boot.repo.groupSlug}" could not be provisioned in tenant "${tenant.slug}".`
          );
        }

        // Re-check tenant repos once primary group is ready (handles legacy Bridges without GET /api/v1/repos?tenantId=)
        if (!preExistingPrimaryGroupId) {
          repo = matchRepoWithinTenant(
            await listTenantCandidateRepos(primaryGroupId),
            tenant.tenantId,
            boot.repo,
            primaryGroupId,
            activeCached?.repoId
          );
        }

        if (!repo) {
          if (options.dryRun) {
            warnings.push(
              `Dry-run: would register repo "${boot.repo.slug}" in group "${boot.repo.groupSlug}".`
            );
            result.ok = true;
            return result;
          }
          if (!boot.autoRegisterRepo) {
            throw new Error(
              `Repo "${boot.repo.slug}" is not registered in group "${boot.repo.groupSlug}" and autoRegisterRepo is disabled.`
            );
          }
          const repoSlugOut = sanitizeBridgeSlug(boot.repo.slug, 'workspace')!;
          const repoWorkspaceIdOut = sanitizeBridgeId(boot.repo.workspaceId, 120);
          const repoRemoteUrlOut = sanitizeBridgeRemoteUrl(boot.repo.remoteUrl);
          const repoTagsOut = (boot.repo.tags ?? [])
            .map((t) => sanitizeBridgeText(t, 40).toLowerCase())
            .filter(Boolean)
            .slice(0, 24);
          const createRepoRes = await bridgeApiRequest<{ repo?: RemoteRepoSummary }>(
            bridgeUrl,
            `/api/v1/groups/${encodeURIComponent(primaryGroupId)}/repos`,
            {
              method: 'POST',
              auth: options,
              body: {
                slug: repoSlugOut,
                name: sanitizeBridgeText(boot.repo.name, 120) || repoSlugOut,
                description: sanitizeBridgeText(boot.repo.description, 500),
                ownerId: sanitizeBridgePrincipal(effectiveOwnerId(boot.repo.ownerId)),
                ...(repoWorkspaceIdOut ? { workspaceId: repoWorkspaceIdOut } : {}),
                defaultBranch: sanitizeBridgeBranch(boot.repo.defaultBranch, 'main'),
                ...(repoRemoteUrlOut ? { remoteUrl: repoRemoteUrlOut } : {}),
                tags: repoTagsOut
              }
            }
          );
          if (createRepoRes.status === 201 && createRepoRes.data?.repo) {
            repo = createRepoRes.data.repo;
            result.repoCreated = true;
          } else if (createRepoRes.status === 409) {
            // Re-fetch both global active repos (cross-tenant workspaceId/remoteUrl conflict) and tenant repos
            const refreshedTenantsRes = await bridgeApiRequest<{ tenants?: RemoteTenantSummary[] }>(
              bridgeUrl,
              '/api/v1/tenants',
              { auth: options }
            );
            if (refreshedTenantsRes.status === 200 && refreshedTenantsRes.data) {
              for (const t of refreshedTenantsRes.data.tenants ?? []) {
                if (t.status === 'active') activeTenantById.set(t.tenantId, t);
              }
            }
            const refreshedGlobal = await fetchGlobalActiveRepos(activeTenantById);
            const crossWinner = matchRepoByStrongIdentity(
              refreshedGlobal,
              boot.repo,
              activeCached?.repoId
            );
            if (crossWinner && activeTenantById.has(crossWinner.tenantId)) {
              tenant = activeTenantById.get(crossWinner.tenantId)!;
              repo = crossWinner;
              result.tenantId = tenant.tenantId;
              result.tenantSlug = tenant.slug;
              result.groupIds = {};
              const winnerGroupsRes = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
                bridgeUrl,
                `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
                { auth: options }
              );
              if (winnerGroupsRes.status === 200 && winnerGroupsRes.data) {
                const winnerGroups = (winnerGroupsRes.data.groups ?? []).filter(
                  (g) => g.status === 'active'
                );
                syncGroupBindingsFromList(winnerGroups);
                const currentGroup = winnerGroups.find((g) => g.groupId === repo!.groupId);
                if (currentGroup) {
                  result.primaryCategory = currentGroup.slug;
                  if (isSafeRecordKey(currentGroup.slug)) {
                    result.groupIds[currentGroup.slug] = currentGroup.groupId;
                  }
                }
              }
            } else {
              repo = matchRepoWithinTenant(
                await listTenantCandidateRepos(primaryGroupId),
                tenant.tenantId,
                boot.repo,
                primaryGroupId,
                activeCached?.repoId
              );
            }
          } else {
            throw new Error(
              `Failed auto-registering repo "${boot.repo.slug}" (${extractApiErrorMessage(
                createRepoRes.status,
                createRepoRes.data,
                createRepoRes.rawText
              )})`
            );
          }
        }
      }
    }

    if (!repo) {
      throw new Error(`Unable to resolve repo "${boot.repo.slug}" on Bridge.`);
    }
    result.repoId = repo.repoId;
    result.repoSlug = repo.slug;

    // 4. Ship unseen local stream events in bounded batches
    const remoteLastSeqBefore = repo.metrics?.lastSourceSeq ?? 0;
    const batchSize = Math.max(1, Math.min(500, Math.floor(options.batchSize ?? 200)));

    if (!options.dryRun && !options.provisionOnly) {
      const toShip = validLocalEvents.filter((ev) => ev.seq > remoteLastSeqBefore);
      result.eventsAttempted = toShip.length;

      const shipBatch = async (events: StreamEvent[]) => {
        if (events.length === 0) return;
        const ingestRes = await bridgeApiRequest<{
          acceptedCount?: number;
          duplicateCount?: number;
        }>(bridgeUrl, `/api/v1/repos/${encodeURIComponent(repo!.repoId)}/streams/events`, {
          method: 'POST',
          auth: options,
          body: { events }
        });

        if (ingestRes.status >= 200 && ingestRes.status < 300) {
          result.eventsAccepted += ingestRes.data?.acceptedCount ?? events.length;
          result.eventsDuplicate += ingestRes.data?.duplicateCount ?? 0;
          return;
        }

        // Graceful fallback if target Bridge runs an older schema that doesn't accept v1.1/v1.2 event types yet
        if (ingestRes.status === 400) {
          const supported = events.filter((ev) => BRIDGE_CORE_EVENT_TYPES.has(ev.type));
          const unsupported = events.filter((ev) => !BRIDGE_CORE_EVENT_TYPES.has(ev.type));
          if (unsupported.length > 0) {
            result.eventsSkippedUnsupported += unsupported.length;
            const typesList = Array.from(new Set(unsupported.map((e) => e.type))).join(', ');
            warnings.push(
              `Bridge rejected ${unsupported.length} newer event(s) (${typesList}); shipped ${supported.length} core event(s). Upgrade numberone-bridge to ingest all v1.2 event types.`
            );
            if (supported.length > 0) {
              const retryRes = await bridgeApiRequest<{
                acceptedCount?: number;
                duplicateCount?: number;
              }>(bridgeUrl, `/api/v1/repos/${encodeURIComponent(repo!.repoId)}/streams/events`, {
                method: 'POST',
                auth: options,
                body: { events: supported }
              });
              if (retryRes.status >= 200 && retryRes.status < 300) {
                result.eventsAccepted += retryRes.data?.acceptedCount ?? supported.length;
                result.eventsDuplicate += retryRes.data?.duplicateCount ?? 0;
                return;
              }
              throw new Error(
                `Failed shipping core events (${extractApiErrorMessage(
                  retryRes.status,
                  retryRes.data,
                  retryRes.rawText
                )})`
              );
            }
            return;
          }
        }

        throw new Error(
          `Failed ingesting stream events (${extractApiErrorMessage(
            ingestRes.status,
            ingestRes.data,
            ingestRes.rawText
          )})`
        );
      };

      const eventBatches = splitEventBatchesBySize(toShip, batchSize, getBridgeMaxBatchBytes());
      for (const batch of eventBatches) {
        await shipBatch(batch);
      }
    }

    // 5. Read back authoritative remote repo metrics to verify delivery & chain integrity
    const verifyRes = await bridgeApiRequest<{ repo?: RemoteRepoSummary }>(
      bridgeUrl,
      `/api/v1/repos/${encodeURIComponent(repo.repoId)}`,
      { auth: options }
    );
    if (verifyRes.status === 200 && verifyRes.data?.repo) {
      const m = verifyRes.data.repo.metrics ?? {};
      result.remoteTotalEvents = m.totalEvents ?? 0;
      result.remoteLastSourceSeq = m.lastSourceSeq ?? 0;
      result.remoteChainIntegrity = m.chainIntegrity ?? null;
      result.remoteActivityStatus = m.activityStatus ?? null;
    }

    if (!options.dryRun) {
      try {
        saveLocalRemoteSyncState(store, {
          bridgeUrl,
          tenantSlug: tenant.slug,
          tenantId: tenant.tenantId,
          primaryCategory: result.primaryCategory,
          groupIds: result.groupIds,
          repoId: repo.repoId,
          repoSlug: repo.slug,
          lastPushedSeq: result.remoteLastSourceSeq,
          lastSyncedAt: new Date().toISOString()
        });
      } catch {
        // Non-fatal local pointer write
      }
    }

    const expectedEventsDelivered =
      options.dryRun ||
      options.provisionOnly ||
      validLocalEvents.length === 0 ||
      result.remoteTotalEvents > 0;
    const chainHealthy =
      result.remoteChainIntegrity === null ||
      result.remoteChainIntegrity === 'verified' ||
      result.remoteChainIntegrity === 'empty' ||
      (result.eventsSkippedUnsupported > 0 && result.remoteChainIntegrity === 'gap_detected');

    result.ok = Boolean(expectedEventsDelivered && chainHealthy);
    if (!chainHealthy) {
      result.error = `Remote stream chain integrity is "${result.remoteChainIntegrity}" (expected "verified").`;
    }
    return result;
  } catch (err) {
    result.ok = false;
    result.error = redactSecrets(err instanceof Error ? err.message : String(err));
    return result;
  }
}

/**
 * Discovers all Number One projects across workspaces / project directories, auto-provisions
 * their Tenants, Categories (Bridge Groups), and Repo Streams on a LAN or remote NumberOne Bridge,
 * ships stream events, verifies aggregations and live SSE snapshot delivery, and optionally runs
 * a real-time `stream.growth` SSE probe.
 */
export async function verifyMultiProjectBridgeFlow(
  options: BridgeFleetFlowOptions
): Promise<BridgeFleetFlowReport> {
  const checkedAt = new Date().toISOString();
  const discovered = discoverNumberOneWorkspaces({
    workspaces: options.workspaces,
    projectsDirs: options.projectsDirs,
    maxDepth: options.maxDepth,
    maxWorkspaces: options.maxWorkspaces
  });

  // Resolve target bridge URL from explicit flag, env, or first workspace's manifest
  let firstManifest: BridgeBootstrapManifest | null = null;
  if (discovered.length > 0) {
    const firstStore = new StreamStore(discovered[0]!);
    firstManifest = readBridgeBootstrapManifest(firstStore);
  }
  const bridgeUrl = resolveTargetBridgeUrl(options.bridgeUrl, firstManifest, options.profileDir);

  const report: BridgeFleetFlowReport = {
    ok: false,
    bridgeUrl,
    bridgeHealth: null,
    actor: null,
    sseSnapshotVerified: false,
    sseVisibleStreamCount: 0,
    liveProbeVerified: options.liveProbe ? false : null,
    discoveredProjectsCount: discovered.length,
    syncedProjectsCount: 0,
    failedProjectsCount: 0,
    totals: {
      tenantsProvisioned: 0,
      groupsProvisioned: 0,
      reposRegistered: 0,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      localEventsTotal: 0,
      remoteEventsTotal: 0
    },
    projects: [],
    errors: [],
    checkedAt
  };

  try {
    report.bridgeHealth = await fetchRemoteBridgeHealth(bridgeUrl, options);
    if (!report.bridgeHealth.ok) {
      report.errors.push(`Bridge health status is "${report.bridgeHealth.status}" (expected "ok").`);
    }
    report.actor = await fetchRemoteBridgeActor(bridgeUrl, options);
  } catch (err) {
    report.errors.push(redactSecrets(err instanceof Error ? err.message : String(err)));
    return report;
  }

  if (discovered.length === 0) {
    report.errors.push(
      'No initialized Number One (.numberone/) projects found. Pass --projects-dir <dir> or --project <path>, or run `n1 attach` first.'
    );
    return report;
  }

  // 1. Push / auto-provision every discovered project
  for (const wsPath of discovered) {
    const projRes = await pushWorkspaceToRemoteBridge(
      wsPath,
      {
        ...options,
        bridgeUrl,
        provisionOnly: options.noPush === true
      },
      { actor: report.actor }
    );
    report.projects.push(projRes);
    if (projRes.tenantCreated) report.totals.tenantsProvisioned += 1;
    report.totals.groupsProvisioned += projRes.groupsCreated.length;
    if (projRes.repoCreated) report.totals.reposRegistered += 1;
    report.totals.eventsAccepted += projRes.eventsAccepted;
    report.totals.eventsDuplicate += projRes.eventsDuplicate;
    report.totals.localEventsTotal += projRes.localEventsTotal;
    report.totals.remoteEventsTotal += projRes.remoteTotalEvents;
  }

  // 2. Verify every synced project appears in GET /api/v1/aggregations?groupBy=tenant
  try {
    const aggRes = await bridgeApiRequest<{
      buckets?: Array<{
        streams?: Array<{ repoId?: string }>;
        subgroups?: Array<{ streams?: Array<{ repoId?: string }> }>;
      }>;
    }>(bridgeUrl, '/api/v1/aggregations?groupBy=tenant&compact=true', { auth: options });

    if (aggRes.status === 200 && aggRes.data && Array.isArray(aggRes.data.buckets)) {
      const aggRepoIds = new Set<string>();
      for (const b of aggRes.data.buckets) {
        for (const s of b.streams ?? []) {
          if (s.repoId) aggRepoIds.add(s.repoId);
        }
        for (const sg of b.subgroups ?? []) {
          for (const s of sg.streams ?? []) {
            if (s.repoId) aggRepoIds.add(s.repoId);
          }
        }
      }
      for (const p of report.projects) {
        if (p.repoId && aggRepoIds.has(p.repoId)) {
          p.inAggregations = true;
        }
      }
    } else {
      report.errors.push(
        `Failed reading Bridge aggregations (${extractApiErrorMessage(aggRes.status, aggRes.data, aggRes.rawText)})`
      );
    }
  } catch (err) {
    report.errors.push(`Aggregations verification error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  }

  // 3. Verify live SSE control-plane snapshot (+ optional real-time stream.growth probe!)
  let sseHandle: SseCheckHandle | null = null;
  try {
    sseHandle = openRemoteBridgeSseCheck(bridgeUrl, options);
    const snap = await sseHandle.waitForSnapshot();
    report.sseSnapshotVerified = true;
    report.sseVisibleStreamCount = snap.repoIds.size;

    for (const p of report.projects) {
      if (p.repoId && snap.repoIds.has(p.repoId)) {
        p.inSseSnapshot = true;
      }
    }

    if (options.liveProbe && !options.dryRun && !options.noPush) {
      let allProbesOk = true;
      for (const p of report.projects) {
        if (!p.ok || !p.repoId) {
          allProbesOk = false;
          continue;
        }
        const store = new StreamStore(p.workspaceRoot);
        const probeEv = store.append({
          type: 'sync.pushed',
          actor: { kind: 'numberone', id: 'numberone', name: 'Number One' },
          harness: 'bridge-flow-probe',
          summary: `Live flow probe to NumberOne Bridge (${p.tenantSlug}/${p.primaryCategory}/${p.repoSlug})`,
          tags: ['bridge-probe', `tenant:${p.tenantSlug}`, `category:${p.primaryCategory}`],
          payload: {
            bridgeUrl,
            tenantSlug: p.tenantSlug,
            primaryCategory: p.primaryCategory,
            repoId: p.repoId
          }
        });
        p.liveProbeEventId = probeEv.id;
        const ingestRes = await bridgeApiRequest<{ acceptedCount?: number }>(
          bridgeUrl,
          `/api/v1/repos/${encodeURIComponent(p.repoId)}/streams/events`,
          {
            method: 'POST',
            auth: options,
            body: { events: [probeEv] }
          }
        );
        if (ingestRes.status >= 200 && ingestRes.status < 300) {
          p.eventsAccepted += ingestRes.data?.acceptedCount ?? 1;
          p.localEventsTotal += 1;
          p.remoteTotalEvents += 1;
          p.remoteLastSourceSeq = Math.max(p.remoteLastSourceSeq, probeEv.seq);
          const gotSse = await sseHandle.waitForStreamGrowth(probeEv.id, 5_000);
          p.liveProbeReceivedViaSse = gotSse;
          if (!gotSse) {
            allProbesOk = false;
            p.ok = false;
            p.error = 'Live probe event was ingested, but SSE stream.growth frame did not arrive within timeout.';
          }
        } else {
          allProbesOk = false;
          p.liveProbeReceivedViaSse = false;
          p.ok = false;
          p.error = `Live probe ingest failed (${extractApiErrorMessage(ingestRes.status, ingestRes.data, ingestRes.rawText)})`;
        }
      }
      report.liveProbeVerified = allProbesOk;
    }
  } catch (err) {
    report.errors.push(`SSE verification error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  } finally {
    sseHandle?.close();
  }

  for (const p of report.projects) {
    if (!options.dryRun && p.ok && (!p.inAggregations || !p.inSseSnapshot)) {
      p.ok = false;
      p.error = `Stream "${p.repoSlug}" was not visible in Bridge aggregations/SSE snapshot.`;
    }
    if (p.ok) report.syncedProjectsCount += 1;
    else report.failedProjectsCount += 1;
  }

  report.ok =
    report.errors.length === 0 &&
    Boolean(report.bridgeHealth?.ok) &&
    report.sseSnapshotVerified &&
    report.failedProjectsCount === 0 &&
    report.syncedProjectsCount === report.projects.length &&
    (report.liveProbeVerified === null || report.liveProbeVerified === true);

  return report;
}

export interface LocalRemoteSyncState {
  schemaVersion: 1;
  bridgeUrl: string;
  tenantSlug: string;
  tenantId: string;
  primaryCategory: string;
  groupIds: Record<string, string>;
  repoId: string;
  repoSlug: string;
  lastPushedSeq: number;
  lastSyncedAt: string;
}

export interface RemoteIncrementalPushResult {
  attempted: boolean;
  ok: boolean;
  bridgeUrl: string | null;
  repoId: string | null;
  eventsAccepted: number;
  eventsDuplicate: number;
  lastPushedSeq: number;
  usedIncrementalFastPath: boolean;
  skippedReason?: string;
  error?: string;
}

export function readLocalRemoteSyncState(store: StreamStore): LocalRemoteSyncState | null {
  const filePath = path.join(store.bridgeDir, 'remote-sync.json');
  const raw = readJsonSafe<Partial<LocalRemoteSyncState>>(filePath, 64_000, store.bridgeDir);
  if (
    !raw ||
    raw.schemaVersion !== 1 ||
    typeof raw.bridgeUrl !== 'string' ||
    typeof raw.repoId !== 'string' ||
    typeof raw.tenantId !== 'string' ||
    typeof raw.lastPushedSeq !== 'number' ||
    !Number.isFinite(raw.lastPushedSeq)
  ) {
    return null;
  }
  let cleanBridgeUrl: string | undefined;
  try {
    cleanBridgeUrl = sanitizeBridgeRemoteUrl(raw.bridgeUrl);
  } catch {
    return null;
  }
  const cleanRepoId = sanitizeBridgeId(raw.repoId, 128);
  const cleanTenantId = sanitizeBridgeId(raw.tenantId, 128);
  if (!cleanBridgeUrl || !cleanRepoId || !cleanTenantId) {
    return null;
  }
  const cleanGroupIds: Record<string, string> = {};
  if (raw.groupIds && typeof raw.groupIds === 'object' && !Array.isArray(raw.groupIds)) {
    for (const [k, v] of Object.entries(raw.groupIds)) {
      const cleanKey = sanitizeBridgeSlug(k);
      const cleanVal = sanitizeBridgeId(v, 128);
      if (cleanKey && cleanVal && isSafeRecordKey(cleanKey)) {
        cleanGroupIds[cleanKey] = cleanVal;
      }
    }
  }
  return {
    schemaVersion: 1,
    bridgeUrl: stripTrailingSlashes(cleanBridgeUrl),
    tenantSlug: sanitizeBridgeSlug(raw.tenantSlug, 'default') ?? 'default',
    tenantId: cleanTenantId,
    primaryCategory: sanitizeBridgeSlug(raw.primaryCategory, 'general') ?? 'general',
    groupIds: cleanGroupIds,
    repoId: cleanRepoId,
    repoSlug: sanitizeBridgeSlug(raw.repoSlug, 'workspace') ?? 'workspace',
    lastPushedSeq: Math.max(0, Math.floor(raw.lastPushedSeq)),
    lastSyncedAt:
      typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt.length <= 64
        ? filterToAlphabet(raw.lastSyncedAt, '0123456789T:-.Z+', 64) || new Date(0).toISOString()
        : new Date(0).toISOString()
  };
}

/**
 * Ships newly appended stream events (`seq > lastPushedSeq`) to a configured remote/LAN
 * `@shadow-software-platform/numberone-bridge` using the cached `.numberone/bridge/remote-sync.json`
 * binding for O(delta) latency, falling back transparently to full auto-provisioning on first push
 * or if the remote repo mapping changed.
 */
export async function pushIncrementalToRemoteBridge(
  workspaceRoot: string,
  options: RemoteBridgePushOptions = {}
): Promise<RemoteIncrementalPushResult> {
  return runSerializedForWorkspace(workspaceRoot, () =>
    pushIncrementalToRemoteBridgeUnlocked(workspaceRoot, options)
  );
}

async function pushIncrementalToRemoteBridgeUnlocked(
  workspaceRoot: string,
  options: RemoteBridgePushOptions = {}
): Promise<RemoteIncrementalPushResult> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const store = new StreamStore(resolvedRoot);
  if (!store.isInitialized()) {
    return {
      attempted: false,
      ok: false,
      bridgeUrl: null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      skippedReason: 'workspace-not-initialized'
    };
  }

  const config = store.readConfig();
  const manifest = readBridgeBootstrapManifest(store);
  const storedDefaultUrl = resolveStoredBridgeAuth({ profileDir: options.profileDir }).bridgeUrl;
  const rawCandidate =
    options.bridgeUrl?.trim() ||
    process.env.N1_BRIDGE_URL?.trim() ||
    config?.bridge?.remoteUrl?.trim() ||
    manifest?.bridgeBootstrap.bridgeUrl ||
    storedDefaultUrl ||
    undefined;

  if (!rawCandidate) {
    return {
      attempted: false,
      ok: false,
      bridgeUrl: null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      skippedReason: 'no-remote-bridge-url'
    };
  }

  const normalizedUrl = normalizeBridgeUrl(rawCandidate);
  if (!normalizedUrl) {
    return {
      attempted: false,
      ok: false,
      bridgeUrl: null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      error: 'Invalid NumberOne Bridge URL.'
    };
  }
  const bridgeUrl = stripTrailingSlashes(normalizedUrl);
  const cached = readLocalRemoteSyncState(store);
  const head = store.getHead();

  if (cached && cached.bridgeUrl === bridgeUrl && cached.repoId) {
    if (head.lastSeq <= cached.lastPushedSeq) {
      return {
        attempted: false,
        ok: true,
        bridgeUrl,
        repoId: cached.repoId,
        eventsAccepted: 0,
        eventsDuplicate: 0,
        lastPushedSeq: cached.lastPushedSeq,
        usedIncrementalFastPath: true,
        skippedReason: 'already-up-to-date'
      };
    }

    const deltaEvents = store
      .query({ sinceSeq: cached.lastPushedSeq + 1 })
      .filter((ev) => store.computeEventHash(ev) === ev.hash);

    if (deltaEvents.length === 0) {
      return {
        attempted: false,
        ok: true,
        bridgeUrl,
        repoId: cached.repoId,
        eventsAccepted: 0,
        eventsDuplicate: 0,
        lastPushedSeq: cached.lastPushedSeq,
        usedIncrementalFastPath: true,
        skippedReason: 'no-new-valid-events'
      };
    }

    try {
      const batchSize = Math.max(1, Math.min(500, Math.floor(options.batchSize ?? 200)));
      let accepted = 0;
      let duplicate = 0;
      let highestSeq = cached.lastPushedSeq;
      let fallbackNeeded = false;

      const deltaBatches = splitEventBatchesBySize(
        deltaEvents,
        batchSize,
        getBridgeMaxBatchBytes()
      );
      for (const batch of deltaBatches) {
        const ingestRes = await bridgeApiRequest<{ acceptedCount?: number; duplicateCount?: number }>(
          bridgeUrl,
          `/api/v1/repos/${encodeURIComponent(cached.repoId)}/streams/events`,
          {
            method: 'POST',
            auth: options,
            body: { events: batch }
          }
        );

        if (ingestRes.status >= 200 && ingestRes.status < 300) {
          accepted += ingestRes.data?.acceptedCount ?? batch.length;
          duplicate += ingestRes.data?.duplicateCount ?? 0;
          highestSeq = Math.max(highestSeq, batch[batch.length - 1]!.seq);
          continue;
        }

        if (ingestRes.status === 404 || ingestRes.status === 409) {
          fallbackNeeded = true;
          break;
        }

        if (ingestRes.status === 400 && ingestRes.rawText.includes('VALIDATION_ERROR')) {
          const supported = batch.filter((ev) => BRIDGE_CORE_EVENT_TYPES.has(ev.type));
          if (supported.length > 0) {
            const retryRes = await bridgeApiRequest<{ acceptedCount?: number; duplicateCount?: number }>(
              bridgeUrl,
              `/api/v1/repos/${encodeURIComponent(cached.repoId)}/streams/events`,
              {
                method: 'POST',
                auth: options,
                body: { events: supported }
              }
            );
            if (retryRes.status >= 200 && retryRes.status < 300) {
              accepted += retryRes.data?.acceptedCount ?? supported.length;
              duplicate += retryRes.data?.duplicateCount ?? 0;
              highestSeq = Math.max(highestSeq, batch[batch.length - 1]!.seq);
              continue;
            }
          } else {
            highestSeq = Math.max(highestSeq, batch[batch.length - 1]!.seq);
            continue;
          }
        }

        return {
          attempted: true,
          ok: false,
          bridgeUrl,
          repoId: cached.repoId,
          eventsAccepted: accepted,
          eventsDuplicate: duplicate,
          lastPushedSeq: highestSeq,
          usedIncrementalFastPath: true,
          error: extractApiErrorMessage(ingestRes.status, ingestRes.data, ingestRes.rawText)
        };
      }

      if (!fallbackNeeded) {
        try {
          saveLocalRemoteSyncState(store, {
            ...cached,
            lastPushedSeq: highestSeq,
            lastSyncedAt: new Date().toISOString()
          });
        } catch {
          // Non-fatal pointer write
        }
        return {
          attempted: true,
          ok: true,
          bridgeUrl,
          repoId: cached.repoId,
          eventsAccepted: accepted,
          eventsDuplicate: duplicate,
          lastPushedSeq: highestSeq,
          usedIncrementalFastPath: true
        };
      }
    } catch (err) {
      return {
        attempted: true,
        ok: false,
        bridgeUrl,
        repoId: cached.repoId,
        eventsAccepted: 0,
        eventsDuplicate: 0,
        lastPushedSeq: cached.lastPushedSeq,
        usedIncrementalFastPath: true,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      };
    }
  }

  const full = await pushWorkspaceToRemoteBridgeUnlocked(resolvedRoot, {
    ...options,
    bridgeUrl
  });
  return {
    attempted: true,
    ok: full.ok,
    bridgeUrl,
    repoId: full.repoId,
    eventsAccepted: full.eventsAccepted,
    eventsDuplicate: full.eventsDuplicate,
    lastPushedSeq: full.remoteLastSourceSeq,
    usedIncrementalFastPath: false,
    ...(full.error ? { error: full.error } : {})
  };
}

/**
 * Best-effort, non-throwing transparent producer to remote NumberOne Bridge.
 * Activates automatically whenever `pushToBridge === true`, `N1_AUTO_BRIDGE_PUSH === '1'`,
 * `config.bridge.autoPushRemote === true`, or a remote `bridgeUrl` is explicitly provided
 * (while honoring `N1_OFFLINE=1` and strict SSRF controls).
 */
export async function maybeAutoPushToRemoteBridge(
  workspaceRoot: string,
  options: RemoteBridgePushOptions & { force?: boolean } = {}
): Promise<RemoteIncrementalPushResult> {
  if (process.env.N1_OFFLINE === '1') {
    return {
      attempted: false,
      ok: true,
      bridgeUrl: null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      skippedReason: 'offline-mode'
    };
  }
  const store = new StreamStore(path.resolve(workspaceRoot));
  if (!store.isInitialized()) {
    return {
      attempted: false,
      ok: false,
      bridgeUrl: null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      skippedReason: 'workspace-not-initialized'
    };
  }
  const cfg = store.readConfig();
  const explicitUrl = options.bridgeUrl?.trim();
  const envUrl = process.env.N1_BRIDGE_URL?.trim();
  const cfgUrl = cfg?.bridge?.remoteUrl?.trim();
  const storedDefaultUrl = resolveStoredBridgeAuth({ profileDir: options.profileDir }).bridgeUrl;
  const targetUrl = explicitUrl || envUrl || cfgUrl || storedDefaultUrl;
  const shouldPush = Boolean(
    targetUrl &&
      (options.force === true ||
        Boolean(explicitUrl) ||
        process.env.N1_AUTO_BRIDGE_PUSH === '1' ||
        cfg?.bridge?.autoPushRemote === true)
  );
  if (!shouldPush || !targetUrl) {
    return {
      attempted: false,
      ok: true,
      bridgeUrl: targetUrl ?? null,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      skippedReason: 'auto-push-not-enabled'
    };
  }
  try {
    return await pushIncrementalToRemoteBridge(workspaceRoot, {
      ...options,
      bridgeUrl: targetUrl,
      timeoutMs: options.timeoutMs ?? 5_000
    });
  } catch (err) {
    return {
      attempted: true,
      ok: false,
      bridgeUrl: targetUrl,
      repoId: null,
      eventsAccepted: 0,
      eventsDuplicate: 0,
      lastPushedSeq: 0,
      usedIncrementalFastPath: false,
      error: redactSecrets(err instanceof Error ? err.message : String(err))
    };
  }
}

export interface RemoteBridgeDeduplicateOptions extends RemoteBridgeAuthOptions {
  /** Optional initialized workspace root used to resolve Bridge URL from `.numberone/bridge/manifest.json` when `--bridge-url` and `N1_BRIDGE_URL` are unset. */
  workspaceRoot?: string;
  /** If true, inspects and reports duplicates without mutating the remote Bridge. */
  dryRun?: boolean;
}

export interface DuplicateTenantMergePlan {
  sourceTenantId: string;
  sourceSlug: string;
  sourceName: string;
  targetTenantId: string;
  targetSlug: string;
  targetName: string;
  reason: string;
  applied: boolean;
  error?: string;
}

export interface DuplicateRepoMergePlan {
  tenantId: string;
  sourceRepoId: string;
  sourceSlug: string;
  sourceName: string;
  targetRepoId: string;
  targetSlug: string;
  targetName: string;
  reason: string;
  applied: boolean;
  error?: string;
}

export interface DuplicateGroupCleanupPlan {
  tenantId: string;
  sourceGroupId: string;
  sourceSlug: string;
  sourceName: string;
  targetGroupId: string;
  targetSlug: string;
  targetName: string;
  movedReposCount: number;
  reason: string;
  applied: boolean;
  error?: string;
}

export interface RemoteBridgeDeduplicateReport {
  ok: boolean;
  dryRun: boolean;
  bridgeUrl: string;
  actor: RemoteBridgeActorInfo | null;
  duplicateTenants: DuplicateTenantMergePlan[];
  duplicateRepos: DuplicateRepoMergePlan[];
  duplicateGroups: DuplicateGroupCleanupPlan[];
  totals: {
    tenantsScanned: number;
    reposScanned: number;
    groupsScanned: number;
    duplicateTenantsFound: number;
    duplicateTenantsMerged: number;
    duplicateReposFound: number;
    duplicateReposMerged: number;
    duplicateGroupsFound: number;
    duplicateGroupsRemoved: number;
  };
  warnings: string[];
  errors: string[];
  checkedAt: string;
}

function clusterByKeys<T>(items: T[], getKeys: (item: T) => string[]): T[][] {
  if (items.length <= 1) return items.map((item) => [item]);
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const firstByKey = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) {
    for (const rawKey of getKeys(items[i]!)) {
      if (!rawKey) continue;
      const existing = firstByKey.get(rawKey);
      if (existing === undefined) {
        firstByKey.set(rawKey, i);
      } else {
        union(existing, i);
      }
    }
  }

  const buckets = new Map<number, T[]>();
  for (let i = 0; i < items.length; i += 1) {
    const root = find(i);
    let list = buckets.get(root);
    if (!list) {
      list = [];
      buckets.set(root, list);
    }
    list.push(items[i]!);
  }
  return Array.from(buckets.values());
}

/**
 * Inspects a remote/LAN `@shadow-software-platform/numberone-bridge` server for duplicate active
 * tenants (matching canonical slug or normalized display name), duplicate active repo streams
 * within a tenant (matching workspaceId, normalized remoteUrl, canonical slug, or normalized name),
 * and duplicate categories — reporting a deterministic consolidation plan (`dryRun: true`) or
 * applying atomic merges (`POST /api/v1/tenants/:id/merge`, `POST /api/v1/repos/:id/merge`,
 * `POST /api/v1/repos/:id/move` + `DELETE /api/v1/groups/:id`).
 */
export async function deduplicateRemoteBridge(
  options: RemoteBridgeDeduplicateOptions = {}
): Promise<RemoteBridgeDeduplicateReport> {
  const checkedAt = new Date().toISOString();
  const dryRun = options.dryRun === true;
  let fallbackUrl = options.bridgeUrl;
  if (!fallbackUrl && !process.env.N1_BRIDGE_URL?.trim() && options.workspaceRoot) {
    try {
      const wsStore = new StreamStore(path.resolve(options.workspaceRoot));
      if (wsStore.isInitialized()) {
        const wsManifest = readBridgeBootstrapManifest(wsStore);
        const wsCfg = wsStore.readConfig();
        const candidateUrl = wsManifest?.bridgeBootstrap.bridgeUrl ?? wsCfg?.bridge?.remoteUrl;
        fallbackUrl = sanitizeBridgeRemoteUrl(candidateUrl);
      }
    } catch {
      // Ignore unreadable workspace metadata when resolving fallback URL
    }
  }
  const bridgeUrl = resolveTargetBridgeUrl(fallbackUrl, null, options.profileDir);

  const report: RemoteBridgeDeduplicateReport = {
    ok: false,
    dryRun,
    bridgeUrl,
    actor: null,
    duplicateTenants: [],
    duplicateRepos: [],
    duplicateGroups: [],
    totals: {
      tenantsScanned: 0,
      reposScanned: 0,
      groupsScanned: 0,
      duplicateTenantsFound: 0,
      duplicateTenantsMerged: 0,
      duplicateReposFound: 0,
      duplicateReposMerged: 0,
      duplicateGroupsFound: 0,
      duplicateGroupsRemoved: 0
    },
    warnings: [],
    errors: [],
    checkedAt
  };

  try {
    report.actor = await fetchRemoteBridgeActor(bridgeUrl, options);
  } catch (err) {
    report.errors.push(redactSecrets(err instanceof Error ? err.message : String(err)));
    return report;
  }

  const fetchTopology = async () => {
    const tenantsRes = await bridgeApiRequest<{ tenants?: RemoteTenantSummary[] }>(
      bridgeUrl,
      '/api/v1/tenants',
      { auth: options }
    );
    if (tenantsRes.status !== 200 || !tenantsRes.data) {
      throw new Error(
        `Failed listing tenants (${extractApiErrorMessage(tenantsRes.status, tenantsRes.data, tenantsRes.rawText)})`
      );
    }
    const activeTenants = (tenantsRes.data.tenants ?? []).filter((t) => t.status === 'active');
    const activeTenantIds = new Set(activeTenants.map((t) => t.tenantId));

    const reposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
      bridgeUrl,
      '/api/v1/repos?compact=true',
      { auth: options }
    );
    const activeRepos =
      reposRes.status === 200 && reposRes.data
        ? (reposRes.data.repos ?? []).filter(
            (r) => r.status === 'active' && activeTenantIds.has(r.tenantId)
          )
        : [];

    const groupsByTenant = new Map<string, RemoteGroupSummary[]>();
    for (const t of activeTenants) {
      const gRes = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
        bridgeUrl,
        `/api/v1/tenants/${encodeURIComponent(t.tenantId)}/groups`,
        { auth: options }
      );
      if (gRes.status === 200 && gRes.data) {
        groupsByTenant.set(
          t.tenantId,
          (gRes.data.groups ?? []).filter((g) => g.status === 'active')
        );
      } else {
        groupsByTenant.set(t.tenantId, []);
      }
    }

    return { activeTenants, activeRepos, groupsByTenant };
  };

  try {
    let topology = await fetchTopology();
    report.totals.tenantsScanned = topology.activeTenants.length;
    report.totals.reposScanned = topology.activeRepos.length;
    for (const list of topology.groupsByTenant.values()) {
      report.totals.groupsScanned += list.length;
    }

    // Phase 1: Detect & merge duplicate active tenants (same canonical slug or normalized name)
    const tenantClusters = clusterByKeys(topology.activeTenants, (t) => {
      const keys: string[] = [];
      const slugKey = canonicalizeBridgeSlug(t.slug);
      if (slugKey) keys.push(`slug:${slugKey}`);
      const nameKey = normalizeEntityNameKey(t.name);
      if (nameKey) keys.push(`name:${nameKey}`);
      return keys;
    });

    let tenantsChanged = false;
    for (const cluster of tenantClusters) {
      if (cluster.length < 2) continue;

      const scoreTenant = (t: RemoteTenantSummary) => {
        const repos = topology.activeRepos.filter((r) => r.tenantId === t.tenantId);
        const totalEvents = repos.reduce((acc, r) => acc + (r.metrics?.totalEvents ?? 0), 0);
        return { totalEvents, repoCount: repos.length };
      };

      const sorted = [...cluster].sort((a, b) => {
        const sa = scoreTenant(a);
        const sb = scoreTenant(b);
        if (sb.totalEvents !== sa.totalEvents) return sb.totalEvents - sa.totalEvents;
        if (sb.repoCount !== sa.repoCount) return sb.repoCount - sa.repoCount;
        const ca = a.createdAt ?? '';
        const cb = b.createdAt ?? '';
        if (ca !== cb) return ca < cb ? -1 : 1;
        return a.tenantId < b.tenantId ? -1 : a.tenantId > b.tenantId ? 1 : 0;
      });

      const target = sorted[0]!;
      for (const source of sorted.slice(1)) {
        const reason =
          canonicalizeBridgeSlug(source.slug) === canonicalizeBridgeSlug(target.slug)
            ? `Canonical slug collision ("${source.slug}" ~ "${target.slug}")`
            : `Normalized name collision ("${source.name}" ~ "${target.name}")`;
        const plan: DuplicateTenantMergePlan = {
          sourceTenantId: source.tenantId,
          sourceSlug: source.slug,
          sourceName: source.name,
          targetTenantId: target.tenantId,
          targetSlug: target.slug,
          targetName: target.name,
          reason,
          applied: false
        };
        report.totals.duplicateTenantsFound += 1;

        if (!dryRun) {
          const mergeRes = await bridgeApiRequest<Record<string, unknown>>(
            bridgeUrl,
            `/api/v1/tenants/${encodeURIComponent(source.tenantId)}/merge`,
            {
              method: 'POST',
              auth: options,
              body: { targetTenantId: target.tenantId }
            }
          );
          if (mergeRes.status >= 200 && mergeRes.status < 300) {
            plan.applied = true;
            report.totals.duplicateTenantsMerged += 1;
            tenantsChanged = true;
          } else {
            plan.error = extractApiErrorMessage(mergeRes.status, mergeRes.data, mergeRes.rawText);
            report.errors.push(
              `Failed merging duplicate tenant "${source.slug}" into "${target.slug}": ${plan.error}`
            );
          }
        }
        report.duplicateTenants.push(plan);
      }
    }

    if (tenantsChanged) {
      topology = await fetchTopology();
    }

    // Phase 2: Detect & merge duplicate active repo streams within each tenant
    let reposChanged = false;
    for (const tenant of topology.activeTenants) {
      const tenantGroups = topology.groupsByTenant.get(tenant.tenantId) ?? [];
      const archivedGroupIds = new Set(
        tenantGroups
          .filter(
            (g) => g.systemCategory === 'archived' || canonicalizeBridgeSlug(g.slug) === 'archived'
          )
          .map((g) => g.groupId)
      );
      const tenantRepos = topology.activeRepos.filter((r) => r.tenantId === tenant.tenantId);
      const repoClusters = clusterByKeys(tenantRepos, (r) => {
        const keys: string[] = [];
        if (r.workspaceId) keys.push(`ws:${r.workspaceId}`);
        const remoteKey = normalizeRemoteUrlForMatch(r.remoteUrl);
        if (remoteKey) keys.push(`remote:${remoteKey}`);
        const slugKey = canonicalizeBridgeSlug(r.slug);
        if (slugKey) keys.push(`slug:${slugKey}`);
        const nameKey = normalizeEntityNameKey(r.name);
        if (nameKey) keys.push(`name:${nameKey}`);
        return keys;
      });

      for (const cluster of repoClusters) {
        if (cluster.length < 2) continue;
        // Guard: do not auto-merge two repos that explicitly carry DIFFERENT workspaceIds or DIFFERENT remoteUrls,
        // while still partitioning multi-workspace clusters so genuine duplicates of secondary targets merge cleanly.
        const sorted = [...cluster].sort((a, b) => {
          const aArch = archivedGroupIds.has(a.groupId) ? 1 : 0;
          const bArch = archivedGroupIds.has(b.groupId) ? 1 : 0;
          if (aArch !== bArch) return aArch - bArch;
          const evDiff = (b.metrics?.totalEvents ?? 0) - (a.metrics?.totalEvents ?? 0);
          if (evDiff !== 0) return evDiff;
          const wsDiff = (b.workspaceId ? 1 : 0) - (a.workspaceId ? 1 : 0);
          if (wsDiff !== 0) return wsDiff;
          const ca = a.createdAt ?? '';
          const cb = b.createdAt ?? '';
          if (ca !== cb) return ca < cb ? -1 : 1;
          return a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0;
        });

        const targets: Array<{ repo: RemoteRepoSummary; workspaceId?: string; remoteKey: string }> = [
          {
            repo: sorted[0]!,
            workspaceId: sorted[0]!.workspaceId,
            remoteKey: normalizeRemoteUrlForMatch(sorted[0]!.remoteUrl)
          }
        ];

        for (const source of sorted.slice(1)) {
          const sourceRemote = normalizeRemoteUrlForMatch(source.remoteUrl);
          const sourceSlugKey = canonicalizeBridgeSlug(source.slug);
          const sourceNameKey = normalizeEntityNameKey(source.name);

          const isCompatible = (t: { workspaceId?: string; remoteKey: string }): boolean => {
            if (source.workspaceId && t.workspaceId && source.workspaceId !== t.workspaceId) {
              return false;
            }
            if (sourceRemote && t.remoteKey && sourceRemote !== t.remoteKey) {
              return false;
            }
            return true;
          };

          // Prefer an exact compatible strong-identity match first, then a compatible slug/name target
          let matchedEntry = targets.find(
            (t) =>
              isCompatible(t) &&
              ((source.workspaceId && t.workspaceId === source.workspaceId) ||
                (sourceRemote && t.remoteKey === sourceRemote))
          );
          if (!matchedEntry) {
            matchedEntry = targets.find((t) => {
              if (!isCompatible(t)) return false;
              const tSlugKey = canonicalizeBridgeSlug(t.repo.slug);
              const tNameKey = normalizeEntityNameKey(t.repo.name);
              return (
                (sourceSlugKey.length > 0 && sourceSlugKey === tSlugKey) ||
                (sourceNameKey.length > 0 && sourceNameKey === tNameKey)
              );
            });
          }

          if (!matchedEntry) {
            const conflictTarget = targets.find((t) => !isCompatible(t)) ?? targets[0]!;
            const conflictKind =
              source.workspaceId &&
              conflictTarget.workspaceId &&
              source.workspaceId !== conflictTarget.workspaceId
                ? 'distinct workspaceIds'
                : sourceRemote && conflictTarget.remoteKey && sourceRemote !== conflictTarget.remoteKey
                  ? 'distinct remoteUrls'
                  : 'no compatible identity match';
            report.warnings.push(
              `Skipped merging "${source.slug}" (${source.repoId}) into "${conflictTarget.repo.slug}" (${conflictTarget.repo.repoId}): ${conflictKind}.`
            );
            targets.push({ repo: source, workspaceId: source.workspaceId, remoteKey: sourceRemote });
            continue;
          }

          const target = matchedEntry.repo;
          const targetRemote = matchedEntry.remoteKey;
          if (!matchedEntry.workspaceId && source.workspaceId) {
            matchedEntry.workspaceId = source.workspaceId;
          }
          if (!matchedEntry.remoteKey && sourceRemote) {
            matchedEntry.remoteKey = sourceRemote;
          }

          const reason =
            source.workspaceId && target.workspaceId && source.workspaceId === target.workspaceId
              ? `Duplicate workspaceId (${source.workspaceId})`
              : sourceRemote && targetRemote && sourceRemote === targetRemote
                ? `Duplicate remoteUrl (${sourceRemote})`
                : canonicalizeBridgeSlug(source.slug) === canonicalizeBridgeSlug(target.slug)
                  ? `Duplicate canonical slug ("${source.slug}" ~ "${target.slug}")`
                  : `Duplicate stream name ("${source.name}" ~ "${target.name}")`;

          const plan: DuplicateRepoMergePlan = {
            tenantId: tenant.tenantId,
            sourceRepoId: source.repoId,
            sourceSlug: source.slug,
            sourceName: source.name,
            targetRepoId: target.repoId,
            targetSlug: target.slug,
            targetName: target.name,
            reason,
            applied: false
          };
          report.totals.duplicateReposFound += 1;

          if (!dryRun) {
            const mergeRes = await bridgeApiRequest<Record<string, unknown>>(
              bridgeUrl,
              `/api/v1/repos/${encodeURIComponent(source.repoId)}/merge`,
              {
                method: 'POST',
                auth: options,
                body: { targetRepoId: target.repoId }
              }
            );
            if (mergeRes.status >= 200 && mergeRes.status < 300) {
              plan.applied = true;
              report.totals.duplicateReposMerged += 1;
              reposChanged = true;
            } else {
              plan.error = extractApiErrorMessage(mergeRes.status, mergeRes.data, mergeRes.rawText);
              report.errors.push(
                `Failed merging duplicate stream "${source.slug}" into "${target.slug}": ${plan.error}`
              );
            }
          }
          report.duplicateRepos.push(plan);
        }
      }
    }

    if (reposChanged) {
      topology = await fetchTopology();
    }

    // Phase 3: Detect & consolidate duplicate non-system categories within each tenant
    for (const tenant of topology.activeTenants) {
      const tenantGroups = (topology.groupsByTenant.get(tenant.tenantId) ?? []).filter(
        (g) => g.systemCategory !== 'archived' && canonicalizeBridgeSlug(g.slug) !== 'archived'
      );
      const groupClusters = clusterByKeys(tenantGroups, (g) => {
        const keys: string[] = [];
        const slugKey = canonicalizeBridgeSlug(g.slug);
        if (slugKey) keys.push(`slug:${slugKey}`);
        const nameKey = normalizeEntityNameKey(g.name);
        if (nameKey) keys.push(`name:${nameKey}`);
        return keys;
      });

      for (const cluster of groupClusters) {
        if (cluster.length < 2) continue;
        const repoCountOf = (groupId: string) =>
          topology.activeRepos.filter((r) => r.groupId === groupId).length;
        const sorted = [...cluster].sort((a, b) => {
          const diff = repoCountOf(b.groupId) - repoCountOf(a.groupId);
          if (diff !== 0) return diff;
          const ca = a.createdAt ?? '';
          const cb = b.createdAt ?? '';
          if (ca !== cb) return ca < cb ? -1 : 1;
          return a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0;
        });

        const target = sorted[0]!;
        for (const source of sorted.slice(1)) {
          const reposInSource = topology.activeRepos.filter((r) => r.groupId === source.groupId);
          const plan: DuplicateGroupCleanupPlan = {
            tenantId: tenant.tenantId,
            sourceGroupId: source.groupId,
            sourceSlug: source.slug,
            sourceName: source.name,
            targetGroupId: target.groupId,
            targetSlug: target.slug,
            targetName: target.name,
            movedReposCount: reposInSource.length,
            reason:
              canonicalizeBridgeSlug(source.slug) === canonicalizeBridgeSlug(target.slug)
                ? `Duplicate canonical category slug ("${source.slug}" ~ "${target.slug}")`
                : `Duplicate category name ("${source.name}" ~ "${target.name}")`,
            applied: false
          };
          report.totals.duplicateGroupsFound += 1;

          if (!dryRun) {
            let moveFailed = false;
            for (const r of reposInSource) {
              const moveRes = await bridgeApiRequest<Record<string, unknown>>(
                bridgeUrl,
                `/api/v1/repos/${encodeURIComponent(r.repoId)}/move`,
                {
                  method: 'POST',
                  auth: options,
                  body: { targetGroupId: target.groupId }
                }
              );
              if (moveRes.status < 200 || moveRes.status >= 300) {
                moveFailed = true;
                plan.error = extractApiErrorMessage(moveRes.status, moveRes.data, moveRes.rawText);
                report.errors.push(
                  `Failed moving stream "${r.slug}" out of duplicate category "${source.slug}": ${plan.error}`
                );
                break;
              }
            }
            if (!moveFailed) {
              const delRes = await bridgeApiRequest<Record<string, unknown>>(
                bridgeUrl,
                `/api/v1/groups/${encodeURIComponent(source.groupId)}`,
                { method: 'DELETE', auth: options }
              );
              if (delRes.status >= 200 && delRes.status < 300) {
                plan.applied = true;
                report.totals.duplicateGroupsRemoved += 1;
              } else {
                plan.error = extractApiErrorMessage(delRes.status, delRes.data, delRes.rawText);
                report.errors.push(
                  `Failed archiving duplicate category "${source.slug}": ${plan.error}`
                );
              }
            }
          }
          report.duplicateGroups.push(plan);
        }
      }
    }

    report.ok = report.errors.length === 0;
    return report;
  } catch (err) {
    report.errors.push(redactSecrets(err instanceof Error ? err.message : String(err)));
    report.ok = false;
    return report;
  }
}

export { readResponseJsonBounded };
