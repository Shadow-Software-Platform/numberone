import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http, { IncomingMessage, Server, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRemoteBridgeWhoami,
  listSavedBridgeCredentials,
  loginToRemoteBridge,
  logoutFromRemoteBridge,
  normalizeBridgeCredentialUrl,
  readBridgeCredentials,
  removeBridgeCredential,
  resolveStoredBridgeAuth,
  saveBridgeCredential
} from '../src/bridge/credentials.js';
import { verifyMultiProjectBridgeFlow } from '../src/bridge/remote-bridge-sync.js';
import { ContinuousLessonConsumer } from '../src/core/lesson-consumer.js';
import { NumberOneAgent } from '../src/harness/number-one.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockBridgeHarness {
  url: string;
  validTokens: Map<string, { tokenId: string; principalId: string; displayName: string; isSystemAdmin: boolean }>;
  revokedTokenIds: string[];
  approveUserCode: (code: string, label?: string) => void;
  denyUserCode: (code: string) => void;
  ingestedEventsCount: () => number;
}

async function startMockBridgeServer(): Promise<MockBridgeHarness> {
  const validTokens = new Map<
    string,
    { tokenId: string; principalId: string; displayName: string; isSystemAdmin: boolean }
  >();
  validTokens.set('n1b_direct_valid_token', {
    tokenId: 'tok_direct_1',
    principalId: 'user:onimurasame@gmail.com',
    displayName: 'Oni',
    isSystemAdmin: true
  });

  const revokedTokenIds: string[] = [];
  const pendingCli = new Map<
    string,
    {
      requestId: string;
      pollSecret: string;
      userCode: string;
      label: string;
      status: 'pending' | 'approved' | 'denied' | 'consumed';
      token?: string;
      tokenId?: string;
    }
  >();
  const codeToReqId = new Map<string, string>();
  const tenants = new Map<string, { tenantId: string; slug: string; name: string; ownerId: string; status: string }>();
  const groups = new Map<string, { groupId: string; tenantId: string; slug: string; name: string; status: string }>();
  const repos = new Map<
    string,
    {
      repoId: string;
      tenantId: string;
      groupId: string;
      slug: string;
      name: string;
      workspaceId?: string;
      status: string;
      events: Array<Record<string, unknown>>;
    }
  >();
  let tokenCounter = 1;
  let totalIngested = 0;

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const json = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(json);
  };

  let baseUrl = '';
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && u.pathname === '/api/v1/health') {
      send(res, 200, {
        status: 'ok',
        service: 'numberone-bridge',
        version: '0.2.0',
        journal: { lastSeq: totalIngested + 1 },
        sse: { activeClients: 0 }
      });
      return;
    }

    if (method === 'POST' && u.pathname === '/api/v1/auth/cli/start') {
      const body = await readJson(req);
      const reqId = `cliauth_req_${tokenCounter++}`;
      const pollSecret = `secret_${reqId}`;
      const userCode = `AB${String(10 + tokenCounter).slice(-2)}-CD34`;
      const label = typeof body.label === 'string' && body.label ? body.label : 'numberone-cli:test';
      pendingCli.set(reqId, { requestId: reqId, pollSecret, userCode, label, status: 'pending' });
      codeToReqId.set(userCode, reqId);
      send(res, 201, {
        requestId: reqId,
        pollSecret,
        userCode,
        verificationUrl: `${baseUrl}/?cliAuth=${encodeURIComponent(userCode)}`,
        label,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        expiresInSeconds: 600,
        pollIntervalMs: 50
      });
      return;
    }

    if (method === 'POST' && u.pathname === '/api/v1/auth/cli/poll') {
      const body = await readJson(req);
      const entry = pendingCli.get(String(body.requestId ?? ''));
      if (!entry) {
        send(res, 404, { error: { code: 'CLI_AUTH_NOT_FOUND', message: 'Not found' } });
        return;
      }
      if (String(body.pollSecret ?? '') !== entry.pollSecret) {
        send(res, 401, { error: { code: 'INVALID_POLL_SECRET', message: 'Invalid secret' } });
        return;
      }
      if (entry.status === 'pending') {
        send(res, 202, { status: 'pending', userCode: entry.userCode, pollIntervalMs: 50 });
        return;
      }
      if (entry.status === 'denied') {
        send(res, 403, { status: 'denied', error: { code: 'CLI_AUTH_DENIED', message: 'Denied' } });
        return;
      }
      if (entry.status === 'approved' && entry.token && entry.tokenId) {
        const tok = entry.token;
        const tokId = entry.tokenId;
        delete entry.token;
        entry.status = 'consumed';
        send(res, 200, {
          status: 'approved',
          userCode: entry.userCode,
          token: tok,
          tokenId: tokId,
          prefix: tok.slice(0, 12),
          label: entry.label,
          actor: {
            principalId: 'user:onimurasame@gmail.com',
            displayName: 'Oni',
            email: 'onimurasame@gmail.com',
            isSystemAdmin: true,
            authMethod: 'google_oauth'
          }
        });
        return;
      }
      send(res, 410, { status: 'consumed', error: { code: 'CLI_AUTH_CONSUMED', message: 'Consumed' } });
      return;
    }

    if (method === 'POST' && u.pathname === '/api/v1/auth/cli/exchange') {
      const body = await readJson(req);
      const isKeyOk = body.deviceKey === 'n1b_dkey_valid_portable_key';
      const isPwOk = body.email === 'onimurasame@gmail.com' && body.password === 'local-secret-pw';
      if (!isKeyOk && !isPwOk) {
        send(res, 401, { error: { code: 'INVALID_CREDENTIALS', message: 'Invalid credentials' } });
        return;
      }
      const tokenId = `tok_ex_${tokenCounter++}`;
      const token = `n1b_exchanged_${tokenId}`;
      const actor = {
        principalId: 'user:onimurasame@gmail.com',
        displayName: 'Oni',
        email: 'onimurasame@gmail.com',
        isSystemAdmin: true,
        authMethod: isKeyOk ? 'device_key' : 'local_password'
      };
      validTokens.set(token, {
        tokenId,
        principalId: actor.principalId,
        displayName: actor.displayName,
        isSystemAdmin: true
      });
      send(res, 201, {
        token,
        tokenId,
        prefix: token.slice(0, 12),
        label: typeof body.label === 'string' ? body.label : 'n1-cli',
        actor
      });
      return;
    }

    // Authenticated routes require valid Bearer token
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const tokenInfo = validTokens.get(bearer);
    if (!tokenInfo) {
      send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } });
      return;
    }

    if (method === 'GET' && u.pathname === '/api/v1/me') {
      send(res, 200, {
        actor: {
          principalId: tokenInfo.principalId,
          displayName: tokenInfo.displayName,
          email: 'onimurasame@gmail.com',
          isSystemAdmin: tokenInfo.isSystemAdmin,
          authMethod: 'api_token'
        }
      });
      return;
    }

    if (method === 'DELETE' && u.pathname.startsWith('/api/v1/tokens/')) {
      const tokId = decodeURIComponent(u.pathname.slice('/api/v1/tokens/'.length));
      revokedTokenIds.push(tokId);
      for (const [k, v] of validTokens.entries()) {
        if (v.tokenId === tokId) validTokens.delete(k);
      }
      send(res, 200, { tokenId: tokId, revoked: true });
      return;
    }

    if (method === 'GET' && u.pathname === '/api/v1/tenants') {
      send(res, 200, { tenants: Array.from(tenants.values()) });
      return;
    }
    if (method === 'POST' && u.pathname === '/api/v1/tenants') {
      const body = await readJson(req);
      const t = {
        tenantId: `ten_${tenants.size + 1}`,
        slug: String(body.slug),
        name: String(body.name),
        ownerId: String(body.ownerId ?? tokenInfo.principalId),
        status: 'active'
      };
      tenants.set(t.tenantId, t);
      send(res, 201, { tenant: t });
      return;
    }
    if (method === 'GET' && /^\/api\/v1\/tenants\/[^/]+\/groups$/.test(u.pathname)) {
      const tid = decodeURIComponent(u.pathname.split('/')[4]!);
      send(res, 200, { groups: Array.from(groups.values()).filter((g) => g.tenantId === tid) });
      return;
    }
    if (method === 'POST' && /^\/api\/v1\/tenants\/[^/]+\/groups$/.test(u.pathname)) {
      const tid = decodeURIComponent(u.pathname.split('/')[4]!);
      const body = await readJson(req);
      const g = {
        groupId: `grp_${groups.size + 1}`,
        tenantId: tid,
        slug: String(body.slug),
        name: String(body.name),
        status: 'active'
      };
      groups.set(g.groupId, g);
      send(res, 201, { group: g });
      return;
    }
    if (method === 'GET' && u.pathname === '/api/v1/repos') {
      const tid = u.searchParams.get('tenantId');
      const list = Array.from(repos.values()).filter((r) => !tid || r.tenantId === tid);
      send(res, 200, {
        repos: list.map((r) => ({
          ...r,
          metrics: { totalEvents: r.events.length, lastSourceSeq: r.events.length, chainIntegrity: 'verified' }
        }))
      });
      return;
    }
    if (method === 'POST' && /^\/api\/v1\/groups\/[^/]+\/repos$/.test(u.pathname)) {
      const gid = decodeURIComponent(u.pathname.split('/')[4]!);
      const grp = groups.get(gid);
      const body = await readJson(req);
      const r = {
        repoId: `rep_${repos.size + 1}`,
        tenantId: grp?.tenantId ?? 'ten_1',
        groupId: gid,
        slug: String(body.slug),
        name: String(body.name),
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
        status: 'active',
        events: [] as Array<Record<string, unknown>>
      };
      repos.set(r.repoId, r);
      send(res, 201, { repo: r });
      return;
    }
    if (method === 'POST' && /^\/api\/v1\/repos\/[^/]+\/streams\/events$/.test(u.pathname)) {
      const rid = decodeURIComponent(u.pathname.split('/')[4]!);
      const repo = repos.get(rid);
      const body = await readJson(req);
      const evs = Array.isArray(body.events) ? (body.events as Array<Record<string, unknown>>) : [body];
      if (repo) repo.events.push(...evs);
      totalIngested += evs.length;
      send(res, 202, { acceptedCount: evs.length, duplicateCount: 0 });
      return;
    }
    if (method === 'GET' && /^\/api\/v1\/repos\/[^/]+$/.test(u.pathname)) {
      const rid = decodeURIComponent(u.pathname.split('/')[4]!);
      const repo = repos.get(rid);
      if (!repo) {
        send(res, 404, { error: { code: 'NOT_FOUND', message: 'Repo not found' } });
        return;
      }
      send(res, 200, {
        repo: {
          ...repo,
          metrics: {
            totalEvents: repo.events.length,
            lastSourceSeq: repo.events.length,
            chainIntegrity: 'verified',
            activityStatus: 'live'
          }
        }
      });
      return;
    }
    if (method === 'GET' && u.pathname === '/api/v1/aggregations') {
      send(res, 200, {
        buckets: [
          {
            key: 'all',
            streams: Array.from(repos.values()).map((r) => ({ repoId: r.repoId }))
          }
        ]
      });
      return;
    }
    if (method === 'GET' && u.pathname === '/api/v1/events') {
      send(res, 200, {
        events: [
          {
            seq: 1,
            globalSeq: 1,
            id: 'bev_01',
            type: 'stream.event.ingested',
            timestamp: new Date().toISOString(),
            payload: {
              sourceType: 'lesson.captured',
              sourceEventId: '01JREMOTELESSON00000000001',
              sourceSeq: 1,
              summary: 'Lesson: Use n1 bridge login to avoid manual Bridge tokens',
              tags: ['bridge-auth', 'credentials']
            }
          }
        ]
      });
      return;
    }
    if (method === 'GET' && u.pathname === '/api/v1/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      const snap = {
        bridgeSeq: totalIngested + 1,
        aggregated: {
          buckets: [
            {
              streams: Array.from(repos.values()).map((r) => ({ repoId: r.repoId }))
            }
          ]
        }
      };
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      return;
    }

    send(res, 404, { error: { code: 'NOT_FOUND', message: `Unhandled ${method} ${u.pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  activeServers.push(server);
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    validTokens,
    revokedTokenIds,
    approveUserCode: (code: string, label?: string) => {
      const reqId = codeToReqId.get(code);
      if (!reqId) throw new Error(`Unknown userCode ${code}`);
      const entry = pendingCli.get(reqId)!;
      const tokenId = `tok_browser_${tokenCounter++}`;
      const token = `n1b_browser_${tokenId}`;
      entry.status = 'approved';
      entry.token = token;
      entry.tokenId = tokenId;
      if (label) entry.label = label;
      validTokens.set(token, {
        tokenId,
        principalId: 'user:onimurasame@gmail.com',
        displayName: 'Oni',
        isSystemAdmin: true
      });
    },
    denyUserCode: (code: string) => {
      const reqId = codeToReqId.get(code);
      if (!reqId) throw new Error(`Unknown userCode ${code}`);
      pendingCli.get(reqId)!.status = 'denied';
    },
    ingestedEventsCount: () => totalIngested
  };
}

describe('Persistent Bridge Credentials (~/.numberone/credentials.json) & n1 bridge login/whoami/logout', () => {
  it('stores 0600 credentials atomically, rejects symlinks, redacts listings, and scopes saved allowPrivateHosts strictly to exact logged-in URL', () => {
    expect(normalizeBridgeCredentialUrl('http://192.168.1.171:8080///')).toBe('http://192.168.1.171:8080');
    expect(normalizeBridgeCredentialUrl('https://bridge.corp.io:443/api/')).toBe('https://bridge.corp.io/api');
    expect(normalizeBridgeCredentialUrl('http://user:pass@127.0.0.1:8080')).toBeNull();

    const profileDir = makeTempDir('n1-creds-unit-');
    const saved = saveBridgeCredential(
      {
        bridgeUrl: 'http://192.168.1.171:8080/',
        token: 'n1b_secret_unit_token_12345',
        tokenId: 'tok_unit_1',
        label: 'n1-cli:laptop',
        principalId: 'user:onimurasame@gmail.com',
        displayName: 'Oni',
        email: 'onimurasame@gmail.com',
        isSystemAdmin: true,
        allowPrivateHosts: true
      },
      { profileDir }
    );
    expect(saved.isDefault).toBe(true);
    if (process.platform !== 'win32') {
      const st = fs.statSync(saved.filePath);
      expect(st.mode & 0o777).toBe(0o600);
    }

    // Listing must never expose raw token
    const listed = listSavedBridgeCredentials({ profileDir });
    expect(listed.defaultBridgeUrl).toBe('http://192.168.1.171:8080');
    expect(listed.entries).toHaveLength(1);
    expect('token' in listed.entries[0]!).toBe(false);

    // Exact URL matches saved credential AND host-scoped allowPrivateHosts
    const matched = resolveStoredBridgeAuth({
      bridgeUrl: 'http://192.168.1.171:8080/',
      profileDir,
      env: {}
    });
    expect(matched.source).toBe('credentials');
    expect(matched.token).toBe('n1b_secret_unit_token_12345');
    expect(matched.allowPrivateHosts).toBe(true);

    // SSRF guard: DIFFERENT private URL MUST NOT inherit allowPrivateHosts or token!
    const otherPrivate = resolveStoredBridgeAuth({
      bridgeUrl: 'http://169.254.169.254',
      profileDir,
      env: {}
    });
    expect(otherPrivate.source).toBe('none');
    expect(otherPrivate.token).toBeUndefined();
    expect(otherPrivate.allowPrivateHosts).toBe(false);

    // Precedence: explicit > env > credentials
    const fromEnv = resolveStoredBridgeAuth({
      bridgeUrl: 'http://192.168.1.171:8080',
      profileDir,
      env: { N1_BRIDGE_TOKEN: 'n1b_from_env' }
    });
    expect(fromEnv.source).toBe('env');
    expect(fromEnv.token).toBe('n1b_from_env');

    const fromExplicit = resolveStoredBridgeAuth({
      bridgeUrl: 'http://192.168.1.171:8080',
      token: 'n1b_explicit',
      profileDir,
      env: { N1_BRIDGE_TOKEN: 'n1b_from_env' }
    });
    expect(fromExplicit.source).toBe('explicit');
    expect(fromExplicit.token).toBe('n1b_explicit');

    // Symlink attack refusal
    const symDir = makeTempDir('n1-creds-sym-');
    const target = path.join(symDir, 'outside.json');
    fs.writeFileSync(target, '{}', 'utf8');
    fs.symlinkSync(target, path.join(symDir, 'credentials.json'));
    expect(readBridgeCredentials({ profileDir: symDir })).toBeNull();
    expect(() =>
      saveBridgeCredential(
        { bridgeUrl: 'http://127.0.0.1:8080', token: 'n1b_fail' },
        { profileDir: symDir }
      )
    ).toThrow(/symlink/i);

    const removed = removeBridgeCredential('http://192.168.1.171:8080', { profileDir });
    expect(removed.removed).toHaveLength(1);
    expect(readBridgeCredentials({ profileDir })?.bridges).toEqual({});
  });

  it('completes interactive browser device-code login, pushes workspaces & consumes remote lessons with ZERO --token, and revokes on logout', async () => {
    const mock = await startMockBridgeServer();
    const profileDir = makeTempDir('n1-flow-prof-');
    const wsDir = makeTempDir('n1-flow-ws-');

    const agent = new NumberOneAgent(wsDir);
    agent.attach({
      tenant: 'shadow-platform',
      categories: ['core-platform'],
      primaryCategory: 'core-platform',
      installHooks: false,
      installShims: false
    });

    // 1. Interactive browser login flow (user approves in browser using Google OAuth / Local Auth)
    const loginRes = await loginToRemoteBridge({
      bridgeUrl: mock.url,
      allowPrivateHosts: true,
      noBrowser: true,
      profileDir,
      env: {},
      onVerificationPrompt: ({ userCode, verificationUrl }) => {
        expect(verificationUrl).toContain(`?cliAuth=${encodeURIComponent(userCode)}`);
        setTimeout(() => mock.approveUserCode(userCode, 'n1-cli:devbox'), 30);
      }
    });
    expect(loginRes.principalId).toBe('user:onimurasame@gmail.com');
    expect(loginRes.isSystemAdmin).toBe(true);
    expect(loginRes.authMethod).toBe('cli_browser_google_oauth');
    expect(loginRes.tokenId).toMatch(/^tok_browser_/);

    // 2. Push & verify flow with ZERO --token, ZERO N1_BRIDGE_TOKEN, ZERO --bridge-url, ZERO --allow-private-hosts!
    const origUrl = process.env.N1_BRIDGE_URL;
    const origTok = process.env.N1_BRIDGE_TOKEN;
    const origPriv = process.env.N1_ALLOW_PRIVATE_HOSTS;
    delete process.env.N1_BRIDGE_URL;
    delete process.env.N1_BRIDGE_TOKEN;
    delete process.env.N1_ALLOW_PRIVATE_HOSTS;
    try {
      const report = await verifyMultiProjectBridgeFlow({
        workspaces: [wsDir],
        profileDir
      });
      expect(report.ok).toBe(true);
      expect(report.bridgeUrl).toBe(mock.url);
      expect(report.actor?.principalId).toBe('user:onimurasame@gmail.com');
      expect(report.syncedProjectsCount).toBe(1);
      expect(mock.ingestedEventsCount()).toBeGreaterThan(0);

      // 3. ContinuousLessonConsumer consumes lessons from remote Bridge automatically using saved credentials!
      const consumer = new ContinuousLessonConsumer(agent.store, agent.replayEngine);
      await consumer.start({
        profileDir,
        remoteBridge: { bridgeUrl: mock.url }
      });
      const consumed = consumer.getConsumedLessons();
      expect(consumed.some((l) => l.title.includes('n1 bridge login'))).toBe(true);
      consumer.stop();
    } finally {
      if (origUrl !== undefined) process.env.N1_BRIDGE_URL = origUrl;
      if (origTok !== undefined) process.env.N1_BRIDGE_TOKEN = origTok;
      if (origPriv !== undefined) process.env.N1_ALLOW_PRIVATE_HOSTS = origPriv;
    }

    // 4. Whoami verifies live session cleanly
    const whoami = await checkRemoteBridgeWhoami({ profileDir, env: {} });
    expect(whoami.authenticated).toBe(true);
    expect(whoami.authSource).toBe('credentials');
    expect(whoami.actor?.isSystemAdmin).toBe(true);

    // 5. Logout removes local credentials AND revokes the minted token on Bridge
    const logout = await logoutFromRemoteBridge({ profileDir, env: {} });
    expect(logout.removedBridges).toEqual([mock.url]);
    expect(logout.revokedTokenIds).toEqual([loginRes.tokenId]);
    expect(mock.revokedTokenIds).toContain(loginRes.tokenId);
  });

  it('executes compiled n1 CLI E2E: bridge login (--key-file & --token) -> whoami -> push (no --token!) -> doctor -> logout', async () => {
    const mock = await startMockBridgeServer();
    const profileDir = makeTempDir('n1-cli-e2e-prof-');
    const wsDir = makeTempDir('n1-cli-e2e-ws-');
    const cliDist = path.resolve(process.cwd(), 'dist/cli.js');

    const agent = new NumberOneAgent(wsDir);
    agent.attach({
      tenant: 'shadow-platform',
      categories: ['core-platform'],
      primaryCategory: 'core-platform',
      installHooks: false,
      installShims: false
    });

    const keyFile = path.join(profileDir, 'my-device.n1b-device-key.json');
    fs.writeFileSync(
      keyFile,
      JSON.stringify({ schemaVersion: 1, deviceKey: 'n1b_dkey_valid_portable_key' }),
      { mode: 0o600 }
    );

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, N1_PROFILE_DIR: profileDir };
    delete cleanEnv.N1_BRIDGE_TOKEN;
    delete cleanEnv.N1_BRIDGE_URL;
    delete cleanEnv.N1_ALLOW_PRIVATE_HOSTS;

    // 1. Login via portable Device Security Key file (zero manual Bearer token, zero browser!)
    const loginOut = await execFileAsync(
      process.execPath,
      [
        cliDist,
        'bridge',
        'login',
        '--bridge-url',
        mock.url,
        '--allow-private-hosts',
        '--key-file',
        keyFile,
        '--json'
      ],
      { env: cleanEnv }
    );
    const loginJson = JSON.parse(loginOut.stdout) as {
      principalId: string;
      tokenId: string;
      authMethod: string;
    };
    expect(loginJson.principalId).toBe('user:onimurasame@gmail.com');
    expect(loginJson.authMethod).toBe('cli_device_key');
    expect(loginJson.tokenId).toMatch(/^tok_ex_/);

    // 2. n1 bridge whoami --json (zero flags!)
    const whoamiOut = await execFileAsync(
      process.execPath,
      [cliDist, 'bridge', 'whoami', '--json'],
      { env: cleanEnv }
    );
    const whoamiJson = JSON.parse(whoamiOut.stdout) as {
      authenticated: boolean;
      authSource: string;
      targetBridgeUrl: string;
    };
    expect(whoamiJson.authenticated).toBe(true);
    expect(whoamiJson.authSource).toBe('credentials');
    expect(whoamiJson.targetBridgeUrl).toBe(mock.url);

    // 3. n1 bridge push --workspace wsDir --json (ZERO --token, ZERO --bridge-url, ZERO --allow-private-hosts!)
    const pushOut = await execFileAsync(
      process.execPath,
      [cliDist, 'bridge', 'push', '--workspace', wsDir, '--json'],
      { env: cleanEnv }
    );
    const pushJson = JSON.parse(pushOut.stdout) as { ok: boolean; syncedProjectsCount: number };
    expect(pushJson.ok).toBe(true);
    expect(pushJson.syncedProjectsCount).toBe(1);

    // 4. n1 doctor --json reports savedBridgeCredentials without leaking raw token
    const doctorOut = await execFileAsync(
      process.execPath,
      [cliDist, 'doctor', '--workspace', wsDir, '--json'],
      { env: cleanEnv }
    );
    expect(doctorOut.stdout).not.toContain('n1b_exchanged_');
    const doctorJson = JSON.parse(doctorOut.stdout) as {
      savedBridgeCredentials: { savedCount: number; defaultBridgeUrl: string };
    };
    expect(doctorJson.savedBridgeCredentials.savedCount).toBe(1);
    expect(doctorJson.savedBridgeCredentials.defaultBridgeUrl).toBe(mock.url);

    // 5. n1 bridge logout --json removes local credentials and revokes token remotely
    const logoutOut = await execFileAsync(
      process.execPath,
      [cliDist, 'bridge', 'logout', '--json'],
      { env: cleanEnv }
    );
    const logoutJson = JSON.parse(logoutOut.stdout) as {
      removedBridges: string[];
      revokedTokenIds: string[];
    };
    expect(logoutJson.removedBridges).toEqual([mock.url]);
    expect(logoutJson.revokedTokenIds).toEqual([loginJson.tokenId]);
  });
});
