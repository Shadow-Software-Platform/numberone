import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GENESIS_HASH,
  NumberOneAgent,
  deduplicateRemoteBridge,
  discoverNumberOneWorkspaces,
  hashObject,
  pushIncrementalToRemoteBridge,
  pushWorkspaceToRemoteBridge,
  readLocalRemoteSyncState,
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
          let rawBuf = Buffer.concat(chunks);
          const enc = String(req.headers['content-encoding'] ?? '')
            .trim()
            .toLowerCase();
          if (rawBuf.length > 0) {
            if (enc === 'gzip' || enc === 'x-gzip') rawBuf = zlib.gunzipSync(rawBuf);
            else if (enc === 'deflate') rawBuf = zlib.inflateSync(rawBuf);
            else if (enc === 'br') rawBuf = zlib.brotliDecompressSync(rawBuf);
          }
          const text = rawBuf.toString('utf8');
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

    const tenantMergeMatch = /^\/api\/v1\/tenants\/([^/]+)\/merge$/.exec(pathname);
    if (tenantMergeMatch && method === 'POST') {
      const sourceTenantId = decodeURIComponent(tenantMergeMatch[1]!);
      const source = tenants.get(sourceTenantId);
      const body = await readJson(req);
      const target = tenants.get(body.targetTenantId);
      if (!source || !target || source.status !== 'active' || target.status !== 'active') {
        send(res, 404, { error: { code: 'TENANT_NOT_FOUND', message: 'Not found' } });
        return;
      }
      const targetGroups = Array.from(groups.values()).filter(
        (g) => g.tenantId === target.tenantId && g.status === 'active'
      );
      const groupMap = new Map<string, string>();
      for (const sg of Array.from(groups.values()).filter(
        (g) => g.tenantId === sourceTenantId && g.status === 'active'
      )) {
        const match = targetGroups.find(
          (tg) => tg.slug.replace(/[._]/g, '-') === sg.slug.replace(/[._]/g, '-')
        );
        if (match) {
          groupMap.set(sg.groupId, match.groupId);
        } else {
          const migratedGroup = { ...sg, groupId: `grp_${idCounter++}`, tenantId: target.tenantId };
          groups.set(migratedGroup.groupId, migratedGroup);
          targetGroups.push(migratedGroup);
          groupMap.set(sg.groupId, migratedGroup.groupId);
        }
        sg.status = 'archived';
      }
      for (const sr of Array.from(repos.values()).filter(
        (r) => r.tenantId === sourceTenantId && r.status === 'active'
      )) {
        const mappedGroupId = groupMap.get(sr.groupId) ?? targetGroups[0]?.groupId;
        const dupTarget = Array.from(repos.values()).find(
          (tr) =>
            tr.tenantId === target.tenantId &&
            tr.status === 'active' &&
            ((sr.workspaceId && tr.workspaceId === sr.workspaceId) ||
              tr.slug.replace(/[._]/g, '-') === sr.slug.replace(/[._]/g, '-'))
        );
        if (dupTarget) {
          if (!dupTarget.workspaceId && sr.workspaceId) dupTarget.workspaceId = sr.workspaceId;
          if (!dupTarget.remoteUrl && sr.remoteUrl) dupTarget.remoteUrl = sr.remoteUrl;
          sr.status = 'archived';
        } else if (mappedGroupId) {
          sr.tenantId = target.tenantId;
          sr.groupId = mappedGroupId;
        }
      }
      source.status = 'archived';
      source.mergedIntoTenantId = target.tenantId;
      seqCounter += 1;
      send(res, 200, { sourceTenantId, targetTenantId: target.tenantId, tenant: target });
      return;
    }

    const groupDeleteMatch = /^\/api\/v1\/groups\/([^/]+)$/.exec(pathname);
    if (groupDeleteMatch && method === 'DELETE') {
      const groupId = decodeURIComponent(groupDeleteMatch[1]!);
      const grp = groups.get(groupId);
      if (!grp || grp.status !== 'active') {
        send(res, 404, { error: { code: 'GROUP_NOT_FOUND', message: 'Not found' } });
        return;
      }
      const hasRepos = Array.from(repos.values()).some(
        (r) => r.groupId === groupId && r.status === 'active'
      );
      if (hasRepos) {
        send(res, 409, { error: { code: 'GROUP_NOT_EMPTY', message: 'Group still has active streams' } });
        return;
      }
      grp.status = 'archived';
      seqCounter += 1;
      send(res, 200, { group: grp });
      return;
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
          groups: Array.from(groups.values()).filter((g) => g.tenantId === tenantId && g.status === 'active')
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
    const serverOriginalRepo = Array.from(bridge.repos.values()).find((r) => r.status === 'active');
    const serverGamesGroup = Array.from(bridge.groups.values()).find(
      (g) => g.status === 'active' && g.slug === 'games'
    );
    expect(serverOriginalRepo).toBeTruthy();
    expect(serverGamesGroup).toBeTruthy();
    const originalRepoId: string = serverOriginalRepo.repoId;
    const gamesGroupId: string = serverGamesGroup.groupId;
    expect(firstPush.repoId).toBe(originalRepoId);
    expect(firstPush.groupIds['games']).toBe(gamesGroupId);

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

  it('prevents duplicate tenants via canonical slug, normalized display name, cross-tenant workspaceId/remoteUrl adoption, and avoids resurrecting deleted categories', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-canon-prof-');
    const hdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.adminToken}` };

    // 1. Pre-seed an existing tenant `shadow_corp` ("Shadow Corp")
    const seededTenantRes = await fetch(`${bridge.url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow_corp', name: 'Shadow Corp', ownerId: 'user:raul' })
    });
    expect(seededTenantRes.status).toBe(201);
    const seededTenant = ((await seededTenantRes.json()) as { tenant: { tenantId: string } }).tenant;

    // Workspace A uses `shadow-corp` (canonical slug variant) -> MUST reuse `shadow_corp`!
    const wsA = makeTempDir('n1-canon-ws-a-');
    fs.writeFileSync(path.join(wsA, 'app.ts'), 'export const a = 1;\n');
    const agentA = new NumberOneAgent(wsA);
    agentA.attach({
      workspaceName: 'alpha-service',
      tenant: 'shadow-corp',
      tenantName: 'Shadow Other Display',
      ownerId: 'user:raul',
      categories: ['general', 'games'],
      primaryCategory: 'general',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    const pushA = await pushWorkspaceToRemoteBridge(wsA, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(pushA.ok).toBe(true);
    expect(pushA.tenantCreated).toBe(false);
    expect(pushA.tenantId).toBe(seededTenant.tenantId);
    expect(pushA.tenantSlug).toBe('shadow_corp');
    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(1);

    // 2. Move workspace A stream from `general` -> `games`, then DELETE `general` category on Bridge.
    //    Re-pushing workspace A MUST NOT resurrect the deleted `general` category!
    const serverRepoA = Array.from(bridge.repos.values()).find(
      (r) => r.status === 'active' && r.slug === 'alpha-service'
    );
    const serverGamesGroupA = Array.from(bridge.groups.values()).find(
      (g) => g.tenantId === seededTenant.tenantId && g.status === 'active' && g.slug === 'games'
    );
    const serverGeneralGroupA = Array.from(bridge.groups.values()).find(
      (g) => g.tenantId === seededTenant.tenantId && g.status === 'active' && g.slug === 'general'
    );
    expect(serverRepoA).toBeTruthy();
    expect(serverGamesGroupA).toBeTruthy();
    expect(serverGeneralGroupA).toBeTruthy();
    expect(pushA.repoId).toBe(serverRepoA.repoId);
    expect(pushA.groupIds['games']).toBe(serverGamesGroupA.groupId);
    expect(pushA.groupIds['general']).toBe(serverGeneralGroupA.groupId);

    const moveRes = await fetch(`${bridge.url}/api/v1/repos/${serverRepoA.repoId}/move`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ targetGroupId: serverGamesGroupA.groupId })
    });
    expect(moveRes.status).toBe(200);
    const delGroupRes = await fetch(`${bridge.url}/api/v1/groups/${serverGeneralGroupA.groupId}`, {
      method: 'DELETE',
      headers: hdr
    });
    expect(delGroupRes.status).toBe(200);

    agentA.captureLesson({
      title: 'Deleted categories stay deleted after push',
      problem: 'Re-push recreated deleted category',
      rootCause: 'Groups were provisioned before checking existing repo',
      resolution: 'Resolve existing repo before provisioning missing groups',
      preventionRule: 'Never resurrect deleted categories when repo already exists'
    });
    const repushA = await pushWorkspaceToRemoteBridge(wsA, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(repushA.ok).toBe(true);
    expect(repushA.groupsCreated).toEqual([]);
    expect(repushA.primaryCategory).toBe('games');
    const activeGroupsA = Array.from(bridge.groups.values()).filter(
      (g) => g.tenantId === seededTenant.tenantId && g.status === 'active'
    );
    expect(activeGroupsA.map((g) => g.slug)).toEqual(['games']);

    // 3. Workspace B uses a completely different tenant slug (`brand-new-slug`) BUT matches display name "  SHADOW   corp "!
    const wsB = makeTempDir('n1-canon-ws-b-');
    fs.writeFileSync(path.join(wsB, 'b.ts'), 'export const b = 2;\n');
    const agentB = new NumberOneAgent(wsB);
    agentB.attach({
      workspaceName: 'beta-service',
      tenant: 'brand-new-slug',
      tenantName: '  SHADOW   corp ',
      ownerId: 'user:raul',
      categories: ['games'],
      primaryCategory: 'games',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    const pushB = await pushWorkspaceToRemoteBridge(wsB, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(pushB.ok).toBe(true);
    expect(pushB.tenantCreated).toBe(false);
    expect(pushB.tenantId).toBe(seededTenant.tenantId);
    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(1);

    // 4. Cross-tenant existing workspaceId adoption: if workspace A's local manifest changes tenant to
    //    `completely-different-org` AND remote-sync.json is wiped, pushing MUST still adopt the existing
    //    stream in `shadow_corp` instead of creating a duplicate tenant or duplicate stream!
    fs.rmSync(path.join(wsA, '.numberone/bridge/remote-sync.json'), { force: true });
    agentA.configureTenant({
      tenant: 'completely-different-org',
      tenantName: 'Completely Different Org',
      categories: ['ops'],
      primaryCategory: 'ops',
      profileDir
    });
    const crossAdopt = await pushWorkspaceToRemoteBridge(wsA, {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(crossAdopt.ok).toBe(true);
    expect(crossAdopt.tenantCreated).toBe(false);
    expect(crossAdopt.repoCreated).toBe(false);
    expect(crossAdopt.tenantId).toBe(seededTenant.tenantId);
    expect(crossAdopt.repoId).toBe(pushA.repoId);
    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(1);
    expect(Array.from(bridge.repos.values()).filter((r) => r.status === 'active')).toHaveLength(2);
  });

  it('serializes concurrent first-push callers per workspace with zero duplicate tenants/streams and monotonic remote-sync.json cursor', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-race-prof-');
    const ws = makeTempDir('n1-race-ws-');
    fs.writeFileSync(path.join(ws, 'race.ts'), 'export const race = false;\n');

    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'race-guard',
      tenant: 'race-tenant',
      tenantName: 'Race Tenant',
      ownerId: 'user:raul',
      categories: ['core', 'infra'],
      primaryCategory: 'core',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    agent.captureLesson({
      title: 'Concurrent push serialization invariant',
      problem: 'Parallel callers raced on initial provisioning',
      rootCause: 'No per-workspace serialization queue',
      resolution: 'Queue pushes per workspaceRoot and lock remote-sync.json',
      preventionRule: 'Always serialize concurrent remote Bridge pushes'
    });

    const opts = {
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    };
    const [r1, r2, r3, r4] = await Promise.all([
      pushWorkspaceToRemoteBridge(ws, opts),
      pushWorkspaceToRemoteBridge(ws, opts),
      pushIncrementalToRemoteBridge(ws, opts),
      pushIncrementalToRemoteBridge(ws, opts)
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(r4.ok).toBe(true);
    expect(r1.repoId).toBeTruthy();
    expect(r2.repoId).toBe(r1.repoId);
    expect(r3.repoId).toBe(r1.repoId);
    expect(r4.repoId).toBe(r1.repoId);

    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(1);
    expect(Array.from(bridge.groups.values()).filter((g) => g.status === 'active')).toHaveLength(2);
    expect(Array.from(bridge.repos.values()).filter((r) => r.status === 'active')).toHaveLength(1);

    const saved = readLocalRemoteSyncState(agent.store);
    expect(saved).not.toBeNull();
    expect(saved!.repoId).toBe(r1.repoId);
    expect(saved!.lastPushedSeq).toBe(agent.store.getHead().lastSeq);
  });

  it('detects and consolidates pre-existing duplicate tenants, streams, and categories via deduplicateRemoteBridge and CLI `n1 bridge deduplicate`', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const ws = makeTempDir('n1-dedup-cli-ws-');

    // Directly seed legacy pre-fix duplicates inside the protocol server state
    bridge.tenants.set('ten_primary', {
      tenantId: 'ten_primary',
      slug: 'shadow-platform',
      name: 'Shadow Platform',
      ownerId: 'user:raul',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    bridge.tenants.set('ten_dup', {
      tenantId: 'ten_dup',
      slug: 'shadow_platform',
      name: 'Shadow  Platform',
      ownerId: 'user:raul',
      status: 'active',
      createdAt: '2026-02-01T00:00:00.000Z'
    });

    bridge.groups.set('grp_core_1', {
      groupId: 'grp_core_1',
      tenantId: 'ten_primary',
      slug: 'core-api',
      name: 'Core API',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    bridge.groups.set('grp_core_dup', {
      groupId: 'grp_core_dup',
      tenantId: 'ten_primary',
      slug: 'core_api',
      name: 'Core  API',
      status: 'active',
      createdAt: '2026-01-02T00:00:00.000Z'
    });
    bridge.groups.set('grp_dup_t_core', {
      groupId: 'grp_dup_t_core',
      tenantId: 'ten_dup',
      slug: 'core-api',
      name: 'Core API',
      status: 'active',
      createdAt: '2026-02-01T00:00:00.000Z'
    });

    bridge.repos.set('rep_main', {
      repoId: 'rep_main',
      tenantId: 'ten_primary',
      groupId: 'grp_core_1',
      slug: 'numberone',
      name: 'Number One',
      workspaceId: 'ws-n1-main',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 10, lastSourceSeq: 10, chainIntegrity: 'verified', activityStatus: 'hot' }
    });
    bridge.repos.set('rep_dup_same_tenant', {
      repoId: 'rep_dup_same_tenant',
      tenantId: 'ten_primary',
      groupId: 'grp_core_dup',
      slug: 'numberone',
      name: 'Number One',
      status: 'active',
      createdAt: '2026-01-03T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 2, lastSourceSeq: 2, chainIntegrity: 'verified', activityStatus: 'active' }
    });
    bridge.repos.set('rep_dup_other_tenant', {
      repoId: 'rep_dup_other_tenant',
      tenantId: 'ten_dup',
      groupId: 'grp_dup_t_core',
      slug: 'numberone',
      name: 'Number One',
      status: 'active',
      createdAt: '2026-02-02T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 1, lastSourceSeq: 1, chainIntegrity: 'verified', activityStatus: 'active' }
    });

    // 1. Dry-run via library API reports exact plan without mutating anything
    const dryReport = await deduplicateRemoteBridge({
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true,
      dryRun: true
    });
    expect(dryReport.ok).toBe(true);
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.totals.duplicateTenantsFound).toBe(1);
    expect(dryReport.totals.duplicateTenantsMerged).toBe(0);
    expect(dryReport.totals.duplicateReposFound).toBe(1);
    expect(dryReport.totals.duplicateGroupsFound).toBe(1);
    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(2);

    // 2. Apply via compiled CLI `n1 bridge deduplicate --json`
    const cliDedup = await runCliAsync(ws, [
      'bridge',
      'deduplicate',
      '--bridge-url',
      bridge.url,
      '--token',
      bridge.adminToken,
      '--allow-private-hosts',
      '--json'
    ]);
    expect(cliDedup.status).toBe(0);
    const applied = JSON.parse(cliDedup.stdout);
    expect(applied.ok).toBe(true);
    expect(applied.totals.duplicateTenantsMerged).toBe(1);
    expect(applied.totals.duplicateReposMerged).toBe(1);
    expect(applied.totals.duplicateGroupsRemoved).toBe(1);

    // Verify clean final topology on Bridge: 1 active tenant, 1 active group, 1 active repo!
    expect(Array.from(bridge.tenants.values()).filter((t) => t.status === 'active')).toHaveLength(1);
    expect(Array.from(bridge.groups.values()).filter((g) => g.status === 'active')).toHaveLength(1);
    expect(Array.from(bridge.repos.values()).filter((r) => r.status === 'active')).toHaveLength(1);
  });

  it('guards empty tenant/group names, partitions multi-workspace repo clusters, and rejects tampered remote-sync.json IDs', async () => {
    const bridge = await startProtocolBridgeServer({ strictCoreEventTypes: true });
    const profileDir = makeTempDir('n1-edge-prof-');
    const ws = makeTempDir('n1-edge-ws-');

    // 1. Two distinct tenants with blank display names MUST NOT collide on `name:`
    bridge.tenants.set('ten_alpha', {
      tenantId: 'ten_alpha',
      slug: 'alpha-org',
      name: '   ',
      ownerId: 'user:raul',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    bridge.tenants.set('ten_beta', {
      tenantId: 'ten_beta',
      slug: 'beta-org',
      name: '',
      ownerId: 'user:raul',
      status: 'active',
      createdAt: '2026-01-02T00:00:00.000Z'
    });

    // Two distinct groups in ten_alpha with blank display names MUST NOT collide
    bridge.groups.set('grp_a', {
      groupId: 'grp_a',
      tenantId: 'ten_alpha',
      slug: 'backend',
      name: '',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    bridge.groups.set('grp_b', {
      groupId: 'grp_b',
      tenantId: 'ten_alpha',
      slug: 'frontend',
      name: '   ',
      status: 'active',
      createdAt: '2026-01-02T00:00:00.000Z'
    });

    // 2. Multi-workspace cluster sharing display name "App":
    //    rep_ws1 (ws-1, 10 ev), rep_ws2_primary (ws-2, 5 ev), rep_ws2_dup (ws-2, 1 ev)
    //    MUST merge rep_ws2_dup -> rep_ws2_primary while keeping rep_ws1 distinct!
    bridge.repos.set('rep_ws1', {
      repoId: 'rep_ws1',
      tenantId: 'ten_alpha',
      groupId: 'grp_a',
      slug: 'app-one',
      name: 'App',
      workspaceId: 'ws-1',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 10, lastSourceSeq: 10, chainIntegrity: 'verified', activityStatus: 'hot' }
    });
    bridge.repos.set('rep_ws2_primary', {
      repoId: 'rep_ws2_primary',
      tenantId: 'ten_alpha',
      groupId: 'grp_b',
      slug: 'app-two',
      name: 'App',
      workspaceId: 'ws-2',
      status: 'active',
      createdAt: '2026-01-02T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 5, lastSourceSeq: 5, chainIntegrity: 'verified', activityStatus: 'active' }
    });
    bridge.repos.set('rep_ws2_dup', {
      repoId: 'rep_ws2_dup',
      tenantId: 'ten_alpha',
      groupId: 'grp_b',
      slug: 'app-two-copy',
      name: 'App',
      workspaceId: 'ws-2',
      status: 'active',
      createdAt: '2026-01-03T00:00:00.000Z',
      seenIds: new Set<string>(),
      lastHash: GENESIS_HASH,
      metrics: { totalEvents: 1, lastSourceSeq: 1, chainIntegrity: 'verified', activityStatus: 'active' }
    });

    const report = await deduplicateRemoteBridge({
      bridgeUrl: bridge.url,
      token: bridge.adminToken,
      allowPrivateHosts: true
    });
    expect(report.ok).toBe(true);
    expect(report.totals.duplicateTenantsFound).toBe(0);
    expect(report.totals.duplicateGroupsFound).toBe(0);
    expect(report.totals.duplicateReposFound).toBe(1);
    expect(report.totals.duplicateReposMerged).toBe(1);
    expect(report.duplicateRepos[0]!.sourceRepoId).toBe('rep_ws2_dup');
    expect(report.duplicateRepos[0]!.targetRepoId).toBe('rep_ws2_primary');
    expect(report.warnings.some((w) => w.includes('distinct workspaceIds'))).toBe(true);

    const activeRepos = Array.from(bridge.repos.values())
      .filter((r) => r.status === 'active')
      .map((r) => r.repoId)
      .sort();
    expect(activeRepos).toEqual(['rep_ws1', 'rep_ws2_primary']);

    // 3. Tampered remote-sync.json with path traversal in repoId MUST be rejected safely (return null)
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'tamper-guard',
      tenant: 'alpha-org',
      ownerId: 'user:raul',
      categories: ['backend'],
      primaryCategory: 'backend',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    fs.mkdirSync(path.join(ws, '.numberone/bridge'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.numberone/bridge/remote-sync.json'),
      JSON.stringify({
        schemaVersion: 1,
        bridgeUrl: bridge.url,
        tenantSlug: 'alpha-org',
        tenantId: 'ten_alpha',
        primaryCategory: 'backend',
        groupIds: { backend: 'grp_a' },
        repoId: '../../evil?x=1',
        repoSlug: 'tamper-guard',
        lastPushedSeq: 1,
        lastSyncedAt: new Date().toISOString()
      })
    );
    expect(readLocalRemoteSyncState(agent.store)).toBeNull();
  });
});


