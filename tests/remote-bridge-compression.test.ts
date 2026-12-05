import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BRIDGE_MAX_BATCH_BYTES,
  DEFAULT_BRIDGE_MAX_RESPONSE_BYTES,
  NumberOneAgent,
  getBridgeMaxBatchBytes,
  getBridgeMaxResponseBytes,
  hashObject,
  pushWorkspaceToRemoteBridge,
  splitEventBatchesBySize,
  verifyMultiProjectBridgeFlow
} from '../src/index.js';

const tmpDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface CompressionBridgeOptions {
  advertiseCompression?: boolean;
  rejectGzipStatus?: 415 | 400;
  inflateAggregationsBytes?: number;
  inflateSseSnapshotBytes?: number;
  compressResponses?: 'gzip' | 'br' | false;
  compressSse?: 'gzip' | 'deflate' | false;
}

async function startCompressionTestBridge(options: CompressionBridgeOptions = {}) {
  const token = 'comp-admin-token-0123456789';
  const receivedPostEncodings: Array<string | undefined> = [];
  const receivedIngestBatchCounts: number[] = [];
  const receivedWireBytes: number[] = [];
  const tenants = new Map<string, any>();
  const groups = new Map<string, any>();
  const repos = new Map<string, any>();
  const sseTargets = new Set<{ res: http.ServerResponse; gzip?: zlib.Gzip | zlib.Deflate }>();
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

  const buildAggregated = (extraPaddingBytes = 0) => {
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
        streams: Array.from(repos.values()).filter((r) => r.tenantId === t.tenantId),
        ...(extraPaddingBytes > 0 ? { padding: 'X'.repeat(extraPaddingBytes) } : {})
      });
    }
    return {
      generatedAt: new Date().toISOString(),
      bridgeSeq: seqCounter,
      groupBy: 'tenant',
      buckets
    };
  };

  const sendJson = (req: http.IncomingMessage, res: http.ServerResponse, code: number, payload: unknown) => {
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const acceptEnc = String(req.headers['accept-encoding'] ?? '').toLowerCase();
    if (options.compressResponses === 'br' && acceptEnc.includes('br') && raw.length >= 512) {
      const compressed = zlib.brotliCompressSync(raw);
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'br',
        'Content-Length': compressed.length
      });
      res.end(compressed);
      return;
    }
    if (options.compressResponses === 'gzip' && acceptEnc.includes('gzip') && raw.length >= 512) {
      const compressed = zlib.gzipSync(raw);
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Content-Length': compressed.length
      });
      res.end(compressed);
      return;
    }
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': raw.length
    });
    res.end(raw);
  };

  const readJson = (req: http.IncomingMessage): Promise<{ ok: true; body: any } | { ok: false; status: number; code: string }> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        receivedWireBytes.push(rawBuf.length);
        const enc = String(req.headers['content-encoding'] ?? '').trim().toLowerCase();
        if (enc === 'gzip' && options.rejectGzipStatus) {
          resolve({
            ok: false,
            status: options.rejectGzipStatus,
            code: options.rejectGzipStatus === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'INVALID_JSON'
          });
          return;
        }
        try {
          let decoded = rawBuf;
          if (enc === 'gzip' && rawBuf.length > 0) decoded = zlib.gunzipSync(rawBuf);
          const text = decoded.toString('utf8');
          resolve({ ok: true, body: text ? JSON.parse(text) : {} });
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });

  const broadcastSse = (eventName: string, data: unknown) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const target of Array.from(sseTargets)) {
      if (target.res.destroyed || !target.res.writable) {
        sseTargets.delete(target);
        continue;
      }
      if (target.gzip) {
        target.gzip.write(frame);
        target.gzip.flush(zlib.constants.Z_SYNC_FLUSH);
      } else {
        target.res.write(frame);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/api/v1/health') {
      sendJson(req, res, 200, {
        status: 'ok',
        service: 'numberone-bridge',
        viewer: 'bridge-main-viewer',
        version: '0.2.0',
        capabilities: {
          compression: options.advertiseCompression ?? true,
          compactViews: true
        },
        journal: { lastSeq: seqCounter },
        sse: { activeClients: sseTargets.size }
      });
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(req, res, 401, { error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/me') {
      sendJson(req, res, 200, {
        actor: {
          principalId: 'system:admin',
          displayName: 'Bridge Admin',
          isSystemAdmin: true,
          authMethod: 'admin_token'
        }
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/tenants') {
      sendJson(req, res, 200, { tenants: Array.from(tenants.values()) });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/tenants') {
      receivedPostEncodings.push(req.headers['content-encoding']);
      const parsed = await readJson(req);
      if (!parsed.ok) {
        sendJson(req, res, parsed.status, { error: { code: parsed.code, message: parsed.code } });
        return;
      }
      const tenant = {
        tenantId: `ten_${idCounter++}`,
        slug: parsed.body.slug,
        name: parsed.body.name,
        ownerId: parsed.body.ownerId ?? 'system:admin',
        status: 'active'
      };
      tenants.set(tenant.tenantId, tenant);
      sendJson(req, res, 201, { tenant });
      return;
    }

    const tenantGroupsMatch = /^\/api\/v1\/tenants\/([^/]+)\/groups$/.exec(pathname);
    if (tenantGroupsMatch) {
      const tenantId = decodeURIComponent(tenantGroupsMatch[1]!);
      if (method === 'GET') {
        sendJson(req, res, 200, {
          groups: Array.from(groups.values()).filter((g) => g.tenantId === tenantId)
        });
        return;
      }
      if (method === 'POST') {
        receivedPostEncodings.push(req.headers['content-encoding']);
        const parsed = await readJson(req);
        if (!parsed.ok) {
          sendJson(req, res, parsed.status, { error: { code: parsed.code, message: parsed.code } });
          return;
        }
        const group = {
          groupId: `grp_${idCounter++}`,
          tenantId,
          slug: parsed.body.slug,
          name: parsed.body.name,
          status: 'active'
        };
        groups.set(group.groupId, group);
        sendJson(req, res, 201, { group });
        return;
      }
    }

    if (method === 'GET' && pathname === '/api/v1/repos') {
      const tenantId = url.searchParams.get('tenantId');
      const list = Array.from(repos.values()).filter((r) => !tenantId || r.tenantId === tenantId);
      sendJson(req, res, 200, { repos: list });
      return;
    }

    const groupReposMatch = /^\/api\/v1\/groups\/([^/]+)\/repos$/.exec(pathname);
    if (groupReposMatch && method === 'POST') {
      receivedPostEncodings.push(req.headers['content-encoding']);
      const groupId = decodeURIComponent(groupReposMatch[1]!);
      const grp = groups.get(groupId);
      const parsed = await readJson(req);
      if (!parsed.ok) {
        sendJson(req, res, parsed.status, { error: { code: parsed.code, message: parsed.code } });
        return;
      }
      const repo = {
        repoId: `repo_${idCounter++}`,
        tenantId: grp.tenantId,
        groupId,
        slug: parsed.body.slug,
        name: parsed.body.name,
        workspaceId: parsed.body.workspaceId,
        status: 'active',
        seenIds: new Set<string>(),
        lastHash: '0'.repeat(64),
        metrics: {
          totalEvents: 0,
          lastSourceSeq: 0,
          chainIntegrity: 'empty',
          activityStatus: 'idle'
        }
      };
      repos.set(repo.repoId, repo);
      sendJson(req, res, 201, { repo });
      return;
    }

    const repoMatch = /^\/api\/v1\/repos\/([^/]+)$/.exec(pathname);
    if (repoMatch && method === 'GET') {
      const repo = repos.get(decodeURIComponent(repoMatch[1]!));
      if (!repo) {
        sendJson(req, res, 404, { error: { code: 'REPO_NOT_FOUND', message: 'Not found' } });
        return;
      }
      sendJson(req, res, 200, { repo });
      return;
    }

    const ingestMatch = /^\/api\/v1\/repos\/([^/]+)\/streams\/events$/.exec(pathname);
    if (ingestMatch && method === 'POST') {
      receivedPostEncodings.push(req.headers['content-encoding']);
      const repo = repos.get(decodeURIComponent(ingestMatch[1]!));
      const parsed = await readJson(req);
      if (!parsed.ok) {
        sendJson(req, res, parsed.status, { error: { code: parsed.code, message: parsed.code } });
        return;
      }
      const items = Array.isArray(parsed.body.events) ? parsed.body.events : [parsed.body];
      receivedIngestBatchCounts.push(items.length);
      let acceptedCount = 0;
      let duplicateCount = 0;
      for (const ev of items) {
        if (repo.seenIds.has(ev.id)) {
          duplicateCount += 1;
          continue;
        }
        repo.seenIds.add(ev.id);
        const okHash = computeN1Hash(ev) === ev.hash;
        if (ev.seq >= repo.metrics.lastSourceSeq) {
          repo.metrics.lastSourceSeq = ev.seq;
          repo.lastHash = ev.hash;
        }
        repo.metrics.totalEvents += 1;
        repo.metrics.chainIntegrity = okHash ? 'verified' : 'hash_mismatch';
        repo.metrics.activityStatus = 'hot';
        acceptedCount += 1;
        seqCounter += 1;
        broadcastSse('stream.growth', {
          bridgeSeq: seqCounter,
          streamEvent: { sourceEventId: ev.id, repoId: repo.repoId }
        });
      }
      sendJson(req, res, 202, { acceptedCount, duplicateCount });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/aggregations') {
      sendJson(req, res, 200, buildAggregated(options.inflateAggregationsBytes ?? 0));
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/sse') {
      const acceptEnc = String(req.headers['accept-encoding'] ?? '').toLowerCase();
      const headers: Record<string, string> = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      };
      let compressor: zlib.Gzip | zlib.Deflate | undefined;
      if (options.compressSse === 'gzip' && acceptEnc.includes('gzip')) {
        headers['Content-Encoding'] = 'gzip';
        compressor = zlib.createGzip();
      } else if (options.compressSse === 'deflate' && acceptEnc.includes('deflate')) {
        headers['Content-Encoding'] = 'deflate';
        compressor = zlib.createDeflate();
      }
      res.writeHead(200, headers);
      if (compressor) compressor.pipe(res);

      const target = { res, gzip: compressor };
      sseTargets.add(target);
      req.on('close', () => {
        sseTargets.delete(target);
        compressor?.destroy();
      });

      const snapPayload = {
        bridgeSeq: seqCounter,
        aggregated: buildAggregated(options.inflateSseSnapshotBytes ?? 0)
      };
      const frame = `event: snapshot\ndata: ${JSON.stringify(snapPayload)}\n\n`;
      if (compressor) {
        compressor.write(frame);
        compressor.flush(zlib.constants.Z_SYNC_FLUSH);
      } else {
        res.write(frame);
      }
      return;
    }

    sendJson(req, res, 404, { error: { code: 'NOT_FOUND', message: pathname } });
  });

  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    receivedPostEncodings,
    receivedIngestBatchCounts,
    receivedWireBytes
  };
}

