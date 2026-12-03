import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { StreamStore } from '../core/stream-store.js';
import {
  buildBridgeBootstrapManifest,
  normalizeBridgeUrl,
  readBridgeBootstrapManifest,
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
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';
import { rebuildFromAlphabet, stripTrailingSlashes } from './semver.js';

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
}

export interface RemoteBridgePushOptions extends RemoteBridgeAuthOptions {
  batchSize?: number;
  dryRun?: boolean;
  /** Skip shipping events; only auto-provision / verify existing state on the Bridge. */
  provisionOnly?: boolean;
}

export interface RemoteBridgeHealthInfo {
  ok: boolean;
  status: string;
  service: string;
  version: string | null;
  viewer: string | null;
  journalLastSeq: number;
  sseActiveClients: number;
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
}

interface RemoteGroupSummary {
  groupId: string;
  tenantId: string;
  slug: string;
  name: string;
  status: string;
}

interface RemoteRepoSummary {
  repoId: string;
  tenantId: string;
  groupId: string;
  slug: string;
  name: string;
  workspaceId?: string;
  status: string;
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

function buildAuthHeaders(auth: RemoteBridgeAuthOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'numberone-remote-sync/1.2'
  };
  const token = auth.token?.trim() || process.env.N1_BRIDGE_TOKEN?.trim();
  const principal = auth.principal?.trim() || process.env.N1_BRIDGE_PRINCIPAL?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else if (principal) {
    headers['X-Bridge-Principal'] = principal;
  }
  return headers;
}

function resolveAllowPrivateHosts(opt?: boolean): boolean {
  return opt === true || process.env.N1_ALLOW_PRIVATE_HOSTS === '1';
}

function resolveTargetBridgeUrl(
  explicitUrl: string | undefined,
  manifest?: BridgeBootstrapManifest | null
): string {
  const candidate =
    explicitUrl?.trim() ||
    process.env.N1_BRIDGE_URL?.trim() ||
    manifest?.bridgeBootstrap.bridgeUrl ||
    undefined;
  if (!candidate) {
    throw new Error(
      'No NumberOne Bridge URL specified. Pass --bridge-url http://<host>:8080 or set N1_BRIDGE_URL.'
    );
  }
  const normalized = normalizeBridgeUrl(candidate);
  if (!normalized) {
    throw new Error('Invalid NumberOne Bridge URL.');
  }
  return stripTrailingSlashes(normalized);
}

