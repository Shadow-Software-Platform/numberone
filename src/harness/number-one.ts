import path from 'node:path';
import { BridgeClient, BridgeClientOptions } from '../bridge/bridge-client.js';
import { BridgeDaemonManager } from '../bridge/daemon.js';
import { listLiveHarnessPresences } from '../bridge/presence.js';
import {
  announceNumberOneRelease,
  applyNumberOneUpdate,
  checkForNumberOneUpdates
} from '../bridge/release-monitor.js';
import {
  getInstalledNumberOneVersion,
  getInstalledPackageName,
  isNewerVersion
} from '../bridge/semver.js';
import {
  getBridgeLiveFeedPaths,
  queryBridgeEnvelopes,
  readLiveBridgeEndpoint,
  StreamBridge,
  StreamBridgeOptions
} from '../bridge/stream-bridge.js';
import {
  AnnounceReleaseInput,
  AnnounceReleaseResult,
  BridgeEnvelope,
  BridgeStatus,
  BridgeTopic,
  PropagatedReleaseInfo,
  ReleaseCheckOptions,
  ReleaseCheckResult,
  UpdateApplyOptions,
  UpdateApplyResult
} from '../bridge/types.js';
import {
  ArbitrationProposal,
  ArbitrationResult,
  AuthorityEngine
} from '../core/authority-engine.js';
import { buildWorkspaceDocumentary, WorkspaceDocumentary } from '../core/documentary.js';
import {
  initWhitepaperConfig,
  syncLivingWhitepaper,
  verifyLivingWhitepaper,
  WhitepaperInitOptions,
  WhitepaperInitResult,
  WhitepaperSyncOptions,
  WhitepaperSyncResult,
  WhitepaperVerifyResult
} from '../core/whitepaper.js';
import { ConsultationQuery, LessonEngine, LessonMatch } from '../core/lesson-engine.js';
import { ReplayEngine, ReplayOptions } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import {
  AppendEventInput,
  NumberOneConfig,
  OfficerRole,
  PromptTraceRecord,
  StreamEvent,
  WorkspaceProjection
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import { redactSecrets } from '../utils/redactor.js';
import { KnowledgeEvolutionEngine } from '../crew/evolution-engine.js';
import { createDefaultCrewRoster, PartyModeOrchestrator } from '../crew/party-mode.js';
import {
  CrewOfficer,
  EvolutionVerdict,
  KnowledgeUpdateProposal,
  OfficerAssessment,
  PartyModeOptions,
  PartyModeSessionResult
} from '../crew/types.js';
import { PersistenceFabric } from '../persistence/fabric.js';
import {
  DistributedIntegrityReport,
  PersistenceAdapter,
  SyncPullReport,
  SyncPushReport
} from '../persistence/types.js';
import { CommandRunOptions, CommandRunResult, runWatchedCommand } from '../watchers/command-runner.js';
import { WatcherDaemonManager } from '../watchers/daemon.js';
import { FsWatcherOptions, WorkspaceFsWatcher } from '../watchers/fs-watcher.js';
import { importGitHistory, installGitHooks, isGitRepository } from '../watchers/git-hooks.js';
import {
  IngestResult,
  IngestTranscriptOptions,
  ingestTranscriptFile
} from '../watchers/transcript-ingestor.js';
import { installHarnessShims, ShimInstallResult } from './shims.js';

export interface AttachOptions {
  workspaceName?: string;
  installHooks?: boolean;
  installShims?: boolean;
  backfillGitCommits?: number;
  config?: Partial<NumberOneConfig>;
  harness?: string;
}

export interface AttachResult {
  config: NumberOneConfig;
  attachedEvent: StreamEvent;
  gitHooksInstalled: string[];
  gitCommitsBackfilled: number;
  shimsInstalled: string[];
  initialFilesIndexed: number;
}

/**
 * NumberOneAgent — High-level authoritative workspace curator, event-sourced
 * System of Record (SoR), distributed persistence coordinator, and Bridge Crew commander.
 */
export class NumberOneAgent {
  public readonly workspaceRoot: string;
  public readonly store: StreamStore;
  public readonly replayEngine: ReplayEngine;
  public readonly lessonEngine: LessonEngine;
  public readonly authority: AuthorityEngine;
  public readonly persistence: PersistenceFabric;
  public readonly roster: Record<OfficerRole, CrewOfficer>;
  public readonly partyMode: PartyModeOrchestrator;
  public readonly evolution: KnowledgeEvolutionEngine;
  public readonly daemon: WatcherDaemonManager;
  public readonly bridgeDaemon: BridgeDaemonManager;

  private readonly hasCustomAdapters: boolean;

  constructor(workspaceRoot: string, customAdapters?: PersistenceAdapter[]) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.store = new StreamStore(this.workspaceRoot);
    this.replayEngine = new ReplayEngine(this.store);
    this.lessonEngine = new LessonEngine(this.store);
    this.authority = new AuthorityEngine(this.store, this.lessonEngine);
    this.hasCustomAdapters = Boolean(customAdapters && customAdapters.length > 0);
    this.persistence = new PersistenceFabric(this.store, customAdapters);
    this.roster = createDefaultCrewRoster();
    this.partyMode = new PartyModeOrchestrator(this.store, this.replayEngine, this.roster);
    this.evolution = new KnowledgeEvolutionEngine(this.store, this.replayEngine, this.roster);
    this.daemon = new WatcherDaemonManager(this.store);
    this.bridgeDaemon = new BridgeDaemonManager(this.store);
  }

  /**
   * Attaches Number One to a workspace: initializes `.numberone/`, records the
   * genesis attachment event, optionally installs Git hooks & universal harness shims,
   * backfills Git commit history, and snapshots existing files.
   */
  public attach(options: AttachOptions = {}): AttachResult {
    const config = this.store.init({
      ...(options.config ?? {}),
      workspaceName: options.workspaceName ?? options.config?.workspaceName
    });
    if (!this.hasCustomAdapters) {
      this.persistence.loadAdaptersFromConfig(config);
    }

    const attachedEvent = this.store.append({
      type: 'workspace.attached',
      actor: { kind: 'numberone', id: 'numberone', name: 'Number One' },
      harness: options.harness ?? 'cli',
      summary: `Number One attached as authoritative System of Record for ${config.workspaceName}`,
      tags: ['lifecycle', 'attach'],
      payload: {
        workspaceId: config.workspaceId,
        workspaceName: config.workspaceName,
        workspaceRoot: this.workspaceRoot,
        authoritativeMode: config.authoritativeMode
      }
    });

    let gitHooksInstalled: string[] = [];
    let gitCommitsBackfilled = 0;
    if (isGitRepository(this.workspaceRoot)) {
      if (options.installHooks !== false) {
        gitHooksInstalled = installGitHooks(this.workspaceRoot).installed;
      }
      const backfillCount = options.backfillGitCommits ?? 25;
      if (backfillCount > 0) {
        gitCommitsBackfilled = importGitHistory(this.store, backfillCount).length;
      }
    }

    let shimsInstalled: string[] = [];
    if (options.installShims) {
      const shimRes: ShimInstallResult = installHarnessShims(this.workspaceRoot, config.workspaceName);
      shimsInstalled = shimRes.updatedFiles;
    }

    const watcher = new WorkspaceFsWatcher(this.store);
    const snapEv = watcher.recordBaselineSnapshot(attachedEvent.id, options.harness ?? 'cli');
    const initialFilesIndexed = Number(snapEv.payload.fileCount ?? 0);

    this.replayEngine.replay({ persistSnapshot: true });

    return {
      config,
      attachedEvent,
      gitHooksInstalled,
      gitCommitsBackfilled,
      shimsInstalled,
      initialFilesIndexed
    };
  }

  public recordEvent(input: AppendEventInput): StreamEvent {
    return this.store.append(input);
  }

  public recordThinking(input: {
    thought: string;
    harness?: string;
    sessionId?: string;
    affectedPaths?: string[];
    tags?: string[];
  }): StreamEvent {
    return this.store.append({
      type: 'chat.thinking',
      actor: { kind: 'ai-agent', id: input.harness ?? 'session-agent' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      summary: `Thinking: ${input.thought.slice(0, 140)}`,
      affectedPaths: input.affectedPaths,
      tags: ['thinking', ...(input.tags ?? [])],
      payload: { thought: input.thought }
    });
  }

  /**
   * Records a complete prompt execution trace (input, inference/thinking, and output)
   * as an immutable, SHA-256 hash-chained `chat.turn` stream event (with secret redaction
   * and fallback blobs for large bodies) so local & remote Bridges can consume it in real time.
   */
  public recordPrompt(params: {
    input: string;
    inference?: string;
    thinking?: string;
    output: string;
    model?: string;
    latencyMs?: number;
    harness?: string;
    sessionId?: string;
    promptId?: string;
    actor?: AppendEventInput['actor'];
    affectedPaths?: string[];
    tags?: string[];
    causationId?: string;
    correlationId?: string;
    timestamp?: string;
  }): StreamEvent {
    const cleanInput = redactSecrets(String(params.input ?? '').trim());
    const cleanInference = redactSecrets(String(params.inference ?? params.thinking ?? '').trim());
    const cleanOutput = redactSecrets(String(params.output ?? '').trim());

    if (!cleanInput && !cleanInference && !cleanOutput) {
      throw new Error('recordPrompt requires at least one non-empty field (input, inference/thinking, or output).');
    }

    const MAX_INLINE_CHARS = 4000;
    const promptId = params.promptId?.trim() || `prm_${generateUlid()}`;
    const harness = params.harness?.trim() || 'cli';
    const model = params.model?.trim() || undefined;
    const latencyMs =
      typeof params.latencyMs === 'number' && Number.isFinite(params.latencyMs) && params.latencyMs >= 0
        ? Math.round(params.latencyMs)
        : undefined;

    const fallbackBlobs: NonNullable<AppendEventInput['fallbackBlobs']> = [];
    if (cleanInput.length > MAX_INLINE_CHARS) {
      fallbackBlobs.push({
        key: 'promptInput',
        content: cleanInput,
        contentType: 'text/plain; charset=utf-8'
      });
    }
    if (cleanInference.length > MAX_INLINE_CHARS) {
      fallbackBlobs.push({
        key: 'promptInference',
        content: cleanInference,
        contentType: 'text/plain; charset=utf-8'
      });
    }
    if (cleanOutput.length > MAX_INLINE_CHARS) {
      fallbackBlobs.push({
        key: 'promptOutput',
        content: cleanOutput,
        contentType: 'text/plain; charset=utf-8'
      });
    }

    const summaryBase = (cleanInput || cleanOutput || cleanInference).replace(/\s+/g, ' ');
    const summary = `Prompt [${harness}]: ${summaryBase.slice(0, 140)}`;
    const tagSet = new Set<string>(['prompt', 'chat', harness]);
    if (cleanInference) tagSet.add('thinking');
    for (const t of params.tags ?? []) {
      if (t && t.trim()) tagSet.add(t.trim());
    }

    return this.store.append({
      type: 'chat.turn',
      actor: params.actor ?? { kind: 'ai-agent', id: harness, name: model ?? harness },
      harness,
      sessionId: params.sessionId,
      causationId: params.causationId,
      correlationId: params.correlationId ?? promptId,
      timestamp: params.timestamp,
      summary,
      affectedPaths: params.affectedPaths,
      tags: Array.from(tagSet),
      payload: {
        promptId,
        role: 'prompt-exchange',
        input: cleanInput.slice(0, MAX_INLINE_CHARS),
        inference: cleanInference.slice(0, MAX_INLINE_CHARS),
        output: cleanOutput.slice(0, MAX_INLINE_CHARS),
        ...(model ? { model } : {}),
        ...(latencyMs !== undefined ? { latencyMs } : {})
      },
      fallbackBlobs
    });
  }

  public getPromptTraces(options?: {
    limit?: number;
    harness?: string;
    sessionId?: string;
  }): PromptTraceRecord[] {
    const state = this.getState();
    let traces = Array.isArray(state.promptTraces) ? state.promptTraces : [];
    if (options?.harness) {
      traces = traces.filter((t) => t.harness === options.harness);
    }
    if (options?.sessionId) {
      traces = traces.filter((t) => t.sessionId === options.sessionId);
    }
    if (options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
      return traces.slice(-Math.floor(options.limit));
    }
    return traces;
  }

  public recordFailedAttempt(input: {
    approach: string;
    reason: string;
    harness?: string;
    sessionId?: string;
    affectedPaths?: string[];
    tags?: string[];
  }): StreamEvent {
    return this.store.append({
      type: 'attempt.failed',
      actor: { kind: 'human', id: process.env.USER ?? 'operator' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      summary: `Dead-end recorded: ${input.approach.slice(0, 100)} (${input.reason.slice(0, 80)})`,
      affectedPaths: input.affectedPaths,
      tags: ['dead-end', 'failed-attempt', ...(input.tags ?? [])],
      payload: { approach: input.approach, reason: input.reason }
    });
  }

  public captureLesson(input: {
    title: string;
    problem: string;
    rootCause: string;
    resolution: string;
    preventionRule: string;
    failedApproaches?: string[];
    errorSignatures?: string[];
    affectedPaths?: string[];
    tags?: string[];
    severity?: 'low' | 'medium' | 'high' | 'critical';
    verified?: boolean;
    actor?: AppendEventInput['actor'];
    harness?: string;
    sessionId?: string;
    causationId?: string;
  }): StreamEvent {
    const lessonId = `lesson-${generateUlid()}`;
    return this.store.append({
      type: 'lesson.captured',
      actor: input.actor ?? { kind: 'numberone', id: 'numberone', name: 'Number One' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      causationId: input.causationId,
      summary: `Lesson: ${input.title}`,
      affectedPaths: input.affectedPaths,
      tags: ['lesson', ...(input.tags ?? [])],
      payload: {
        lessonId,
        title: input.title,
        problem: input.problem,
        rootCause: input.rootCause,
        resolution: input.resolution,
        preventionRule: input.preventionRule,
        failedApproaches: input.failedApproaches ?? [],
        errorSignatures: input.errorSignatures ?? [],
        severity: input.severity ?? 'medium',
        verified: input.verified ?? true
      }
    });
  }

  public recordDecision(input: {
    title: string;
    decision: string;
    rationale: string;
    alternativesRejected?: string[];
    consequences?: string[];
    affectedPaths?: string[];
    tags?: string[];
    owner?: string;
    supersedes?: string;
    harness?: string;
    sessionId?: string;
  }): StreamEvent {
    const decisionId = `adr-${generateUlid()}`;
    return this.store.append({
      type: 'decision.recorded',
      actor: { kind: 'human', id: input.owner ?? process.env.USER ?? 'architect' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      summary: `Decision: ${input.title}`,
      affectedPaths: input.affectedPaths,
      tags: ['decision', 'adr', ...(input.tags ?? [])],
      payload: {
        decisionId,
        title: input.title,
        decision: input.decision,
        rationale: input.rationale,
        alternativesRejected: input.alternativesRejected ?? [],
        consequences: input.consequences ?? [],
        owner: input.owner ?? 'numberone',
        supersedes: input.supersedes
      }
    });
  }

  public issueDirective(input: {
    title: string;
    directive: string;
    rationale: string;
    scopePaths?: string[];
    scopeTags?: string[];
    forbiddenPatterns?: string[];
    requiredPatterns?: string[];
    severity?: 'advisory' | 'mandatory' | 'blocking';
    issuedBy?: 'numberone' | OfficerRole;
    actor?: AppendEventInput['actor'];
    supersedes?: string;
    harness?: string;
    sessionId?: string;
  }): StreamEvent {
    const directiveId = `dir-${generateUlid()}`;
    return this.store.append({
      type: 'directive.issued',
      actor: input.actor ?? { kind: 'numberone', id: input.issuedBy ?? 'numberone', name: 'Number One' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      summary: `Directive [${(input.severity ?? 'mandatory').toUpperCase()}]: ${input.title}`,
      affectedPaths: input.scopePaths,
      tags: ['directive', input.severity ?? 'mandatory', ...(input.scopeTags ?? [])],
      payload: {
        directiveId,
        title: input.title,
        directive: input.directive,
        rationale: input.rationale,
        scopePaths: input.scopePaths ?? [],
        scopeTags: input.scopeTags ?? [],
        forbiddenPatterns: input.forbiddenPatterns ?? [],
        requiredPatterns: input.requiredPatterns ?? [],
        severity: input.severity ?? 'mandatory',
        issuedBy: input.issuedBy ?? 'numberone',
        supersedes: input.supersedes
      }
    });
  }

  public openIssue(input: {
    title: string;
    description: string;
    kind?: 'bug' | 'crash' | 'story' | 'epic' | 'task' | 'debt' | 'security' | 'infra' | 'release';
    priority?: 'low' | 'medium' | 'high' | 'critical';
    ownerOfficer?: OfficerRole;
    affectedPaths?: string[];
    tags?: string[];
    harness?: string;
    sessionId?: string;
  }): StreamEvent {
    const issueId = `iss-${generateUlid()}`;
    return this.store.append({
      type: 'issue.opened',
      actor: { kind: 'human', id: process.env.USER ?? 'operator' },
      harness: input.harness ?? 'cli',
      sessionId: input.sessionId,
      correlationId: issueId,
      summary: `Issue [${input.kind ?? 'task'}]: ${input.title}`,
      affectedPaths: input.affectedPaths,
      tags: ['issue', input.kind ?? 'task', ...(input.tags ?? [])],
      payload: {
        issueId,
        title: input.title,
        description: input.description,
        kind: input.kind ?? 'task',
        priority: input.priority ?? 'medium',
        ownerOfficer: input.ownerOfficer
      }
    });
  }

  public resolveIssue(issueId: string, resolution: string, harness = 'cli'): StreamEvent {
    return this.store.append({
      type: 'issue.resolved',
      actor: { kind: 'human', id: process.env.USER ?? 'operator' },
      harness,
      correlationId: issueId,
      summary: `Resolved issue ${issueId}: ${resolution}`,
      tags: ['issue', 'resolved'],
      payload: { issueId, resolution }
    });
  }

  public replay(options?: ReplayOptions): WorkspaceProjection {
    return this.replayEngine.replay(options);
  }

  public getState(): WorkspaceProjection {
    return this.replayEngine.getCurrentState();
  }

  public consult(query: ConsultationQuery): {
    lessons: LessonMatch[];
    failedAttempts: WorkspaceProjection['failedAttempts'];
    activeDirectives: WorkspaceProjection['directives'][string][];
    unresolvedCrashes: WorkspaceProjection['crashes'];
  } {
    const state = this.getState();
    return {
      lessons: this.lessonEngine.findRelevantLessons(state, query),
      failedAttempts: this.lessonEngine.findRelevantFailedAttempts(state, query),
      activeDirectives: Object.values(state.directives).filter((d) => d.active),
      unresolvedCrashes: state.crashes.filter((c) => !c.resolvedByEventId)
    };
  }

  public arbitrate(
    proposal: ArbitrationProposal,
    options?: { recordAuditEvent?: boolean }
  ): ArbitrationResult {
    const state = this.getState();
    return this.authority.arbitrate(state, proposal, options);
  }

  public getAuthoritativeBrief(focusPaths: string[] = []): string {
    return this.authority.compileAuthoritativeBrief(this.getState(), focusPaths);
  }

  public buildDocumentary(): WorkspaceDocumentary {
    return buildWorkspaceDocumentary(this.store.readAllEvents(), this.getState());
  }

  public assessOfficer(
    role: OfficerRole,
    topic?: string,
    targetPaths?: string[]
  ): OfficerAssessment {
    const state = this.getState();
    const officer = this.roster[role];
    const assessment = officer.assess(this.workspaceRoot, state, topic, targetPaths);
    this.store.append({
      type: 'officer.kpi.measured',
      actor: { kind: 'officer', id: role, name: officer.title },
      harness: 'officer-audit',
      summary: `${officer.title} measured ${assessment.mainKpiName} = ${assessment.kpiScore}/100`,
      tags: ['kpi', role],
      payload: {
        officer: role,
        kpiName: assessment.mainKpiName,
        score: assessment.kpiScore,
        breakdown: assessment.kpiBreakdown,
        findingCount: assessment.findings.length
      }
    });
    return assessment;
  }

  public async assembleCrew(options: PartyModeOptions): Promise<PartyModeSessionResult> {
    return this.partyMode.convene(options);
  }

  public proposeKnowledgeUpdate(
    proposal: KnowledgeUpdateProposal,
    options?: { allowCommandExecution?: boolean }
  ): EvolutionVerdict {
    return this.evolution.proposeUpdate(proposal, options);
  }

  public auditOfficerRegressions(
    role: OfficerRole,
    regressionThreshold = 5,
    options?: { forceRevertOnStrictnessDrop?: boolean }
  ): string[] {
    return this.evolution.auditLiveRegressions(role, regressionThreshold, options);
  }

  public revertOfficerPractice(role: OfficerRole, practiceId: string, reason: string): string {
    return this.evolution.revertPractice(role, practiceId, reason);
  }

  public async syncPush(): Promise<SyncPushReport[]> {
    return this.persistence.syncPush();
  }

  public async syncPull(): Promise<SyncPullReport[]> {
    return this.persistence.syncPull();
  }

  public async verifyIntegrity(verifyRemotes = true): Promise<DistributedIntegrityReport> {
    return this.persistence.verifyDistributedIntegrity(verifyRemotes);
  }

  public async runCommand(options: CommandRunOptions): Promise<CommandRunResult> {
    return runWatchedCommand(this.store, options);
  }

  public ingestTranscript(options: IngestTranscriptOptions): IngestResult {
    return ingestTranscriptFile(this.store, options);
  }

  public createWatcher(options?: FsWatcherOptions): WorkspaceFsWatcher {
    return new WorkspaceFsWatcher(this.store, options);
  }

  public reconcileOfflineChanges(): StreamEvent[] {
    const watcher = new WorkspaceFsWatcher(this.store);
    return watcher.reconcileOfflineChanges(this.getState());
  }

  public initWhitepaper(options: WhitepaperInitOptions = {}): WhitepaperInitResult {
    return initWhitepaperConfig(this.workspaceRoot, options);
  }

  public syncWhitepaper(
    options: WhitepaperSyncOptions & {
      recordEvent?: boolean;
      harness?: string;
      actor?: AppendEventInput['actor'];
    } = {}
  ): WhitepaperSyncResult {
    const state = this.getState();
    const events = this.store.isInitialized() ? this.store.query() : [];
    const res = syncLivingWhitepaper(this.workspaceRoot, state, events, options);

    if (this.store.isInitialized() && !options.dryRun && (res.changed || options.recordEvent === true)) {
      const affected = [res.whitepaperPath];
      if (res.ledgerManifestPath) affected.push(res.ledgerManifestPath);
      this.store.append({
        type: 'whitepaper.synced',
        actor: options.actor ?? { kind: 'numberone', id: 'numberone', name: 'Number One' },
        harness: options.harness ?? 'cli',
        summary: `Synced living whitepaper ${res.whitepaperPath} (${res.blocksEvaluated.length} block(s), ${res.sealedFileCount} sealed file(s))`,
        affectedPaths: affected,
        tags: ['whitepaper', 'ledger', 'evidence'],
        payload: {
          whitepaperPath: res.whitepaperPath,
          whitepaperSha256: res.whitepaperSha256,
          blocksEvaluated: res.blocksEvaluated,
          blocksChanged: res.blocksChanged,
          ledgerManifestPath: res.ledgerManifestPath,
          ledgerRootSha256: res.ledgerRootSha256,
          sealedFileCount: res.sealedFileCount,
          failedClaimsCount: res.failedClaims.length
        }
      });
    }

    return res;
  }

  public verifyWhitepaper(
    options: {
      configPath?: string;
      recordAuditEvent?: boolean;
      harness?: string;
      actor?: AppendEventInput['actor'];
    } = {}
  ): WhitepaperVerifyResult {
    const state = this.getState();
    const events = this.store.isInitialized() ? this.store.query() : [];
    const res = verifyLivingWhitepaper(this.workspaceRoot, state, events, {
      configPath: options.configPath
    });

    if (this.store.isInitialized() && options.recordAuditEvent === true) {
      const affected = [res.whitepaperPath];
      if (res.ledgerManifestPath) affected.push(res.ledgerManifestPath);
      this.store.append({
        type: 'whitepaper.verified',
        actor: options.actor ?? { kind: 'numberone', id: 'numberone', name: 'Number One' },
        harness: options.harness ?? 'cli',
        summary: res.valid
          ? `Verified living whitepaper ${res.whitepaperPath}: 0 drift (${res.sealedFileCount} sealed file(s))`
          : `Living whitepaper drift detected in ${res.whitepaperPath}: ${res.errors.length} error(s)`,
        affectedPaths: affected,
        tags: ['whitepaper', 'verify', res.valid ? 'pass' : 'drift'],
        payload: {
          valid: res.valid,
          whitepaperPath: res.whitepaperPath,
          whitepaperSha256: res.whitepaperSha256,
          driftedBlocks: res.driftedBlocks,
          ledgerDrift: res.ledgerDrift,
          expectedLedgerRootSha256: res.expectedLedgerRootSha256,
          actualLedgerRootSha256: res.actualLedgerRootSha256,
          tamperedFiles: res.tamperedFiles,
          failedClaimsCount: res.failedClaims.length
        }
      });
    }

    return res;
  }

  public createBridge(options?: StreamBridgeOptions): StreamBridge {
    return new StreamBridge(this.store, this.replayEngine, options);
  }

  public createBridgeClient(options: BridgeClientOptions): BridgeClient {
    return new BridgeClient(this.store, this.replayEngine, options);
  }

  public getBridgeStatus(): BridgeStatus {
    const initialized = this.store.isInitialized();
    const state = initialized ? this.getState() : null;
    const headSeq = initialized ? this.store.getHead().lastSeq : 0;
    const liveEndpoint = initialized ? readLiveBridgeEndpoint(this.store) : null;
    const daemonStatus = initialized ? this.bridgeDaemon.getStatus() : null;
    const connectedHarnesses = initialized ? listLiveHarnessPresences(this.store) : [];
    const currentVersion = getInstalledNumberOneVersion();
    const packageName = getInstalledPackageName();

    const latestRelease: PropagatedReleaseInfo | null = state?.latestRelease
      ? {
          ...state.latestRelease,
          currentVersion,
          updateAvailable: isNewerVersion(state.latestRelease.version, currentVersion, {
            includePrereleases: state.latestRelease.isPrerelease
          })
        }
      : null;

    const lessonCount = state ? Object.keys(state.lessons).length : 0;
    const releaseCount = state ? Object.keys(state.releases ?? {}).length : 0;
    const directiveCount = state ? Object.keys(state.directives).length : 0;
    const promptCount = state && Array.isArray(state.promptTraces) ? state.promptTraces.length : 0;

    return {
      running: Boolean(liveEndpoint || daemonStatus?.running),
      bridgeId: liveEndpoint?.bridgeId ?? null,
      pid: liveEndpoint?.pid ?? daemonStatus?.pid ?? null,
      startedAt: liveEndpoint?.startedAt ?? daemonStatus?.startedAt ?? null,
      workspaceRoot: this.workspaceRoot,
      currentVersion,
      packageName,
      lastPropagatedSeq: headSeq,
      streamHeadSeq: headSeq,
      totalMessagesPropagated: lessonCount + releaseCount + directiveCount + promptCount,
      lessonsPropagated: lessonCount,
      updatesPropagated: releaseCount,
      directivesPropagated: directiveCount,
      promptsPropagated: promptCount,
      connectedHarnesses,
      socketPath: liveEndpoint?.socketPath ?? null,
      httpUrl: liveEndpoint?.httpUrl ?? null,
      liveFeedPaths: getBridgeLiveFeedPaths(this.store),
      latestRelease,
      releaseWatch: null
    };
  }

  public getBridgeFeed(options?: {
    sinceSeq?: number;
    topics?: BridgeTopic[];
    tags?: string[];
    pathPrefixes?: string[];
    harness?: string;
    excludeSelfHarness?: boolean;
    limit?: number;
  }): BridgeEnvelope[] {
    return queryBridgeEnvelopes(this.store, this.replayEngine, options);
  }

  public async checkForUpdates(options?: ReleaseCheckOptions): Promise<ReleaseCheckResult> {
    return checkForNumberOneUpdates(this.store, this.replayEngine, options);
  }

  public announceRelease(input: AnnounceReleaseInput): AnnounceReleaseResult {
    return announceNumberOneRelease(this.store, this.replayEngine, input);
  }

  public async applyUpdate(options?: UpdateApplyOptions): Promise<UpdateApplyResult> {
    return applyNumberOneUpdate(this.store, this.replayEngine, options);
  }
}
