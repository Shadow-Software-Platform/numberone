import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { normalizeBridgeUrl, resolveProfileDir } from '../core/tenant.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe,
  readTextFileSafe
} from '../utils/fs-helpers.js';
import {
  readResponseTextBounded,
  resilientFetch,
  validateHttpUrl
} from '../utils/http.js';
import { withFileLockSync } from '../utils/lock.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';
import { rebuildFromAlphabet, stripTrailingSlashes } from './semver.js';

export const BRIDGE_CREDENTIALS_SCHEMA_VERSION = 1 as const;

const SAFE_SECRET_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-:';
const SAFE_LAUNCH_URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:/?._-=+%#';

export const SavedBridgeCredentialEntrySchema = z.object({
  bridgeUrl: z.string().min(1).max(2048),
  token: z.string().min(1).max(1024),
  tokenId: z.string().min(1).max(128).optional(),
  prefix: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(120).optional(),
  principalId: z.string().min(1).max(160).optional(),
  displayName: z.string().min(1).max(160).optional(),
  email: z.string().min(1).max(254).optional(),
  isSystemAdmin: z.boolean().optional(),
  authMethod: z.string().min(1).max(64).optional(),
  allowPrivateHosts: z.boolean().optional(),
  savedAt: z.string().min(1),
  updatedAt: z.string().min(1)
});

export type SavedBridgeCredentialEntry = z.infer<typeof SavedBridgeCredentialEntrySchema>;

export const BridgeCredentialsStoreSchema = z.object({
  schemaVersion: z.literal(BRIDGE_CREDENTIALS_SCHEMA_VERSION),
  updatedAt: z.string().min(1),
  defaultBridgeUrl: z.string().min(1).max(2048).optional(),
  bridges: z.record(z.string(), SavedBridgeCredentialEntrySchema).default({})
});

export type BridgeCredentialsStore = z.infer<typeof BridgeCredentialsStoreSchema>;

export interface SanitizedBridgeCredentialSummary {
  bridgeUrl: string;
  tokenId?: string;
  prefix?: string;
  label?: string;
  principalId?: string;
  displayName?: string;
  email?: string;
  isSystemAdmin?: boolean;
  authMethod?: string;
  allowPrivateHosts?: boolean;
  savedAt: string;
  updatedAt: string;
  isDefault: boolean;
}

