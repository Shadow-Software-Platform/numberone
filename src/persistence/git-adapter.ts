import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { hashObject } from '../core/hash.js';
import { RemoteRecordRef, StreamEvent, StreamEventSchema } from '../core/types.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';
import { isGitRepository } from '../watchers/git-hooks.js';
import {
  CommitPushBatchResult,
  PersistenceAdapter,
  PulledExternalEvent,
  PushBatchContext,
  PushEventContext,
  PushEventOutcome
} from './types.js';

export const DEFAULT_GIT_STREAM_REF = 'refs/numberone/stream';
export const DEFAULT_GIT_STREAM_REMOTE = 'origin';
export const DEFAULT_GIT_STREAM_MAX_BLOB_BYTES = 5 * 1024 * 1024; // 5 MiB

const SAFE_GIT_REF_RX = /^refs\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SAFE_GIT_REMOTE_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_PATH_SEGMENT_RX = /^[A-Za-z0-9._-]{1,120}$/;
const SHA256_HEX_RX = /^[a-f0-9]{64}$/;
const GIT_OID_RX = /^[a-f0-9]{40,64}$/;

export interface GitAdapterConfig {
  enabled: boolean;
  workspaceRoot: string;
  workspaceId?: string;
  /** Target Git ref (default: `refs/numberone/stream`). Supports custom refs or orphan branches (e.g. `refs/heads/numberone-stream`). */
  ref?: string;
  /** Git remote name to push/fetch (default: `origin`). Empty string disables remote push/fetch. */
  remote?: string;
  /** Whether to push/fetch the stream ref to/from `remote` when configured (default: `true`). */
  pushRemote?: boolean;
  /** If `true`, fail `syncPush()` if `remote` is missing instead of committing locally only (default: `false`). */
  requireRemotePush?: boolean;
  /** Whether to persist `.numberone/stream/blobs/*` blobs in the Git stream tree (default: `true`). */
  includeBlobs?: boolean;
  /** Maximum individual blob size in bytes persisted to Git (default: 5 MiB). */
  maxBlobBytes?: number;
}

export interface GitStreamWorkspaceManifest {
  schemaVersion: 1;
  workspaceId: string;
  workspaceName: string;
  ref: string;
  lastSeq: number;
  lastEventId: string | null;
  lastEventHash: string;
  eventCount: number;
  blobCount: number;
  updatedAt: string;
}

export interface GitStreamIndex {
  schemaVersion: 1;
  streams: Record<
    string,
    {
      workspaceName: string;
      lastSeq: number;
      lastEventId: string | null;
      lastEventHash: string;
      eventCount: number;
      updatedAt: string;
    }
  >;
  updatedAt: string;
}

interface StagedGitEvent {
  event: StreamEvent;
  eventPath: string;
  eventBuf: Buffer;
  blobOid: string;
  fallbackFields: string[];
}

export interface FastImportFileEntry {
  path: string;
  /** Inline content buffer (mutually exclusive with `existingOid`). */
  content?: Buffer;
  /** Reference an existing Git blob OID already in the repository object store. */
  existingOid?: string;
}

/**
 * Validates a Git ref name against ref-format and argument-injection attacks.
 */
export function validateGitRefName(ref: string): string {
  const trimmed = ref.trim();
  if (!SAFE_GIT_REF_RX.test(trimmed)) {
    throw new Error(`Invalid Git stream ref "${ref}". Expected a safe ref starting with "refs/" (e.g. "refs/numberone/stream").`);
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock')
  ) {
    throw new Error(`Invalid Git stream ref "${ref}" (contains forbidden ref sequence).`);
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.lock')) {
      throw new Error(`Invalid Git stream ref segment "${seg}" in "${ref}".`);
    }
  }
  return trimmed;
}

/**
 * Validates a Git remote name (empty string allowed to disable remote push/fetch).
 */
export function validateGitRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (trimmed === '') return '';
  if (!SAFE_GIT_REMOTE_RX.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid Git remote name "${remote}".`);
  }
  return trimmed;
}

function validateSafeSegment(value: string, label: string): string {
  if (!SAFE_PATH_SEGMENT_RX.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${label} segment "${value}" for Git stream storage.`);
  }
  return value;
}

/**
 * Computes the deterministic sharded path inside the Git stream tree for an event.
 * Sharding 1,000 events per directory keeps Git tree objects compact at scale.
 */
export function gitStreamEventPath(workspaceId: string, seq: number, eventId: string): string {
  const safeWs = validateSafeSegment(workspaceId, 'workspaceId');
  const safeId = validateSafeSegment(eventId, 'eventId');
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error(`Invalid event sequence number "${seq}" for Git stream path.`);
  }
  const shard = String(Math.floor((seq - 1) / 1000)).padStart(5, '0');
  const paddedSeq = String(seq).padStart(8, '0');
  return `streams/${safeWs}/events/${shard}/${paddedSeq}-${safeId}.json`;
}

