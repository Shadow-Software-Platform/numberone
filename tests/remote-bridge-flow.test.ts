import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GENESIS_HASH,
  NumberOneAgent,
  discoverNumberOneWorkspaces,
  hashObject,
  pushIncrementalToRemoteBridge,
  pushWorkspaceToRemoteBridge,
  verifyMultiProjectBridgeFlow
} from '../src/index.js';

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');
const tmpDirs: string[] = [];
const activeServers: http.Server[] = [];

const CORE_BRIDGE_TYPES = new Set([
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

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliAsync(
  cwd: string,
  args: string[],
  envOverrides: Record<string, string | undefined> = {}
): Promise<{ status: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.N1_TENANT;
  delete env.N1_CATEGORIES;
  delete env.N1_BRIDGE_URL;
  delete env.N1_BRIDGE_TOKEN;
  delete env.N1_BRIDGE_PRINCIPAL;
  delete env.N1_ALLOW_PRIVATE_HOSTS;
  delete env.N1_PROFILE_DIR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_BIN, ...args],
      { cwd, env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ status: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        } else {
          const code = typeof err.code === 'number' ? err.code : 1;
          resolve({ status: code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        }
      }
    );
  });
}

interface BridgeServerHandle {
  url: string;
  adminToken: string;
  userToken: string;
  tenants: Map<string, any>;
  groups: Map<string, any>;
  repos: Map<string, any>;
}

/**
 * Real loopback HTTP + SSE test server implementing the exact `@shadow-software-platform/numberone-bridge`
 * REST + SSE + RBAC + SHA-256 chain verification contract (zero mocks).
 */