export interface CredentialStoreOptions {
  profileDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolveStoredBridgeAuthInput extends CredentialStoreOptions {
  bridgeUrl?: string;
  token?: string;
  principal?: string;
  allowPrivateHosts?: boolean;
}

export interface ResolvedStoredBridgeAuth {
  bridgeUrl?: string;
  token?: string;
  principal?: string;
  allowPrivateHosts: boolean;
  source: 'explicit' | 'env' | 'credentials' | 'none';
  entry?: SavedBridgeCredentialEntry;
}

export interface RemoteBridgeLoginOptions extends CredentialStoreOptions {
  bridgeUrl: string;
  allowPrivateHosts?: boolean;
  token?: string;
  deviceKey?: string;
  keyFilePath?: string;
  email?: string;
  password?: string;
  label?: string;
  client?: string;
  deviceName?: string;
  setDefault?: boolean;
  noBrowser?: boolean;
  timeoutMs?: number;
  onVerificationPrompt?: (info: {
    userCode: string;
    verificationUrl: string;
    expiresAt: string;
  }) => void | Promise<void>;
}

export interface RemoteBridgeLoginResult {
  bridgeUrl: string;
  credentialsFile: string;
  tokenId?: string;
  prefix: string;
  label?: string;
  principalId: string;
  displayName: string;
  email?: string;
  isSystemAdmin: boolean;
  authMethod: string;
  allowPrivateHosts: boolean;
  isDefault: boolean;
}

export interface RemoteBridgeLogoutResult {
  ok: boolean;
  credentialsFile: string;
  removedBridges: string[];
  revokedTokenIds: string[];
  warnings: string[];
}

export interface RemoteBridgeWhoamiResult {
  credentialsFile: string;
  defaultBridgeUrl: string | null;
  targetBridgeUrl: string | null;
  authSource: 'explicit' | 'env' | 'credentials' | 'none';
  authenticated: boolean;
  actor: {
    principalId: string;
    displayName: string;
    email?: string;
    isSystemAdmin: boolean;
    authMethod: string;
  } | null;
  error?: string;
  savedBridges: SanitizedBridgeCredentialSummary[];
}

/**
 * Normalizes a Bridge HTTP/HTTPS URL into a canonical lookup key (`origin + pathname` with no trailing slash).
 */
export function normalizeBridgeCredentialUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const rawParsed = new URL(trimmed);
    if (rawParsed.protocol !== 'http:' && rawParsed.protocol !== 'https:') return null;
    if (rawParsed.username || rawParsed.password) return null;
  } catch {
    return null;
  }
  const normalized = normalizeBridgeUrl(trimmed);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const cleanPath = stripTrailingSlashes(parsed.pathname);
    return `${parsed.origin}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return null;
  }
}

export function getBridgeCredentialsPath(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return path.join(resolveProfileDir(overrideDir, env), 'credentials.json');
}

function tryGetBridgeCredentialsPath(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): { dir: string; filePath: string } | null {
  try {
    const dir = resolveProfileDir(overrideDir, env);
    return { dir, filePath: path.join(dir, 'credentials.json') };
  } catch {
    return null;
  }
}

/**
 * Safely reads `~/.numberone/credentials.json` without following symlinks (`O_NOFOLLOW`)
 * or creating any files if absent.
 */
export function readBridgeCredentials(
  options: CredentialStoreOptions = {}
): BridgeCredentialsStore | null {
  const env = options.env ?? process.env;
  const loc = tryGetBridgeCredentialsPath(options.profileDir, env);
  if (!loc) return null;

  try {
    const dirStat = fs.lstatSync(loc.dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  } catch {
    return null;
  }

  // Single FD-based O_NOFOLLOW + fstatSync(fd).isFile() read (zero TOCTOU between check and read)
  const raw = readJsonSafe<unknown>(loc.filePath, 512_000);
  if (!raw) return null;

  const parsed = BridgeCredentialsStoreSchema.safeParse(raw);
  if (!parsed.success) return null;

  const cleanBridges: Record<string, SavedBridgeCredentialEntry> = {};
  for (const [k, entry] of Object.entries(parsed.data.bridges)) {
    if (!isSafeRecordKey(k)) continue;
    const rawKey = normalizeBridgeCredentialUrl(entry.bridgeUrl) ?? normalizeBridgeCredentialUrl(k);
    const key = rawKey ? rebuildFromAlphabet(rawKey, SAFE_LAUNCH_URL_ALPHABET, 2048) : null;
    if (!key || !isSafeRecordKey(key)) continue;
    const cleanToken = rebuildFromAlphabet(entry.token.trim(), SAFE_SECRET_ALPHABET, 1024);
    if (!cleanToken) continue;
    const cleanTokenId = entry.tokenId
      ? (rebuildFromAlphabet(entry.tokenId.trim(), SAFE_SECRET_ALPHABET, 128) ?? undefined)
      : undefined;
    cleanBridges[key] = {
      ...entry,
      bridgeUrl: key,
      token: cleanToken,
      ...(cleanTokenId ? { tokenId: cleanTokenId } : {})
    };
  }

  const rawDefaultUrl = normalizeBridgeCredentialUrl(parsed.data.defaultBridgeUrl);
  const defaultUrl = rawDefaultUrl
    ? (rebuildFromAlphabet(rawDefaultUrl, SAFE_LAUNCH_URL_ALPHABET, 2048) ?? undefined)
    : undefined;
  return {
    schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
    updatedAt: parsed.data.updatedAt,
    ...(defaultUrl && Object.prototype.hasOwnProperty.call(cleanBridges, defaultUrl)
      ? { defaultBridgeUrl: defaultUrl }
      : {}),
    bridges: cleanBridges
  };
}

function withCredentialsLock<T>(
  options: CredentialStoreOptions,
  fn: (dir: string, filePath: string, current: BridgeCredentialsStore | null) => T
): T {
  const env = options.env ?? process.env;
  const dir = resolveProfileDir(options.profileDir, env);
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to write credentials through symlink directory: ${dir}`);
    }
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code !== 'ENOENT') throw err;
  }
  ensureDir(dir, 0o700);
  const lockPath = path.join(dir, '.credentials.lock');
  const filePath = path.join(dir, 'credentials.json');
  if (!isWritablePathConfinedToRoot(dir, lockPath)) {
    throw new Error(`Refusing to acquire credentials lock outside profile directory: ${lockPath}`);
  }
  if (!isWritablePathConfinedToRoot(dir, filePath)) {
    throw new Error(`Refusing to write credentials through symlink or outside profile directory: ${filePath}`);
  }
  return withFileLockSync(lockPath, () => {
    const current = readBridgeCredentials({ profileDir: dir, env });
    return fn(dir, filePath, current);
  });
}

