import { execFile, execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEnvelope } from '../src/bridge/types.js';
import { NumberOneAgent } from '../src/harness/number-one.js';
import { installSubprocessInterceptor } from '../src/harness/subprocess-interceptor.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(THIS_DIR, '../dist/cli.js');
const PRELOAD_BIN = path.resolve(THIS_DIR, '../dist/harness/subprocess-preload.js');

const tmpDirs: string[] = [];

function createTempDir(prefix = 'n1-subproc-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliSync(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string }): string {
  return execFileSync(process.execPath, [CLI_BIN, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) },
    input: opts.input,
    encoding: 'utf8'
  });
}

async function waitForCondition(fn: () => boolean, timeoutMs = 4000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Subprocess Enrichment, Agents, Task Streams & Transparent Bridge Production (Zero Mocks)', () => {
  it('enriches spawned subprocesses with Number One SoR data, streams live progress/output into task streams, and upgrades n1 exec', async () => {
    const ws = createTempDir();
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'payments-core',
      tenant: 'acme-corp',
      categories: ['platform', 'security'],
      primaryCategory: 'platform',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0
    });

    agent.issueDirective({
      title: 'Require Parameterized SQL',
      directive: 'Always use parameterized statements for database queries.',
      rationale: 'Prevent SQL injection',
      forbiddenPatterns: ['SELECT.*\\$\\{'],
      severity: 'blocking'
    });
    agent.captureLesson({
      title: 'Close DB Pool Before Exit',
      problem: 'Workers hung after completion',
      rootCause: 'Open keep-alive sockets in connection pool',
      resolution: 'Call pool.end() in finally block',
      preventionRule: 'Always await pool.end() before process exit',
      tags: ['database', 'shutdown']
    });
    agent.recordFailedAttempt({
      approach: 'Use process.exit(0) before flushing telemetry',
      reason: 'Dropped final stream events'
    });

    const childScript = path.join(ws, 'worker.mjs');
    fs.writeFileSync(
      childScript,
      [
        'import fs from "node:fs";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.N1_CONTEXT_FILE, "utf8"));',
        'const briefMd = fs.readFileSync(process.env.N1_BRIEF_FILE, "utf8");',
        'console.log("::n1-task::" + JSON.stringify({ phase: "progress", progressPct: 50, summary: "Applied NumberOne directive check" }));',
        'console.log("ENRICH_RECEIPT:" + JSON.stringify({',
        '  enriched: process.env.N1_ENRICHED,',
        '  workspace: process.env.N1_WORKSPACE,',
        '  tenant: process.env.N1_TENANT,',
        '  category: process.env.N1_PRIMARY_CATEGORY,',
        '  agentId: process.env.N1_AGENT_ID,',
        '  taskStreamId: process.env.N1_TASK_STREAM_ID,',
        '  digest: process.env.N1_ENRICHMENT_DIGEST,',
        '  directivesCount: ctx.activeDirectives.length,',
        '  lessonsCount: ctx.relevantLessons.length,',
        '  failedCount: ctx.failedAttempts.length,',
        '  hasDirectiveInBrief: briefMd.includes("Require Parameterized SQL"),',
        '  hasLessonInBrief: briefMd.includes("Close DB Pool Before Exit")',
        '}));'
      ].join('\n')
    );

    const runRes = await agent.spawnSubprocess({
      command: `node ${childScript}`,
      argv: [process.execPath, childScript],
      harness: 'codex',
      agentId: 'db-migrator',
      agentName: 'DB Migrator Subagent',
      agentRole: 'migration-specialist',
      agentKind: 'subagent',
      taskTitle: 'Validate schema migrations',
      intent: 'database shutdown migration',
      silent: true
    });

    expect(runRes.exitCode).toBe(0);
    expect(runRes.agent.id).toBe('db-migrator');
    expect(runRes.agent.status).toBe('completed');
    expect(runRes.taskStream.status).toBe('completed');
    expect(runRes.taskStream.progressPct).toBe(100);
    expect(runRes.taskStream.enrichment?.applied).toBe(true);
    expect(runRes.taskStream.enrichment?.directivesCount).toBeGreaterThanOrEqual(1);
    expect(runRes.taskStream.enrichment?.lessonsCount).toBeGreaterThanOrEqual(1);
    expect(runRes.chunkEvents.length).toBeGreaterThanOrEqual(1);
    expect(
      runRes.taskStream.recentEntries.some(
        (e) => e.phase === 'progress' && e.progressPct === 50 && e.summary.includes('Applied NumberOne directive check')
      )
    ).toBe(true);

    // Parse receipt proving child actually received Number One data via env + 0o600 files
    const receiptLine = runRes.stdout
      .split(/\r?\n/)
      .find((l) => l.startsWith('ENRICH_RECEIPT:'))!;
    expect(receiptLine).toBeDefined();
    const receipt = JSON.parse(receiptLine.slice('ENRICH_RECEIPT:'.length));
    expect(receipt.enriched).toBe('1');
    expect(receipt.tenant).toBe('acme-corp');
    expect(receipt.category).toBe('platform');
    expect(receipt.agentId).toBe('db-migrator');
    expect(receipt.taskStreamId).toBe(runRes.taskStream.id);
    expect(receipt.digest).toBe(runRes.enrichment?.enrichmentDigest);
    expect(receipt.directivesCount).toBeGreaterThanOrEqual(1);
    expect(receipt.lessonsCount).toBeGreaterThanOrEqual(1);
    expect(receipt.failedCount).toBeGreaterThanOrEqual(1);
    expect(receipt.hasDirectiveInBrief).toBe(true);
    expect(receipt.hasLessonInBrief).toBe(true);

    if (process.platform !== 'win32' && runRes.materialized) {
      const ctxMode = fs.statSync(runRes.materialized.jsonPath).mode & 0o777;
      expect(ctxMode).toBe(0o600);
    }

    // Verify existing `agent.runCommand` (n1 exec) also automatically enriches & tracks agent + task stream
    const execRes = await agent.runCommand({
      command: 'check env',
      argv: [process.execPath, '-e', 'console.log(process.env.N1_ENRICHED + ":" + process.env.N1_TASK_STREAM_ID)'],
      silent: true
    });
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout.trim()).toBe(`1:${execRes.taskStream?.id}`);
    expect(execRes.agent?.status).toBe('completed');
    expect(execRes.taskStream?.status).toBe('completed');

    // Deterministic replay from genesis preserves all agents & task streams
    const replayed = agent.replay({ persistSnapshot: false });
    expect(replayed.agents['db-migrator']?.status).toBe('completed');
    expect(replayed.taskStreams[runRes.taskStream.id]?.status).toBe('completed');
    expect((await agent.verifyIntegrity(false)).valid).toBe(true);
  });

  it('transparently intercepts multi-hop nested subprocesses via NODE_OPTIONS --import preload with zero harness code changes', async () => {
    const ws = createTempDir();
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'multi-hop-harness',
      tenant: 'shadow-org',
      categories: ['agents'],
      primaryCategory: 'agents',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0
    });
    agent.issueDirective({
      title: 'Zero Plaintext Secrets',
      directive: 'Never emit raw tokens to logs.',
      rationale: 'Security compliance',
      severity: 'mandatory'
    });

    // Grandchild script (Level 2) — plain Node, zero Number One imports
    const grandchildScript = path.join(ws, 'grandchild.mjs');
    fs.writeFileSync(
      grandchildScript,
      [
        'import fs from "node:fs";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.N1_CONTEXT_FILE, "utf8"));',
        'console.log("GRANDCHILD:" + JSON.stringify({',
        '  enriched: process.env.N1_ENRICHED,',
        '  agentId: process.env.N1_AGENT_ID,',
        '  parentAgentId: process.env.N1_PARENT_AGENT_ID,',
        '  rootAgentId: process.env.N1_ROOT_AGENT_ID,',
        '  taskId: process.env.N1_TASK_STREAM_ID,',
        '  parentTaskId: process.env.N1_PARENT_TASK_STREAM_ID,',
        '  depth: Number(process.env.N1_SUBPROCESS_DEPTH),',
        '  directiveTitle: ctx.activeDirectives[0]?.title',
        '}));'
      ].join('\n')
    );

    // Child script (Level 1) — plain Node spawning grandchild via `import { spawn } from 'node:child_process'`
    const childScript = path.join(ws, 'child.mjs');
    fs.writeFileSync(
      childScript,
      [
        'import { spawn } from "node:child_process";',
        'console.log("CHILD:" + JSON.stringify({',
        '  enriched: process.env.N1_ENRICHED,',
        '  agentId: process.env.N1_AGENT_ID,',
        '  parentAgentId: process.env.N1_PARENT_AGENT_ID,',
        '  rootAgentId: process.env.N1_ROOT_AGENT_ID,',
        '  taskId: process.env.N1_TASK_STREAM_ID,',
        '  parentTaskId: process.env.N1_PARENT_TASK_STREAM_ID,',
        '  depth: Number(process.env.N1_SUBPROCESS_DEPTH)',
        '}));',
        `const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: ["ignore", "pipe", "pipe"] });`,
        'let out = "";',
        'gc.stdout.on("data", (d) => { out += d.toString("utf8"); });',
        'gc.on("close", (code) => { process.stdout.write(out); process.exit(code ?? 0); });'
      ].join('\n')
    );

    // Simulated external AI harness (Root) — zero Number One imports, runs under `NODE_OPTIONS=--import=...`
    const harnessScript = path.join(ws, 'simulated-harness.mjs');
    fs.writeFileSync(
      harnessScript,
      [
        'import { spawn } from "node:child_process";',
        `const c = spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: ["ignore", "pipe", "pipe"] });`,
        'let out = "";',
        'c.stdout.on("data", (d) => { out += d.toString("utf8"); });',
        'c.on("close", (code) => { process.stdout.write(out); process.exit(code ?? 0); });'
      ].join('\n')
    );

    expect(fs.existsSync(PRELOAD_BIN)).toBe(true);
    const exportsInfo = agent.generateEnvExports({
      harness: 'simulated-ai-harness',
      agentId: 'root-harness-agent',
      taskStreamId: 'root-harness-task',
      intercept: true
    });

    const combinedOut = execFileSync(process.execPath, [harnessScript], {
      cwd: ws,
      env: { ...process.env, ...exportsInfo.env },
      encoding: 'utf8'
    });

    const childLine = combinedOut.split(/\r?\n/).find((l) => l.startsWith('CHILD:'))!;
    const grandchildLine = combinedOut.split(/\r?\n/).find((l) => l.startsWith('GRANDCHILD:'))!;
    expect(childLine).toBeDefined();
    expect(grandchildLine).toBeDefined();

    const childInfo = JSON.parse(childLine.slice('CHILD:'.length));
    const grandchildInfo = JSON.parse(grandchildLine.slice('GRANDCHILD:'.length));

    // Verify full parent-child lineage and Number One enrichment across both hops
    expect(childInfo.enriched).toBe('1');
    expect(childInfo.parentAgentId).toBe('root-harness-agent');
    expect(childInfo.rootAgentId).toBe('root-harness-agent');
    expect(childInfo.parentTaskId).toBe('root-harness-task');

    expect(grandchildInfo.enriched).toBe('1');
    expect(grandchildInfo.parentAgentId).toBe(childInfo.agentId);
    expect(grandchildInfo.rootAgentId).toBe('root-harness-agent');
    expect(grandchildInfo.parentTaskId).toBe(childInfo.taskId);
    expect(grandchildInfo.depth).toBe(childInfo.depth + 1);
    expect(grandchildInfo.directiveTitle).toBe('Zero Plaintext Secrets');

    // Verify Number One's stream recorded BOTH intercepted agents and task streams cleanly
    const agents = agent.listAgents();
    const tasks = agent.listTaskStreams();
    expect(agents.find((a) => a.id === childInfo.agentId)?.status).toBe('completed');
    expect(agents.find((a) => a.id === grandchildInfo.agentId)?.status).toBe('completed');
    expect(agents.find((a) => a.id === grandchildInfo.agentId)?.parentAgentId).toBe(childInfo.agentId);
    expect(tasks.find((t) => t.id === childInfo.taskId)?.status).toBe('completed');
    expect(tasks.find((t) => t.id === grandchildInfo.taskId)?.parentTaskStreamId).toBe(childInfo.taskId);
    expect((await agent.verifyIntegrity(false)).valid).toBe(true);
  });

  it('supports in-process installSubprocessInterceptor with kill switch (N1_SUBPROCESS_INTERCEPT=0) and clean uninstall', async () => {
    const ws = createTempDir();
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const seen: string[] = [];
    const handle = installSubprocessInterceptor({
      workspaceRoot: ws,
      harness: 'in-proc-harness',
      propagateInterception: false,
      onIntercept: (info) => seen.push(info.taskStreamId)
    });

    try {
      // Intercepted execFileSync
      const out1 = execFileSync(
        process.execPath,
        ['-e', 'process.stdout.write(process.env.N1_ENRICHED + ":" + process.env.N1_AGENT_ID)'],
        { cwd: ws, encoding: 'utf8' }
      );
      expect(out1.startsWith('1:agent-')).toBe(true);
      expect(seen.length).toBe(1);

      // Intercepted execSync (bypasses spawnSync internally in Node 22)
      const outExecSync = execSync(
        `"${process.execPath}" -e "process.stdout.write(process.env.N1_ENRICHED + ':' + process.env.N1_TASK_STREAM_ID)"`,
        { cwd: ws, encoding: 'utf8' }
      );
      expect(outExecSync.startsWith('1:task-')).toBe(true);
      expect(seen.length).toBe(2);

      // Intercepted util.promisify(execFile) using custom promisify hook
      const execFileAsync = promisify(execFile);
      const outAsync = await execFileAsync(
        process.execPath,
        ['-e', 'process.stdout.write(process.env.N1_ENRICHED + ":" + process.env.N1_TASK_STREAM_ID)'],
        { cwd: ws, encoding: 'utf8' }
      );
      expect(outAsync.stdout.startsWith('1:task-')).toBe(true);
      expect(seen.length).toBe(3);

      // Kill switch N1_SUBPROCESS_INTERCEPT=0 skips interception cleanly
      const out2 = execFileSync(
        process.execPath,
        ['-e', 'process.stdout.write(String(process.env.N1_ENRICHED ?? "unset"))'],
        { cwd: ws, env: { ...process.env, N1_SUBPROCESS_INTERCEPT: '0' }, encoding: 'utf8' }
      );
      expect(out2).toBe('unset');
      expect(seen.length).toBe(3);
    } finally {
      handle.uninstall();
    }

    expect(handle.active).toBe(false);
    // After uninstall, spawns are no longer intercepted
    const out3 = execFileSync(
      process.execPath,
      ['-e', 'process.stdout.write(String(process.env.N1_ENRICHED ?? "unset"))'],
      { cwd: ws, encoding: 'utf8' }
    );
    expect(out3).toBe('unset');
    expect(seen.length).toBe(3);
  });

  it('propagates agents & task streams in real time over local StreamBridge (in-process, Unix socket, HTTP /agents /tasks /enrichment, and live feeds)', async () => {
    const ws = createTempDir();
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'bridge-rt-ws',
      tenant: 'acme',
      categories: ['core'],
      primaryCategory: 'core',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0
    });

    const bridge = agent.createBridge({
      enableSocket: true,
      http: { enabled: true, host: '127.0.0.1', port: 0 },
      pollIntervalMs: 50,
      syncLiveFeed: true,
      releaseWatch: { enabled: false }
    });
    const status = await bridge.start();

    const inProcEnvelopes: BridgeEnvelope[] = [];
    const sub = bridge.subscribe(
      { harness: 'observer-a', topics: ['agents', 'tasks'] },
      (env) => inProcEnvelopes.push(env)
    );

    const sockEnvelopes: BridgeEnvelope[] = [];
    const client = agent.createBridgeClient({
      harness: 'observer-socket',
      mode: 'socket',
      socketPath: status.socketPath ?? undefined,
      topics: ['agents', 'tasks'],
      onEnvelope: (env) => sockEnvelopes.push(env)
    });
    await client.connect();

    try {
      const res = await agent.spawnSubprocess({
        command: 'echo bridge-live-task',
        argv: [process.execPath, '-e', 'console.log("bridge-live-task")'],
        harness: 'cursor',
        agentId: 'cursor-worker-1',
        agentName: 'Cursor Worker',
        agentKind: 'subagent',
        taskTitle: 'Live Bridge Stream Task',
        silent: true
      });
      expect(res.exitCode).toBe(0);

      await waitForCondition(
        () =>
          inProcEnvelopes.some((e) => e.taskStream?.id === res.taskStream.id && e.taskAction === 'completed') &&
          sockEnvelopes.some((e) => e.agent?.id === 'cursor-worker-1' && e.agentAction === 'completed')
      );

      // Verify atomic live feed JSON & Markdown files
      const feedPaths = bridge.getStatus().liveFeedPaths;
      const liveAgents = JSON.parse(fs.readFileSync(feedPaths.agentsJson, 'utf8'));
      const liveTasks = JSON.parse(fs.readFileSync(feedPaths.tasksJson, 'utf8'));
      const feedMd = fs.readFileSync(feedPaths.feedMarkdown, 'utf8');
      expect(liveAgents.agents.some((a: { id: string }) => a.id === 'cursor-worker-1')).toBe(true);
      expect(liveTasks.taskStreams.some((t: { id: string }) => t.id === res.taskStream.id)).toBe(true);
      expect(feedMd).toContain('cursor-worker-1');
      expect(feedMd).toContain('Live Bridge Stream Task');

      // Verify HTTP /agents, /tasks, and /enrichment endpoints
      const agentsResp = await fetch(`${status.httpUrl}/agents`);
      expect(agentsResp.status).toBe(200);
      const agentsJson = (await agentsResp.json()) as { agents: Array<{ id: string }> };
      expect(agentsJson.agents.some((a) => a.id === 'cursor-worker-1')).toBe(true);

      const tasksResp = await fetch(`${status.httpUrl}/tasks?agentId=cursor-worker-1`);
      expect(tasksResp.status).toBe(200);
      const tasksJson = (await tasksResp.json()) as { taskStreams: Array<{ id: string }> };
      expect(tasksJson.taskStreams.some((t) => t.id === res.taskStream.id)).toBe(true);

      const enrichResp = await fetch(`${status.httpUrl}/enrichment`);
      expect(enrichResp.status).toBe(200);
      const enrichJson = (await enrichResp.json()) as { enrichmentDigest: string; authoritativeBrief: string };
      expect(enrichJson.enrichmentDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(enrichJson.authoritativeBrief).toContain('Number One');
    } finally {
      client.disconnect();
      sub.unsubscribe();
      await bridge.stop();
    }
  });

  it('transparently produces subprocess agent & task stream events to a remote NumberOne Bridge with O(delta) incremental fast path and 100% core event compatibility', async () => {
    // Real local HTTP server enforcing the exact `@shadow-software-platform/numberone-bridge` API + 47 core event types
    const receivedEvents: Array<Record<string, unknown>> = [];
    const ingestCallBatchSizes: number[] = [];
    const tenants: Array<{ tenantId: string; slug: string; name: string; status: string; ownerId: string }> = [];
    const groups: Array<{ groupId: string; tenantId: string; slug: string; name: string; status: string }> = [];
    const repos: Array<{
      repoId: string;
      tenantId: string;
      groupId: string;
      slug: string;
      name: string;
      workspaceId?: string;
      status: string;
      metrics: { totalEvents: number; lastSourceSeq: number; chainIntegrity: string; activityStatus: string };
    }> = [];

    const CORE_BRIDGE_TYPES = new Set([
      'workspace.attached', 'workspace.snapshot', 'workspace.detached',
      'fs.created', 'fs.modified', 'fs.deleted', 'fs.renamed',
      'git.commit', 'git.checkout', 'git.merge', 'git.rebase', 'git.push', 'git.tag',
      'exec.started', 'exec.completed', 'exec.failed', 'exec.crashed',
      'chat.turn', 'chat.thinking', 'attempt.failed', 'context.compacted', 'harness.switched',
      'issue.opened', 'issue.updated', 'issue.resolved', 'issue.reopened',
      'lesson.captured', 'lesson.verified', 'lesson.applied', 'lesson.superseded', 'decision.recorded',
      'directive.issued', 'directive.superseded', 'arbitration.decided',
      'crew.assembled', 'crew.opinion', 'crew.challenge', 'crew.consensus', 'crew.veto',
      'officer.kpi.measured', 'officer.knowledge.proposed', 'officer.knowledge.rejected',
      'officer.knowledge.updated', 'officer.knowledge.reverted',
      'sync.pushed', 'sync.pulled', 'sync.reconciled'
    ]);

    const readJson = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')));
      });

    const bridgeSrv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const p = url.pathname;
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'GET' && p === '/api/v1/me') {
        return send(200, { actor: { principalId: 'user:test', displayName: 'Test', isSystemAdmin: true, authMethod: 'token' } });
      }
      if (req.method === 'GET' && p === '/api/v1/tenants') {
        return send(200, { tenants });
      }
      if (req.method === 'POST' && p === '/api/v1/tenants') {
        const body = await readJson(req);
        const t = {
          tenantId: `ten-${tenants.length + 1}`,
          slug: String(body.slug),
          name: String(body.name),
          status: 'active',
          ownerId: String(body.ownerId)
        };
        tenants.push(t);
        return send(201, { tenant: t });
      }
      const grpListMatch = /^\/api\/v1\/tenants\/([^/]+)\/groups$/.exec(p);
      if (grpListMatch && req.method === 'GET') {
        return send(200, { groups: groups.filter((g) => g.tenantId === grpListMatch[1]) });
      }
      if (grpListMatch && req.method === 'POST') {
        const body = await readJson(req);
        const g = {
          groupId: `grp-${groups.length + 1}`,
          tenantId: grpListMatch[1]!,
          slug: String(body.slug),
          name: String(body.name),
          status: 'active'
        };
        groups.push(g);
        return send(201, { group: g });
      }
      const repoListMatch = /^\/api\/v1\/groups\/([^/]+)\/repos$/.exec(p);
      if (repoListMatch && req.method === 'GET') {
        return send(200, { repos: repos.filter((r) => r.groupId === repoListMatch[1]) });
      }
      if (repoListMatch && req.method === 'POST') {
        const body = await readJson(req);
        const grp = groups.find((g) => g.groupId === repoListMatch[1]);
        const r = {
          repoId: `repo-${repos.length + 1}`,
          tenantId: grp?.tenantId ?? 'ten-1',
          groupId: repoListMatch[1]!,
          slug: String(body.slug),
          name: String(body.name),
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
          status: 'active',
          metrics: { totalEvents: 0, lastSourceSeq: 0, chainIntegrity: 'empty', activityStatus: 'active' }
        };
        repos.push(r);
        return send(201, { repo: r });
      }
      const ingestMatch = /^\/api\/v1\/repos\/([^/]+)\/streams\/events$/.exec(p);
      if (ingestMatch && req.method === 'POST') {
        const body = await readJson(req);
        const evs = Array.isArray(body.events) ? (body.events as Array<Record<string, unknown>>) : [];
        // Strictly reject ANY non-core event type just like real numberone-bridge!
        for (const ev of evs) {
          if (!CORE_BRIDGE_TYPES.has(String(ev.type))) {
            return send(400, { error: { code: 'VALIDATION_ERROR', message: `Unsupported type ${ev.type}` } });
          }
        }
        ingestCallBatchSizes.push(evs.length);
        const repo = repos.find((r) => r.repoId === ingestMatch[1]);
        let accepted = 0;
        let duplicate = 0;
        for (const ev of evs) {
          if (receivedEvents.some((x) => x.id === ev.id)) {
            duplicate += 1;
          } else {
            receivedEvents.push(ev);
            accepted += 1;
            if (repo) {
              repo.metrics.totalEvents += 1;
              repo.metrics.lastSourceSeq = Math.max(repo.metrics.lastSourceSeq, Number(ev.seq ?? 0));
              repo.metrics.chainIntegrity = 'verified';
            }
          }
        }
        return send(200, { acceptedCount: accepted, duplicateCount: duplicate });
      }
      const repoGetMatch = /^\/api\/v1\/repos\/([^/]+)$/.exec(p);
      if (repoGetMatch && req.method === 'GET') {
        const repo = repos.find((r) => r.repoId === repoGetMatch[1]);
        return repo ? send(200, { repo }) : send(404, { error: 'Not found' });
      }
      return send(404, { error: 'Not found' });
    });

    await new Promise<void>((resolve) => bridgeSrv.listen(0, '127.0.0.1', () => resolve()));
    const addr = bridgeSrv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const bridgeUrl = `http://127.0.0.1:${port}`;

    try {
      const ws = createTempDir();
      const agent = new NumberOneAgent(ws);
      agent.attach({
        workspaceName: 'bridge-auto-push-repo',
        tenant: 'enterprise-co',
        categories: ['platform'],
        primaryCategory: 'platform',
        bridgeUrl,
        config: { bridge: { enabled: true, autoPushRemote: true, remoteUrl: bridgeUrl } },
        installHooks: false,
        installShims: false,
        backfillGitCommits: 0
      });

      // Subprocess #1: auto-provisions tenant/group/repo & ships all events including agent + task stream
      const run1 = await agent.spawnSubprocess({
        command: 'first task',
        argv: [process.execPath, '-e', 'console.log("first-task-done")'],
        agentId: 'agent-alpha',
        taskTitle: 'Alpha build step',
        allowPrivateHosts: true,
        silent: true
      });
      expect(run1.exitCode).toBe(0);
      expect(run1.bridgePush?.ok).toBe(true);
      expect(run1.bridgePush?.usedIncrementalFastPath).toBe(false);
      expect(tenants).toHaveLength(1);
      expect(groups).toHaveLength(1);
      expect(repos).toHaveLength(1);

      const eventsAfterRun1 = receivedEvents.length;
      expect(
        receivedEvents.some((e) => {
          const pl = e.payload as { agent?: { id?: string }; taskStream?: { id?: string } };
          return pl?.agent?.id === 'agent-alpha' && pl?.taskStream?.id === run1.taskStream.id;
        })
      ).toBe(true);

      // Subprocess #2: uses O(delta) incremental fast path shipping ONLY the newly appended events!
      const run2 = await agent.spawnSubprocess({
        command: 'second task',
        argv: [process.execPath, '-e', 'console.log("second-task-done")'],
        agentId: 'agent-beta',
        taskTitle: 'Beta verify step',
        allowPrivateHosts: true,
        silent: true
      });
      expect(run2.exitCode).toBe(0);
      expect(run2.bridgePush?.ok).toBe(true);
      expect(run2.bridgePush?.usedIncrementalFastPath).toBe(true);
      expect(run2.bridgePush!.eventsAccepted).toBeGreaterThanOrEqual(2);
      expect(run2.bridgePush!.eventsAccepted).toBeLessThan(eventsAfterRun1 + 5);
      expect(receivedEvents.length).toBe(eventsAfterRun1 + run2.bridgePush!.eventsAccepted);

      // Subprocess #3 (long-running): proves exec.started arrives at remote Bridge LIVE while child is still executing!
      let childFinished = false;
      const run3Promise = agent
        .spawnSubprocess({
          command: 'live running subprocess',
          argv: [process.execPath, '-e', 'setTimeout(() => console.log("done"), 450)'],
          agentId: 'agent-live-gamma',
          taskTitle: 'Live Gamma worker',
          allowPrivateHosts: true,
          silent: true
        })
        .then((res) => {
          childFinished = true;
          return res;
        });

      await waitForCondition(
        () =>
          receivedEvents.some((e) => {
            const pl = e.payload as { agent?: { id?: string; status?: string }; taskStream?: { status?: string } };
            return (
              e.type === 'exec.started' &&
              pl?.agent?.id === 'agent-live-gamma' &&
              pl?.taskStream?.status === 'running'
            );
          }),
        3000
      );
      expect(childFinished).toBe(false);

      const run3 = await run3Promise;
      expect(run3.exitCode).toBe(0);
      expect(
        receivedEvents.some((e) => {
          const pl = e.payload as { agent?: { id?: string }; taskStream?: { status?: string } };
          return (
            e.type === 'exec.completed' &&
            pl?.agent?.id === 'agent-live-gamma' &&
            pl?.taskStream?.status === 'completed'
          );
        })
      ).toBe(true);

      // Subagent registration via registerAgent also forwards immediately to remote Bridge
      const reg = agent.registerAgent({
        agentId: 'subagent-live-delta',
        agentName: 'Delta Subagent',
        agentKind: 'subagent',
        taskTitle: 'Live Delta subtask',
        pushToBridge: true,
        bridgeUrl,
        allowPrivateHosts: true
      });
      await waitForCondition(
        () =>
          receivedEvents.some((e) => {
            const pl = e.payload as { agent?: { id?: string }; taskStream?: { id?: string } };
            return pl?.agent?.id === 'subagent-live-delta' && pl?.taskStream?.id === reg.taskStream.id;
          }),
        3000
      );
    } finally {
      await new Promise<void>((resolve) => bridgeSrv.close(() => resolve()));
    }
  });

  it('exposes enrichment, agent registration, task stream events, and real-time subscriptions over real MCP stdio', async () => {
    const ws = createTempDir();
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'mcp-agent-ws',
      tenant: 'mcp-org',
      categories: ['ai'],
      primaryCategory: 'ai',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0
    });
    agent.issueDirective({
      title: 'MCP Invariant',
      directive: 'Validate every subagent output before merging.',
      rationale: 'Quality gate',
      severity: 'mandatory'
    });

    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--workspace', ws], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const rl = readline.createInterface({ input: child.stdout! });
    const responses = new Map<number, Record<string, unknown>>();
    const notifications: Array<Record<string, unknown>> = [];

    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === 'number') {
        responses.set(msg.id, msg);
      } else {
        notifications.push(msg);
      }
    });

    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      await waitForCondition(() => responses.has(id));
      return responses.get(id)!;
    };

    try {
      await rpc(1, 'initialize', { clientInfo: { name: 'antigravity-test' } });
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      // Subscribe to real-time agent & task-stream resources
      const sub1 = await rpc(2, 'resources/subscribe', { uri: 'numberone://agents' });
      const sub2 = await rpc(3, 'resources/subscribe', { uri: 'numberone://task-streams' });
      expect(sub1.error).toBeUndefined();
      expect(sub2.error).toBeUndefined();

      // 1. Fetch enrichment context for a starting chat
      const enrichRes = await rpc(4, 'tools/call', {
        name: 'get_enrichment_context',
        arguments: { intent: 'review authentication' }
      });
      const enrichText = ((enrichRes.result as { content: Array<{ text: string }> }).content[0]!).text;
      const enrichPack = JSON.parse(enrichText);
      expect(enrichPack.activeDirectives.some((d: { title: string }) => d.title === 'MCP Invariant')).toBe(true);
      expect(enrichPack.promptPreamble).toContain('MCP Invariant');

      // 2. Register starting subagent + open task stream
      const regRes = await rpc(5, 'tools/call', {
        name: 'register_agent',
        arguments: {
          agentId: 'mcp-subagent-1',
          agentName: 'Code Reviewer',
          agentRole: 'reviewer',
          agentKind: 'subagent',
          taskTitle: 'Audit auth PR'
        }
      });
      const regData = JSON.parse(((regRes.result as { content: Array<{ text: string }> }).content[0]!).text);
      expect(regData.agent.id).toBe('mcp-subagent-1');
      expect(regData.taskStream.status).toBe('running');
      expect(regData.enrichment.activeDirectives.length).toBeGreaterThanOrEqual(1);

      // 3. Emit task stream progress & completion
      const progRes = await rpc(6, 'tools/call', {
        name: 'emit_task_stream_event',
        arguments: {
          taskStreamId: regData.taskStream.id,
          agentId: 'mcp-subagent-1',
          phase: 'complete',
          status: 'completed',
          progressPct: 100,
          summary: 'Finished auditing auth PR with 0 findings'
        }
      });
      expect(progRes.error).toBeUndefined();

      // Verify real-time resource updated & message notifications arrived
      await waitForCondition(
        () =>
          notifications.some(
            (n) =>
              n.method === 'notifications/resources/updated' &&
              (n.params as { uri?: string })?.uri === 'numberone://task-streams'
          ) &&
          notifications.some((n) => n.method === 'notifications/message')
      );

      // 4. Read numberone://agents and numberone://task-streams resources + list_agents_and_tasks tool
      const listRes = await rpc(7, 'tools/call', {
        name: 'list_agents_and_tasks',
        arguments: {}
      });
      const listed = JSON.parse(((listRes.result as { content: Array<{ text: string }> }).content[0]!).text);
      expect(listed.agents.some((a: { id: string; status: string }) => a.id === 'mcp-subagent-1' && a.status === 'completed')).toBe(true);
      expect(listed.taskStreams.some((t: { id: string; status: string }) => t.id === regData.taskStream.id && t.status === 'completed')).toBe(true);

      const agentsRes = await rpc(8, 'resources/read', { uri: 'numberone://agents' });
      const agentsContent = JSON.parse(
        ((agentsRes.result as { contents: Array<{ text: string }> }).contents[0]!).text
      );
      expect(agentsContent.some((a: { id: string }) => a.id === 'mcp-subagent-1')).toBe(true);
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  });

  it('executes full CLI workflow (n1 hook install|dispatch|env, n1 spawn, n1 enrich, n1 agents, n1 tasks) and redacts secrets across context bundles', () => {
    const ws = createTempDir();
    runCliSync(['attach', '.', '--tenant', 'cli-org', '--categories', 'backend', '--no-hooks', '--no-shims'], {
      cwd: ws
    });
    runCliSync(
      [
        'directive',
        '--title',
        'No Unbounded Buffers',
        '--directive',
        'Always cap memory buffers on subprocess streams.',
        '--rationale',
        'OOM prevention'
      ],
      { cwd: ws }
    );

    // 1. Install Claude hooks non-destructively (preserving existing user hooks)
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.claude', 'settings.json'),
      JSON.stringify({ customKey: 'keep-me', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }, null, 2)
    );
    const installOut = JSON.parse(runCliSync(['hook', 'install', '--json'], { cwd: ws }));
    expect(installOut.installedHooks).toEqual(['SessionStart', 'SubagentStart', 'SubagentStop', 'TaskCompleted']);
    const savedSettings = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.json'), 'utf8'));
    expect(savedSettings.customKey).toBe('keep-me');
    expect(Array.isArray(savedSettings.hooks.PreToolUse)).toBe(true);
    expect(Array.isArray(savedSettings.hooks.SubagentStart)).toBe(true);

    // 2. Dispatch Claude Code SubagentStart hook with piped stdin JSON -> emits additionalContext
    //    and never leaks ambient host secrets like N1_BRIDGE_TOKEN in exported env JSON
    const rawHookStart = runCliSync(
      ['hook', 'dispatch', '--harness', 'claude-code', '--event', 'subagent-start', '--json'],
      {
        cwd: ws,
        env: { ...process.env, N1_BRIDGE_TOKEN: 'bridge-secret-token-must-not-leak' },
        input: JSON.stringify({
          session_id: 'claude-sess-42',
          agent_id: 'claude-sub-9',
          agent_type: 'security-auditor',
          task_subject: 'Audit payment endpoints'
        })
      }
    );
    expect(rawHookStart).not.toContain('bridge-secret-token-must-not-leak');
    const hookStartOut = JSON.parse(rawHookStart);
    expect(hookStartOut.ok).toBe(true);
    expect(hookStartOut.env?.N1_BRIDGE_TOKEN).toBeUndefined();
    expect(hookStartOut.agent.id).toBe('claude-sub-9');
    expect(hookStartOut.hookSpecificOutput.hookEventName).toBe('SubagentStart');
    expect(hookStartOut.hookSpecificOutput.additionalContext).toContain('No Unbounded Buffers');

    // Complete via SubagentStop hook
    const hookStopOut = JSON.parse(
      runCliSync(
        ['hook', 'dispatch', '--harness', 'claude-code', '--event', 'subagent-stop', '--agent', 'claude-sub-9', '--json'],
        { cwd: ws }
      )
    );
    expect(hookStopOut.agent.status).toBe('completed');
    expect(hookStopOut.taskStream.status).toBe('completed');

    // 3. `n1 spawn` with a fake secret in output -> proves secret redaction in context + stream
    const fakeSecret = 'ghp_' + 'abcdef1234567890abcdef1234567890abcd';
    const spawnOut = JSON.parse(
      runCliSync(
        [
          'spawn',
          '--agent',
          'cli-worker',
          '--role',
          'tester',
          '--task',
          'Run secret-safe task',
          '--json',
          '--',
          process.execPath,
          '-e',
          `console.log("token=${fakeSecret}")`
        ],
        { cwd: ws }
      )
    );
    expect(spawnOut.exitCode).toBe(0);
    expect(spawnOut.agent.id).toBe('cli-worker');
    expect(spawnOut.taskStream.status).toBe('completed');

    // 4. `n1 enrich`, `n1 agents`, `n1 tasks`, and `n1 hook env --intercept`
    const envScript = runCliSync(['hook', 'env', '--intercept'], { cwd: ws });
    expect(envScript).toContain('export N1_ENRICHED=');
    expect(envScript).toContain('export N1_CONTEXT_FILE=');
    expect(envScript).toContain('export NODE_OPTIONS=');
    expect(envScript).toContain('subprocess-preload.js');

    const agentsJson = JSON.parse(runCliSync(['agents', '--json'], { cwd: ws }));
    const tasksJson = JSON.parse(runCliSync(['tasks', '--json'], { cwd: ws }));
    expect(agentsJson.agents.some((a: { id: string }) => a.id === 'cli-worker')).toBe(true);
    expect(agentsJson.agents.some((a: { id: string }) => a.id === 'claude-sub-9')).toBe(true);
    expect(tasksJson.taskStreams.length).toBeGreaterThanOrEqual(2);

    // Zero plaintext secret landed anywhere inside .numberone/
    const stack = [path.join(ws, '.numberone')];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          expect(fs.readFileSync(full, 'utf8')).not.toContain(fakeSecret);
        }
      }
    }
  });
});
