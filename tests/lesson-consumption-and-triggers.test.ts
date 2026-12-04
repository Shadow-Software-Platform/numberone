import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEnvelope } from '../src/bridge/types.js';
import {
  CORE_LESSON_TESTING_SUITES_ID,
  saveGlobalLesson
} from '../src/core/core-lessons.js';
import {
  LessonConsumeEvent,
  LessonTriggerNotification,
  readLessonConsumerStatusFile
} from '../src/core/lesson-consumer.js';
import { NumberOneAgent } from '../src/harness/number-one.js';

const CLI_PATH = path.resolve(process.cwd(), 'dist/cli.js');
const tmpDirs: string[] = [];
const activeCleanups: Array<() => Promise<void> | void> = [];

function createTempDir(prefix = 'n1-lesson-consume-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function runCliCmd(
  workspace: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): { status: number; stdout: string; stderr: string } {
  const dashIdx = args.indexOf('--');
  const fullArgs =
    dashIdx === -1
      ? [CLI_PATH, ...args, '--workspace', workspace]
      : [CLI_PATH, ...args.slice(0, dashIdx), '--workspace', workspace, ...args.slice(dashIdx)];
  try {
    const stdout = execFileSync(process.execPath, fullArgs, {
      encoding: 'utf8',
      env: { ...process.env, N1_OFFLINE: '1', ...(extraEnv ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? '')
    };
  }
}

interface McpClientHandle {
  child: ChildProcessWithoutNullStreams;
  notifications: Array<{ method: string; params?: Record<string, unknown> }>;
  sendRpc: (
    id: number,
    method: string,
    params?: Record<string, unknown>
  ) => Promise<{ result?: unknown; error?: { code: number; message: string } }>;
  sendNotification: (method: string, params?: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

function spawnMcpClient(workspace: string, extraEnv?: NodeJS.ProcessEnv): McpClientHandle {
  const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--workspace', workspace], {
    env: { ...process.env, N1_OFFLINE: '1', ...(extraEnv ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const pending = new Map<
    number,
    (msg: { result?: unknown; error?: { code: number; message: string } }) => void
  >();
  let buf = '';

  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { code: number; message: string };
          };
          if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
            const resolve = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            resolve({ result: parsed.result, error: parsed.error });
          } else if (typeof parsed.method === 'string') {
            notifications.push({ method: parsed.method, params: parsed.params });
          }
        } catch {
          // ignore non-JSON debug lines
        }
      }
      nl = buf.indexOf('\n');
    }
  });

  const handle: McpClientHandle = {
    child,
    notifications,
    sendRpc: (id, method, params) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC timeout waiting for ${method} (id=${id})`));
        }, 8000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      }),
    sendNotification: (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    close: async () => {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.killed) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  };

  activeCleanups.push(() => handle.close());
  return handle;
}

afterEach(async () => {
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // ignore cleanup errors
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Continuous Lesson Consumption & Trigger Reporting', () => {
  it('constantly consumes lessons from local stream (in-process & cross-process), global profile, core invariants, peer workspaces, local StreamBridge HTTP, and remote Bridge (with SSRF guard & idempotent ingestion)', async () => {
    const ws = createTempDir('n1-consume-main-');
    const peerWs = createTempDir('n1-consume-peer-');
    const bridgeWs = createTempDir('n1-consume-bridge-');
    const profileDir = createTempDir('n1-consume-profile-');

    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'main-app', installHooks: false, installShims: false, backfillGitCommits: 0 });
    activeCleanups.push(() => agent.stopLessonConsumer());

    const peerAgent = new NumberOneAgent(peerWs);
    peerAgent.attach({ workspaceName: 'peer-app', installHooks: false, installShims: false, backfillGitCommits: 0 });
    peerAgent.captureLesson({
      title: 'Peer Redis pipeline batching prevents socket exhaustion',
      problem: 'Unbatched Redis commands exhausted ephemeral ports',
      rootCause: 'Per-key round trips inside hot loop',
      resolution: 'Batch with Redis MULTI/pipeline',
      preventionRule: 'Always pipeline Redis batches over 20 keys',
      affectedPaths: ['src/cache/redis.ts'],
      tags: ['redis', 'performance'],
      severity: 'high'
    });

    // Local StreamBridge HTTP server on a third workspace
    const bridgeAgent = new NumberOneAgent(bridgeWs);
    bridgeAgent.attach({ workspaceName: 'bridge-src', installHooks: false, installShims: false, backfillGitCommits: 0 });
    bridgeAgent.captureLesson({
      title: 'Local StreamBridge HTTP lesson on TLS cert rotation',
      problem: 'TLS handshakes failed during rotation',
      rootCause: 'Cached cert buffer never reloaded',
      resolution: 'Reload TLS context on SIGHUP',
      preventionRule: 'Support zero-downtime TLS context reload',
      tags: ['tls', 'security'],
      severity: 'high'
    });
    const localBridge = bridgeAgent.createBridge({
      enableSocket: false,
      http: { enabled: true, port: 0 },
      pollIntervalMs: 50
    });
    await localBridge.start();
    activeCleanups.push(() => localBridge.stop());
    const localBridgeHttpUrl = localBridge.getStatus().httpUrl!;
    const localBridgeToken = localBridge.getAuthToken();
    expect(localBridgeHttpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Real local HTTP server mimicking remote numberone-bridge GET /api/v1/events
    let remoteLessonSeq = 1;
    const remoteEvents: Array<Record<string, unknown>> = [
      {
        id: 'bev-remote-1',
        seq: remoteLessonSeq++,
        type: 'stream.event.ingested',
        timestamp: new Date().toISOString(),
        payload: {
          sourceEventId: 'ev-remote-lesson-1',
          sourceSeq: 7,
          sourceType: 'lesson.captured',
          sourceTimestamp: new Date().toISOString(),
          summary: 'Lesson: Remote Bridge lesson on idempotent webhook retries',
          affectedPaths: ['src/webhooks/handler.ts'],
          tags: ['webhooks', 'idempotency']
        }
      }
    ];
    const remoteServer = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/api/v1/events') {
        const sinceSeq = Number(parsed.searchParams.get('sinceSeq') ?? '1');
        const typeFilter = parsed.searchParams.get('type');
        const filtered = remoteEvents.filter(
          (e) => Number(e.seq) >= sinceSeq && (!typeFilter || e.type === typeFilter)
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events: filtered }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', () => resolve()));
    activeCleanups.push(() => new Promise<void>((resolve) => remoteServer.close(() => resolve())));
    const remotePort = (remoteServer.address() as AddressInfo).port;
    const remoteBridgeUrl = `http://127.0.0.1:${remotePort}`;

    // 1. SSRF guard test: polling loopback remote Bridge without allowPrivateHosts must be rejected cleanly
    const ssrfStatus = await agent.startLessonConsumer({
      pollIntervalMs: 60,
      profileDir,
      remoteBridge: { bridgeUrl: remoteBridgeUrl, allowPrivateHosts: false },
      autoReportTriggers: false
    });
    expect(ssrfStatus.remoteBridgeConnected).toBe(false);
    expect(agent.getConsumedLessons({ profileDir }).some((l) => l.title.includes('Remote Bridge lesson'))).toBe(false);
    agent.stopLessonConsumer();

    // 2. Full continuous multi-source consumption with allowPrivateHosts: true + ingestExternalLessons: true
    const consumedEvents: LessonConsumeEvent[] = [];
    const status = await agent.startLessonConsumer({
      pollIntervalMs: 60,
      profileDir,
      peerWorkspaces: [peerWs],
      bridgeHttpUrl: localBridgeHttpUrl,
      bridgeHttpToken: localBridgeToken,
      remoteBridge: {
        bridgeUrl: remoteBridgeUrl,
        allowPrivateHosts: true,
        pollIntervalMs: 120
      },
      allowPrivateHosts: true,
      ingestExternalLessons: true,
      autoReportTriggers: false,
      onLessonConsumed: (ev) => consumedEvents.push(ev)
    });

    expect(status.running).toBe(true);
    expect(status.remoteBridgeConnected).toBe(true);
    expect(status.peerWorkspacesCount).toBe(1);

    const initialCatalog = agent.getConsumedLessons({ profileDir });
    expect(initialCatalog.some((l) => l.id === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);
    expect(initialCatalog.some((l) => l.title.includes('Peer Redis pipeline batching'))).toBe(true);
    expect(initialCatalog.some((l) => l.title.includes('TLS cert rotation'))).toBe(true);
    expect(initialCatalog.some((l) => l.title.includes('idempotent webhook retries'))).toBe(true);

    // Idempotent ingestion: running consumeLessonsNow() again must NOT duplicate ingested workspace events
    const beforeCount = agent.store.query({ types: ['lesson.captured'] }).length;
    expect(beforeCount).toBeGreaterThanOrEqual(3);
    const secondSync = await agent.consumeLessonsNow({ profileDir, ingestExternalLessons: true });
    expect(secondSync.ingestedEvents.length).toBe(0);
    expect(agent.store.query({ types: ['lesson.captured'] }).length).toBe(beforeCount);

    // 3. Live cross-process workspace lesson capture -> consumed immediately!
    const otherProcAgent = new NumberOneAgent(ws);
    const crossProcLesson = otherProcAgent.captureLesson({
      title: 'Cross-process migration lock ordering invariant',
      problem: 'Concurrent migrations deadlocked on lock order',
      rootCause: 'Tables locked in opposite order',
      resolution: 'Always lock tables alphabetically',
      preventionRule: 'Acquire migration locks in deterministic alphabetical order',
      affectedPaths: ['src/db/migrate.ts'],
      tags: ['database', 'migrations'],
      severity: 'critical'
    });

    await waitFor(() =>
      consumedEvents.some(
        (e) => e.action === 'consumed' && e.lesson.title.includes('Cross-process migration lock ordering')
      )
    );

    // 4. Live global profile lesson addition -> consumed continuously!
    saveGlobalLesson(
      {
        title: 'Live global profile lesson on strict CSP headers',
        problem: 'Inline scripts bypassed XSS controls',
        rootCause: 'Missing Content-Security-Policy nonce',
        resolution: 'Emit per-request CSP nonce header',
        preventionRule: 'Always enforce nonce-based CSP headers on HTML responses',
        tags: ['security', 'csp'],
        severity: 'high'
      },
      { profileDir }
    );

    await waitFor(() =>
      consumedEvents.some(
        (e) => e.source === 'global' && e.lesson.title.includes('strict CSP headers')
      )
    );

    // 5. Live peer workspace lesson capture -> consumed continuously!
    peerAgent.captureLesson({
      title: 'Live peer lesson on gRPC deadline propagation',
      problem: 'Orphaned downstream RPCs lingered after caller timed out',
      rootCause: 'Missing context deadline forwarding',
      resolution: 'Forward remaining deadline budget to all child RPCs',
      preventionRule: 'Always propagate RPC deadlines across service hops',
      tags: ['grpc', 'timeouts'],
      severity: 'high'
    });

    await waitFor(() =>
      consumedEvents.some((e) => e.lesson.title.includes('gRPC deadline propagation'))
    );

    // 6. Live remote Bridge lesson -> consumed continuously!
    remoteEvents.push({
      id: 'bev-remote-2',
      seq: remoteLessonSeq++,
      type: 'stream.event.ingested',
      timestamp: new Date().toISOString(),
      payload: {
        sourceEventId: 'ev-remote-lesson-2',
        sourceSeq: 8,
        sourceType: 'lesson.captured',
        sourceTimestamp: new Date().toISOString(),
        summary: 'Lesson: Live remote Bridge lesson on zero-downtime schema rollouts',
        affectedPaths: ['src/db/schema.ts'],
        tags: ['schema', 'rollout']
      }
    });

    await waitFor(() =>
      consumedEvents.some((e) => e.lesson.title.includes('zero-downtime schema rollouts'))
    );

    // 7. Superseding a workspace lesson removes it from active consumed catalog and fires 'superseded'
    const crossLessonId = String(crossProcLesson.payload.lessonId);
    otherProcAgent.recordEvent({
      type: 'lesson.superseded',
      actor: { kind: 'numberone', id: 'numberone' },
      harness: 'test',
      summary: `Superseded ${crossLessonId}`,
      payload: { lessonId: crossLessonId, supersededBy: 'lesson-replacement-1' }
    });

    await waitFor(() =>
      consumedEvents.some((e) => e.action === 'superseded' && e.lesson.id === crossLessonId)
    );
    expect(agent.getConsumedLessons({ profileDir }).some((l) => l.id === crossLessonId)).toBe(false);
  });

  it('automatically detects & reports triggered lessons on live workspace activity without infinite loops, respects cooldown, and survives deterministic replay', async () => {
    const ws = createTempDir('n1-auto-trigger-');
    const profileDir = createTempDir('n1-auto-trigger-prof-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'trigger-app', installHooks: false, installShims: false, backfillGitCommits: 0 });
    activeCleanups.push(() => agent.stopLessonConsumer());

    const cap = agent.captureLesson({
      title: 'Never disable Postgres connection pool timeouts',
      problem: 'Connection pool hung indefinitely under failover',
      rootCause: 'idleTimeoutMillis and connectionTimeoutMillis set to 0',
      resolution: 'Set connectionTimeoutMillis=5000 and statement_timeout=15000',
      preventionRule: 'Always configure explicit Postgres pool timeouts in src/db/pool.ts',
      failedApproaches: ['Setting connectionTimeoutMillis to zero to avoid startup flakes'],
      errorSignatures: ['PG_POOL_ACQUIRE_TIMEOUT_FATAL'],
      affectedPaths: ['src/db/pool.ts'],
      tags: ['postgres', 'database'],
      severity: 'critical'
    });
    const lessonId = String(cap.payload.lessonId);

    const triggers: LessonTriggerNotification[] = [];
    await agent.startLessonConsumer({
      pollIntervalMs: 50,
      profileDir,
      autoReportTriggers: true,
      minAutoTriggerScore: 40,
      triggerCooldownMs: 0,
      onLessonTriggered: (n) => triggers.push(n)
    });

    // Trigger 1: fs.modified on affected path -> watcher/advised
    const modEv = agent.recordEvent({
      type: 'fs.modified',
      actor: { kind: 'watcher', id: 'fs-watcher' },
      harness: 'fs-watcher',
      summary: 'Modified src/db/pool.ts',
      affectedPaths: ['src/db/pool.ts'],
      tags: ['fs']
    });
    await waitFor(() =>
      triggers.some((t) => t.lesson.id === lessonId && t.usage.triggerEventId === modEv.id)
    );
    const t1 = triggers.find((t) => t.usage.triggerEventId === modEv.id)!;
    expect(t1.persisted).toBe(true);
    expect(t1.usage.surface).toBe('watcher');
    expect(t1.usage.outcome).toBe('advised');
    expect(t1.appliedCount).toBe(1);

    // Trigger 2: exec.failed matching error signature -> exec/matched_error
    const failEv = agent.recordEvent({
      type: 'exec.failed',
      actor: { kind: 'human', id: 'dev' },
      harness: 'cli',
      summary: 'Failed db integration test: PG_POOL_ACQUIRE_TIMEOUT_FATAL',
      tags: ['exec', 'failure'],
      payload: {
        command: 'npm run test:db',
        errorSignature: 'PG_POOL_ACQUIRE_TIMEOUT_FATAL',
        stderrExcerpt: 'Error: PG_POOL_ACQUIRE_TIMEOUT_FATAL after 30s'
      }
    });
    await waitFor(() =>
      triggers.some((t) => t.lesson.id === lessonId && t.usage.triggerEventId === failEv.id)
    );
    const t2 = triggers.find((t) => t.usage.triggerEventId === failEv.id)!;
    expect(t2.usage.surface).toBe('exec');
    expect(t2.usage.outcome).toBe('matched_error');
    expect(t2.appliedCount).toBe(2);

    // Trigger 3: attempt.failed matching recorded failed approach -> prevented_dead_end
    const deadEndEv = agent.recordFailedAttempt({
      approach: 'Setting connectionTimeoutMillis to zero to avoid startup flakes',
      reason: 'Caused pool hangs on failover',
      affectedPaths: ['src/db/pool.ts'],
      tags: ['postgres']
    });
    await waitFor(() =>
      triggers.some((t) => t.lesson.id === lessonId && t.usage.triggerEventId === deadEndEv.id)
    );
    const t3 = triggers.find((t) => t.usage.triggerEventId === deadEndEv.id)!;
    expect(t3.usage.outcome).toBe('prevented_dead_end');
    expect(t3.appliedCount).toBe(3);

    // Trigger 4: chat.thinking directly referencing built-in core invariant ID -> tracks usage for core lesson too!
    const coreThinkEv = agent.recordThinking({
      thought: `Checking ${CORE_LESSON_TESTING_SUITES_ID} before cutting the release branch`,
      tags: ['release']
    });
    await waitFor(() =>
      triggers.some(
        (t) => t.lesson.id === CORE_LESSON_TESTING_SUITES_ID && t.usage.triggerEventId === coreThinkEv.id
      )
    );

    // Anti-loop check: give watcher several poll intervals and confirm NO extra lesson.applied events appear
    const appliedBeforeWait = agent.store.query({ types: ['lesson.applied'] }).length;
    await new Promise((r) => setTimeout(r, 250));
    const appliedAfterWait = agent.store.query({ types: ['lesson.applied'] }).length;
    expect(appliedAfterWait).toBe(appliedBeforeWait);
    expect(appliedAfterWait).toBe(4);

    // Status file persisted with owner-only permissions & accurate telemetry
    const statusSnapshot = readLessonConsumerStatusFile(agent.store);
    expect(statusSnapshot).not.toBeNull();
    expect(statusSnapshot!.triggersReportedCount).toBe(4);
    expect(statusSnapshot!.lastTriggeredLessonId).toBe(CORE_LESSON_TESTING_SUITES_ID);
    const stat = fs.statSync(statusSnapshot!.statusFilePath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // Deterministic full replay preserves appliedCount, lessonUsageCounts (including core lesson), and lessonUsages
    const replayed = agent.replay({ persistSnapshot: true });
    expect(replayed.lessons[lessonId]!.appliedCount).toBe(3);
    expect(replayed.lessonUsageCounts[lessonId]).toBe(3);
    expect(replayed.lessonUsageCounts[CORE_LESSON_TESTING_SUITES_ID]).toBe(1);
    expect(replayed.lessonUsages.length).toBe(4);

    // Cooldown test: restart consumer with 60s cooldown -> second identical fs.modified on same path is throttled
    agent.stopLessonConsumer();
    const cooledTriggers: LessonTriggerNotification[] = [];
    await agent.startLessonConsumer({
      pollIntervalMs: 50,
      profileDir,
      autoReportTriggers: true,
      triggerCooldownMs: 60_000,
      onLessonTriggered: (n) => cooledTriggers.push(n)
    });
    agent.recordEvent({
      type: 'fs.modified',
      actor: { kind: 'watcher', id: 'fs-watcher' },
      harness: 'fs-watcher',
      summary: 'Modified src/db/pool.ts first cooldown pass',
      affectedPaths: ['src/db/pool.ts']
    });
    await waitFor(() => cooledTriggers.length === 1);
    agent.recordEvent({
      type: 'fs.modified',
      actor: { kind: 'watcher', id: 'fs-watcher' },
      harness: 'fs-watcher',
      summary: 'Modified src/db/pool.ts second cooldown pass (should throttle)',
      affectedPaths: ['src/db/pool.ts']
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(cooledTriggers.length).toBe(1);
  });

  it('reports lesson triggers during arbitration, consultation, brief compilation, and documentary generation', () => {
    const ws = createTempDir('n1-arb-consult-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'arb-app', installHooks: false, installShims: false, backfillGitCommits: 0 });

    const cap = agent.captureLesson({
      title: 'Never concatenate user input into SQL queries',
      problem: 'SQL injection vulnerability in search endpoint',
      rootCause: 'String template interpolation into db.query()',
      resolution: 'Use parameterized queries exclusively',
      preventionRule: 'Always pass bound parameters to db.query() in src/api/search.ts',
      failedApproaches: ['Escaping quotes manually with regex replace before SQL interpolation'],
      affectedPaths: ['src/api/search.ts'],
      tags: ['security', 'sql'],
      severity: 'high'
    });
    const sqlLessonId = String(cap.payload.lessonId);

    // 1. Arbitration repeating workspace failed approach -> OVERRIDE + lesson.applied (outcome: overridden)
    const arbOverride = agent.arbitrate(
      {
        action: 'update-search',
        intent: 'Optimize search endpoint SQL',
        proposedApproach: 'Escaping quotes manually with regex replace before SQL interpolation',
        targetPaths: ['src/api/search.ts'],
        tags: ['security', 'sql']
      },
      { recordAuditEvent: true }
    );
    expect(arbOverride.verdict).toBe('OVERRIDE');
    expect(arbOverride.triggeredLessons.some((t) => t.lessonId === sqlLessonId && t.outcome === 'overridden')).toBe(
      true
    );
    expect(arbOverride.triggeredLessons.find((t) => t.lessonId === sqlLessonId)?.usageEventId).toBeTruthy();

    // 2. Arbitration violating built-in core testing invariant -> BLOCK + lesson.applied (outcome: blocked)
    const arbBlock = agent.arbitrate(
      {
        action: 'release-feature',
        intent: 'Deploy search feature to production',
        proposedApproach: 'Ship the feature without automated tests to meet the deadline',
        tags: ['release', 'deploy']
      },
      { recordAuditEvent: true }
    );
    expect(arbBlock.verdict).toBe('BLOCK');
    expect(
      arbBlock.triggeredLessons.some(
        (t) => t.lessonId === CORE_LESSON_TESTING_SUITES_ID && t.outcome === 'blocked'
      )
    ).toBe(true);

    // 3. Consultation with reportTriggers: true -> emits lesson.applied (surface: consult, outcome: advised)
    const consult = agent.consult(
      {
        intent: 'Modify src/api/search.ts SQL query',
        targetPaths: ['src/api/search.ts'],
        tags: ['sql']
      },
      { reportTriggers: true }
    );
    expect(consult.reportedTriggers.length).toBeGreaterThanOrEqual(1);
    expect(consult.reportedTriggers.some((r) => r.lesson.id === sqlLessonId && r.usage.surface === 'consult')).toBe(
      true
    );

    // 4. Usage report, Authoritative Brief, and Documentary reflect all triggers cleanly
    const report = agent.getLessonUsageReport();
    expect(report.totalTriggers).toBeGreaterThanOrEqual(3);
    expect(report.bySurface.arbitrate).toBeGreaterThanOrEqual(2);
    expect(report.bySurface.consult).toBeGreaterThanOrEqual(1);
    expect(report.byOutcome.overridden).toBeGreaterThanOrEqual(1);
    expect(report.byOutcome.blocked).toBeGreaterThanOrEqual(1);
    expect(report.byOutcome.advised).toBeGreaterThanOrEqual(1);
    expect(report.markdown).toContain('Lesson Consumption & Trigger Usage Report');
    expect(report.markdown).toContain('Never concatenate user input into SQL queries');

    const brief = agent.getAuthoritativeBrief(['src/api/search.ts']);
    expect(brief).toContain('Recent Lesson Triggers');
    expect(brief).toContain(sqlLessonId);

    const doc = agent.buildDocumentary();
    expect(doc.markdown).toContain('Lessons Triggered / Applied');
    expect(doc.markdown).toContain('**Applied / Triggered**: 2x');
  });

  it('auto-reports error-matched lessons and captures inline ::n1-lesson-used:: markers in enriched subprocess runs', async () => {
    const ws = createTempDir('n1-subproc-triggers-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'subproc-app', installHooks: false, installShims: false, backfillGitCommits: 0 });

    const cap = agent.captureLesson({
      title: 'Fix missing ESM .js extension in TypeScript imports',
      problem: 'Node.js threw ERR_MODULE_NOT_FOUND at runtime',
      rootCause: 'Relative TypeScript import omitted .js extension under NodeNext',
      resolution: 'Always append .js to relative imports',
      preventionRule: 'Include explicit .js suffix on all relative ESM imports',
      errorSignatures: ['ERR_MODULE_NOT_FOUND_ESM_DEMO'],
      affectedPaths: ['src/server.ts'],
      tags: ['esm', 'typescript'],
      severity: 'high'
    });
    const esmLessonId = String(cap.payload.lessonId);

    // Verify enrichment preamble exposes lesson ID and inline reporting instructions
    const enrich = agent.getEnrichmentContext({
      intent: 'Fix src/server.ts ESM import',
      focusPaths: ['src/server.ts']
    });
    expect(enrich.promptPreamble).toContain(esmLessonId);
    expect(enrich.promptPreamble).toContain('::n1-lesson-used::');
    expect(enrich.promptPreamble).toContain('report_lesson_used');

    // 1. Failing subprocess whose stderr matches historical errorSignature -> auto-reports lesson.applied!
    const failRun = await agent.runCommand({
      command: `${process.execPath} -e "console.error('Fatal: ERR_MODULE_NOT_FOUND_ESM_DEMO in src/server.ts'); process.exit(1)"`,
      silent: true,
      focusPaths: ['src/server.ts']
    });
    expect(failRun.exitCode).toBe(1);
    expect(failRun.triggeredLessons).toBeDefined();
    expect(failRun.triggeredLessons!.length).toBeGreaterThanOrEqual(1);
    const autoTrig = failRun.triggeredLessons!.find((t) => t.lesson.id === esmLessonId)!;
    expect(autoTrig).toBeDefined();
    expect(autoTrig.usage.surface).toBe('exec');
    expect(autoTrig.usage.outcome).toBe('matched_error');
    expect(autoTrig.usage.triggerEventId).toBe(failRun.endEvent.id);
    expect(autoTrig.usage.agentId).toBe(failRun.agent?.id);
    expect(autoTrig.usage.taskStreamId).toBe(failRun.taskStream?.id);

    // 2. Succeeding subprocess emitting an inline ::n1-lesson-used:: marker -> correlated lesson.applied, stripped from output chunks!
    const markerPayload = JSON.stringify({
      lessonId: esmLessonId,
      outcome: 'prevented_dead_end',
      context: 'Appended .js suffix to all relative imports before running build'
    });
    const okRun = await agent.spawnSubprocess({
      command: 'node inline-marker',
      argv: [
        process.execPath,
        '-e',
        `console.log('::n1-lesson-used::' + process.env.TEST_MARKER); console.log('build green');`
      ],
      env: { ...process.env, TEST_MARKER: markerPayload },
      silent: true,
      streamOutput: true
    });
    expect(okRun.exitCode).toBe(0);
    expect(okRun.triggeredLessons.length).toBe(1);
    expect(okRun.triggeredLessons[0]!.lesson.id).toBe(esmLessonId);
    expect(okRun.triggeredLessons[0]!.usage.outcome).toBe('prevented_dead_end');
    expect(okRun.triggeredLessons[0]!.usage.context).toContain('Appended .js suffix');
    expect(okRun.triggeredLessons[0]!.appliedCount).toBe(2);
    // Raw marker line must not pollute streamed output chunks
    for (const chunkEv of okRun.chunkEvents) {
      expect(String(chunkEv.payload.excerpt ?? '')).not.toContain('::n1-lesson-used::');
    }
  });

  it('propagates lesson.applied triggers in real time over StreamBridge (in-process, SSE /events, HTTP /lessons/usage, live-lessons.json, and feed.md)', async () => {
    const ws = createTempDir('n1-bridge-triggers-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'bridge-trig', installHooks: false, installShims: false, backfillGitCommits: 0 });

    const cap = agent.captureLesson({
      title: 'Always bound HTTP response body reads to prevent OOM',
      problem: 'Unbounded res.text() caused OOM on malformed upstream',
      rootCause: 'Missing byte cap during stream consumption',
      resolution: 'Use readResponseTextBounded(res, maxBytes)',
      preventionRule: 'Never call unbounded res.text() on untrusted upstream responses',
      tags: ['http', 'security'],
      severity: 'high'
    });
    const lessonId = String(cap.payload.lessonId);

    const bridge = agent.createBridge({
      enableSocket: false,
      http: { enabled: true, port: 0 },
      pollIntervalMs: 40
    });
    await bridge.start();
    activeCleanups.push(() => bridge.stop());

    const receivedEnvelopes: BridgeEnvelope[] = [];
    bridge.subscribe(
      {
        clientId: 'test-sub',
        harness: 'test-harness',
        topics: ['lessons']
      },
      (env) => receivedEnvelopes.push(env)
    );

    const httpUrl = bridge.getStatus().httpUrl!;
    const authHeaders = { Authorization: `Bearer ${bridge.getAuthToken()}` };
    const sseReceived: BridgeEnvelope[] = [];
    const sseAbort = new AbortController();
    activeCleanups.push(() => sseAbort.abort());

    const ssePromise = (async () => {
      try {
        const res = await fetch(`${httpUrl}/events?topics=lessons&sinceSeq=0`, {
          headers: authHeaders,
          signal: sseAbort.signal
        });
        const reader = res.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let sseBuf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() ?? '';
          for (const frame of frames) {
            for (const line of frame.split('\n')) {
              if (line.startsWith('data: ')) {
                try {
                  const env = JSON.parse(line.slice(6)) as BridgeEnvelope;
                  if (env.eventType) sseReceived.push(env);
                } catch {
                  // ignore keepalive/meta
                }
              }
            }
          }
        }
      } catch {
        // expected on abort
      }
    })();

    // Give SSE connection a moment to register
    await new Promise((r) => setTimeout(r, 80));

    const reported = agent.reportLessonUsed({
      lessonId,
      surface: 'manual',
      outcome: 'prevented_dead_end',
      context: 'Switched webhook client to readResponseTextBounded(res, 1_000_000)'
    });
    expect(reported.appliedCount).toBe(1);

    await waitFor(() =>
      receivedEnvelopes.some((e) => e.lessonAction === 'applied' && e.lessonUsage?.lessonId === lessonId)
    );
    await waitFor(() =>
      sseReceived.some((e) => e.lessonAction === 'applied' && e.lessonUsage?.lessonId === lessonId)
    );
    sseAbort.abort();
    await ssePromise;

    const appliedEnv = receivedEnvelopes.find((e) => e.lessonAction === 'applied')!;
    expect(appliedEnv.lesson?.appliedCount).toBe(1);
    expect(appliedEnv.lessonUsage?.outcome).toBe('prevented_dead_end');
    expect(bridge.getStatus().lessonUsagesPropagated).toBeGreaterThanOrEqual(1);

    // HTTP GET /lessons and GET /lessons/usage
    const lessonsRes = await fetch(`${httpUrl}/lessons`, { headers: authHeaders });
    expect(lessonsRes.status).toBe(200);
    const lessonsBody = (await lessonsRes.json()) as {
      usageCount: number;
      usageCountsByLessonId: Record<string, number>;
    };
    expect(lessonsBody.usageCount).toBe(1);
    expect(lessonsBody.usageCountsByLessonId[lessonId]).toBe(1);

    const usageRes = await fetch(
      `${httpUrl}/lessons/usage?surface=manual&outcome=prevented_dead_end&lessonId=${encodeURIComponent(lessonId)}`,
      { headers: authHeaders }
    );
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as {
      totalTriggers: number;
      recentUsages: Array<{ lessonId: string; outcome: string }>;
    };
    expect(usageBody.totalTriggers).toBe(1);
    expect(usageBody.recentUsages[0]!.lessonId).toBe(lessonId);

    // Live feed JSON and feed.md contain usage data
    const paths = bridge.getStatus().liveFeedPaths;
    const liveJson = JSON.parse(fs.readFileSync(paths.lessonsJson, 'utf8')) as {
      usageCount: number;
      recentUsages: Array<{ lessonId: string }>;
    };
    expect(liveJson.usageCount).toBe(1);
    expect(liveJson.recentUsages.some((u) => u.lessonId === lessonId)).toBe(true);
    const feedMd = fs.readFileSync(paths.feedMarkdown, 'utf8');
    expect(feedMd).toContain('Recent Lesson Triggers & Usage');
    expect(feedMd).toContain('prevented_dead_end');
  });

  it('exposes report_lesson_used, get_lesson_usage_report, list_consumed_lessons, numberone://lesson-usage, real-time global lesson push, and L4 boundaries over real MCP stdio', async () => {
    const ws = createTempDir('n1-mcp-triggers-');
    const profileDir = createTempDir('n1-mcp-prof-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ workspaceName: 'mcp-app', installHooks: false, installShims: false, backfillGitCommits: 0 });
    const cap = agent.captureLesson({
      title: 'Validate webhook HMAC signatures with timingSafeEqual',
      problem: 'Timing side channel in webhook signature verification',
      rootCause: 'Used === string comparison on hex HMAC digest',
      resolution: 'Use crypto.timingSafeEqual on equal-length Buffers',
      preventionRule: 'Always compare HMAC signatures with crypto.timingSafeEqual',
      affectedPaths: ['src/auth/webhook.ts'],
      tags: ['security', 'hmac'],
      severity: 'critical'
    });
    const hmacLessonId = String(cap.payload.lessonId);

    const mcp = spawnMcpClient(ws, { N1_PROFILE_DIR: profileDir });

    const initRes = await mcp.sendRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'cursor-test-harness', version: '1.0.0' },
      capabilities: {}
    });
    expect(initRes.error).toBeUndefined();
    mcp.sendNotification('notifications/initialized');

    // Subscribe to both numberone://lessons and numberone://lesson-usage
    expect((await mcp.sendRpc(2, 'resources/subscribe', { uri: 'numberone://lessons' })).error).toBeUndefined();
    expect((await mcp.sendRpc(3, 'resources/subscribe', { uri: 'numberone://lesson-usage' })).error).toBeUndefined();

    // 1. list_consumed_lessons includes workspace + built-in core lessons
    const listRes = await mcp.sendRpc(4, 'tools/call', {
      name: 'list_consumed_lessons',
      arguments: {}
    });
    expect(listRes.error).toBeUndefined();
    const listJson = JSON.parse(
      (listRes.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { totalCount: number; lessons: Array<{ id: string; source: string }> };
    expect(listJson.lessons.some((l) => l.id === hmacLessonId && l.source === 'workspace')).toBe(true);
    expect(listJson.lessons.some((l) => l.id === CORE_LESSON_TESTING_SUITES_ID && l.source === 'core')).toBe(true);

    // 2. report_lesson_used emits lesson.applied (attributed to ai-agent) AND pushes live resource update!
    const reportRes = await mcp.sendRpc(5, 'tools/call', {
      name: 'report_lesson_used',
      arguments: {
        lessonId: hmacLessonId,
        outcome: 'applied',
        context: 'Replaced === with crypto.timingSafeEqual in src/auth/webhook.ts'
      }
    });
    expect(reportRes.error).toBeUndefined();
    const reportBody = JSON.parse(
      (reportRes.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { event: { actor: { kind: string } }; appliedCount: number; usage: { surface: string } };
    expect(reportBody.event.actor.kind).toBe('ai-agent');
    expect(reportBody.appliedCount).toBe(1);
    expect(reportBody.usage.surface).toBe('mcp');

    await waitFor(() =>
      mcp.notifications.some(
        (n) =>
          n.method === 'notifications/resources/updated' &&
          n.params?.uri === 'numberone://lesson-usage'
      )
    );

    // 3. consult_number_one auto-reports triggered lesson on MCP surface
    const consultRes = await mcp.sendRpc(6, 'tools/call', {
      name: 'consult_number_one',
      arguments: {
        intent: 'Verify HMAC signature in src/auth/webhook.ts',
        targetPaths: ['src/auth/webhook.ts'],
        tags: ['hmac']
      }
    });
    expect(consultRes.error).toBeUndefined();
    const consultBody = JSON.parse(
      (consultRes.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { reportedTriggers: Array<{ lesson: { id: string } }> };
    expect(consultBody.reportedTriggers.some((t) => t.lesson.id === hmacLessonId)).toBe(true);

    // 4. get_lesson_usage_report & resources/read numberone://lesson-usage
    const usageToolRes = await mcp.sendRpc(7, 'tools/call', {
      name: 'get_lesson_usage_report',
      arguments: { lessonId: hmacLessonId }
    });
    expect(usageToolRes.error).toBeUndefined();
    const usageToolJson = JSON.parse(
      (usageToolRes.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { totalTriggers: number };
    expect(usageToolJson.totalTriggers).toBe(2);

    const readUsageRes = await mcp.sendRpc(8, 'resources/read', { uri: 'numberone://lesson-usage' });
    expect(readUsageRes.error).toBeUndefined();
    const readUsageJson = JSON.parse(
      (readUsageRes.result as { contents: Array<{ text: string }> }).contents[0]!.text
    ) as { totalTriggers: number };
    expect(readUsageJson.totalTriggers).toBe(2);

    // 5. Real-time global profile lesson push -> MCP client receives immediate notification!
    const prevNotifCount = mcp.notifications.length;
    saveGlobalLesson(
      {
        title: 'MCP live global lesson on graceful SIGTERM drain',
        problem: 'In-flight HTTP requests dropped during rollout',
        rootCause: 'Process exited before closing HTTP server',
        resolution: 'Drain connections on SIGTERM before process.exit',
        preventionRule: 'Always drain HTTP listeners cleanly on SIGTERM',
        tags: ['http', 'shutdown'],
        severity: 'high'
      },
      { profileDir }
    );

    await waitFor(() =>
      mcp.notifications.slice(prevNotifCount).some(
        (n) =>
          n.method === 'notifications/message' &&
          n.params?.logger === 'numberone.lesson-consumer' &&
          String((n.params?.data as { lesson?: { title?: string } } | undefined)?.lesson?.title ?? '').includes(
            'graceful SIGTERM drain'
          )
      )
    );

    // 6. L4 security boundary: invalid outcome rejected, and raw forging of lesson.captured/lesson.applied via record_stream_event blocked
    const badOutcomeRes = await mcp.sendRpc(9, 'tools/call', {
      name: 'report_lesson_used',
      arguments: { lessonId: hmacLessonId, outcome: 'forged_outcome' }
    });
    expect(badOutcomeRes.error).toBeDefined();

    const forgeRes = await mcp.sendRpc(10, 'tools/call', {
      name: 'record_stream_event',
      arguments: { type: 'lesson.captured', summary: 'forged verified lesson' }
    });
    expect(forgeRes.error).toBeDefined();

    await mcp.close();
  });

  it('executes compiled CLI E2E flow: lesson list -> lesson used -> consult --report -> exec error trigger -> lesson report -> lesson watch --once --peer --ingest -> lesson status -> replay -> verify', () => {
    const ws = createTempDir('n1-cli-lesson-ws-');
    const peerWs = createTempDir('n1-cli-lesson-peer-');
    const profileDir = createTempDir('n1-cli-lesson-prof-');
    const env = { N1_PROFILE_DIR: profileDir };

    // Attach both workspaces
    expect(runCliCmd(ws, ['attach', '--no-hooks', '--no-shims', '--json'], env).status).toBe(0);
    expect(runCliCmd(peerWs, ['attach', '--no-hooks', '--no-shims', '--json'], env).status).toBe(0);

    // Capture a lesson in main workspace and a lesson in peer workspace
    const capRes = runCliCmd(
      ws,
      [
        'lesson',
        '--title',
        'Never swallow unhandled Promise rejections in workers',
        '--problem',
        'Worker died silently with no alert',
        '--root-cause',
        'Missing catch handler on background promise',
        '--resolution',
        'Attach catch and process unhandledRejection handler',
        '--prevention',
        'Always await or catch background worker promises in src/worker.ts',
        '--error-sig',
        'UNHANDLED_WORKER_REJECTION_E2E',
        '--paths',
        'src/worker.ts',
        '--tags',
        'worker,async',
        '--severity',
        'high',
        '--json'
      ],
      env
    );
    expect(capRes.status).toBe(0);
    const capEv = JSON.parse(capRes.stdout) as { payload: { lessonId: string } };
    const lessonId = capEv.payload.lessonId;

    expect(
      runCliCmd(
        peerWs,
        [
          'lesson',
          '--title',
          'Peer CLI lesson on atomic lockfile cleanup',
          '--problem',
          'Stale lockfile blocked restart',
          '--root-cause',
          'Crash left lockfile without PID liveness check',
          '--resolution',
          'Reclaim lockfile when holder PID is dead',
          '--prevention',
          'Always verify PID liveness before honoring stale lockfiles',
          '--json'
        ],
        env
      ).status
    ).toBe(0);

    // 1. n1 lesson list --json
    const listRes = runCliCmd(ws, ['lesson', 'list', '--profile-dir', profileDir, '--json'], env);
    expect(listRes.status).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as { lessons: Array<{ id: string }> };
    expect(listJson.lessons.some((l) => l.id === lessonId)).toBe(true);
    expect(listJson.lessons.some((l) => l.id === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);

    // 2. n1 lesson used --id ...
    const usedRes = runCliCmd(
      ws,
      [
        'lesson',
        'used',
        '--id',
        lessonId,
        '--outcome',
        'prevented_dead_end',
        '--context',
        'Added catch handler to job queue worker',
        '--json'
      ],
      env
    );
    expect(usedRes.status).toBe(0);
    const usedJson = JSON.parse(usedRes.stdout) as { appliedCount: number; usage: { outcome: string } };
    expect(usedJson.appliedCount).toBe(1);
    expect(usedJson.usage.outcome).toBe('prevented_dead_end');

    // 3. n1 consult --report --json
    const consultRes = runCliCmd(
      ws,
      ['consult', '--intent', 'Edit worker async loop', '--paths', 'src/worker.ts', '--report', '--json'],
      env
    );
    expect(consultRes.status).toBe(0);
    const consultJson = JSON.parse(consultRes.stdout) as {
      reportedTriggers: Array<{ lesson: { id: string } }>;
    };
    expect(consultJson.reportedTriggers.some((t) => t.lesson.id === lessonId)).toBe(true);

    // 4. n1 exec failure triggers lesson & returns triggeredLessons in JSON
    const execRes = runCliCmd(
      ws,
      [
        'exec',
        '--json',
        '--',
        process.execPath,
        '-e',
        "console.error('UNHANDLED_WORKER_REJECTION_E2E'); process.exit(1)"
      ],
      env
    );
    expect(execRes.status).toBe(1);
    const execJson = JSON.parse(execRes.stdout) as {
      triggeredLessons: Array<{ lessonId: string; outcome: string }>;
    };
    expect(execJson.triggeredLessons.some((t) => t.lessonId === lessonId && t.outcome === 'matched_error')).toBe(
      true
    );

    // 5. n1 lesson watch --once --peer <peerWs> --ingest --json
    const watchOnceRes = runCliCmd(
      ws,
      ['lesson', 'watch', '--once', '--peer', peerWs, '--ingest', '--profile-dir', profileDir, '--json'],
      env
    );
    expect(watchOnceRes.status).toBe(0);
    const watchOnceJson = JSON.parse(watchOnceRes.stdout) as {
      lessons: Array<{ title: string }>;
    };
    expect(watchOnceJson.lessons.some((l) => l.title.includes('atomic lockfile cleanup'))).toBe(true);

    // 6. n1 lesson report --json AND Markdown output
    const reportJsonRes = runCliCmd(ws, ['lesson', 'report', '--id', lessonId, '--json'], env);
    expect(reportJsonRes.status).toBe(0);
    const reportJson = JSON.parse(reportJsonRes.stdout) as {
      totalTriggers: number;
      bySurface: Record<string, number>;
    };
    expect(reportJson.totalTriggers).toBe(3);
    expect(reportJson.bySurface.manual).toBe(1);
    expect(reportJson.bySurface.consult).toBe(1);
    expect(reportJson.bySurface.exec).toBe(1);

    const reportMdRes = runCliCmd(ws, ['lesson', 'report'], env);
    expect(reportMdRes.status).toBe(0);
    expect(reportMdRes.stdout).toContain('Lesson Consumption & Trigger Usage Report');
    expect(reportMdRes.stdout).toContain('Never swallow unhandled Promise rejections in workers');

    // 7. n1 lesson status --json
    const statusRes = runCliCmd(ws, ['lesson', 'status', '--profile-dir', profileDir, '--json'], env);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as { totals: { totalTriggers: number } };
    expect(statusJson.totals.totalTriggers).toBe(3);

    // 8. n1 replay & n1 verify --local-only confirm unbroken cryptographic hash chain!
    const replayRes = runCliCmd(ws, ['replay', '--json'], env);
    expect(replayRes.status).toBe(0);
    const replayed = JSON.parse(replayRes.stdout) as {
      lessonUsageCounts: Record<string, number>;
      lessons: Record<string, { appliedCount: number }>;
    };
    expect(replayed.lessonUsageCounts[lessonId]).toBe(3);
    expect(replayed.lessons[lessonId]!.appliedCount).toBe(3);

    const verifyRes = runCliCmd(ws, ['verify', '--local-only', '--json'], env);
    expect(verifyRes.status).toBe(0);
    const verifyJson = JSON.parse(verifyRes.stdout) as {
      valid: boolean;
      localValid: boolean;
      localErrors: string[];
    };
    expect(verifyJson.valid).toBe(true);
    expect(verifyJson.localValid).toBe(true);
    expect(verifyJson.localErrors).toEqual([]);
  });

  it('advances remote Bridge globalSeq cursor cleanly and never duplicates locally-captured lessons echoed back from remote Bridge', async () => {
    const ws = createTempDir('n1-lesson-dedup-ws-');
    const profileDir = createTempDir('n1-lesson-dedup-prof-');

    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'dedup-app',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    activeCleanups.push(() => agent.stopLessonConsumer());

    const captured = agent.captureLesson({
      title: 'Never leave orphaned child streams after tenant archive',
      problem: 'Archived tenants remained visible via child streams',
      rootCause: 'Missing cascade archive and parent-tenant status check',
      resolution: 'Cascade archive child groups/repos and filter by parent status',
      preventionRule: 'Always cascade-archive children on tenant deletion',
      tags: ['bridge', 'dedup'],
      severity: 'high'
    });

    const requestedSinceSeqs: number[] = [];
    const remoteEvents: Array<Record<string, unknown>> = [
      // Echo of the workspace's own local lesson (same sourceEventId + same title) with real Bridge `globalSeq`
      {
        id: 'bev-echo-1',
        globalSeq: 41,
        type: 'stream.event.ingested',
        timestamp: new Date().toISOString(),
        payload: {
          sourceEventId: captured.id,
          sourceSeq: captured.seq,
          sourceType: 'lesson.captured',
          sourceTimestamp: captured.timestamp,
          summary: 'Lesson: Never leave orphaned child streams after tenant archive',
          affectedPaths: [],
          tags: ['bridge', 'dedup']
        }
      },
      // Genuine remote lesson from another repo with real Bridge `globalSeq`
      {
        id: 'bev-new-2',
        globalSeq: 42,
        type: 'stream.event.ingested',
        timestamp: new Date().toISOString(),
        payload: {
          sourceEventId: 'ev-other-repo-lesson-99',
          sourceSeq: 3,
          sourceType: 'lesson.captured',
          sourceTimestamp: new Date().toISOString(),
          summary: 'Lesson: Serialize concurrent workspace Bridge pushes per workspace',
          affectedPaths: ['src/bridge/remote-bridge-sync.ts'],
          tags: ['bridge', 'concurrency']
        }
      }
    ];

    const remoteServer = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/api/v1/events') {
        const sinceSeq = Number(parsed.searchParams.get('sinceSeq') ?? '1');
        requestedSinceSeqs.push(sinceSeq);
        const filtered = remoteEvents.filter((e) => Number(e.globalSeq) >= sinceSeq);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events: filtered }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', () => resolve()));
    activeCleanups.push(() => new Promise<void>((resolve) => remoteServer.close(() => resolve())));
    const remotePort = (remoteServer.address() as AddressInfo).port;
    const remoteBridgeUrl = `http://127.0.0.1:${remotePort}`;

    await agent.startLessonConsumer({
      pollIntervalMs: 60,
      profileDir,
      remoteBridge: {
        bridgeUrl: remoteBridgeUrl,
        allowPrivateHosts: true,
        pollIntervalMs: 60_000
      },
      allowPrivateHosts: true,
      autoReportTriggers: false
    });

    // Trigger a second explicit poll and verify `sinceSeq` advanced past globalSeq=42 (to 43)!
    await agent.consumeLessonsNow({ profileDir });
    expect(requestedSinceSeqs.length).toBeGreaterThanOrEqual(2);
    expect(requestedSinceSeqs[requestedSinceSeqs.length - 1]).toBe(43);

    // Local lesson MUST appear exactly ONCE (no duplicate `bridge-<eventId>` copy!)
    const catalog = agent.getConsumedLessons({ profileDir });
    const orphanMatches = catalog.filter((l) =>
      l.title.includes('Never leave orphaned child streams after tenant archive')
    );
    expect(orphanMatches).toHaveLength(1);
    expect(orphanMatches[0]!.source).toBe('workspace');
    expect(catalog.some((l) => l.id === `bridge-${captured.id}`)).toBe(false);

    // Genuine remote lesson from the other repo MUST be consumed cleanly once
    const remoteMatches = catalog.filter((l) =>
      l.title.includes('Serialize concurrent workspace Bridge pushes')
    );
    expect(remoteMatches).toHaveLength(1);
    expect(remoteMatches[0]!.source).toBe('bridge');
  });
});