export function saveBridgeCredential(
  input: {
    bridgeUrl: string;
    token: string;
    tokenId?: string;
    prefix?: string;
    label?: string;
    principalId?: string;
    displayName?: string;
    email?: string;
    isSystemAdmin?: boolean;
    authMethod?: string;
    allowPrivateHosts?: boolean;
    setDefault?: boolean;
  },
  options: CredentialStoreOptions = {}
): { filePath: string; entry: SavedBridgeCredentialEntry; isDefault: boolean } {
  const key = normalizeBridgeCredentialUrl(input.bridgeUrl);
  if (!key || !isSafeRecordKey(key)) {
    throw new Error(`Invalid NumberOne Bridge URL for credential storage: "${input.bridgeUrl}"`);
  }
  const token = input.token.trim();
  if (!token) {
    throw new Error('Cannot save an empty Bridge API token.');
  }

  return withCredentialsLock(options, (dir, filePath, existing) => {
    if (!isWritablePathConfinedToRoot(dir, filePath)) {
      throw new Error(`Refusing to write credentials through symlink: ${filePath}`);
    }
    const nowIso = new Date().toISOString();
    const prevStore: BridgeCredentialsStore = existing ?? {
      schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
      updatedAt: nowIso,
      bridges: {}
    };
    const prevEntry = prevStore.bridges[key];
    const entry: SavedBridgeCredentialEntry = SavedBridgeCredentialEntrySchema.parse({
      bridgeUrl: key,
      token,
      ...(input.tokenId ? { tokenId: input.tokenId } : {}),
      prefix: input.prefix ?? token.slice(0, 12),
      ...(input.label ? { label: input.label } : {}),
      ...(input.principalId ? { principalId: input.principalId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.isSystemAdmin !== undefined ? { isSystemAdmin: input.isSystemAdmin } : {}),
      ...(input.authMethod ? { authMethod: input.authMethod } : {}),
      ...(input.allowPrivateHosts !== undefined
        ? { allowPrivateHosts: input.allowPrivateHosts }
        : prevEntry?.allowPrivateHosts !== undefined
          ? { allowPrivateHosts: prevEntry.allowPrivateHosts }
          : {}),
      savedAt: prevEntry?.savedAt ?? nowIso,
      updatedAt: nowIso
    });

    const nextBridges: Record<string, SavedBridgeCredentialEntry> = {
      ...prevStore.bridges,
      [key]: entry
    };
    const shouldBeDefault = input.setDefault === true || !prevStore.defaultBridgeUrl;
    const nextDefault = shouldBeDefault ? key : prevStore.defaultBridgeUrl;

    const nextStore = BridgeCredentialsStoreSchema.parse({
      schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
      updatedAt: nowIso,
      ...(nextDefault ? { defaultBridgeUrl: nextDefault } : {}),
      bridges: nextBridges
    });
    atomicWriteJsonSync(filePath, nextStore, 0o600);
    return { filePath, entry, isDefault: nextDefault === key };
  });
}

export function removeBridgeCredential(
  bridgeUrl?: string,
  options: CredentialStoreOptions & { all?: boolean } = {}
): { filePath: string; removed: SavedBridgeCredentialEntry[] } {
  const env = options.env ?? process.env;
  const loc = tryGetBridgeCredentialsPath(options.profileDir, env);
  if (!loc) {
    return { filePath: '(unset)', removed: [] };
  }
  const existingSnapshot = readBridgeCredentials(options);
  if (!existingSnapshot) {
    return { filePath: loc.filePath, removed: [] };
  }

  return withCredentialsLock(options, (_dir, filePath, current) => {
    if (!current) return { filePath, removed: [] };
    const nowIso = new Date().toISOString();

    if (options.all) {
      const removed = Object.values(current.bridges);
      atomicWriteJsonSync(
        filePath,
        {
          schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
          updatedAt: nowIso,
          bridges: {}
        },
        0o600
      );
      return { filePath, removed };
    }

    const targetKey = normalizeBridgeCredentialUrl(bridgeUrl) ?? current.defaultBridgeUrl ?? null;
    if (!targetKey || !Object.prototype.hasOwnProperty.call(current.bridges, targetKey)) {
      return { filePath, removed: [] };
    }

    const removedEntry = current.bridges[targetKey]!;
    const remaining: Record<string, SavedBridgeCredentialEntry> = {};
    for (const [k, v] of Object.entries(current.bridges)) {
      if (k !== targetKey) remaining[k] = v;
    }
    const remainingKeys = Object.keys(remaining);
    const nextDefault =
      current.defaultBridgeUrl === targetKey ? remainingKeys[0] : current.defaultBridgeUrl;

    atomicWriteJsonSync(
      filePath,
      {
        schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
        updatedAt: nowIso,
        ...(nextDefault ? { defaultBridgeUrl: nextDefault } : {}),
        bridges: remaining
      },
      0o600
    );
    return { filePath, removed: [removedEntry] };
  });
}

export function listSavedBridgeCredentials(options: CredentialStoreOptions = {}): {
  filePath: string;
  defaultBridgeUrl: string | null;
  entries: SanitizedBridgeCredentialSummary[];
} {
  const env = options.env ?? process.env;
  const loc = tryGetBridgeCredentialsPath(options.profileDir, env);
  const filePath = loc ? loc.filePath : '(unset — set N1_PROFILE_DIR)';
  const store = readBridgeCredentials(options);
  if (!store) {
    return { filePath, defaultBridgeUrl: null, entries: [] };
  }
  const entries = Object.values(store.bridges).map((entry) => ({
    bridgeUrl: entry.bridgeUrl,
    ...(entry.tokenId ? { tokenId: entry.tokenId } : {}),
    ...(entry.prefix ? { prefix: entry.prefix } : {}),
    ...(entry.label ? { label: entry.label } : {}),
    ...(entry.principalId ? { principalId: entry.principalId } : {}),
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.email ? { email: entry.email } : {}),
    ...(entry.isSystemAdmin !== undefined ? { isSystemAdmin: entry.isSystemAdmin } : {}),
    ...(entry.authMethod ? { authMethod: entry.authMethod } : {}),
    ...(entry.allowPrivateHosts !== undefined ? { allowPrivateHosts: entry.allowPrivateHosts } : {}),
    savedAt: entry.savedAt,
    updatedAt: entry.updatedAt,
    isDefault: store.defaultBridgeUrl === entry.bridgeUrl
  }));
  return {
    filePath,
    defaultBridgeUrl: store.defaultBridgeUrl ?? null,
    entries
  };
}

