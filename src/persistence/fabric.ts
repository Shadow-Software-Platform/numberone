import path from 'node:path';
import { StreamStore } from '../core/stream-store.js';
import { NumberOneConfig, StreamEvent } from '../core/types.js';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs-helpers.js';
import { withFileLockAsync } from '../utils/lock.js';
import { isGitRepository } from '../watchers/git-hooks.js';
import { DirectoryPersistenceAdapter } from './directory-adapter.js';
import { DEFAULT_GIT_STREAM_REF, GitPersistenceAdapter } from './git-adapter.js';
import { GitHubPersistenceAdapter } from './github-adapter.js';
import { JiraPersistenceAdapter } from './jira-adapter.js';
import {
  DistributedIntegrityReport,
  PermanentSyncError,
  PersistenceAdapter,
  PushBatchContext,
  PushEventContext,
  PushEventOutcome,
  SyncLedger,
  SyncLedgerEntry,
  SyncPullReport,
  SyncPushReport
} from './types.js';

function createEmptyLedger(): SyncLedger {
  return {
    schemaVersion: 1,
    entities: {},
    events: {},
    lastSyncedSeqByBackend: {},
    updatedAt: new Date().toISOString()
  };
}

function classifyPermanentSyncError(err: unknown): { permanent: boolean; reason: string } {
  if (err instanceof PermanentSyncError) {
    return { permanent: true, reason: err.fallbackReason || 'remoteRejected' };
  }
  if (err && typeof err === 'object' && (err as { permanent?: unknown }).permanent === true) {
    const r = (err as { fallbackReason?: unknown }).fallbackReason;
    return { permanent: true, reason: typeof r === 'string' && r ? r : 'remoteRejected' };
  }
  if (err instanceof Error) {
    const msg = err.message;
    if (
      /\(422\)/.test(msg) &&
      /body.*too long|maximum is 65536|validation failed|CONTENT_LIMIT_EXCEEDED|too large/i.test(msg)
    ) {
      return { permanent: true, reason: 'oversizedPayload' };
    }
    if (/\(413\)/.test(msg)) {
      return { permanent: true, reason: 'payloadTooLarge' };
    }
  }
  return { permanent: false, reason: '' };
}

/**
 * Distributed Persistence Fabric coordinating `.numberone/` local stream + fallback blobs
 * with native Git stream refs (`refs/numberone/stream`) and external Scrum/Issue stores
 * (Directory/Worktree, GitHub Issues/Projects v2, Jira Scrum).
 * Uses cross-process locking (`sync/.sync.lock`) and per-event / atomic batch ledger
 * checkpointing to prevent duplicate remote mutations under concurrency or crash recovery.
 */
export class PersistenceFabric {
  private readonly store: StreamStore;
  private readonly ledgerPath: string;
  private readonly syncLockPath: string;
  private readonly adapters: PersistenceAdapter[] = [];

  constructor(store: StreamStore, adapters?: PersistenceAdapter[]) {
    this.store = store;
    this.ledgerPath = path.join(store.syncDir, 'ledger.json');
    this.syncLockPath = path.join(store.syncDir, '.sync.lock');
    if (adapters) {
      this.adapters.push(...adapters);
    } else {
      this.loadAdaptersFromConfig(store.readConfig());
    }
  }