async function bridgeApiRequest<T>(
  baseUrl: string,
  apiPath: string,
  options: {
    method?: string;
    body?: unknown;
    auth: RemoteBridgeAuthOptions;
  }
): Promise<{ status: number; data: T | null; rawText: string }> {
  const allowPrivateHosts = resolveAllowPrivateHosts(options.auth.allowPrivateHosts);
  const fullUrl = `${stripTrailingSlashes(baseUrl)}${apiPath}`;
  const headers = buildAuthHeaders(options.auth);
  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await resilientFetch(fullUrl, {
      method: options.method ?? 'GET',
      headers,
      body: serializedBody,
      timeoutMs: options.auth.timeoutMs ?? 15_000,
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

  const rawText = await readResponseTextBounded(res, 5_000_000, options.auth.timeoutMs ?? 15_000);
  let data: T | null = null;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText) as T;
    } catch {
      data = null;
    }
  }
  return { status: res.status, data, rawText };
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

  return {
    ok: data.status === 'ok' || data.status === 'alive' || data.status === 'ready',
    status: typeof data.status === 'string' ? data.status : 'unknown',
    service: typeof data.service === 'string' ? data.service : 'numberone-bridge',
    version: typeof data.version === 'string' ? data.version : null,
    viewer: typeof data.viewer === 'string' ? data.viewer : null,
    journalLastSeq: typeof journal.lastSeq === 'number' ? journal.lastSeq : 0,
    sseActiveClients: typeof sse.activeClients === 'number' ? sse.activeClients : 0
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
  const allowPrivateHosts = resolveAllowPrivateHosts(auth.allowPrivateHosts);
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
  const requestPath = `${cleanPath}?groupBy=tenant`;

  const headers = buildAuthHeaders(auth);
  headers.Accept = 'text/event-stream';

  let req: http.ClientRequest | null = null;
  let res: http.IncomingMessage | null = null;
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

      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 4 * 1024 * 1024) {
          buffer = '';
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
  if (!isWritablePathConfinedToRoot(store.bridgeDir, filePath)) {
    throw new Error(`Refusing to write remote-sync.json outside .numberone/bridge/: ${filePath}`);
  }
  atomicWriteJsonSync(filePath, { schemaVersion: 1, ...record }, 0o600);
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

  const bridgeUrl = resolveTargetBridgeUrl(options.bridgeUrl, manifest);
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

    // 1. Find or auto-create Tenant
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

    let tenant = (tenantsRes.data.tenants ?? []).find(
      (t) => t.slug === boot.tenant.slug && t.status === 'active'
    );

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
      const createTenantRes = await bridgeApiRequest<{ tenant?: RemoteTenantSummary }>(
        bridgeUrl,
        '/api/v1/tenants',
        {
          method: 'POST',
          auth: options,
          body: {
            slug: boot.tenant.slug,
            name: boot.tenant.name,
            description: boot.tenant.description,
            ownerId: effectiveOwnerId(boot.tenant.ownerId)
          }
        }
      );
      if (createTenantRes.status === 201 && createTenantRes.data?.tenant) {
        tenant = createTenantRes.data.tenant;
        result.tenantCreated = true;
      } else if (createTenantRes.status === 409) {
        // Concurrent creator won the race; re-fetch cleanly
        const refetch = await bridgeApiRequest<{ tenants?: RemoteTenantSummary[] }>(
          bridgeUrl,
          '/api/v1/tenants',
          { auth: options }
        );
        tenant = (refetch.data?.tenants ?? []).find(
          (t) => t.slug === boot.tenant.slug && t.status === 'active'
        );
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

    // 2. Find or auto-create ALL Categories (Bridge Groups) under Tenant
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

    const existingGroupsBySlug = new Map<string, RemoteGroupSummary>();
    for (const g of groupsRes.data.groups ?? []) {
      if (g.status === 'active') {
        existingGroupsBySlug.set(g.slug, g);
      }
    }

    for (const groupSpec of boot.groups) {
      let group = existingGroupsBySlug.get(groupSpec.slug);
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
        const createGroupRes = await bridgeApiRequest<{ group?: RemoteGroupSummary }>(
          bridgeUrl,
          `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
          {
            method: 'POST',
            auth: options,
            body: {
              slug: groupSpec.slug,
              name: groupSpec.name,
              description: groupSpec.description,
              ownerId: effectiveOwnerId(groupSpec.ownerId)
            }
          }
        );
        if (createGroupRes.status === 201 && createGroupRes.data?.group) {
          group = createGroupRes.data.group;
          result.groupsCreated.push(group.slug);
          existingGroupsBySlug.set(group.slug, group);
        } else if (createGroupRes.status === 409) {
          const refetch = await bridgeApiRequest<{ groups?: RemoteGroupSummary[] }>(
            bridgeUrl,
            `/api/v1/tenants/${encodeURIComponent(tenant.tenantId)}/groups`,
            { auth: options }
          );
          group = (refetch.data?.groups ?? []).find(
            (g) => g.slug === groupSpec.slug && g.status === 'active'
          );
          if (group) existingGroupsBySlug.set(group.slug, group);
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
      if (group && isSafeRecordKey(group.slug)) {
        result.groupIds[group.slug] = group.groupId;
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

    // 3. Find or auto-register Repo Stream across the entire tenant (prevents duplicate streams
    //    when a stream is moved between categories or merged on Bridge)
    const listCandidateRepos = async (): Promise<RemoteRepoSummary[]> => {
      const tenantReposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
        bridgeUrl,
        `/api/v1/repos?tenantId=${encodeURIComponent(tenant.tenantId)}`,
        { auth: options }
      );
      if (tenantReposRes.status === 200 && tenantReposRes.data) {
        return tenantReposRes.data.repos ?? [];
      }
      if (tenantReposRes.status !== 404) {
        throw new Error(
          `Failed listing repos in tenant "${tenant.slug}" (${extractApiErrorMessage(
            tenantReposRes.status,
            tenantReposRes.data,
            tenantReposRes.rawText
          )})`
        );
      }
      const groupReposRes = await bridgeApiRequest<{ repos?: RemoteRepoSummary[] }>(
        bridgeUrl,
        `/api/v1/groups/${encodeURIComponent(primaryGroupId)}/repos`,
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

    const matchExistingRepo = (candidates: RemoteRepoSummary[]): RemoteRepoSummary | undefined => {
      const active = candidates.filter((r) => r.status === 'active');
      if (boot.repo.workspaceId) {
        const byWorkspace = active.find((r) => r.workspaceId === boot.repo.workspaceId);
        if (byWorkspace) return byWorkspace;
      }
      const byPrimarySlug = active.find(
        (r) => r.groupId === primaryGroupId && r.slug === boot.repo.slug
      );
      if (byPrimarySlug) return byPrimarySlug;
      return active.find((r) => r.slug === boot.repo.slug);
    };

    let repo = matchExistingRepo(await listCandidateRepos());

    if (!repo) {
      if (options.dryRun) {
        warnings.push(`Dry-run: would register repo "${boot.repo.slug}" in group "${boot.repo.groupSlug}".`);
        result.ok = true;
        return result;
      }
      if (!boot.autoRegisterRepo) {
        throw new Error(
          `Repo "${boot.repo.slug}" is not registered in group "${boot.repo.groupSlug}" and autoRegisterRepo is disabled.`
        );
      }
      const { groupSlug: _omitted, ...repoBody } = boot.repo;
      const createRepoRes = await bridgeApiRequest<{ repo?: RemoteRepoSummary }>(
        bridgeUrl,
        `/api/v1/groups/${encodeURIComponent(primaryGroupId)}/repos`,
        {
          method: 'POST',
          auth: options,
          body: {
            ...repoBody,
            ownerId: effectiveOwnerId(boot.repo.ownerId)
          }
        }
      );
      if (createRepoRes.status === 201 && createRepoRes.data?.repo) {
        repo = createRepoRes.data.repo;
        result.repoCreated = true;
      } else if (createRepoRes.status === 409) {
        repo = matchExistingRepo(await listCandidateRepos());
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

    if (!repo) {
      throw new Error(`Unable to resolve repo "${boot.repo.slug}" on Bridge.`);
    }
    result.repoId = repo.repoId;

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

      for (let i = 0; i < toShip.length; i += batchSize) {
        await shipBatch(toShip.slice(i, i + batchSize));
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
          primaryCategory: boot.repo.groupSlug,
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
  const bridgeUrl = resolveTargetBridgeUrl(options.bridgeUrl, firstManifest);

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
    }>(bridgeUrl, '/api/v1/aggregations?groupBy=tenant', { auth: options });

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
    !raw.repoId ||
    typeof raw.tenantId !== 'string' ||
    typeof raw.lastPushedSeq !== 'number'
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    bridgeUrl: stripTrailingSlashes(raw.bridgeUrl),
    tenantSlug: typeof raw.tenantSlug === 'string' ? raw.tenantSlug : 'default',
    tenantId: raw.tenantId,
    primaryCategory: typeof raw.primaryCategory === 'string' ? raw.primaryCategory : 'general',
    groupIds:
      raw.groupIds && typeof raw.groupIds === 'object' && !Array.isArray(raw.groupIds)
        ? (raw.groupIds as Record<string, string>)
        : {},
    repoId: raw.repoId,
    repoSlug: typeof raw.repoSlug === 'string' ? raw.repoSlug : 'workspace',
    lastPushedSeq: Math.max(0, Math.floor(raw.lastPushedSeq)),
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : new Date(0).toISOString()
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
  const rawCandidate =
    options.bridgeUrl?.trim() ||
    process.env.N1_BRIDGE_URL?.trim() ||
    config?.bridge?.remoteUrl?.trim() ||
    manifest?.bridgeBootstrap.bridgeUrl ||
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

      for (let i = 0; i < deltaEvents.length; i += batchSize) {
        const batch = deltaEvents.slice(i, i + batchSize);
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

  const full = await pushWorkspaceToRemoteBridge(resolvedRoot, {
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
  const targetUrl = explicitUrl || envUrl || cfgUrl;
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

export { readResponseJsonBounded };