/**
 * Resolves effective Bridge URL, Bearer token, and host-scoped `allowPrivateHosts` from:
 *  1. Explicit CLI/API options
 *  2. Environment variables (`N1_BRIDGE_URL`, `N1_BRIDGE_TOKEN`, `N1_BRIDGE_PRINCIPAL`, `N1_ALLOW_PRIVATE_HOSTS`)
 *  3. User-owned host credential store (`~/.numberone/credentials.json`, mode `0o600`), surviving all `n1` upgrades.
 *
 * Security invariant: saved `allowPrivateHosts: true` is ONLY honored when the target Bridge URL
 * matches the exact normalized URL that the host user explicitly logged into — never for arbitrary
 * workspace-supplied URLs.
 */
export function resolveStoredBridgeAuth(
  input: ResolveStoredBridgeAuthInput = {}
): ResolvedStoredBridgeAuth {
  const env = input.env ?? process.env;
  const store = readBridgeCredentials({ profileDir: input.profileDir, env });

  const rawUrl =
    input.bridgeUrl?.trim() ||
    env.N1_BRIDGE_URL?.trim() ||
    store?.defaultBridgeUrl ||
    undefined;
  const normalizedUrl = normalizeBridgeCredentialUrl(rawUrl) ?? undefined;

  const matchedEntry = normalizedUrl ? store?.bridges[normalizedUrl] : undefined;
  const envAllowPrivate = env.N1_ALLOW_PRIVATE_HOSTS === '1';
  const savedAllowPrivate = Boolean(
    matchedEntry && normalizedUrl === matchedEntry.bridgeUrl && matchedEntry.allowPrivateHosts === true
  );
  const allowPrivateHosts = input.allowPrivateHosts === true || envAllowPrivate || savedAllowPrivate;

  const explicitToken = input.token?.trim();
  const envToken = env.N1_BRIDGE_TOKEN?.trim();
  const principal = input.principal?.trim() || env.N1_BRIDGE_PRINCIPAL?.trim() || undefined;

  if (explicitToken) {
    return {
      ...(normalizedUrl ? { bridgeUrl: normalizedUrl } : {}),
      token: explicitToken,
      ...(principal ? { principal } : {}),
      allowPrivateHosts,
      source: 'explicit',
      ...(matchedEntry ? { entry: matchedEntry } : {})
    };
  }

  if (envToken) {
    return {
      ...(normalizedUrl ? { bridgeUrl: normalizedUrl } : {}),
      token: envToken,
      ...(principal ? { principal } : {}),
      allowPrivateHosts,
      source: 'env',
      ...(matchedEntry ? { entry: matchedEntry } : {})
    };
  }

  if (matchedEntry?.token) {
    return {
      bridgeUrl: matchedEntry.bridgeUrl,
      token: matchedEntry.token,
      ...(principal ? { principal } : {}),
      allowPrivateHosts,
      source: 'credentials',
      entry: matchedEntry
    };
  }

  return {
    ...(normalizedUrl ? { bridgeUrl: normalizedUrl } : {}),
    ...(principal ? { principal } : {}),
    allowPrivateHosts,
    source: 'none'
  };
}