  public loadAdaptersFromConfig(config: NumberOneConfig | null): void {
    this.adapters.length = 0;
    if (!config) return;
    const allowPrivateHostOptIn = process.env.N1_ALLOW_PRIVATE_HOSTS === '1';
    if (config.persistence.directory?.enabled) {
      try {
        this.adapters.push(new DirectoryPersistenceAdapter(config.persistence.directory));
      } catch {
        // Ignore malformed directory adapter config rather than crashing initialization
      }
    }
    if (config.persistence.git?.enabled) {
      try {
        this.adapters.push(
          new GitPersistenceAdapter({
            ...config.persistence.git,
            workspaceRoot: this.store.workspaceRoot,
            workspaceId: config.workspaceId
          })
        );
      } catch {
        // Ignore malformed git stream adapter config rather than crashing initialization
      }
    } else if (
      config.persistence.git === undefined &&
      config.persistence.github?.enabled &&
      config.persistence.github.persistStreamInGit !== false &&
      isGitRepository(this.store.workspaceRoot)
    ) {
      // Automatically persist the full Number One stream in Git (`refs/numberone/stream`)
      // alongside GitHub Issues sync so stream/telemetry events never pollute GitHub Issues.
      try {
        this.adapters.push(
          new GitPersistenceAdapter({
            enabled: true,
            workspaceRoot: this.store.workspaceRoot,
            workspaceId: config.workspaceId,
            ref: config.persistence.github.gitStreamRef ?? DEFAULT_GIT_STREAM_REF,
            remote: config.persistence.github.gitRemote ?? 'origin',
            pushRemote: config.persistence.github.pushGitStream ?? true
          })
        );
      } catch {
        // Ignore invalid auto-paired git stream config rather than crashing initialization
      }
    }
    if (config.persistence.github?.enabled) {
      try {
        const ghCfg = config.persistence.github as typeof config.persistence.github & {
          allowPrivateHosts?: unknown;
        };
        this.adapters.push(
          new GitHubPersistenceAdapter({
            ...ghCfg,
            allowPrivateHosts: Boolean(ghCfg.allowPrivateHosts === true && allowPrivateHostOptIn)
          })
        );
      } catch {
        // Ignore malformed GitHub adapter config rather than crashing initialization
      }
    }
    if (config.persistence.jira?.enabled) {
      try {
        const jiraCfg = config.persistence.jira as typeof config.persistence.jira & {
          allowPrivateHosts?: unknown;
        };
        this.adapters.push(
          new JiraPersistenceAdapter({
            ...jiraCfg,
            allowPrivateHosts: Boolean(jiraCfg.allowPrivateHosts === true && allowPrivateHostOptIn)
          })
        );
      } catch {
        // Ignore malformed Jira adapter config rather than crashing initialization
      }
    }
  }

  public registerAdapter(adapter: PersistenceAdapter): void {
    this.adapters.push(adapter);
  }

  public getAdapters(): PersistenceAdapter[] {
    return [...this.adapters];
  }

  public readLedger(): SyncLedger {
    return readJsonSafe<SyncLedger>(this.ledgerPath, 20 * 1024 * 1024, this.store.syncDir) ?? createEmptyLedger();
  }

  private writeLedger(ledger: SyncLedger): void {
    ledger.updatedAt = new Date().toISOString();
    atomicWriteJsonSync(this.ledgerPath, ledger, 0o600);
  }

  private getOrCreateLedgerEntry(ledger: SyncLedger, ev: StreamEvent): SyncLedgerEntry {
    return (
      ledger.events[ev.id] ?? {
        eventId: ev.id,
        seq: ev.seq,
        eventHash: ev.hash,
        remotes: {},
        fallbackOnlyFields: [],
        fallbackOnlyFieldsByBackend: {},
        updatedAt: new Date().toISOString()
      }
    );
  }