/**
 * Computes the deterministic content-addressed path inside the Git stream tree for a fallback blob.
 */
export function gitStreamBlobPath(workspaceId: string, sha256: string): string {
  const safeWs = validateSafeSegment(workspaceId, 'workspaceId');
  const clean = sha256.replace(/^n1:\/\/fallback\//, '');
  if (!SHA256_HEX_RX.test(clean)) {
    throw new Error(`Invalid SHA-256 blob hash "${sha256}" for Git stream path.`);
  }
  return `streams/${safeWs}/blobs/${clean.slice(0, 2)}/${clean}`;
}

/**
 * Serializes a StreamEvent deterministically for Git persistence, stripping mutable remote refs
 * so the Git blob OID is stable and free of circular references.
 */
export function serializeEventForGit(event: StreamEvent): Buffer {
  const canonicalEvent: StreamEvent = {
    ...event,
    storageManifest: {
      local: true,
      fallbackBlobHashes: event.blobs.map((b) => b.sha256),
      remotes: {}
    }
  };
  return Buffer.from(JSON.stringify(canonicalEvent, null, 2) + '\n', 'utf8');
}

/**
 * Computes the exact Git blob object ID (`sha1` or `sha256`) for raw bytes in memory.
 */
export function computeGitBlobOid(data: Buffer, objectFormat: 'sha1' | 'sha256' = 'sha1'): string {
  const header = Buffer.from(`blob ${data.length}\0`, 'utf8');
  return crypto.createHash(objectFormat).update(header).update(data).digest('hex');
}

function computeCanonicalStreamEventHash(event: StreamEvent): string {
  return hashObject({
    schemaVersion: event.schemaVersion,
    id: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    type: event.type,
    actor: event.actor,
    harness: event.harness,
    sessionId: event.sessionId,
    causationId: event.causationId ?? null,
    correlationId: event.correlationId ?? null,
    summary: event.summary,
    tags: event.tags,
    affectedPaths: event.affectedPaths,
    payload: event.payload,
    blobs: event.blobs,
    prevHash: event.prevHash
  });
}

function assertSafeFastImportPath(filePath: string): void {
  if (
    !filePath ||
    filePath.startsWith('/') ||
    filePath.includes('..') ||
    /[\r\n\t"\0 ]/.test(filePath)
  ) {
    throw new Error(`Unsafe Git fast-import tree path: "${filePath}"`);
  }
}

/**
 * Formats a `git fast-import` commit payload buffer that updates `ref` atomically
 * without touching the checked-out branch, working tree, or `.git/index`.
 */
export function formatFastImportStream(options: {
  ref: string;
  committerName: string;
  committerEmail: string;
  timestampSec: number;
  message: string;
  parentCommit?: string | null;
  mergeCommit?: string | null;
  files: FastImportFileEntry[];
}): Buffer {
  const safeRef = validateGitRefName(options.ref);
  const safeName = options.committerName.replace(/[\r\n<>]/g, '').trim() || 'Number One';
  const safeEmail = options.committerEmail.replace(/[\r\n<>\s]/g, '').trim() || 'numberone@local';
  const ts = Math.max(0, Math.floor(options.timestampSec));
  const msgBuf = Buffer.from(options.message, 'utf8');

  const chunks: Buffer[] = [
    Buffer.from(`commit ${safeRef}\n`, 'utf8'),
    Buffer.from(`committer ${safeName} <${safeEmail}> ${ts} +0000\n`, 'utf8'),
    Buffer.from(`data ${msgBuf.length}\n`, 'utf8'),
    msgBuf,
    Buffer.from('\n', 'utf8')
  ];

  if (options.parentCommit) {
    if (!GIT_OID_RX.test(options.parentCommit)) {
      throw new Error(`Invalid parent commit OID "${options.parentCommit}"`);
    }
    chunks.push(Buffer.from(`from ${options.parentCommit}\n`, 'utf8'));
  }

  if (options.mergeCommit) {
    if (!GIT_OID_RX.test(options.mergeCommit)) {
      throw new Error(`Invalid merge commit OID "${options.mergeCommit}"`);
    }
    chunks.push(Buffer.from(`merge ${options.mergeCommit}\n`, 'utf8'));
  }

  for (const entry of options.files) {
    assertSafeFastImportPath(entry.path);
    if (entry.existingOid) {
      if (!GIT_OID_RX.test(entry.existingOid)) {
        throw new Error(`Invalid Git blob OID "${entry.existingOid}" for "${entry.path}"`);
      }
      chunks.push(Buffer.from(`M 100644 ${entry.existingOid} ${entry.path}\n`, 'utf8'));
    } else if (entry.content !== undefined) {
      chunks.push(Buffer.from(`M 100644 inline ${entry.path}\n`, 'utf8'));
      chunks.push(Buffer.from(`data ${entry.content.length}\n`, 'utf8'));
      chunks.push(entry.content);
      chunks.push(Buffer.from('\n', 'utf8'));
    }
  }

  chunks.push(Buffer.from('\n', 'utf8'));
  return Buffer.concat(chunks);
}

function isSyncBookkeepingEvent(event: StreamEvent): boolean {
  return (
    event.type === 'sync.pushed' ||
    event.type === 'sync.pulled' ||
    event.type === 'sync.reconciled'
  );
}

/**
 * Native Git Stream Persistence Adapter.
 *
 * Persists the complete Number One event stream and content-addressed fallback blobs natively
 * in Git on a dedicated custom ref (`refs/numberone/stream` by default) or orphan branch using
 * pure Git plumbing (`git fast-import`, `git ls-tree`, `git cat-file`, `git push --no-verify`,
 * `git fetch`) — never touching the user's working tree, staging index, or code branches, and
 * never polluting GitHub Issues.
 */
export class GitPersistenceAdapter implements PersistenceAdapter {
  public readonly backend = 'git' as const;
  public readonly name: string;
  public readonly ref: string;
  public readonly remote: string;

  private readonly config: GitAdapterConfig;
  private readonly workspaceRoot: string;
  private readonly pushRemote: boolean;
  private readonly requireRemotePush: boolean;
  private readonly includeBlobs: boolean;
  private readonly maxBlobBytes: number;
  private workspaceId: string;

  private objectFormatCache: 'sha1' | 'sha256' | null = null;
  private treeCache = new Map<string, Map<string, string>>();

  // Per-batch staging state (cleared on beginPushBatch & after commitPushBatch)
  private batchHasSubstantiveEvents = true;
  private batchWorkspaceName = '';
  private stagedEvents: StagedGitEvent[] = [];
  private stagedBlobs = new Map<string, Buffer>();

  constructor(config: GitAdapterConfig) {
    this.config = config;
    this.workspaceRoot = path.resolve(config.workspaceRoot);
    this.ref = validateGitRefName(config.ref ?? DEFAULT_GIT_STREAM_REF);
    this.remote = validateGitRemoteName(config.remote ?? DEFAULT_GIT_STREAM_REMOTE);
    this.pushRemote = config.pushRemote !== false;
    this.requireRemotePush = Boolean(config.requireRemotePush);
    this.includeBlobs = config.includeBlobs !== false;
    this.maxBlobBytes =
      typeof config.maxBlobBytes === 'number' &&
      Number.isFinite(config.maxBlobBytes) &&
      config.maxBlobBytes > 0
        ? Math.floor(config.maxBlobBytes)
        : DEFAULT_GIT_STREAM_MAX_BLOB_BYTES;
    this.workspaceId = config.workspaceId
      ? validateSafeSegment(config.workspaceId, 'workspaceId')
      : 'default';
    this.name = this.remote ? `git:${this.remote}@${this.ref}` : `git:${this.ref}`;
  }

  public isConfigured(): boolean {
    return Boolean(this.config.enabled && isGitRepository(this.workspaceRoot));
  }

  public async ensureTaxonomy(): Promise<void> {
    // No external taxonomy setup required; Git ref is created atomically on first commit.
  }

  private gitEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0'
    };
  }

  private execGit(
    args: string[],
    options: { input?: Buffer | string; timeoutMs?: number; maxBuffer?: number } = {}
  ): Buffer {
    return execFileSync('git', args, {
      cwd: this.workspaceRoot,
      input: options.input,
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.gitEnv()
    });
  }

  private execGitUtf8(
    args: string[],
    options: { input?: Buffer | string; timeoutMs?: number; maxBuffer?: number } = {}
  ): string {
    return this.execGit(args, options).toString('utf8').trim();
  }

  private tryExecGitUtf8(args: string[], timeoutMs = 15_000): string | null {
    try {
      return this.execGitUtf8(args, { timeoutMs });
    } catch {
      return null;
    }
  }

  private getObjectFormat(): 'sha1' | 'sha256' {
    if (this.objectFormatCache) return this.objectFormatCache;
    const fmt = this.tryExecGitUtf8(['rev-parse', '--show-object-format']);
    this.objectFormatCache = fmt === 'sha256' ? 'sha256' : 'sha1';
    return this.objectFormatCache;
  }

  private revParse(refSpec: string): string | null {
    const out = this.tryExecGitUtf8(['rev-parse', '--verify', '--quiet', refSpec]);
    return out && GIT_OID_RX.test(out) ? out : null;
  }

  public getRefTipSha(): string | null {
    return this.revParse(this.ref);
  }

  private isAncestor(ancestorSha: string, descendantSha: string): boolean {
    if (ancestorSha === descendantSha) return true;
    try {
      this.execGit(['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
      return true;
    } catch {
      return false;
    }
  }

  private hasConfiguredRemote(): boolean {
    if (!this.remote) return false;
    return this.tryExecGitUtf8(['remote', 'get-url', '--', this.remote]) !== null;
  }

  private trackingRefName(): string {
    const tail = this.ref.replace(/^refs\//, '');
    return `refs/numberone/remotes/${this.remote}/${tail}`;
  }

  private fetchRemoteRef(): { fetched: boolean; remoteTip: string | null } {
    if (!this.remote || !this.pushRemote || !this.hasConfiguredRemote()) {
      return { fetched: false, remoteTip: null };
    }
    const trackingRef = this.trackingRefName();
    try {
      this.execGit(['fetch', '--no-tags', '--quiet', '--', this.remote, `+${this.ref}:${trackingRef}`], {
        timeoutMs: 30_000
      });
      return { fetched: true, remoteTip: this.revParse(trackingRef) };
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: Buffer | string }).stderr ?? '')
          : '';
      // Remote simply doesn't have the ref yet (first-ever push) — not an error.
      if (/couldn't find remote ref|no such ref|not found/i.test(stderr)) {
        return { fetched: false, remoteTip: null };
      }
      // Best-effort fetch; return cached tracking ref if available (push will enforce remote connectivity)
      return { fetched: false, remoteTip: this.revParse(trackingRef) };
    }
  }

  private assertNotCheckedOutBranch(): void {
    const headRef = this.tryExecGitUtf8(['symbolic-ref', '-q', 'HEAD']);
    if (headRef && headRef === this.ref) {
      throw new Error(
        `Refusing to update currently checked-out branch "${this.ref}" via Git stream persistence; configure a dedicated ref such as "refs/numberone/stream".`
      );
    }
  }

  private listTreeEntries(commitSha: string): Map<string, string> {
    const cached = this.treeCache.get(commitSha);
    if (cached) return cached;
    const raw = this.execGitUtf8(['ls-tree', '-r', '--full-tree', commitSha]);
    const map = new Map<string, string>();
    if (raw) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        const tabIdx = line.indexOf('\t');
        if (tabIdx === -1) continue;
        const meta = line.slice(0, tabIdx).split(' ');
        const oid = meta[2];
        const treePath = line.slice(tabIdx + 1);
        if (oid && GIT_OID_RX.test(oid) && treePath) {
          map.set(treePath, oid);
        }
      }
    }
    // Keep cache bounded
    if (this.treeCache.size > 16) {
      const oldest = this.treeCache.keys().next().value;
      if (oldest) this.treeCache.delete(oldest);
    }
    this.treeCache.set(commitSha, map);
    return map;
  }

  private readBlobByOid(oid: string): Buffer | null {
    if (!GIT_OID_RX.test(oid)) return null;
    try {
      return this.execGit(['cat-file', 'blob', oid]);
    } catch {
      return null;
    }
  }

  private readJsonFromCommit<T>(commitSha: string | null, treePath: string): T | null {
    if (!commitSha) return null;
    const tree = this.listTreeEntries(commitSha);
    const oid = tree.get(treePath);
    if (!oid) return null;
    const buf = this.readBlobByOid(oid);
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } catch {
      return null;
    }
  }

  private resolveCommitterIdentity(): { name: string; email: string } {
    const name = this.tryExecGitUtf8(['config', '--get', 'user.name']) || 'Number One';
    const email = this.tryExecGitUtf8(['config', '--get', 'user.email']) || 'numberone@local';
    return { name, email };
  }

  public async beginPushBatch(context: PushBatchContext): Promise<void> {
    this.assertNotCheckedOutBranch();
    if (context.workspaceId) {
      this.workspaceId = validateSafeSegment(context.workspaceId, 'workspaceId');
    }
    this.batchWorkspaceName = context.workspaceName;
    this.stagedEvents = [];
    this.stagedBlobs.clear();
    this.batchHasSubstantiveEvents = context.pendingEvents.some((e) => !isSyncBookkeepingEvent(e));
  }

  public async pushEvent(event: StreamEvent, context: PushEventContext): Promise<PushEventOutcome> {
    if (context.workspaceId) {
      this.workspaceId = validateSafeSegment(context.workspaceId, 'workspaceId');
    }

    // Avoid empty sync commits / infinite sync loops when only sync.* bookkeeping events are pending.
    // When a substantive event arrives, intervening sync.* events are included so the hash chain stays contiguous.
    if (!this.batchHasSubstantiveEvents && isSyncBookkeepingEvent(event)) {
      return {
        synced: false,
        deferred: true,
        fallbackFields: [],
        skippedReason: `Deferred ${event.type} until next substantive stream event`
      };
    }

    const eventPath = gitStreamEventPath(this.workspaceId, event.seq, event.id);
    const eventBuf = serializeEventForGit(event);
    const blobOid = computeGitBlobOid(eventBuf, this.getObjectFormat());

    const fallbackFields: string[] = [];
    if (this.includeBlobs) {
      for (const blob of event.blobs) {
        const raw = context.getBlobBuffer ? context.getBlobBuffer(blob.sha256) : null;
        if (!raw) {
          const utf8 = context.getBlobUtf8(blob.sha256);
          if (utf8 === null) {
            if (!fallbackFields.includes('missingBlob')) fallbackFields.push('missingBlob');
            continue;
          }
          const buf = Buffer.from(utf8, 'utf8');
          if (buf.length > this.maxBlobBytes) {
            if (!fallbackFields.includes('oversizedBlob')) fallbackFields.push('oversizedBlob');
            continue;
          }
          this.stagedBlobs.set(gitStreamBlobPath(this.workspaceId, blob.sha256), buf);
        } else if (raw.length > this.maxBlobBytes) {
          if (!fallbackFields.includes('oversizedBlob')) fallbackFields.push('oversizedBlob');
        } else {
          this.stagedBlobs.set(gitStreamBlobPath(this.workspaceId, blob.sha256), raw);
        }
      }
    } else if (event.blobs.length > 0) {
      fallbackFields.push('blobs');
    }

    this.stagedEvents.push({
      event,
      eventPath,
      eventBuf,
      blobOid,
      fallbackFields
    });

    const ref: RemoteRecordRef = {
      backend: 'git',
      externalId: blobOid,
      externalKey: eventPath,
      entityType: 'git_event',
      url: `git://${this.ref}/${eventPath}`,
      syncedAt: new Date().toISOString(),
      syncedHash: event.hash,
      fallbackFields
    };

    return {
      synced: true,
      ref,
      entityKey: `event:${event.id}`,
      fallbackFields
    };
  }

  private buildAndCommitFastImport(
    parentCommit: string | null,
    mergeCommit: string | null,
    extraLocalPreservedFiles: FastImportFileEntry[]
  ): string {
    this.assertNotCheckedOutBranch();

    const wsId = this.workspaceId;
    const wsManifestPath = `streams/${wsId}/manifest.json`;
    const prevParentIndex = this.readJsonFromCommit<GitStreamIndex>(parentCommit, 'index.json');
    const prevMergeIndex = mergeCommit
      ? this.readJsonFromCommit<GitStreamIndex>(mergeCommit, 'index.json')
      : null;

    const prevManifest =
      this.readJsonFromCommit<GitStreamWorkspaceManifest>(mergeCommit ?? parentCommit, wsManifestPath) ??
      this.readJsonFromCommit<GitStreamWorkspaceManifest>(parentCommit, wsManifestPath);

    const sortedStaged = [...this.stagedEvents].sort((a, b) => a.event.seq - b.event.seq);
    const highestStaged = sortedStaged[sortedStaged.length - 1]!;
    const nowIso = new Date().toISOString();

    const baseTree = mergeCommit
      ? this.listTreeEntries(mergeCommit)
      : parentCommit
        ? this.listTreeEntries(parentCommit)
        : new Map<string, string>();
    const wsEventPrefix = `streams/${wsId}/events/`;
    const wsBlobPrefix = `streams/${wsId}/blobs/`;

    const existingEventPaths = new Set<string>();
    const existingBlobPaths = new Set<string>();
    for (const p of baseTree.keys()) {
      if (p.startsWith(wsEventPrefix)) existingEventPaths.add(p);
      else if (p.startsWith(wsBlobPrefix)) existingBlobPaths.add(p);
    }
    for (const s of sortedStaged) existingEventPaths.add(s.eventPath);
    for (const bp of this.stagedBlobs.keys()) existingBlobPaths.add(bp);

    const lastSeq = Math.max(prevManifest?.lastSeq ?? 0, highestStaged.event.seq);
    const lastEventId =
      highestStaged.event.seq >= (prevManifest?.lastSeq ?? 0)
        ? highestStaged.event.id
        : (prevManifest?.lastEventId ?? highestStaged.event.id);
    const lastEventHash =
      highestStaged.event.seq >= (prevManifest?.lastSeq ?? 0)
        ? highestStaged.event.hash
        : (prevManifest?.lastEventHash ?? highestStaged.event.hash);

    const manifest: GitStreamWorkspaceManifest = {
      schemaVersion: 1,
      workspaceId: wsId,
      workspaceName: this.batchWorkspaceName || prevManifest?.workspaceName || path.basename(this.workspaceRoot),
      ref: this.ref,
      lastSeq,
      lastEventId,
      lastEventHash,
      eventCount: existingEventPaths.size,
      blobCount: existingBlobPaths.size,
      updatedAt: nowIso
    };

    const mergedStreams: GitStreamIndex['streams'] = {};
    for (const src of [prevMergeIndex, prevParentIndex]) {
      if (src && src.streams && typeof src.streams === 'object') {
        for (const [k, v] of Object.entries(src.streams)) {
          if (isSafeRecordKey(k) && v && typeof v === 'object') {
            mergedStreams[k] = v;
          }
        }
      }
    }
    mergedStreams[wsId] = {
      workspaceName: manifest.workspaceName,
      lastSeq: manifest.lastSeq,
      lastEventId: manifest.lastEventId,
      lastEventHash: manifest.lastEventHash,
      eventCount: manifest.eventCount,
      updatedAt: nowIso
    };

    const index: GitStreamIndex = {
      schemaVersion: 1,
      streams: mergedStreams,
      updatedAt: nowIso
    };

    const files: FastImportFileEntry[] = [...extraLocalPreservedFiles];
    for (const s of sortedStaged) {
      files.push({ path: s.eventPath, content: s.eventBuf });
    }
    for (const [blobPath, blobBuf] of this.stagedBlobs.entries()) {
      files.push({ path: blobPath, content: blobBuf });
    }
    files.push({
      path: wsManifestPath,
      content: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    });
    files.push({
      path: 'index.json',
      content: Buffer.from(JSON.stringify(index, null, 2) + '\n', 'utf8')
    });

    const { name, email } = this.resolveCommitterIdentity();
    const minSeq = sortedStaged[0]!.event.seq;
    const maxSeq = highestStaged.event.seq;
    const commitMsg = `numberone(stream): persist ${sortedStaged.length} event(s) (#${minSeq}..#${maxSeq}) for ${manifest.workspaceName} [${wsId}]`;

    const streamBuf = formatFastImportStream({
      ref: this.ref,
      committerName: name,
      committerEmail: email,
      timestampSec: Math.floor(Date.now() / 1000),
      message: commitMsg,
      parentCommit,
      mergeCommit,
      files
    });

    this.execGit(['fast-import', '--quiet'], { input: streamBuf, timeoutMs: 30_000 });
    const newTip = this.revParse(this.ref);
    if (!newTip) {
      throw new Error(`Git fast-import did not produce commit at "${this.ref}"`);
    }
    return newTip;
  }

  private commitStagedToLocalRef(): string {
    const localTip = this.revParse(this.ref);
    const { remoteTip } = this.fetchRemoteRef();

    let parentCommit: string | null = null;
    let mergeCommit: string | null = null;
    const extraLocalPreservedFiles: FastImportFileEntry[] = [];

    if (!localTip && !remoteTip) {
      parentCommit = null;
    } else if (localTip && !remoteTip) {
      parentCommit = localTip;
    } else if (!localTip && remoteTip) {
      parentCommit = remoteTip;
    } else if (localTip && remoteTip) {
      if (localTip === remoteTip || this.isAncestor(remoteTip, localTip)) {
        parentCommit = localTip;
      } else if (this.isAncestor(localTip, remoteTip)) {
        parentCommit = remoteTip;
      } else {
        // Diverged stream histories (e.g. concurrent multi-machine pushes):
        // build a clean 2-parent merge commit on top of remoteTip preserving local workspace files!
        parentCommit = remoteTip;
        mergeCommit = localTip;
        const localTree = this.listTreeEntries(localTip);
        const wsPrefix = `streams/${this.workspaceId}/`;
        const stagedPathSet = new Set<string>([
          ...this.stagedEvents.map((s) => s.eventPath),
          ...this.stagedBlobs.keys(),
          `streams/${this.workspaceId}/manifest.json`
        ]);
        for (const [treePath, oid] of localTree.entries()) {
          if (treePath.startsWith(wsPrefix) && !stagedPathSet.has(treePath)) {
            extraLocalPreservedFiles.push({ path: treePath, existingOid: oid });
          }
        }
      }
    }

    return this.buildAndCommitFastImport(parentCommit, mergeCommit, extraLocalPreservedFiles);
  }

  private pushRefToRemote(): void {
    const hasRemote = this.hasConfiguredRemote();
    if (!hasRemote) {
      if (this.requireRemotePush) {
        throw new Error(`Git remote "${this.remote}" is not configured for ${this.name}`);
      }
      return;
    }

    // Use `--no-verify` so Number One's own pre-push hook (or user code hooks) never loop/block stream sync.
    this.execGit(['push', '--no-verify', '--quiet', '--', this.remote, `${this.ref}:${this.ref}`], {
      timeoutMs: 30_000
    });
  }

  public async commitPushBatch(_context: PushBatchContext): Promise<CommitPushBatchResult | void> {
    try {
      if (this.stagedEvents.length === 0) {
        // If local ref already exists and remote is configured, ensure unpushed local commits are pushed.
        if (this.pushRemote && this.hasConfiguredRemote()) {
          const localTip = this.revParse(this.ref);
          if (localTip) {
            const { remoteTip } = this.fetchRemoteRef();
            if (!remoteTip || (remoteTip !== localTip && this.isAncestor(remoteTip, localTip))) {
              this.pushRefToRemote();
            }
          }
        }
        return;
      }

      let commitSha = this.commitStagedToLocalRef();

      if (this.pushRemote) {
        try {
          this.pushRefToRemote();
        } catch (firstErr) {
          const stderr =
            firstErr && typeof firstErr === 'object' && 'stderr' in firstErr
              ? String((firstErr as { stderr?: Buffer | string }).stderr ?? '')
              : firstErr instanceof Error
                ? firstErr.message
                : String(firstErr);
          // Retry once on non-fast-forward race (another machine pushed between our fetch & push)
          if (/non-fast-forward|fetch first|rejected/i.test(stderr) && this.hasConfiguredRemote()) {
            try {
              commitSha = this.commitStagedToLocalRef();
              this.pushRefToRemote();
            } catch (retryErr) {
              const retryStderr =
                retryErr && typeof retryErr === 'object' && 'stderr' in retryErr
                  ? String((retryErr as { stderr?: Buffer | string }).stderr ?? '')
                  : retryErr instanceof Error
                    ? retryErr.message
                    : String(retryErr);
              throw new Error(
                `Git stream push to ${this.remote} (${this.ref}) failed after retry: ${redactSecrets(retryStderr).slice(0, 300)}`
              );
            }
          } else {
            throw new Error(
              `Git stream push to ${this.remote} (${this.ref}) failed: ${redactSecrets(stderr).slice(0, 300)}`
            );
          }
        }
      }

      const updatedRefsByEventId: Record<string, RemoteRecordRef> = {};
      for (const s of this.stagedEvents) {
        updatedRefsByEventId[s.event.id] = {
          backend: 'git',
          externalId: s.blobOid,
          externalKey: s.eventPath,
          entityType: 'git_event',
          url: `git://${this.ref}/${s.eventPath}`,
          syncedAt: new Date().toISOString(),
          syncedHash: s.event.hash,
          fallbackFields: s.fallbackFields
        };
      }

      return { commitSha, updatedRefsByEventId };
    } finally {
      this.stagedEvents = [];
      this.stagedBlobs.clear();
      this.batchHasSubstantiveEvents = true;
    }
  }

  /**
   * Lists all workspace streams currently stored in `this.ref`.
   */
  public listRemoteStreams(): Array<{
    workspaceId: string;
    workspaceName: string;
    lastSeq: number;
    lastEventId: string | null;
    lastEventHash: string;
    eventCount: number;
    updatedAt: string;
  }> {
    const tip = this.revParse(this.ref);
    if (!tip) return [];
    const index = this.readJsonFromCommit<GitStreamIndex>(tip, 'index.json');
    if (!index || !index.streams) return [];
    return Object.entries(index.streams).map(([workspaceId, info]) => ({
      workspaceId,
      ...info
    }));
  }

  /**
   * Reads all persisted StreamEvents for a workspace from `this.ref`, ordered by `seq`.
   */
  public readEventsFromRef(workspaceId?: string): StreamEvent[] {
    const tip = this.revParse(this.ref);
    if (!tip) return [];
    const targetWs = workspaceId
      ? validateSafeSegment(workspaceId, 'workspaceId')
      : this.workspaceId;
    const prefix = `streams/${targetWs}/events/`;
    const tree = this.listTreeEntries(tip);
    const matchingPaths = Array.from(tree.entries())
      .filter(([p]) => p.startsWith(prefix) && p.endsWith('.json'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const events: StreamEvent[] = [];
    for (const [, oid] of matchingPaths) {
      const buf = this.readBlobByOid(oid);
      if (!buf) continue;
      try {
        const parsed = StreamEventSchema.safeParse(JSON.parse(buf.toString('utf8')));
        if (parsed.success) {
          events.push(parsed.data);
        }
      } catch {
        // Skip malformed peer event blob rather than crashing readback/pull
      }
    }
    return events.sort((a, b) => a.seq - b.seq);
  }

  /**
   * Reads a persisted content-addressed fallback blob from `this.ref`.
   */
  public readBlobFromRef(sha256: string, workspaceId?: string): Buffer | null {
    const tip = this.revParse(this.ref);
    if (!tip) return null;
    const targetWs = workspaceId
      ? validateSafeSegment(workspaceId, 'workspaceId')
      : this.workspaceId;
    const blobPath = gitStreamBlobPath(targetWs, sha256);
    const oid = this.listTreeEntries(tip).get(blobPath);
    if (!oid) return null;
    return this.readBlobByOid(oid);
  }

  public async pullExternalEvents(sinceTimestamp?: string): Promise<PulledExternalEvent[]> {
    // Fetch remote stream ref and fast-forward local ref when possible.
    if (this.pushRemote && this.hasConfiguredRemote()) {
      const { remoteTip } = this.fetchRemoteRef();
      if (remoteTip) {
        const localTip = this.revParse(this.ref);
        if (!localTip || (localTip !== remoteTip && this.isAncestor(localTip, remoteTip))) {
          this.assertNotCheckedOutBranch();
          this.execGit(['update-ref', this.ref, remoteTip]);
        }
      }
    }

    const tip = this.revParse(this.ref);
    if (!tip) return [];

    const streams = this.listRemoteStreams();
    const sinceMs = sinceTimestamp ? Date.parse(sinceTimestamp) : NaN;
    const pulled: PulledExternalEvent[] = [];

    for (const streamInfo of streams) {
      // Never echo our own workspace's events back as external events
      if (streamInfo.workspaceId === this.workspaceId) continue;

      const events = this.readEventsFromRef(streamInfo.workspaceId);
      for (const ev of events) {
        if (
          ev.type !== 'issue.opened' &&
          ev.type !== 'issue.updated' &&
          ev.type !== 'issue.resolved' &&
          ev.type !== 'issue.reopened' &&
          ev.type !== 'lesson.captured' &&
          ev.type !== 'decision.recorded'
        ) {
          continue;
        }
        if (sinceTimestamp) {
          const evMs = Date.parse(ev.timestamp);
          if (Number.isFinite(sinceMs) && Number.isFinite(evMs)) {
            if (evMs < sinceMs) continue;
          } else if (ev.timestamp < sinceTimestamp) {
            continue;
          }
        }
        pulled.push({
          externalId: `${streamInfo.workspaceId}:${ev.id}`,
          externalKey: `${streamInfo.workspaceName}#${ev.seq}`,
          backend: 'git',
          type: ev.type,
          summary: ev.summary,
          actorName: ev.actor.name ?? ev.actor.id,
          timestamp: ev.timestamp,
          tags: ev.tags,
          payload: ev.payload,
          embeddedEventId: ev.id
        });
      }
    }

    return pulled;
  }

  public async verifyRemoteRef(
    event: StreamEvent,
    ref: RemoteRecordRef
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const tipSha = this.revParse(this.ref);
      if (!tipSha) {
        return { ok: false, reason: `Git stream ref "${this.ref}" does not exist` };
      }

      if (ref.entityType === 'external_issue') {
        return { ok: true };
      }

      const eventPath = ref.externalKey;
      if (!eventPath) {
        return { ok: false, reason: `Missing Git tree path (externalKey) for event ${event.id}` };
      }

      const tree = this.listTreeEntries(tipSha);
      const actualOid = tree.get(eventPath);
      if (!actualOid) {
        return {
          ok: false,
          reason: `Missing event "${eventPath}" in Git stream ref "${this.ref}" (${tipSha.slice(0, 8)})`
        };
      }

      const expectedBuf = serializeEventForGit(event);
      const expectedOid = computeGitBlobOid(expectedBuf, this.getObjectFormat());

      if (actualOid !== expectedOid || actualOid !== ref.externalId) {
        const rawBuf = this.readBlobByOid(actualOid);
        if (!rawBuf) {
          return {
            ok: false,
            reason: `Git blob ${actualOid} for "${eventPath}" is unreadable in "${this.ref}"`
          };
        }
        let parsed: StreamEvent;
        try {
          parsed = StreamEventSchema.parse(JSON.parse(rawBuf.toString('utf8')));
        } catch (err) {
          return {
            ok: false,
            reason: `Corrupt event JSON at "${eventPath}" in "${this.ref}": ${err instanceof Error ? err.message : String(err)}`
          };
        }
        const recomputed = computeCanonicalStreamEventHash(parsed);
        if (parsed.hash !== event.hash || recomputed !== event.hash) {
          return {
            ok: false,
            reason: `Git stream event "${eventPath}" in "${this.ref}" integrity hash mismatch (expected ${event.hash}, got ${parsed.hash})`
          };
        }
        if (actualOid !== ref.externalId) {
          return {
            ok: false,
            reason: `Git stream object OID drift at "${eventPath}" (expected ${ref.externalId}, got ${actualOid})`
          };
        }
      }

      // Verify any persisted fallback blobs referenced by this event are also present in the Git tree
      if (
        this.includeBlobs &&
        event.blobs.length > 0 &&
        !ref.fallbackFields.includes('blobs') &&
        !ref.fallbackFields.includes('oversizedBlob') &&
        !ref.fallbackFields.includes('missingBlob')
      ) {
        const wsSegment = eventPath.startsWith('streams/') ? eventPath.split('/')[1] : this.workspaceId;
        if (wsSegment) {
          for (const blob of event.blobs) {
            const bPath = gitStreamBlobPath(wsSegment, blob.sha256);
            if (!tree.has(bPath)) {
              return {
                ok: false,
                reason: `Missing persisted fallback blob "${bPath}" in Git stream ref "${this.ref}"`
              };
            }
          }
        }
      }

      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