async function startProtocolBridgeServer(options: {
  strictCoreEventTypes?: boolean;
} = {}): Promise<BridgeServerHandle> {
  const adminToken = 'test-admin-token-0123456789';
  const userToken = 'n1b_user_token_0123456789';
  const tenants = new Map<string, any>();
  const groups = new Map<string, any>();
  const repos = new Map<string, any>();
  const sseClients = new Set<http.ServerResponse>();
  let seqCounter = 0;
  let idCounter = 1;

  const computeN1Hash = (ev: any): string =>
    hashObject({
      schemaVersion: ev.schemaVersion,
      id: ev.id,
      seq: ev.seq,
      timestamp: ev.timestamp,
      type: ev.type,
      actor: ev.actor,
      harness: ev.harness,
      sessionId: ev.sessionId,
      causationId: ev.causationId ?? null,
      correlationId: ev.correlationId ?? null,
      summary: ev.summary,
      tags: ev.tags,
      affectedPaths: ev.affectedPaths,
      payload: ev.payload,
      blobs: ev.blobs,
      prevHash: ev.prevHash
    });

  const buildAggregated = () => {
    const buckets: any[] = [];
    for (const t of tenants.values()) {
      const tGroups = Array.from(groups.values()).filter((g) => g.tenantId === t.tenantId);
      const subgroups = tGroups.map((g) => ({
        groupId: g.groupId,
        name: g.name,
        slug: g.slug,
        streams: Array.from(repos.values()).filter((r) => r.groupId === g.groupId)
      }));
      buckets.push({
        key: t.tenantId,
        groupBy: 'tenant',
        label: t.name,
        tenantId: t.tenantId,
        subgroups,
        streams: Array.from(repos.values()).filter((r) => r.tenantId === t.tenantId)
      });
    }
    return {
      generatedAt: new Date().toISOString(),
      bridgeSeq: seqCounter,
      groupBy: 'tenant',
      buckets
    };
  };

  const broadcastSse = (eventName: string, data: unknown) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (client.destroyed || !client.writable) {
        sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  };

  const readJson = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });

  const send = (res: http.ServerResponse, code: number, payload: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/api/v1/health') {
      send(res, 200, {
        status: 'ok',
        service: 'numberone-bridge',
        viewer: 'bridge-main-viewer',
        version: '1.0.0',
        journal: { lastSeq: seqCounter },
        sse: { activeClients: sseClients.size }
      });
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    let actor: { principalId: string; displayName: string; isSystemAdmin: boolean; authMethod: string } | null =
      null;
    if (authHeader === `Bearer ${adminToken}`) {
      actor = {
        principalId: 'system:admin',
        displayName: 'Bridge Admin',
        isSystemAdmin: true,
        authMethod: 'admin_token'
      };
    } else if (authHeader === `Bearer ${userToken}`) {
      actor = {
        principalId: 'user:developer',
        displayName: 'Developer',
        isSystemAdmin: false,
        authMethod: 'api_token'
      };
    }

    if (!actor) {
      send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Valid Bearer token required.' } });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/me') {
      send(res, 200, { actor });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/aggregations') {
      send(res, 200, buildAggregated());
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      sseClients.add(res);
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          bridgeSeq: seqCounter,
          actor,
          aggregated: buildAggregated()
        })}\n\n`
      );
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/v1/tenants') {
      if (method === 'GET') {
        send(res, 200, { tenants: Array.from(tenants.values()) });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const ownerId = body.ownerId ?? actor.principalId;
        if (!actor.isSystemAdmin && ownerId !== actor.principalId) {
          send(res, 403, {
            error: {
              code: 'FORBIDDEN',
              message: 'Only a System Admin may assign a different initial Tenant Owner.'
            }
          });
          return;
        }
        const dup = Array.from(tenants.values()).find((t) => t.slug === body.slug && t.status === 'active');
        if (dup) {
          send(res, 409, { error: { code: 'TENANT_SLUG_EXISTS', message: 'Tenant exists' } });
          return;
        }
        seqCounter += 1;
        const tenant = {
          tenantId: `ten_${idCounter++}`,
          slug: body.slug,
          name: body.name,
          description: body.description ?? '',
          ownerId,
          status: 'active'
        };
        tenants.set(tenant.tenantId, tenant);
        send(res, 201, { tenant });
        return;
      }
    }

    const tenantGroupsMatch = /^\/api\/v1\/tenants\/([^/]+)\/groups$/.exec(pathname);
    if (tenantGroupsMatch) {
      const tenantId = decodeURIComponent(tenantGroupsMatch[1]!);
      if (!tenants.has(tenantId)) {
        send(res, 404, { error: { code: 'TENANT_NOT_FOUND', message: 'Not found' } });
        return;
      }
      if (method === 'GET') {
        send(res, 200, {
          groups: Array.from(groups.values()).filter((g) => g.tenantId === tenantId)
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        seqCounter += 1;
        const group = {
          groupId: `grp_${idCounter++}`,
          tenantId,
          slug: body.slug,
          name: body.name,
          description: body.description ?? '',
          ownerId: body.ownerId ?? actor.principalId,
          status: 'active'
        };
        groups.set(group.groupId, group);
        send(res, 201, { group });
        return;
      }
    }

    if (pathname === '/api/v1/repos' && method === 'GET') {
      const tenantIdFilter = url.searchParams.get('tenantId');
      const groupIdFilter = url.searchParams.get('groupId');
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      const list = Array.from(repos.values()).filter((r) => {
        if (!includeArchived && r.status !== 'active') return false;
        if (tenantIdFilter && r.tenantId !== tenantIdFilter) return false;
        if (groupIdFilter && r.groupId !== groupIdFilter) return false;
        return true;
      });
      send(res, 200, { repos: list });
      return;
    }

    const groupReposMatch = /^\/api\/v1\/groups\/([^/]+)\/repos$/.exec(pathname);
    if (groupReposMatch) {
      const groupId = decodeURIComponent(groupReposMatch[1]!);
      const grp = groups.get(groupId);
      if (!grp) {
        send(res, 404, { error: { code: 'GROUP_NOT_FOUND', message: 'Not found' } });
        return;
      }
      if (method === 'GET') {
        send(res, 200, {
          repos: Array.from(repos.values()).filter((r) => r.groupId === groupId && r.status === 'active')
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const dupSlug = Array.from(repos.values()).find(
          (r) => r.groupId === groupId && r.status === 'active' && r.slug === body.slug
        );
        if (dupSlug) {
          send(res, 409, { error: { code: 'REPO_SLUG_EXISTS', message: 'Repo slug already exists' } });
          return;
        }
        if (body.workspaceId) {
          const dupWs = Array.from(repos.values()).find(
            (r) =>
              r.tenantId === grp.tenantId &&
              r.status === 'active' &&
              r.workspaceId === body.workspaceId
          );
          if (dupWs) {
            send(res, 409, {
              error: {
                code: 'REPO_WORKSPACE_EXISTS',
                message: `Workspace ${body.workspaceId} already registered in tenant`
              }
            });
            return;
          }
        }
        seqCounter += 1;
        const repo = {
          repoId: `rep_${idCounter++}`,
          tenantId: grp.tenantId,
          groupId,
          ownerId: body.ownerId ?? actor.principalId,
          slug: body.slug,
          name: body.name,
          description: body.description ?? '',
          workspaceId: body.workspaceId,
          defaultBranch: body.defaultBranch ?? 'main',
          remoteUrl: body.remoteUrl,
          tags: body.tags ?? [],
          status: 'active',
          seenIds: new Set<string>(),
          lastHash: GENESIS_HASH,
          metrics: {
            totalEvents: 0,
            lastSourceSeq: 0,
            chainIntegrity: 'empty',
            activityStatus: 'dormant'
          }
        };
        repos.set(repo.repoId, repo);
        send(res, 201, { repo });
        return;
      }
    }

    const repoMoveMatch = /^\/api\/v1\/repos\/([^/]+)\/move$/.exec(pathname);
    if (repoMoveMatch && method === 'POST') {
      const repoId = decodeURIComponent(repoMoveMatch[1]!);
      const repo = repos.get(repoId);
      const body = await readJson(req);
      const targetGroup = groups.get(body.targetGroupId);
      if (!repo || !targetGroup || targetGroup.tenantId !== repo.tenantId) {
        send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
        return;
      }
      repo.groupId = targetGroup.groupId;
      seqCounter += 1;
      send(res, 200, { repo });
      return;
    }

    const repoMergeMatch = /^\/api\/v1\/repos\/([^/]+)\/merge$/.exec(pathname);
    if (repoMergeMatch && method === 'POST') {
      const sourceRepoId = decodeURIComponent(repoMergeMatch[1]!);
      const source = repos.get(sourceRepoId);
      const body = await readJson(req);
      const target = repos.get(body.targetRepoId);
      if (!source || !target || source.tenantId !== target.tenantId) {
        send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
        return;
      }
      if (!target.workspaceId && source.workspaceId) {
        target.workspaceId = source.workspaceId;
      }
      source.status = 'archived';
      source.mergedIntoRepoId = target.repoId;
      seqCounter += 1;
      send(res, 200, { sourceRepoId, targetRepoId: target.repoId, repo: target });
      return;
    }

    const repoGetMatch = /^\/api\/v1\/repos\/([^/]+)$/.exec(pathname);
    if (repoGetMatch && method === 'GET') {
      const repoId = decodeURIComponent(repoGetMatch[1]!);
      const repo = repos.get(repoId);
      if (!repo) {
        send(res, 404, { error: { code: 'REPO_NOT_FOUND', message: 'Not found' } });
        return;
      }
      send(res, 200, { repo });
      return;
    }

    const ingestMatch = /^\/api\/v1\/repos\/([^/]+)\/streams\/events$/.exec(pathname);
    if (ingestMatch && method === 'POST') {
      const repoId = decodeURIComponent(ingestMatch[1]!);
      const repo = repos.get(repoId);
      if (!repo) {
        send(res, 404, { error: { code: 'REPO_NOT_FOUND', message: 'Not found' } });
        return;
      }
      if (repo.status !== 'active') {
        send(res, 409, {
          error: {
            code: repo.mergedIntoRepoId ? 'REPO_MERGED' : 'REPO_ARCHIVED',
            message: repo.mergedIntoRepoId
              ? `Repo ${repoId} was merged into ${repo.mergedIntoRepoId}`
              : `Repo ${repoId} is archived`
          }
        });
        return;
      }
      const body = await readJson(req);
      const items = Array.isArray(body.events) ? body.events : [body];
      if (options.strictCoreEventTypes) {
        const bad = items.find((e: any) => !CORE_BRIDGE_TYPES.has(e.type));
        if (bad) {
          send(res, 400, {
            error: {
              code: 'VALIDATION_ERROR',
              message: `Unsupported event type: ${bad.type}`
            }
          });
          return;
        }
      }

      let acceptedCount = 0;
      let duplicateCount = 0;
      for (const ev of items) {
        if (repo.seenIds.has(ev.id)) {
          duplicateCount += 1;
          continue;
        }
        repo.seenIds.add(ev.id);
        const recomputed = computeN1Hash(ev);
        let chainStatus = 'verified';
        if (recomputed !== ev.hash) {
          chainStatus = 'hash_mismatch';
        } else if (ev.seq !== repo.metrics.lastSourceSeq + 1 || ev.prevHash !== repo.lastHash) {
          chainStatus = 'gap_detected';
        }
        if (ev.seq >= repo.metrics.lastSourceSeq) {
          repo.metrics.lastSourceSeq = ev.seq;
          repo.lastHash = ev.hash;
        }
        repo.metrics.totalEvents += 1;
        repo.metrics.chainIntegrity =
          repo.metrics.chainIntegrity === 'hash_mismatch'
            ? 'hash_mismatch'
            : repo.metrics.chainIntegrity === 'gap_detected' && chainStatus === 'verified'
              ? 'gap_detected'
              : chainStatus;
        repo.metrics.activityStatus = 'hot';
        acceptedCount += 1;
        seqCounter += 1;

        broadcastSse('stream.growth', {
          bridgeSeq: seqCounter,
          repoId,
          streamEvent: {
            sourceEventId: ev.id,
            sourceSeq: ev.seq,
            type: ev.type,
            chainVerified: chainStatus === 'verified'
          }
        });
      }

      send(res, 202, { acceptedCount, duplicateCount });
      return;
    }

    send(res, 404, { error: { code: 'NOT_FOUND', message: `Unknown route ${pathname}` } });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  activeServers.push(server);
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    adminToken,
    userToken,
    tenants,
    groups,
    repos
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-Project Remote/LAN Bridge Push & Flow Verification', () => {
  it('discovers all initialized projects under a directory, auto-provisions Tenants/Groups/Repos, pushes streams, and verifies REST + SSE + live probe', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-fleet-prof-');
    const projectsRoot = makeTempDir('n1-fleet-projects-');

    const projA = path.join(projectsRoot, 'payments-api');
    const projB = path.join(projectsRoot, 'policy-guard');
    const projC = path.join(projectsRoot, 'rover-arena');
    const nonN1 = path.join(projectsRoot, 'scratch-notes');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.mkdirSync(projC, { recursive: true });
    fs.mkdirSync(nonN1, { recursive: true });
    fs.writeFileSync(path.join(projA, 'index.ts'), 'export const pay = 1;\n');
    fs.writeFileSync(path.join(projB, 'guard.ts'), 'export const safe = true;\n');
    fs.writeFileSync(path.join(projC, 'rover.ts'), 'export const speed = 2;\n');

    // Initialize 3 projects across 2 tenants & 3 categories (zero manual Bridge tenant configuration!)
    const agentA = new NumberOneAgent(projA);
    agentA.attach({
      workspaceName: 'payments-api',
      tenant: 'acme-corp',
      tenantName: 'Acme Corp',
      ownerId: 'user:raul',
      categories: ['core-platform', 'security-governance'],
      primaryCategory: 'core-platform',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    agentA.captureLesson({
      title: 'Idempotent payment webhooks',
      problem: 'Duplicate webhook retries',
      rootCause: 'Missing idempotency key check',
      resolution: 'Deduplicate on provider event ID',
      preventionRule: 'Always store processed webhook IDs'
    });

    const agentB = new NumberOneAgent(projB);
    agentB.attach({
      workspaceName: 'policy-guard',
      tenant: 'acme-corp',
      tenantName: 'Acme Corp',
      ownerId: 'user:raul',
      categories: ['core-platform', 'security-governance'],
      primaryCategory: 'security-governance',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    const agentC = new NumberOneAgent(projC);
    agentC.attach({
      workspaceName: 'rover-arena',
      tenant: 'robotics-academy',
      tenantName: 'Robotics Academy',
      ownerId: 'user:elena',
      categories: ['autonomous-rovers'],
      primaryCategory: 'autonomous-rovers',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    // Discovery finds exactly the 3 initialized projects and ignores non-NumberOne folders
    const discovered = discoverNumberOneWorkspaces({ projectsDirs: [projectsRoot] });
    expect(discovered).toHaveLength(3);

    // Run full multi-project flow verification WITH live SSE stream.growth probe!
    const report = await verifyMultiProjectBridgeFlow({
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true,
      projectsDirs: [projectsRoot],
      liveProbe: true
    });

    expect(report.ok).toBe(true);
    expect(report.discoveredProjectsCount).toBe(3);
    expect(report.syncedProjectsCount).toBe(3);
    expect(report.failedProjectsCount).toBe(0);
    expect(report.sseSnapshotVerified).toBe(true);
    expect(report.sseVisibleStreamCount).toBe(3);
    expect(report.liveProbeVerified).toBe(true);
    expect(report.totals.tenantsProvisioned).toBe(2);
    expect(report.totals.groupsProvisioned).toBe(3);
    expect(report.totals.reposRegistered).toBe(3);

    for (const p of report.projects) {
      expect(p.ok).toBe(true);
      expect(p.remoteChainIntegrity).toBe('verified');
      expect(p.inAggregations).toBe(true);
      expect(p.inSseSnapshot).toBe(true);
      expect(p.liveProbeReceivedViaSse).toBe(true);
      expect(fs.existsSync(path.join(p.workspaceRoot, '.numberone/bridge/remote-sync.json'))).toBe(
        true
      );
    }

    // Re-running via CLI `n1 bridge verify-flow --no-push --json` is 100% idempotent (0 new creates)
    const cliVerify = await runCliAsync(projectsRoot, [
      'bridge',
      'verify-flow',
      '--bridge-url',
      bridge.url,
      '--token',
      bridge.adminToken,
      '--projects-dir',
      projectsRoot,
      '--allow-private-hosts',
      '--no-push',
      '--json'
    ]);
    expect(cliVerify.status).toBe(0);
    const cliReport = JSON.parse(cliVerify.stdout);
    expect(cliReport.ok).toBe(true);
    expect(cliReport.totals.tenantsProvisioned).toBe(0);
    expect(cliReport.totals.groupsProvisioned).toBe(0);
    expect(cliReport.totals.reposRegistered).toBe(0);
    expect(cliReport.syncedProjectsCount).toBe(3);
  });

  it('respects non-admin API token owner rules, handles older Bridge event-type fallback cleanly, and enforces SSRF guard without --allow-private-hosts', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-user-prof-');
    const ws = makeTempDir('n1-user-ws-');
    fs.writeFileSync(path.join(ws, 'app.ts'), 'export const x = 42;\n');

    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'dev-service',
      tenant: 'dev-org',
      ownerId: 'user:someone-else',
      categories: ['services'],
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    // Append a v1.2 `release.published` event that an older Bridge v1.0 schema rejects with 400
    agent.announceRelease({ version: '1.2.1', releaseNotes: 'Patch release' });

    // 1. Without --allow-private-hosts, loopback/LAN target is blocked by SSRF protection with clear guidance
    const blocked = await runCliAsync(ws, [
      'bridge',
      'push',
      '--bridge-url',
      bridge.url,
      '--token',
      bridge.userToken,
      '--json'
    ]);
    expect(blocked.status).not.toBe(0);
    expect(`${blocked.stdout}${blocked.stderr}`).toContain('--allow-private-hosts');

    // 2. With --allow-private-hosts and a non-admin personal API token -> falls back ownerId to actor.principalId
    //    and gracefully reports skipped newer v1.2 event type while shipping all core events!
    const ok = await runCliAsync(ws, [
      'bridge',
      'push',
      '--bridge-url',
      bridge.url,
      '--token',
      bridge.userToken,
      '--allow-private-hosts',
      '--json'
    ]);
    expect(ok.status).toBe(0);
    const parsed = JSON.parse(ok.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.actor.principalId).toBe('user:developer');
    expect(parsed.projects[0].tenantCreated).toBe(true);
    expect(parsed.projects[0].eventsSkippedUnsupported).toBe(1);
    expect(parsed.projects[0].warnings.some((w: string) => w.includes('release.published'))).toBe(
      true
    );
    expect(parsed.projects[0].remoteTotalEvents).toBeGreaterThanOrEqual(2);
  });

  it('reuses streams moved across categories and recovers cleanly on 409 REPO_MERGED without creating duplicate streams', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-dedup-prof-');
    const ws = makeTempDir('n1-dedup-ws-');
    fs.writeFileSync(path.join(ws, 'main.ts'), 'export const survive = true;\n');

    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'Project Survive',
      tenant: 'shadow',
      tenantName: 'SHADOW',
      ownerId: 'user:raul',
      categories: ['general', 'games'],
      primaryCategory: 'general',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    // 1. Initial push registers Project Survive under `general`
    const firstPush = await pushWorkspaceToRemoteBridge(ws, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(firstPush.ok).toBe(true);
    expect(firstPush.repoCreated).toBe(true);
    const originalRepoId = firstPush.repoId!;
    const gamesGroupId = firstPush.groupIds['games']!;
    expect(gamesGroupId).toBeTruthy();

    // 2. Simulate operator moving the stream in Bridge UI from `general` -> `games`
    const moveRes = await fetch(`${bridge.url}/api/v1/repos/${originalRepoId}/move`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.adminToken}`
      },
      body: JSON.stringify({ targetGroupId: gamesGroupId })
    });
    expect(moveRes.status).toBe(200);

    // 3. Re-running full push MUST reuse the moved stream across the tenant (0 duplicates!)
    agent.captureLesson({
      title: 'Moved stream stays unique',
      problem: 'Stream moved across categories',
      rootCause: 'Group-scoped lookup missed moved stream',
      resolution: 'Lookup across entire tenant by workspaceId/slug',
      preventionRule: 'Always resolve active repos tenant-wide'
    });
    const secondPush = await pushWorkspaceToRemoteBridge(ws, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(secondPush.ok).toBe(true);
    expect(secondPush.repoCreated).toBe(false);
    expect(secondPush.repoId).toBe(originalRepoId);
    expect(secondPush.eventsAccepted).toBeGreaterThanOrEqual(1);
    const activeAfterMove = Array.from(bridge.repos.values()).filter((r) => r.status === 'active');
    expect(activeAfterMove).toHaveLength(1);

    // 4. Simulate operator merging `originalRepoId` into a surviving target stream in `games`
    const targetCreate = await fetch(`${bridge.url}/api/v1/groups/${gamesGroupId}/repos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.adminToken}`
      },
      body: JSON.stringify({
        slug: 'project-survive-canonical',
        name: 'Project Survive',
        ownerId: 'user:raul'
      })
    });
    expect(targetCreate.status).toBe(201);
    const targetRepoId = ((await targetCreate.json()) as { repo: { repoId: string } }).repo.repoId;

    const mergeRes = await fetch(`${bridge.url}/api/v1/repos/${originalRepoId}/merge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.adminToken}`
      },
      body: JSON.stringify({ targetRepoId })
    });
    expect(mergeRes.status).toBe(200);

    // 5. Incremental push with cached stale `originalRepoId` hits 409 REPO_MERGED -> falls back to
    //    tenant-wide lookup, resolves `targetRepoId` (which inherited workspaceId), and creates 0 duplicates!
    agent.captureLesson({
      title: 'Post-merge incremental recovery',
      problem: 'Cached repoId was merged into surviving stream',
      rootCause: 'Stale local pointer',
      resolution: 'Bridge returns 409 REPO_MERGED triggering tenant-wide resolution',
      preventionRule: 'Follow surviving stream automatically'
    });
    const incRes = await pushIncrementalToRemoteBridge(ws, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(incRes.ok).toBe(true);
    expect(incRes.repoId).toBe(targetRepoId);
    expect(incRes.usedIncrementalFastPath).toBe(false);
    const activeAfterMerge = Array.from(bridge.repos.values()).filter((r) => r.status === 'active');
    expect(activeAfterMerge).toHaveLength(1);
    expect(activeAfterMerge[0].repoId).toBe(targetRepoId);
  });
});