  public async syncPush(): Promise<SyncPushReport[]> {
    return withFileLockAsync(this.syncLockPath, async () => {
      const reports: SyncPushReport[] = [];
      const ledger = this.readLedger();
      const events = this.store.readAllEvents();
      const cfg = this.store.readConfig();
      const workspaceName = cfg?.workspaceName ?? path.basename(this.store.workspaceRoot);

      for (const adapter of this.adapters) {
        if (!adapter.isConfigured()) {
          reports.push({
            backend: adapter.name,
            pushedCount: 0,
            fallbackOnlyCount: 0,
            failedCount: 0,
            errors: [`Adapter ${adapter.name} is not configured or missing credentials.`],
            syncedUpToSeq: ledger.lastSyncedSeqByBackend[adapter.backend] ?? 0
          });
          continue;
        }

        const report: SyncPushReport = {
          backend: adapter.name,
          pushedCount: 0,
          fallbackOnlyCount: 0,
          failedCount: 0,
          errors: [],
          syncedUpToSeq: ledger.lastSyncedSeqByBackend[adapter.backend] ?? 0
        };

        let sawRetryableFailure = false;
        const retryablyFailedEntityKeys = new Set<string>();
        const permanentlyFailedEntityKeys = new Set<string>();

        const resolveEntityKeyForEvent = (ev: StreamEvent): string | null => {
          const p = ev.payload;
          if (typeof p.issueId === 'string') return `issue:${p.issueId}`;
          if (typeof p.partySessionId === 'string') return `party:${p.partySessionId}`;
          if (typeof p.lessonId === 'string') return `lesson:${p.lessonId}`;
          if (typeof p.directiveId === 'string') return `directive:${p.directiveId}`;
          return ev.correlationId ? `corr:${ev.correlationId}` : null;
        };

        const isAlreadySynced = (ev: StreamEvent): boolean =>
          ledger.events[ev.id]?.remotes[adapter.backend]?.syncedHash === ev.hash;

        const isAlreadyPermanentFallback = (ev: StreamEvent): boolean => {
          const existingEntry = ledger.events[ev.id];
          if (!existingEntry || existingEntry.eventHash !== ev.hash) return false;
          const backendFallbackFields = existingEntry.fallbackOnlyFieldsByBackend
            ? (existingEntry.fallbackOnlyFieldsByBackend[adapter.backend] ?? [])
            : (existingEntry.fallbackOnlyFields ?? []);
          return backendFallbackFields.includes('fullEvent');
        };

        const pendingEvents = events.filter(
          (ev) => !isAlreadySynced(ev) && !isAlreadyPermanentFallback(ev)
        );

        const baseContext: PushEventContext = {
          ledger,
          workspaceName,
          workspaceId: cfg?.workspaceId,
          workspaceRoot: this.store.workspaceRoot,
          getBlobUtf8: (sha) => this.store.readBlobUtf8(sha),
          getBlobBuffer: (sha) => this.store.readBlob(sha),
          storeFallbackBlob: (key, content, contentType) =>
            this.store.storeBlob(key, content, contentType)
        };
        const batchContext: PushBatchContext = {
          ...baseContext,
          pendingEvents
        };

        const usesBatchCommit = typeof adapter.commitPushBatch === 'function';
        const stagedMutations: Array<{ ev: StreamEvent; outcome: PushEventOutcome }> = [];

        if (adapter.beginPushBatch) {
          try {
            await adapter.beginPushBatch(batchContext);
          } catch (err) {
            report.failedCount++;
            report.errors.push(
              `Batch init for ${adapter.name} failed: ${err instanceof Error ? err.message : String(err)}`
            );
            reports.push(report);
            continue;
          }
        }

        for (const ev of events) {
          if (isAlreadySynced(ev) || isAlreadyPermanentFallback(ev)) {
            if (!sawRetryableFailure) {
              report.syncedUpToSeq = Math.max(report.syncedUpToSeq, ev.seq);
              ledger.lastSyncedSeqByBackend[adapter.backend] = report.syncedUpToSeq;
            }
            continue;
          }

          const entityKey = resolveEntityKeyForEvent(ev);
          if (!usesBatchCommit && entityKey && retryablyFailedEntityKeys.has(entityKey)) {
            // Skip dependent events whose parent entity failed transiently so we never create orphan issues
            sawRetryableFailure = true;
            continue;
          }
          if (!usesBatchCommit && entityKey && permanentlyFailedEntityKeys.has(entityKey)) {
            // Parent entity was permanently rejected; route dependent event to .numberone fallback without stalling watermark
            const entry = this.getOrCreateLedgerEntry(ledger, ev);
            const fallbackTags = ['fullEvent', 'parentRejected'];
            entry.fallbackOnlyFieldsByBackend = entry.fallbackOnlyFieldsByBackend ?? {};
            entry.fallbackOnlyFieldsByBackend[adapter.backend] = Array.from(
              new Set([
                ...(entry.fallbackOnlyFieldsByBackend[adapter.backend] ?? []),
                ...fallbackTags
              ])
            );
            entry.fallbackOnlyFields = Array.from(
              new Set([...entry.fallbackOnlyFields, ...fallbackTags])
            );
            entry.updatedAt = new Date().toISOString();
            ledger.events[ev.id] = entry;
            report.fallbackOnlyCount++;
            if (!sawRetryableFailure) {
              report.syncedUpToSeq = Math.max(report.syncedUpToSeq, ev.seq);
              ledger.lastSyncedSeqByBackend[adapter.backend] = report.syncedUpToSeq;
            }
            continue;
          }

          try {
            const outcome = await adapter.pushEvent(ev, baseContext);

            if (outcome.deferred) {
              continue;
            }

            if (usesBatchCommit && outcome.synced && outcome.ref) {
              stagedMutations.push({ ev, outcome });
              continue;
            }

            const entry = this.getOrCreateLedgerEntry(ledger, ev);
            entry.fallbackOnlyFieldsByBackend = entry.fallbackOnlyFieldsByBackend ?? {};
            entry.fallbackOnlyFieldsByBackend[adapter.backend] = Array.from(
              new Set([
                ...(entry.fallbackOnlyFieldsByBackend[adapter.backend] ?? []),
                ...outcome.fallbackFields
              ])
            );
            entry.fallbackOnlyFields = Array.from(
              new Set([...entry.fallbackOnlyFields, ...outcome.fallbackFields])
            );
            entry.updatedAt = new Date().toISOString();

            if (outcome.synced && outcome.ref) {
              entry.remotes[adapter.backend] = outcome.ref;
              this.store.attachRemoteRef(ev.id, adapter.backend, outcome.ref);
              if (outcome.entityKey) {
                ledger.entities[outcome.entityKey] = ledger.entities[outcome.entityKey] ?? {};
                ledger.entities[outcome.entityKey]![adapter.backend] = outcome.ref;
              }
              report.pushedCount++;
            } else {
              report.fallbackOnlyCount++;
            }

            ledger.events[ev.id] = entry;
            if (!sawRetryableFailure) {
              report.syncedUpToSeq = Math.max(report.syncedUpToSeq, ev.seq);
              ledger.lastSyncedSeqByBackend[adapter.backend] = report.syncedUpToSeq;
            }

            // Checkpoint immediately after every synced remote mutation to prevent crash duplicates
            if (outcome.synced) {
              this.writeLedger(ledger);
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const perm = classifyPermanentSyncError(err);
            report.failedCount++;
            report.errors.push(`Event #${ev.seq} (${ev.id}): ${errMsg}`);

            if (perm.permanent) {
              if (entityKey) permanentlyFailedEntityKeys.add(entityKey);
              // Permanently rejected payload (e.g. HTTP 422 body-too-long / validation failure):
              // preserve in .numberone fallback so a single oversized/unpushable event never
              // permanently stalls `syncedUpToSeq` for the rest of the stream.
              const entry = this.getOrCreateLedgerEntry(ledger, ev);
              const fallbackTags = ['fullEvent', perm.reason];
              entry.fallbackOnlyFieldsByBackend = entry.fallbackOnlyFieldsByBackend ?? {};
              entry.fallbackOnlyFieldsByBackend[adapter.backend] = Array.from(
                new Set([
                  ...(entry.fallbackOnlyFieldsByBackend[adapter.backend] ?? []),
                  ...fallbackTags
                ])
              );
              entry.fallbackOnlyFields = Array.from(
                new Set([...entry.fallbackOnlyFields, ...fallbackTags])
              );
              entry.updatedAt = new Date().toISOString();
              ledger.events[ev.id] = entry;
              ledger.rejectedEventsByBackend = ledger.rejectedEventsByBackend ?? {};
              ledger.rejectedEventsByBackend[adapter.backend] =
                ledger.rejectedEventsByBackend[adapter.backend] ?? {};
              ledger.rejectedEventsByBackend[adapter.backend]![ev.id] = {
                seq: ev.seq,
                reason: perm.reason,
                error: errMsg,
                rejectedAt: entry.updatedAt
              };
              report.fallbackOnlyCount++;
              if (!sawRetryableFailure) {
                report.syncedUpToSeq = Math.max(report.syncedUpToSeq, ev.seq);
                ledger.lastSyncedSeqByBackend[adapter.backend] = report.syncedUpToSeq;
              }
              this.writeLedger(ledger);
            } else {
              if (entityKey) retryablyFailedEntityKeys.add(entityKey);
              sawRetryableFailure = true;
            }
          }
        }

        if (usesBatchCommit && adapter.commitPushBatch) {
          try {
            const batchResult = await adapter.commitPushBatch(batchContext);
            for (const { ev, outcome } of stagedMutations) {
              const finalRef = batchResult?.updatedRefsByEventId?.[ev.id] ?? outcome.ref!;
              const entry = this.getOrCreateLedgerEntry(ledger, ev);
              entry.fallbackOnlyFieldsByBackend = entry.fallbackOnlyFieldsByBackend ?? {};
              entry.fallbackOnlyFieldsByBackend[adapter.backend] = Array.from(
                new Set([
                  ...(entry.fallbackOnlyFieldsByBackend[adapter.backend] ?? []),
                  ...outcome.fallbackFields
                ])
              );
              entry.fallbackOnlyFields = Array.from(
                new Set([...entry.fallbackOnlyFields, ...outcome.fallbackFields])
              );
              entry.remotes[adapter.backend] = finalRef;
              entry.updatedAt = new Date().toISOString();
              ledger.events[ev.id] = entry;
              this.store.attachRemoteRef(ev.id, adapter.backend, finalRef);
              if (outcome.entityKey) {
                ledger.entities[outcome.entityKey] = ledger.entities[outcome.entityKey] ?? {};
                ledger.entities[outcome.entityKey]![adapter.backend] = finalRef;
              }
              report.pushedCount++;
              if (!sawRetryableFailure) {
                report.syncedUpToSeq = Math.max(report.syncedUpToSeq, ev.seq);
                ledger.lastSyncedSeqByBackend[adapter.backend] = report.syncedUpToSeq;
              }
            }
          } catch (batchErr) {
            sawRetryableFailure = true;
            report.failedCount += Math.max(1, stagedMutations.length);
            report.errors.push(
              `Batch commit for ${adapter.name} failed: ${batchErr instanceof Error ? batchErr.message : String(batchErr)}`
            );
          }
        }

        this.writeLedger(ledger);

        if (report.pushedCount > 0) {
          this.store.append({
            type: 'sync.pushed',
            actor: { kind: 'numberone', id: 'persistence-fabric', name: 'Persistence Fabric' },
            harness: 'sync',
            summary: `Synced ${report.pushedCount} event(s) to ${adapter.name} (${report.fallbackOnlyCount} routed to .numberone fallback)`,
            tags: ['sync', adapter.backend],
            payload: {
              backend: adapter.backend,
              adapterName: adapter.name,
              pushedCount: report.pushedCount,
              fallbackOnlyCount: report.fallbackOnlyCount,
              syncedUpToSeq: report.syncedUpToSeq,
              remoteMappingsCount: Object.values(ledger.events).filter((e) =>
                Boolean(e.remotes[adapter.backend])
              ).length
            }
          });
        }

        reports.push(report);
      }

      return reports;
    });
  }

  public async syncPull(): Promise<SyncPullReport[]> {
    return withFileLockAsync(this.syncLockPath, async () => {
      const reports: SyncPullReport[] = [];
      const ledger = this.readLedger();
      ledger.lastPulledAtByBackend = ledger.lastPulledAtByBackend ?? {};
      ledger.pulledStateByExternalId = ledger.pulledStateByExternalId ?? {};

      // Rebuild known remote refs from both ledger AND stream storageManifest.remotes (survives ledger loss)
      const knownExternalIds = new Set<string>();
      for (const entry of Object.values(ledger.events)) {
        for (const ref of Object.values(entry.remotes)) {
          knownExternalIds.add(`${ref.backend}:${ref.externalId}`);
        }
      }
      for (const ev of this.store.readEventsResilient().events) {
        for (const ref of Object.values(ev.storageManifest.remotes)) {
          knownExternalIds.add(`${ref.backend}:${ref.externalId}`);
        }
      }

      for (const adapter of this.adapters) {
        if (!adapter.isConfigured()) continue;
        const report: SyncPullReport = {
          backend: adapter.name,
          ingestedCount: 0,
          skippedDuplicates: 0,
          errors: []
        };

        try {
          const cursor = ledger.lastPulledAtByBackend[adapter.backend];
          const externalEvents = await adapter.pullExternalEvents(cursor);
          let maxTimestampSeen = cursor ?? '';

          for (const ext of externalEvents) {
            const normTs = Number.isFinite(Date.parse(ext.timestamp))
              ? new Date(ext.timestamp).toISOString()
              : new Date().toISOString();
            if (!maxTimestampSeen || normTs > maxTimestampSeen) {
              maxTimestampSeen = normTs;
            }

            const extCompositeKey = `${ext.backend}:${ext.externalId}`;
            const prevPulled = ledger.pulledStateByExternalId[extCompositeKey];

            // Skip events that originated from our own Number One stream unless remote status changed
            if (ext.embeddedEventId && this.store.getEventById(ext.embeddedEventId)) {
              report.skippedDuplicates++;
              continue;
            }

            let eventTypeToAppend = ext.type;
            if (prevPulled) {
              // Detect external state transition or update instead of silently dropping!
              if (prevPulled.type === ext.type && prevPulled.updatedAt >= normTs) {
                report.skippedDuplicates++;
                continue;
              }
              if (prevPulled.type !== 'issue.resolved' && ext.type === 'issue.resolved') {
                eventTypeToAppend = 'issue.resolved';
              } else if (prevPulled.type === 'issue.resolved' && ext.type === 'issue.opened') {
                eventTypeToAppend = 'issue.reopened';
              } else {
                eventTypeToAppend = 'issue.updated';
              }
            } else if (knownExternalIds.has(extCompositeKey)) {
              report.skippedDuplicates++;
              continue;
            }

            const issueId =
              prevPulled?.issueId ??
              (typeof ext.payload.issueId === 'string'
                ? ext.payload.issueId
                : `${ext.backend}-${ext.externalKey ?? ext.externalId}`);

            const appended = this.store.append({
              type: eventTypeToAppend,
              actor: { kind: 'external-sync', id: ext.actorName, name: ext.actorName },
              harness: ext.backend,
              summary: `[From ${ext.backend} ${ext.externalKey ?? ext.externalId}] ${ext.summary}`,
              tags: Array.from(new Set(['external-sync', ext.backend, ...ext.tags])),
              payload: { ...ext.payload, issueId },
              timestamp: normTs
            });

            const ref = {
              backend: ext.backend,
              externalId: ext.externalId,
              externalKey: ext.externalKey,
              entityType: 'external_issue',
              syncedAt: new Date().toISOString(),
              syncedHash: appended.hash,
              fallbackFields: []
            };
            this.store.attachRemoteRef(appended.id, ext.backend, ref);
            ledger.events[appended.id] = {
              eventId: appended.id,
              seq: appended.seq,
              eventHash: appended.hash,
              remotes: { [ext.backend]: ref },
              fallbackOnlyFields: [],
              updatedAt: new Date().toISOString()
            };
            ledger.entities[`issue:${issueId}`] = ledger.entities[`issue:${issueId}`] ?? {};
            ledger.entities[`issue:${issueId}`]![ext.backend] = ref;
            ledger.pulledStateByExternalId[extCompositeKey] = {
              type: ext.type,
              updatedAt: normTs,
              issueId
            };
            knownExternalIds.add(extCompositeKey);
            report.ingestedCount++;
            this.writeLedger(ledger);
          }

          if (maxTimestampSeen) {
            ledger.lastPulledAtByBackend[adapter.backend] = maxTimestampSeen;
            this.writeLedger(ledger);
          }

          if (report.ingestedCount > 0) {
            this.store.append({
              type: 'sync.pulled',
              actor: { kind: 'numberone', id: 'persistence-fabric', name: 'Persistence Fabric' },
              harness: 'sync',
              summary: `Pulled ${report.ingestedCount} external event(s) from ${adapter.name}`,
              tags: ['sync', adapter.backend],
              payload: {
                backend: adapter.backend,
                ingestedCount: report.ingestedCount,
                skippedDuplicates: report.skippedDuplicates,
                remoteMappingsCount: Object.values(ledger.events).filter((e) =>
                  Boolean(e.remotes[adapter.backend])
                ).length
              }
            });
          }
        } catch (err) {
          report.errors.push(err instanceof Error ? err.message : String(err));
        }

        reports.push(report);
      }

      return reports;
    });
  }

  public async verifyDistributedIntegrity(verifyRemotes = true): Promise<DistributedIntegrityReport> {
    const local = this.store.verifyIntegrity();
    const ledger = this.readLedger();
    const { events } = this.store.readEventsResilient();
    const eventsById = new Map<string, StreamEvent>(events.map((e) => [e.id, e]));

    const remoteChecks: DistributedIntegrityReport['remoteChecks'] = [];
    let allRemotesValid = true;

    if (verifyRemotes) {
      for (const adapter of this.adapters) {
        if (!adapter.isConfigured()) continue;
        let checkedCount = 0;
        let validCount = 0;
        const driftErrors: string[] = [];

        for (const entry of Object.values(ledger.events)) {
          const ref = entry.remotes[adapter.backend];
          if (!ref) continue;
          const ev = eventsById.get(entry.eventId);
          if (!ev) {
            driftErrors.push(`Ledger references missing local event ${entry.eventId}`);
            continue;
          }
          checkedCount++;
          try {
            const res = await adapter.verifyRemoteRef(ev, ref);
            if (res.ok) {
              validCount++;
            } else {
              driftErrors.push(res.reason ?? `Remote verification failed for ${ev.id}`);
            }
          } catch (err) {
            driftErrors.push(
              `Remote verification threw for ${ev.id}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }

        if (driftErrors.length > 0) allRemotesValid = false;
        remoteChecks.push({
          backend: adapter.name,
          checkedCount,
          validCount,
          driftErrors
        });
      }
    }

    return {
      valid: local.valid && allRemotesValid,
      localValid: local.valid,
      localErrors: local.errors,
      totalEvents: local.totalEvents,
      verifiedBlobs: local.verifiedBlobs,
      remoteChecks,
      fallbackCoverageValid: local.missingBlobs.length === 0
    };
  }
}