describe('Remote Bridge stream compression, adaptive batching & large-payload scaling', () => {
  it('bounds env-configured limits and adaptively splits event batches without dropping oversized single events', () => {
    expect(getBridgeMaxResponseBytes({})).toBe(DEFAULT_BRIDGE_MAX_RESPONSE_BYTES);
    expect(getBridgeMaxBatchBytes({})).toBe(DEFAULT_BRIDGE_MAX_BATCH_BYTES);
    expect(getBridgeMaxResponseBytes({ N1_BRIDGE_MAX_RESPONSE_BYTES: '67108864' })).toBe(67_108_864);
    expect(getBridgeMaxBatchBytes({ N1_BRIDGE_MAX_BATCH_BYTES: '262144' })).toBe(262_144);

    const events = [
      { id: '1', payload: 'a'.repeat(1800) },
      { id: '2', payload: 'b'.repeat(1800) },
      { id: '3', payload: 'c'.repeat(12_000) }, // Exceeds 4096 byte budget alone — must stay intact
      { id: '4', payload: 'd'.repeat(1800) }
    ];
    const batches = splitEventBatchesBySize(events, 50, 4096);
    expect(batches.map((b) => b.map((e) => e.id))).toEqual([['1', '2'], ['3'], ['4']]);
  });

  it('compresses large event streams with gzip, splits adaptively, and handles >6 MiB compressed aggregations + >5.5 MiB compressed SSE snapshots', async () => {
    const ws = makeTempDir('n1-comp-ws-');
    const profileDir = makeTempDir('n1-comp-prof-');
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'big-payload-repo',
      tenant: 'comp-tenant',
      ownerId: 'user:tester',
      harness: 'antigravity',
      backfillGitCommits: 0
    });

    // Append ~2.2 MB raw across 22 events so adaptive byte-budget batching splits into multiple compressed requests
    const bigBlock = 'numberone-compressed-stream-payload-'.repeat(2800); // ~100 KB each
    for (let i = 0; i < 22; i++) {
      agent.store.append({
        type: 'chat.turn',
        actor: { kind: 'ai-agent', id: 'antigravity', name: 'Antigravity' },
        harness: 'antigravity',
        summary: `Large event #${i + 1}`,
        tags: ['large-stream'],
        payload: { content: bigBlock, idx: i + 1 }
      });
    }

    const bridge = await startCompressionTestBridge({
      compressResponses: 'br',
      compressSse: 'gzip',
      inflateAggregationsBytes: 6_200_000, // > 5 MB old readResponseTextBounded cap!
      inflateSseSnapshotBytes: 5_500_000 // > 4 MiB old SSE buffer cap!
    });

    const report = await verifyMultiProjectBridgeFlow({
      bridgeUrl: bridge.url,
      token: bridge.token,
      allowPrivateHosts: true,
      profileDir,
      workspaces: [ws],
      liveProbe: true
    });

    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.bridgeHealth?.compressionSupported).toBe(true);
    expect(report.sseSnapshotVerified).toBe(true);
    expect(report.liveProbeVerified).toBe(true);
    expect(report.projects[0]?.inAggregations).toBe(true);
    expect(report.projects[0]?.inSseSnapshot).toBe(true);
    expect(report.projects[0]?.liveProbeReceivedViaSse).toBe(true);
    expect(report.projects[0]?.remoteChainIntegrity).toBe('verified');

    // Verify gzip compression was used on POST /streams/events and batching split >1.5 MB across >= 2 batches
    expect(bridge.receivedPostEncodings).toContain('gzip');
    expect(bridge.receivedIngestBatchCounts.length).toBeGreaterThanOrEqual(2);
    // Wire bytes for each ~1.4 MB raw batch should be tiny (<100 KB gzipped)
    const maxWire = Math.max(...bridge.receivedWireBytes);
    expect(maxWire).toBeLessThan(100_000);
  });

  it('transparently falls back to uncompressed POST when talking to a legacy Bridge returning 415 or 400 INVALID_JSON', async () => {
    for (const rejectCode of [415, 400] as const) {
      const ws = makeTempDir(`n1-legacy-${rejectCode}-`);
      const profileDir = makeTempDir(`n1-legacy-prof-${rejectCode}-`);
      const agent = new NumberOneAgent(ws);
      agent.attach({
        workspaceName: `legacy-repo-${rejectCode}`,
        tenant: 'legacy-tenant',
        ownerId: 'user:tester',
        harness: 'antigravity',
        backfillGitCommits: 0
      });
      agent.store.append({
        type: 'chat.turn',
        actor: { kind: 'ai-agent', id: 'antigravity', name: 'Antigravity' },
        harness: 'antigravity',
        summary: 'Payload large enough to trigger gzip attempt',
        payload: { content: 'legacy-fallback-'.repeat(200) }
      });

      const bridge = await startCompressionTestBridge({
        advertiseCompression: true,
        rejectGzipStatus: rejectCode,
        compressResponses: false,
        compressSse: false
      });

      const pushRes = await pushWorkspaceToRemoteBridge(ws, {
        bridgeUrl: bridge.url,
        token: bridge.token,
        allowPrivateHosts: true,
        profileDir
      });

      expect(pushRes.ok).toBe(true);
      expect(pushRes.remoteTotalEvents).toBe(pushRes.localEventsTotal);
      expect(pushRes.remoteChainIntegrity).toBe('verified');
      // Must have attempted gzip once, then transparently retried uncompressed
      expect(bridge.receivedPostEncodings).toContain('gzip');
      expect(bridge.receivedPostEncodings).toContain(undefined);
    }
  });

  it('skips outbound gzip when legacy Bridge /api/v1/health does not advertise compression capability', async () => {
    const ws = makeTempDir('n1-legacy-noadv-');
    const profileDir = makeTempDir('n1-legacy-noadv-prof-');
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'legacy-no-adv',
      tenant: 'legacy-tenant',
      ownerId: 'user:tester',
      harness: 'antigravity',
      backfillGitCommits: 0
    });
    agent.store.append({
      type: 'chat.turn',
      actor: { kind: 'ai-agent', id: 'antigravity', name: 'Antigravity' },
      harness: 'antigravity',
      summary: 'Large event targeting legacy Bridge without compression capability',
      payload: { content: 'legacy-uncompressed-'.repeat(200) }
    });

    const bridge = await startCompressionTestBridge({
      advertiseCompression: false,
      compressResponses: false,
      compressSse: false
    });

    const pushRes = await pushWorkspaceToRemoteBridge(ws, {
      bridgeUrl: bridge.url,
      token: bridge.token,
      allowPrivateHosts: true,
      profileDir
    });

    expect(pushRes.ok).toBe(true);
    expect(pushRes.remoteTotalEvents).toBe(pushRes.localEventsTotal);
    expect(bridge.receivedPostEncodings).not.toContain('gzip');
  });
});
