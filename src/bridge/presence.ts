import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { StreamStore } from '../core/stream-store.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import { isProcessAlive, readProcStartTicks } from '../utils/lock.js';
import { redactSecrets } from '../utils/redactor.js';
import { filterToAlphabet } from './semver.js';
import { BridgeClientInfo, BridgeTopic, BridgeTopicSchema, BridgeTransportKind } from './types.js';

const SAFE_CLIENT_ID_RX = /^[A-Za-z0-9._-]{1,96}$/;
const SAFE_CLIENT_ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
const SAFE_HARNESS_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/:- ';

const PresenceFileSchema = z.object({
  clientId: z.string().min(1).max(96),
  harness: z.string().min(1).max(128),
  transport: z.enum(['in-process', 'mcp', 'socket', 'sse', 'cli', 'subprocess']),
  pid: z.number().int().positive(),
  procStartTicks: z.string().nullable().optional(),
  connectedAt: z.string().min(1),
  lastSeenAt: z.string().min(1),
  lastDeliveredSeq: z.number().int().nonnegative(),
  topics: z.array(BridgeTopicSchema),
  agentId: z.string().min(1).max(128).optional(),
  parentAgentId: z.string().min(1).max(128).optional(),
  taskStreamId: z.string().min(1).max(128).optional()
});

function sanitizeClientId(raw: string): string {
  const cleaned = filterToAlphabet(raw, SAFE_CLIENT_ID_ALPHABET, 96, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || !SAFE_CLIENT_ID_RX.test(cleaned)) {
    return `client-${process.pid}-${Date.now()}`;
  }
  return cleaned;
}

function sanitizeHarnessName(raw: string): string {
  const cleaned = filterToAlphabet(redactSecrets(raw), SAFE_HARNESS_ALPHABET, 128).trim();
  return cleaned || 'unknown';
}

function normalizeTransport(raw: BridgeTransportKind): BridgeTransportKind {
  switch (raw) {
    case 'in-process':
      return 'in-process';
    case 'mcp':
      return 'mcp';
    case 'socket':
      return 'socket';
    case 'sse':
      return 'sse';
    case 'cli':
      return 'cli';
    case 'subprocess':
      return 'subprocess';
  }
}

function normalizeTopicsList(topics: BridgeTopic[]): BridgeTopic[] {
  const out = new Set<BridgeTopic>();
  for (const t of topics) {
    if (t === 'lessons') out.add('lessons');
    else if (t === 'updates') out.add('updates');
    else if (t === 'directives') out.add('directives');
    else if (t === 'agents') out.add('agents');
    else if (t === 'tasks') out.add('tasks');
    else if (t === 'stream') out.add('stream');
  }
  return Array.from(out);
}

function normalizeIsoTimestamp(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

export function getBridgeClientsDir(store: StreamStore): string {
  return path.join(store.bridgeDir, 'clients');
}

function resolveClientPresencePath(store: StreamStore, clientId: string): string {
  const dir = getBridgeClientsDir(store);
  const safeId = sanitizeClientId(clientId);
  const filePath = path.join(dir, `${safeId}.json`);
  if (!isWritablePathConfinedToRoot(dir, filePath)) {
    throw new Error(`Bridge client presence path escaped bridge directory: ${safeId}`);
  }
  return filePath;
}

export function isPresenceProcessAlive(info: { pid: number; procStartTicks?: string | null }): boolean {
  if (!isProcessAlive(info.pid)) return false;
  if (info.procStartTicks) {
    const liveTicks = readProcStartTicks(info.pid);
    if (liveTicks !== null && liveTicks !== info.procStartTicks) {
      return false;
    }
  }
  return true;
}

export interface RegisterPresenceInput {
  clientId: string;
  harness: string;
  transport: BridgeTransportKind;
  topics: BridgeTopic[];
  lastDeliveredSeq?: number;
  connectedAt?: string;
  pid?: number;
  agentId?: string;
  parentAgentId?: string;
  taskStreamId?: string;
}

/**
 * Registers or updates a live harness presence record in `.numberone/bridge/clients/`
 * so all processes (CLI, MCP, Bridge daemon, spawned subprocesses) share an accurate real-time view.
 */
export function writeHarnessPresence(
  store: StreamStore,
  input: RegisterPresenceInput
): BridgeClientInfo {
  const dir = getBridgeClientsDir(store);
  ensureDir(dir, 0o700);
  const now = new Date().toISOString();
  const safeId = sanitizeClientId(input.clientId);
  const targetPid =
    typeof input.pid === 'number' && Number.isInteger(input.pid) && input.pid > 0
      ? input.pid
      : process.pid;
  const safeAgentId = input.agentId ? sanitizeClientId(input.agentId) : undefined;
  const safeParentAgentId = input.parentAgentId ? sanitizeClientId(input.parentAgentId) : undefined;
  const safeTaskStreamId = input.taskStreamId ? sanitizeClientId(input.taskStreamId) : undefined;
  const info: BridgeClientInfo = {
    clientId: safeId,
    harness: sanitizeHarnessName(input.harness),
    transport: normalizeTransport(input.transport),
    pid: targetPid,
    procStartTicks: readProcStartTicks(targetPid),
    connectedAt: normalizeIsoTimestamp(input.connectedAt, now),
    lastSeenAt: now,
    lastDeliveredSeq: Math.max(0, Math.floor(input.lastDeliveredSeq ?? 0)),
    topics: normalizeTopicsList(input.topics),
    ...(safeAgentId ? { agentId: safeAgentId } : {}),
    ...(safeParentAgentId ? { parentAgentId: safeParentAgentId } : {}),
    ...(safeTaskStreamId ? { taskStreamId: safeTaskStreamId } : {})
  };
  const filePath = resolveClientPresencePath(store, safeId);
  atomicWriteJsonSync(filePath, info, 0o600);
  return info;
}

export function removeHarnessPresence(store: StreamStore, clientId: string): void {
  try {
    const dir = getBridgeClientsDir(store);
    if (!fs.existsSync(dir)) return;
    const filePath = resolveClientPresencePath(store, clientId);
    const st = fs.lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Already removed or absent
  }
}

/**
 * Lists all currently alive harness presences connected to this workspace's Number One stream,
 * pruning stale records whose owner process died or had its PID recycled by the OS.
 */
export function listLiveHarnessPresences(
  store: StreamStore,
  options: { pruneStale?: boolean } = {}
): BridgeClientInfo[] {
  const dir = getBridgeClientsDir(store);
  if (!fs.existsSync(dir)) return [];

  const prune = options.pruneStale !== false;
  const live: BridgeClientInfo[] = [];

  let entries: string[];
  try {
    entries = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .sort();
  } catch {
    return [];
  }

  for (const file of entries) {
    const fullPath = path.join(dir, file);
    const raw = readJsonSafe<unknown>(fullPath, 64_000, dir);
    const parsed = raw ? PresenceFileSchema.safeParse(raw) : null;
    if (!parsed || !parsed.success) {
      if (prune) {
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isFile() && !st.isSymbolicLink() && Date.now() - st.mtimeMs > 5000) {
            fs.unlinkSync(fullPath);
          }
        } catch {
          // ignore
        }
      }
      continue;
    }

    const record = parsed.data;
    if (!isPresenceProcessAlive(record)) {
      if (prune) {
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isFile() && !st.isSymbolicLink()) {
            fs.unlinkSync(fullPath);
          }
        } catch {
          // ignore
        }
      }
      continue;
    }

    live.push(record);
  }

  return live;
}
