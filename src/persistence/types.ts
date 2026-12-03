import { BlobRef, PersistenceBackendKind, RemoteRecordRef, StreamEvent } from '../core/types.js';

export class PermanentSyncError extends Error {
  public readonly permanent = true;
  public readonly fallbackReason: string;
  public readonly statusCode?: number;

  constructor(message: string, fallbackReason = 'remoteRejected', statusCode?: number) {
    super(message);
    this.name = 'PermanentSyncError';
    this.fallbackReason = fallbackReason;
    this.statusCode = statusCode;
  }
}

export interface SyncLedgerEntry {
  eventId: string;
  seq: number;
  eventHash: string;
  remotes: Record<string, RemoteRecordRef>;
  fallbackOnlyFields: string[];
  fallbackOnlyFieldsByBackend?: Record<string, string[]>;
  updatedAt: string;
}

export interface RejectedSyncEventRecord {
  seq: number;
  reason: string;
  error: string;
  rejectedAt: string;
}

export interface SyncLedger {
  schemaVersion: 1;
  entities: Record<string, Record<string, RemoteRecordRef>>;
  events: Record<string, SyncLedgerEntry>;
  lastSyncedSeqByBackend: Record<string, number>;
  lastPulledAtByBackend?: Record<string, string>;
  pulledStateByExternalId?: Record<string, { type: string; updatedAt: string; issueId: string }>;
  rejectedEventsByBackend?: Record<string, Record<string, RejectedSyncEventRecord>>;
  updatedAt: string;
}

export interface PushEventContext {
  ledger: SyncLedger;
  workspaceName: string;
  workspaceId?: string;
  workspaceRoot?: string;
  getBlobUtf8: (sha256: string) => string | null;
  getBlobBuffer?: (sha256: string) => Buffer | null;
  storeFallbackBlob?: (key: string, content: string | Buffer, contentType?: string) => BlobRef;
}

export interface PushBatchContext extends PushEventContext {
  pendingEvents: StreamEvent[];
}

export interface CommitPushBatchResult {
  updatedRefsByEventId?: Record<string, RemoteRecordRef>;
  commitSha?: string;
}

export interface PushEventOutcome {
  synced: boolean;
  /**
   * When true, the event is intentionally deferred (e.g. `sync.*` bookkeeping on a Git stream adapter)
   * rather than permanently marked as `fullEvent` fallback.
   */
  deferred?: boolean;
  ref?: RemoteRecordRef;
  entityKey?: string;
  fallbackFields: string[];
  skippedReason?: string;
}

export interface PulledExternalEvent {
  externalId: string;
  externalKey?: string;
  backend: PersistenceBackendKind;
  type: StreamEvent['type'];
  summary: string;
  actorName: string;
  timestamp: string;
  tags: string[];
  payload: Record<string, unknown>;
  embeddedEventId?: string;
}

export interface PersistenceAdapter {
  readonly backend: PersistenceBackendKind;
  readonly name: string;
  isConfigured(): boolean;
  ensureTaxonomy(): Promise<void>;
  beginPushBatch?(context: PushBatchContext): Promise<void>;
  pushEvent(event: StreamEvent, context: PushEventContext): Promise<PushEventOutcome>;
  commitPushBatch?(context: PushBatchContext): Promise<CommitPushBatchResult | void>;
  pullExternalEvents(sinceTimestamp?: string): Promise<PulledExternalEvent[]>;
  verifyRemoteRef(event: StreamEvent, ref: RemoteRecordRef): Promise<{ ok: boolean; reason?: string }>;
}

export interface SyncPushReport {
  backend: string;
  pushedCount: number;
  fallbackOnlyCount: number;
  failedCount: number;
  errors: string[];
  syncedUpToSeq: number;
}

export interface SyncPullReport {
  backend: string;
  ingestedCount: number;
  skippedDuplicates: number;
  errors: string[];
}

export interface DistributedIntegrityReport {
  valid: boolean;
  localValid: boolean;
  localErrors: string[];
  totalEvents: number;
  verifiedBlobs: number;
  remoteChecks: Array<{
    backend: string;
    checkedCount: number;
    validCount: number;
    driftErrors: string[];
  }>;
  fallbackCoverageValid: boolean;
}