function tryOpenBrowserUrl(targetUrl: string, expectedOrigin: string): boolean {
  let safeUrl: string | null = null;
  try {
    validateHttpUrl(targetUrl, { allowPrivateHosts: true, requireHttps: false });
    const parsed = new URL(targetUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.origin !== expectedOrigin ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    safeUrl = rebuildFromAlphabet(parsed.href, SAFE_LAUNCH_URL_ALPHABET, 2048);
  } catch {
    return false;
  }
  if (!safeUrl) return false;
  try {
    let bin: string;
    let args: string[];
    if (process.platform === 'darwin') {
      bin = 'open';
      args = [safeUrl];
    } else if (process.platform === 'win32') {
      bin = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', safeUrl];
    } else {
      bin = 'xdg-open';
      args = [safeUrl];
    }
    const child = spawn(bin, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false
    });
    child.on('error', () => {
      // Headless / SSH environment — URL is already displayed to operator
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function parseJsonSafe(rawText: string): Record<string, unknown> {
  if (!rawText.trim()) return {};
  try {
    const parsed = JSON.parse(rawText) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function formatBridgeHttpError(status: number, body: Record<string, unknown>, rawText: string): string {
  const errObj = body.error;
  if (errObj && typeof errObj === 'object' && 'message' in errObj) {
    const rec = errObj as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? `${rec.code} — ` : '';
    return `HTTP ${status}: ${code}${redactSecrets(String(rec.message ?? ''))}`;
  }
  return `HTTP ${status}: ${redactSecrets(rawText.slice(0, 300))}`;
}

function readPortableDeviceKeyFile(keyFilePath: string): string {
  const resolved = path.resolve(keyFilePath);
  const raw = readTextFileSafe(resolved, 64_000);
  if (raw === null) {
    throw new Error(`Unable to read device key file (missing, symlink, or oversized): ${resolved}`);
  }
  const trimmed = raw.trim();
  let candidate = '';
  if (trimmed.startsWith('n1b_dkey_')) {
    candidate = trimmed;
  } else {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error(`Device key file is not valid JSON or raw n1b_dkey_ token: ${resolved}`);
    }
    candidate =
      typeof parsed.deviceKey === 'string'
        ? parsed.deviceKey
        : typeof parsed.key === 'string'
          ? parsed.key
          : '';
  }
  const clean = rebuildFromAlphabet(candidate.trim(), SAFE_SECRET_ALPHABET, 300);
  if (!clean || !/^n1b_dkey_[A-Za-z0-9_-]{8,256}$/.test(clean)) {
    throw new Error(`Device key file does not contain a valid n1b_dkey_... key: ${resolved}`);
  }
  return clean;
}

async function bridgeJsonFetch(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'DELETE';
    headers?: Record<string, string>;
    body?: unknown;
    allowPrivateHosts: boolean;
    timeoutMs: number;
  }
): Promise<{ status: number; data: Record<string, unknown>; rawText: string }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'numberone-cli-auth/1.2',
    ...(options.headers ?? {})
  };
  let serialized: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serialized = JSON.stringify(options.body);
  }
  let res: Response;
  try {
    res = await resilientFetch(url, {
      method: options.method,
      headers,
      body: serialized,
      timeoutMs: options.timeoutMs,
      allowPrivateHosts: options.allowPrivateHosts,
      requireHttps: !options.allowPrivateHosts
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
  const rawText = await readResponseTextBounded(res, 1_000_000, options.timeoutMs);
  return { status: res.status, data: parseJsonSafe(rawText), rawText };
}

/**
 * Authenticates `n1` once against a remote or LAN NumberOne Bridge and persists the revocable
 * credential in `~/.numberone/credentials.json` (`0o600`), surviving all future `n1` updates.
 *
 * Supports:
 *  - Interactive browser approval (`POST /api/v1/auth/cli/start` + `/poll`) using your Bridge
 *    Google OAuth, 1-Click Device Security Key, or Local Email + Password session
 *  - Headless Portable Device Key (`.n1b-device-key.json`) or Local Email + Password exchange
 *  - Direct Bearer token verification (`--token`)
 */
export async function loginToRemoteBridge(
  options: RemoteBridgeLoginOptions
): Promise<RemoteBridgeLoginResult> {
  const env = options.env ?? process.env;
  const baseUrl = normalizeBridgeCredentialUrl(options.bridgeUrl);
  if (!baseUrl) {
    throw new Error(`Invalid NumberOne Bridge URL: "${options.bridgeUrl}"`);
  }
  const allowPrivateHosts =
    options.allowPrivateHosts === true || env.N1_ALLOW_PRIVATE_HOSTS === '1';
  const httpTimeoutMs = 15_000;
  const hostName = os.hostname() || 'workstation';
  const client = options.client?.trim() || 'numberone-cli';
  const defaultLabel = options.label?.trim() || `${client}:${hostName}`;

  // 1. Direct token verification & save
  if (options.token?.trim()) {
    const rawToken = options.token.trim();
    const res = await bridgeJsonFetch(`${baseUrl}/api/v1/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${rawToken}` },
      allowPrivateHosts,
      timeoutMs: httpTimeoutMs
    });
    if (res.status < 200 || res.status >= 300 || !res.data.actor || typeof res.data.actor !== 'object') {
      throw new Error(`Bridge token verification failed (${formatBridgeHttpError(res.status, res.data, res.rawText)})`);
    }
    const actor = res.data.actor as {
      principalId: string;
      displayName: string;
      email?: string;
      isSystemAdmin?: boolean;
      authMethod?: string;
    };
    const saved = saveBridgeCredential(
      {
        bridgeUrl: baseUrl,
        token: rawToken,
        label: defaultLabel,
        principalId: actor.principalId,
        displayName: actor.displayName,
        email: actor.email,
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod: actor.authMethod ?? 'api_token',
        allowPrivateHosts,
        setDefault: options.setDefault
      },
      { profileDir: options.profileDir, env }
    );
    return {
      bridgeUrl: baseUrl,
      credentialsFile: saved.filePath,
      prefix: saved.entry.prefix ?? rawToken.slice(0, 12),
      label: saved.entry.label,
      principalId: actor.principalId,
      displayName: actor.displayName,
      ...(actor.email ? { email: actor.email } : {}),
      isSystemAdmin: Boolean(actor.isSystemAdmin),
      authMethod: actor.authMethod ?? 'api_token',
      allowPrivateHosts,
      isDefault: saved.isDefault
    };
  }

  // 2. Headless Portable Device Key or Local Email + Password exchange
  const resolvedDeviceKey = options.keyFilePath
    ? readPortableDeviceKeyFile(options.keyFilePath)
    : options.deviceKey?.trim();
  if (resolvedDeviceKey || (options.email?.trim() && options.password)) {
    const body = resolvedDeviceKey
      ? { deviceKey: resolvedDeviceKey, label: defaultLabel }
      : { email: options.email!.trim(), password: options.password!, label: defaultLabel };
    const res = await bridgeJsonFetch(`${baseUrl}/api/v1/auth/cli/exchange`, {
      method: 'POST',
      body,
      allowPrivateHosts,
      timeoutMs: httpTimeoutMs
    });
    if (
      res.status < 200 ||
      res.status >= 300 ||
      typeof res.data.token !== 'string' ||
      !res.data.actor ||
      typeof res.data.actor !== 'object'
    ) {
      throw new Error(`Bridge CLI exchange failed (${formatBridgeHttpError(res.status, res.data, res.rawText)})`);
    }
    const actor = res.data.actor as {
      principalId: string;
      displayName: string;
      email?: string;
      isSystemAdmin?: boolean;
    };
    const tokenId = typeof res.data.tokenId === 'string' ? res.data.tokenId : undefined;
    const prefix = typeof res.data.prefix === 'string' ? res.data.prefix : res.data.token.slice(0, 12);
    const label = typeof res.data.label === 'string' ? res.data.label : defaultLabel;
    const authMethod = resolvedDeviceKey ? 'cli_device_key' : 'cli_local_password';
    const saved = saveBridgeCredential(
      {
        bridgeUrl: baseUrl,
        token: res.data.token,
        tokenId,
        prefix,
        label,
        principalId: actor.principalId,
        displayName: actor.displayName,
        email: actor.email,
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod,
        allowPrivateHosts,
        setDefault: options.setDefault
      },
      { profileDir: options.profileDir, env }
    );
    return {
      bridgeUrl: baseUrl,
      credentialsFile: saved.filePath,
      ...(tokenId ? { tokenId } : {}),
      prefix,
      label,
      principalId: actor.principalId,
      displayName: actor.displayName,
      ...(actor.email ? { email: actor.email } : {}),
      isSystemAdmin: Boolean(actor.isSystemAdmin),
      authMethod,
      allowPrivateHosts,
      isDefault: saved.isDefault
    };
  }

  // 3. Interactive Browser Device-Code Approval Flow
  const startRes = await bridgeJsonFetch(`${baseUrl}/api/v1/auth/cli/start`, {
    method: 'POST',
    body: {
      client,
      hostname: hostName,
      deviceName: options.deviceName?.trim() || `${client} on ${hostName}`,
      label: defaultLabel
    },
    allowPrivateHosts,
    timeoutMs: httpTimeoutMs
  });
  if (
    startRes.status < 200 ||
    startRes.status >= 300 ||
    typeof startRes.data.requestId !== 'string' ||
    typeof startRes.data.pollSecret !== 'string' ||
    typeof startRes.data.userCode !== 'string' ||
    typeof startRes.data.verificationUrl !== 'string'
  ) {
    throw new Error(
      `Could not start Bridge CLI login (${formatBridgeHttpError(startRes.status, startRes.data, startRes.rawText)})`
    );
  }

  const requestId = startRes.data.requestId;
  const pollSecret = startRes.data.pollSecret;
  const userCode = startRes.data.userCode;
  const verificationUrl = startRes.data.verificationUrl;
  const expiresAt =
    typeof startRes.data.expiresAt === 'string'
      ? startRes.data.expiresAt
      : new Date(Date.now() + 600_000).toISOString();
  const pollIntervalMs =
    typeof startRes.data.pollIntervalMs === 'number' && startRes.data.pollIntervalMs >= 100
      ? startRes.data.pollIntervalMs
      : 1500;

  if (options.onVerificationPrompt) {
    await options.onVerificationPrompt({ userCode, verificationUrl, expiresAt });
  }
  if (!options.noBrowser) {
    tryOpenBrowserUrl(verificationUrl, new URL(baseUrl).origin);
  }

  const deadlineMs = Date.now() + Math.max(2000, options.timeoutMs ?? 600_000);
  while (Date.now() < deadlineMs) {
    const pollRes = await bridgeJsonFetch(`${baseUrl}/api/v1/auth/cli/poll`, {
      method: 'POST',
      body: { requestId, pollSecret },
      allowPrivateHosts,
      timeoutMs: httpTimeoutMs
    });
    const status = typeof pollRes.data.status === 'string' ? pollRes.data.status : '';

    if (pollRes.status === 200 && status === 'approved' && typeof pollRes.data.token === 'string') {
      const actor = (pollRes.data.actor ?? {}) as {
        principalId?: string;
        displayName?: string;
        email?: string;
        isSystemAdmin?: boolean;
        authMethod?: string;
      };
      const tokenId = typeof pollRes.data.tokenId === 'string' ? pollRes.data.tokenId : undefined;
      const prefix =
        typeof pollRes.data.prefix === 'string'
          ? pollRes.data.prefix
          : pollRes.data.token.slice(0, 12);
      const label = typeof pollRes.data.label === 'string' ? pollRes.data.label : defaultLabel;
      const principalId = actor.principalId ?? 'system:admin';
      const displayName = actor.displayName ?? principalId;
      const authMethod = `cli_browser_${actor.authMethod ?? 'session'}`;

      const saved = saveBridgeCredential(
        {
          bridgeUrl: baseUrl,
          token: pollRes.data.token,
          tokenId,
          prefix,
          label,
          principalId,
          displayName,
          email: actor.email,
          isSystemAdmin: Boolean(actor.isSystemAdmin),
          authMethod,
          allowPrivateHosts,
          setDefault: options.setDefault
        },
        { profileDir: options.profileDir, env }
      );
      return {
        bridgeUrl: baseUrl,
        credentialsFile: saved.filePath,
        ...(tokenId ? { tokenId } : {}),
        prefix,
        label,
        principalId,
        displayName,
        ...(actor.email ? { email: actor.email } : {}),
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod,
        allowPrivateHosts,
        isDefault: saved.isDefault
      };
    }

    if (pollRes.status === 202 || status === 'pending') {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    if (pollRes.status === 403 || status === 'denied') {
      throw new Error(`CLI login request ${userCode} was denied in the browser.`);
    }
    if (pollRes.status === 410 || status === 'expired' || status === 'consumed') {
      throw new Error(`CLI login request ${userCode} expired before approval.`);
    }
    throw new Error(
      `Bridge CLI login polling failed (${formatBridgeHttpError(pollRes.status, pollRes.data, pollRes.rawText)})`
    );
  }

  throw new Error(`Timed out waiting for browser approval of CLI login ${userCode}.`);
}

export async function logoutFromRemoteBridge(
  options: CredentialStoreOptions & {
    bridgeUrl?: string;
    all?: boolean;
    revoke?: boolean;
    allowPrivateHosts?: boolean;
  } = {}
): Promise<RemoteBridgeLogoutResult> {
  const env = options.env ?? process.env;
  const { filePath, removed } = removeBridgeCredential(options.bridgeUrl, {
    profileDir: options.profileDir,
    env,
    all: options.all
  });

  const revokedTokenIds: string[] = [];
  const warnings: string[] = [];

  if (options.revoke !== false) {
    for (const entry of removed) {
      if (!entry.tokenId || !entry.token) continue;
      const allowPrivate =
        options.allowPrivateHosts === true ||
        env.N1_ALLOW_PRIVATE_HOSTS === '1' ||
        entry.allowPrivateHosts === true;
      try {
        const res = await bridgeJsonFetch(
          `${entry.bridgeUrl}/api/v1/tokens/${encodeURIComponent(entry.tokenId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${entry.token}` },
            allowPrivateHosts: allowPrivate,
            timeoutMs: 10_000
          }
        );
        if (res.status >= 200 && res.status < 300) {
          revokedTokenIds.push(entry.tokenId);
        } else {
          warnings.push(
            `Could not revoke ${entry.tokenId} on ${entry.bridgeUrl}: HTTP ${res.status}`
          );
        }
      } catch (err) {
        warnings.push(
          `Could not reach ${entry.bridgeUrl} to revoke ${entry.tokenId}: ${redactSecrets(
            err instanceof Error ? err.message : String(err)
          )}`
        );
      }
    }
  }

  return {
    ok: true,
    credentialsFile: filePath,
    removedBridges: removed.map((r) => r.bridgeUrl),
    revokedTokenIds,
    warnings
  };
}

export async function checkRemoteBridgeWhoami(
  options: ResolveStoredBridgeAuthInput & { offline?: boolean } = {}
): Promise<RemoteBridgeWhoamiResult> {
  const env = options.env ?? process.env;
  const listed = listSavedBridgeCredentials({ profileDir: options.profileDir, env });
  const resolved = resolveStoredBridgeAuth(options);

  let actor: RemoteBridgeWhoamiResult['actor'] = null;
  let error: string | undefined;

  if (!options.offline && resolved.bridgeUrl && resolved.token) {
    try {
      const res = await bridgeJsonFetch(`${resolved.bridgeUrl}/api/v1/me`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${resolved.token}` },
        allowPrivateHosts: resolved.allowPrivateHosts,
        timeoutMs: 10_000
      });
      if (res.status >= 200 && res.status < 300 && res.data.actor && typeof res.data.actor === 'object') {
        const raw = res.data.actor as {
          principalId?: string;
          displayName?: string;
          email?: string;
          isSystemAdmin?: boolean;
          authMethod?: string;
        };
        actor = {
          principalId: String(raw.principalId ?? 'unknown'),
          displayName: String(raw.displayName ?? raw.principalId ?? 'unknown'),
          ...(typeof raw.email === 'string' ? { email: raw.email } : {}),
          isSystemAdmin: Boolean(raw.isSystemAdmin),
          authMethod: String(raw.authMethod ?? 'api_token')
        };
      } else {
        error = formatBridgeHttpError(res.status, res.data, res.rawText);
      }
    } catch (err) {
      error = redactSecrets(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    credentialsFile: listed.filePath,
    defaultBridgeUrl: listed.defaultBridgeUrl,
    targetBridgeUrl: resolved.bridgeUrl ?? null,
    authSource: resolved.source,
    authenticated: Boolean(actor),
    actor,
    ...(error ? { error } : {}),
    savedBridges: listed.entries
  };
}
