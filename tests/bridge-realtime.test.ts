import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BridgeClient,
  BridgeEnvelope,
  compareSemver,
  getInstalledNumberOneVersion,
  isNewerVersion,
  NumberOneAgent,
  parseSemver,
  StreamBridge
} from '../src/index.js';

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');
const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function createTempWorkspace(prefix = 'n1-bridge-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliCmd(
  ws: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args, '--workspace', ws], {
      cwd: ws,
      encoding: 'utf8',
      env: { ...process.env, ...(extraEnv ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: unknown; stderr?: unknown };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? '')
    };
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  stepMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore cleanup failures
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Real-Time Bridge — Multi-Harness Lesson & Number One Release Propagation (Zero Mocks)', () => {
  it('validates SemVer 2.0.0 ordering, prerelease precedence, and rejects malformed versions', () => {
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('1.2.0', '1.2.0-rc.1')).toBe(1);
    expect(compareSemver('1.2.0-rc.2', '1.2.0-rc.1')).toBe(1);
    expect(compareSemver('1.2.0-rc.10', '1.2.0-rc.2')).toBe(1);
    expect(compareSemver('v1.2.0+build.42', '1.2.0')).toBe(0);
    expect(isNewerVersion('2.0.0-rc.1', '1.1.0', { includePrereleases: false })).toBe(false);
    expect(isNewerVersion('2.0.0-rc.1', '1.1.0', { includePrereleases: true })).toBe(true);
    expect(isNewerVersion('1.1.0', '1.1.0')).toBe(false);
    expect(parseSemver('1.2.0-01')).toBeNull();
    expect(parseSemver('1.2.0; rm -rf /')).toBeNull();
  });

  it('propagates lessons in real time to ALL connected harnesses (in-process, Unix socket, HTTP SSE, direct) plus live feed files', async () => {
    const ws = createTempWorkspace();
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const bridge = agent.createBridge({
      enableSocket: true,
      http: { enabled: true, host: '127.0.0.1', port: 0 },
      pollIntervalMs: 40,
      syncLiveFeed: true
    });
    cleanups.push(() => bridge.stop());
    const status = await bridge.start();
    expect(status.running).toBe(true);
    expect(status.socketPath).toBeTruthy();
    expect(status.httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Verify Unix socket has owner-only 0o600 permissions on POSIX
    if (process.platform !== 'win32' && status.socketPath) {
      const mode = fs.lstatSync(status.socketPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const inProcReceived: BridgeEnvelope[] = [];
    const socketReceived: BridgeEnvelope[] = [];
    const sseReceived: BridgeEnvelope[] = [];
    const directReceived: BridgeEnvelope[] = [];

    // 1. In-process harness (Claude Code)
    const sub1 = bridge.subscribe(
      { harness: 'claude-code', topics: ['lessons', 'updates'] },
      (env) => inProcReceived.push(env)
    );
    cleanups.push(() => sub1.unsubscribe());

    // 2. Real Unix domain socket harness (Cursor)
    const sockClient = agent.createBridgeClient({
      harness: 'cursor',
      mode: 'socket',
      topics: ['lessons', 'updates'],
      onEnvelope: (env) => socketReceived.push(env)
    });
    cleanups.push(() => sockClient.disconnect());
    const sockConn = await sockClient.connect();
    expect(sockConn.mode).toBe('socket');

    // 3. Real HTTP SSE harness (Antigravity)
    const sseClient = agent.createBridgeClient({
      harness: 'antigravity',
      mode: 'sse',
      httpUrl: status.httpUrl!,
      allowPrivateHosts: true,
      topics: ['lessons', 'updates'],
      onEnvelope: (env) => sseReceived.push(env)
    });
    cleanups.push(() => sseClient.disconnect());
    const sseConn = await sseClient.connect();
    expect(sseConn.mode).toBe('sse');

    // 4. Zero-daemon direct stream tailer harness (Codex)
    const directClient = agent.createBridgeClient({
      harness: 'codex',
      mode: 'direct',
      pollIntervalMs: 40,
      topics: ['lessons', 'updates'],
      onEnvelope: (env) => directReceived.push(env)
    });
    cleanups.push(() => directClient.disconnect());
    const directConn = await directClient.connect();
    expect(directConn.mode).toBe('direct');

    // Verify bridge status reports all 4 live harnesses
    const liveStatus = bridge.getStatus();
    const harnessNames = liveStatus.connectedHarnesses.map((h) => h.harness);
    expect(harnessNames).toEqual(
      expect.arrayContaining(['claude-code', 'cursor', 'antigravity', 'codex'])
    );

    // Produce lesson #1 in-process
    const lesson1Ev = agent.captureLesson({
      title: 'Pin SQLite busy_timeout to avoid lock contention',
      problem: 'Parallel workers hit SQLITE_BUSY',
      rootCause: 'Default 0ms busy timeout',
      resolution: 'Set PRAGMA busy_timeout=5000 on connection open',
      preventionRule: 'Always configure WAL mode and 5000ms busy_timeout',
      failedApproaches: ['unbounded setTimeout retry loop'],
      affectedPaths: ['src/db.ts'],
      tags: ['sqlite', 'concurrency'],
      severity: 'high',
      harness: 'claude-code'
    });

    // Produce lesson #2 from a completely separate OS process (`n1 lesson`)!
    const cliRes = runCliCmd(ws, [
      'lesson',
      '--title',
      'Always fsync atomic writes before rename',
      '--problem',
      'Power loss left 0-byte metadata file',
      '--root-cause',
      'Skipped fsyncSync prior to renameSync',
      '--resolution',
      'Use atomicWriteFileSync helper',
      '--prevention',
      'Never write metadata files with fs.writeFileSync directly',
      '--paths',
      'src/storage.ts',
      '--severity',
      'critical',
      '--harness',
      'terminal'
    ]);
    expect(cliRes.status).toBe(0);

    // Wait for ALL 4 harnesses to receive BOTH lessons in real time!
    await waitFor(
      () =>
        inProcReceived.length >= 2 &&
        socketReceived.length >= 2 &&
        sseReceived.length >= 2 &&
        directReceived.length >= 2,
      5000
    );

    for (const received of [inProcReceived, socketReceived, sseReceived, directReceived]) {
      expect(received).toHaveLength(2);
      expect(received[0]!.topic).toBe('lessons');
      expect(received[0]!.lessonAction).toBe('captured');
      expect(received[0]!.eventId).toBe(lesson1Ev.id);
      expect(received[0]!.lesson?.title).toBe('Pin SQLite busy_timeout to avoid lock contention');
      expect(received[0]!.lesson?.preventionRule).toContain('5000ms busy_timeout');
      expect(received[1]!.topic).toBe('lessons');
      expect(received[1]!.lesson?.title).toBe('Always fsync atomic writes before rename');
      expect(received[1]!.lesson?.severity).toBe('critical');
    }

    // Verify atomic live feed files for file-reading harnesses (0o600 permissions)
    const feedPaths = bridge.getStatus().liveFeedPaths;
    const liveLessons = JSON.parse(fs.readFileSync(feedPaths.lessonsJson, 'utf8')) as {
      lessonCount: number;
      lessons: Array<{ title: string }>;
    };
    expect(liveLessons.lessonCount).toBe(2);
    expect(liveLessons.lessons.map((l) => l.title)).toContain(
      'Always fsync atomic writes before rename'
    );
    const feedMd = fs.readFileSync(feedPaths.feedMarkdown, 'utf8');
    expect(feedMd).toContain('Pin SQLite busy_timeout to avoid lock contention');
    expect(feedMd).toContain('Always fsync atomic writes before rename');
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(feedPaths.lessonsJson).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(feedPaths.feedMarkdown).mode & 0o777).toBe(0o600);
    }

    // Verify catch-up replay with sinceSeq delivers missed lessons cleanly with zero duplicates
    const lateReceived: BridgeEnvelope[] = [];
    const lateClient = agent.createBridgeClient({
      harness: 'windsurf-reconnected',
      mode: 'socket',
      sinceSeq: lesson1Ev.seq - 1,
      topics: ['lessons'],
      onEnvelope: (env) => lateReceived.push(env)
    });
    cleanups.push(() => lateClient.disconnect());
    await lateClient.connect();
    await waitFor(() => lateReceived.length >= 2, 3000);
    expect(lateReceived.map((e) => e.lesson?.title)).toEqual([
      'Pin SQLite busy_timeout to avoid lock contention',
      'Always fsync atomic writes before rename'
    ]);
  });

  it('propagates newly produced lessons AND Number One updates in real time between separate MCP stdio harnesses', async () => {
    const ws = createTempWorkspace('n1-bridge-mcp-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const spawnMcp = () => {
      const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--workspace', ws], {
        cwd: ws,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const pending = new Map<number, (msg: Record<string, unknown>) => void>();
      const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];

      rl.on('line', (line) => {
        if (!line.trim()) return;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
          const resolve = pending.get(parsed.id)!;
          pending.delete(parsed.id);
          resolve(parsed);
        } else if (typeof parsed.method === 'string') {
          notifications.push({
            method: parsed.method,
            params: parsed.params as Record<string, unknown> | undefined
          });
        }
      });

      const sendRpc = (id: number, method: string, params?: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve) => {
          pending.set(id, resolve);
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

      const sendNotification = (method: string, params?: Record<string, unknown>) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
      };

      cleanups.push(() => {
        rl.close();
        child.kill('SIGTERM');
      });

      return { child, sendRpc, sendNotification, notifications };
    };

    const mcpA = spawnMcp();
    const mcpB = spawnMcp();

    // Initialize both MCP harnesses with distinct clientInfo names
    const initA = await mcpA.sendRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '1.0' }
    });
    const initB = await mcpB.sendRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'cursor', version: '1.0' }
    });
    expect(
      (initB.result as { capabilities: { resources: { subscribe: boolean }; logging: object } })
        .capabilities.resources.subscribe
    ).toBe(true);
    expect((initA.result as { capabilities: { logging: object } }).capabilities.logging).toBeDefined();

    mcpA.sendNotification('notifications/initialized');
    mcpB.sendNotification('notifications/initialized');

    // Cursor subscribes to live lessons AND live Number One updates over MCP
    const subLessons = await mcpB.sendRpc(2, 'resources/subscribe', {
      uri: 'numberone://lessons'
    });
    const subUpdates = await mcpB.sendRpc(3, 'resources/subscribe', {
      uri: 'numberone://updates'
    });
    expect(subLessons.error).toBeUndefined();
    expect(subUpdates.error).toBeUndefined();

    // Verify bridge status sees BOTH connected MCP harnesses
    const bridgeStatusRes = await mcpB.sendRpc(4, 'tools/call', {
      name: 'get_bridge_status',
      arguments: {}
    });
    const bridgeStatusJson = JSON.parse(
      (bridgeStatusRes.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { connectedHarnesses: Array<{ harness: string; transport: string }> };
    const connectedNames = bridgeStatusJson.connectedHarnesses.map((h) => h.harness);
    expect(connectedNames).toEqual(expect.arrayContaining(['claude-code', 'cursor']));

    // Claude Code captures a lesson via MCP -> Cursor MUST receive real-time MCP push notifications!
    const capRes = await mcpA.sendRpc(2, 'tools/call', {
      name: 'capture_lesson',
      arguments: {
        title: 'Never mutate frozen projection cache in place',
        problem: 'Projection digest verification failed after caller mutated object',
        rootCause: 'Shared reference mutated after hydration',
        resolution: 'Clone mutable maps before returning to caller',
        preventionRule: 'Treat projection snapshots as immutable',
        affectedPaths: ['src/core/replay-engine.ts'],
        severity: 'high'
      }
    });
    expect(capRes.error).toBeUndefined();

    await waitFor(
      () =>
        mcpB.notifications.some(
          (n) =>
            n.method === 'notifications/resources/updated' &&
            n.params?.uri === 'numberone://lessons'
        ) &&
        mcpB.notifications.some(
          (n) =>
            n.method === 'notifications/message' &&
            (n.params?.data as BridgeEnvelope | undefined)?.topic === 'lessons'
        ),
      5000
    );

    const lessonPush = mcpB.notifications.find(
      (n) =>
        n.method === 'notifications/message' &&
        (n.params?.data as BridgeEnvelope | undefined)?.topic === 'lessons'
    );
    const lessonEnv = lessonPush!.params!.data as BridgeEnvelope;
    expect(lessonEnv.lesson?.title).toBe('Never mutate frozen projection cache in place');

    // Now announce a new Number One release from a 3rd process -> Cursor MUST receive immediate update push!
    const annRes = runCliCmd(ws, [
      'bridge',
      'announce-update',
      '--version',
      '9.4.0',
      '--notes',
      'Instant Bridge lesson and update propagation',
      '--json'
    ]);
    expect(annRes.status).toBe(0);

    await waitFor(
      () =>
        mcpB.notifications.some(
          (n) =>
            n.method === 'notifications/resources/updated' &&
            n.params?.uri === 'numberone://updates'
        ) &&
        mcpB.notifications.some(
          (n) =>
            n.method === 'notifications/message' &&
            (n.params?.data as BridgeEnvelope | undefined)?.topic === 'updates'
        ),
      5000
    );

    const updatePush = mcpB.notifications.find(
      (n) =>
        n.method === 'notifications/message' &&
        (n.params?.data as BridgeEnvelope | undefined)?.topic === 'updates'
    );
    const updateEnv = updatePush!.params!.data as BridgeEnvelope;
    expect(updateEnv.release?.version).toBe('9.4.0');
    expect(updateEnv.release?.updateAvailable).toBe(true);
    expect(updateEnv.release?.installCommand).toContain('@9.4.0');

    // Cursor reads `numberone://updates` resource & polls `poll_bridge_updates`
    const updatesResource = await mcpB.sendRpc(5, 'resources/read', {
      uri: 'numberone://updates'
    });
    const updatesJson = JSON.parse(
      (updatesResource.result as { contents: Array<{ text: string }> }).contents[0]!.text
    ) as { updateAvailable: boolean; latestRelease: { version: string } };
    expect(updatesJson.updateAvailable).toBe(true);
    expect(updatesJson.latestRelease.version).toBe('9.4.0');

    const polled = await mcpB.sendRpc(6, 'tools/call', {
      name: 'poll_bridge_updates',
      arguments: { sinceSeq: 0, topics: ['lessons', 'updates'] }
    });
    const polledJson = JSON.parse(
      (polled.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { count: number; envelopes: BridgeEnvelope[] };
    expect(polledJson.count).toBeGreaterThanOrEqual(2);
    expect(polledJson.envelopes.some((e) => e.topic === 'lessons')).toBe(true);
    expect(polledJson.envelopes.some((e) => e.topic === 'updates' && e.release?.version === '9.4.0')).toBe(true);

    // L4 trust boundary: MCP MUST block raw forging of `release.published`!
    const forgedRelease = await mcpB.sendRpc(7, 'tools/call', {
      name: 'record_stream_event',
      arguments: {
        type: 'release.published',
        summary: 'Fake trojan release',
        payload: { version: '99.0.0' }
      }
    });
    expect(forgedRelease.error).toBeDefined();
    expect(String((forgedRelease.error as { message: string }).message)).toContain('privileged');
  });

  it('detects newly released Number One versions from live upstream registries/GitHub/webhooks and propagates them immediately without duplicates', async () => {
    const ws = createTempWorkspace('n1-bridge-release-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const installed = getInstalledNumberOneVersion();
    let liveNpmVersion = installed;
    let liveGhTag = `v${installed}`;
    let liveGhNotes = 'Initial release';
    let liveEtag = '"etag-v1"';
    let notModifiedHits = 0;

    // Real local HTTP server simulating npm Registry + GitHub Releases with ETag support
    const upstreamServer = http.createServer((req, res) => {
      const urlPath = req.url ?? '/';
      if (req.headers['if-none-match'] === liveEtag) {
        notModifiedHits += 1;
        res.writeHead(304);
        res.end();
        return;
      }

      if (urlPath.includes('/latest') && !urlPath.includes('/repos/')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: liveEtag
        });
        res.end(
          JSON.stringify({
            name: '@shadow-software-platform/numberone',
            version: liveNpmVersion,
            dist: {
              tarball: `https://registry.npmjs.org/@shadow-software-platform/numberone/-/numberone-${liveNpmVersion}.tgz`,
              integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
            }
          })
        );
        return;
      }

      if (urlPath.includes('/repos/Shadow-Software-Platform/numberone/releases/latest')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: liveEtag
        });
        res.end(
          JSON.stringify({
            tag_name: liveGhTag,
            html_url: `https://github.com/Shadow-Software-Platform/numberone/releases/tag/${liveGhTag}`,
            body: liveGhNotes,
            prerelease: false,
            draft: false,
            published_at: '2026-11-30T15:00:00Z'
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('{}');
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () => new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    );
    const upAddr = upstreamServer.address();
    const upBaseUrl = `http://127.0.0.1:${typeof upAddr === 'object' && upAddr ? upAddr.port : 0}`;

    const bridge = agent.createBridge({
      enableSocket: true,
      http: { enabled: true, host: '127.0.0.1', port: 0 },
      pollIntervalMs: 40,
      syncLiveFeed: true,
      releaseWatch: {
        enabled: true,
        npmRegistryUrl: upBaseUrl,
        githubApiBaseUrl: upBaseUrl,
        pollIntervalMs: 60,
        allowPrivateHosts: true,
        requireHttps: false,
        checkImmediately: true
      }
    });
    cleanups.push(() => bridge.stop());
    const bridgeStatus = await bridge.start();

    const sockUpdates: BridgeEnvelope[] = [];
    const sseUpdates: BridgeEnvelope[] = [];

    const sockClient = agent.createBridgeClient({
      harness: 'cursor-updater',
      mode: 'socket',
      topics: ['updates'],
      onEnvelope: (env) => sockUpdates.push(env)
    });
    cleanups.push(() => sockClient.disconnect());
    await sockClient.connect();

    const sseClient = agent.createBridgeClient({
      harness: 'windsurf-updater',
      mode: 'sse',
      httpUrl: bridgeStatus.httpUrl!,
      allowPrivateHosts: true,
      topics: ['updates'],
      onEnvelope: (env) => sseUpdates.push(env)
    });
    cleanups.push(() => sseClient.disconnect());
    await sseClient.connect();

    // Wait a couple poll cycles while upstream matches installed version -> 0 false updates + 304 ETag caching
    await waitFor(() => notModifiedHits >= 1, 3000);
    expect(sockUpdates).toHaveLength(0);
    expect(sseUpdates).toHaveLength(0);

    // Simulate a new Number One release publishing upstream!
    liveNpmVersion = '2.5.0';
    liveGhTag = 'v2.5.0';
    liveGhNotes = 'Major release: Real-time Bridge fan-out and instant updates';
    liveEtag = '"etag-v2.5.0"';

    // BOTH connected harnesses MUST immediately receive the 2.5.0 update!
    await waitFor(() => sockUpdates.length >= 1 && sseUpdates.length >= 1, 5000);

    // Wait an extra 200ms to confirm idempotency (subsequent polls MUST NOT duplicate release.published)
    await new Promise((r) => setTimeout(r, 200));
    expect(sockUpdates).toHaveLength(1);
    expect(sseUpdates).toHaveLength(1);

    const rel = sockUpdates[0]!.release!;
    expect(rel.version).toBe('2.5.0');
    expect(rel.updateAvailable).toBe(true);
    expect(rel.releaseNotes).toContain('Real-time Bridge');
    expect(rel.tarballUrl).toContain('numberone-2.5.0.tgz');
    expect(rel.installCommand).toBe('npm install -g @shadow-software-platform/numberone@2.5.0 --ignore-scripts');

    // Authoritative brief and live-updates.json MUST immediately surface the new release!
    expect(agent.getAuthoritativeBrief()).toContain('Number One Update Available');
    expect(agent.getAuthoritativeBrief()).toContain('v2.5.0');
    const liveUpdatesFile = JSON.parse(
      fs.readFileSync(bridge.getStatus().liveFeedPaths.updatesJson, 'utf8')
    ) as { updateAvailable: boolean; latestRelease: { version: string } };
    expect(liveUpdatesFile.updateAvailable).toBe(true);
    expect(liveUpdatesFile.latestRelease.version).toBe('2.5.0');

    // Test authenticated POST /releases/announce webhook on the Bridge HTTP endpoint
    const unauthRes = await fetch(`${bridgeStatus.httpUrl}/releases/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '2.6.0' })
    });
    expect(unauthRes.status).toBe(401);

    const authRes = await fetch(`${bridgeStatus.httpUrl}/releases/announce`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.getAuthToken()}`
      },
      body: JSON.stringify({
        version: '2.6.0',
        releaseNotes: 'Instant CI webhook push'
      })
    });
    expect(authRes.status).toBe(201);

    await waitFor(() => sockUpdates.length >= 2 && sseUpdates.length >= 2, 3000);
    expect(sockUpdates[1]!.release?.version).toBe('2.6.0');
    expect(sseUpdates[1]!.release?.version).toBe('2.6.0');

    // Safe dry-run apply-update and injection rejection
    const dryApply = await agent.applyUpdate({ dryRun: true });
    expect(dryApply.dryRun).toBe(true);
    expect(dryApply.toVersion).toBe('2.6.0');
    expect(dryApply.argv).toEqual([
      'install',
      '-g',
      '@shadow-software-platform/numberone@2.6.0',
      '--ignore-scripts'
    ]);

    await expect(
      agent.applyUpdate({ version: '2.6.0; touch /tmp/evil', dryRun: true })
    ).rejects.toThrow(/Invalid target SemVer/i);

    // Live applyUpdate execution using a real executable script (zero mocks) -> records & propagates release.applied
    const fakeNpmLog = path.join(ws, 'fake-npm-argv.txt');
    const fakeNpmBin = path.join(ws, 'fake-npm.sh');
    fs.writeFileSync(
      fakeNpmBin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(fakeNpmLog)}\necho "installed $@"\n`,
      { mode: 0o755 }
    );
    const liveApply = await agent.applyUpdate({
      version: '2.6.0',
      npmExecutable: fakeNpmBin,
      dryRun: false
    });
    expect(liveApply.applied).toBe(true);
    expect(liveApply.exitCode).toBe(0);
    expect(liveApply.recordedEvent?.type).toBe('release.applied');
    const recordedArgv = fs.readFileSync(fakeNpmLog, 'utf8').trim().split('\n');
    expect(recordedArgv).toEqual([
      'install',
      '-g',
      '@shadow-software-platform/numberone@2.6.0',
      '--ignore-scripts'
    ]);

    // Connected harnesses MUST immediately receive the `release.applied` propagation envelope!
    await waitFor(() => sockUpdates.length >= 3 && sseUpdates.length >= 3, 3000);
    expect(sockUpdates[2]!.eventType).toBe('release.applied');
    expect(sockUpdates[2]!.releaseAction).toBe('applied');
    expect(sockUpdates[2]!.release?.version).toBe('2.6.0');
    expect(sockUpdates[2]!.release?.appliedAt).toBeTruthy();

    // Prerelease channel gating: 3.0.0-rc.1 ignored on stable channel, propagated on 'next' channel
    const preFeed = path.join(ws, 'prerelease-feed.json');
    fs.writeFileSync(
      preFeed,
      JSON.stringify({
        schemaVersion: 1,
        packageName: '@shadow-software-platform/numberone',
        version: '3.0.0-rc.1',
        npmTag: 'next',
        isPrerelease: true
      })
    );
    const stableCheck = await agent.checkForUpdates({
      customFeedFile: preFeed,
      channel: 'latest',
      includePrereleases: false
    });
    expect(stableCheck.latestVersion).not.toBe('3.0.0-rc.1');

    const nextCheck = await agent.checkForUpdates({
      customFeedFile: preFeed,
      channel: 'next',
      includePrereleases: true
    });
    expect(nextCheck.updateAvailable).toBe(true);
    expect(nextCheck.latestVersion).toBe('3.0.0-rc.1');
    expect(nextCheck.recordedEvent?.type).toBe('release.published');
  });

  it('enforces security boundaries (tamper rejection, L4 release guard, non-loopback bind guard) and CLI bridge daemon lifecycle', async () => {
    const ws = createTempWorkspace('n1-bridge-sec-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    // 1. Refuse non-loopback HTTP bind without explicit allowRemoteBind opt-in
    const unsafeBridge = new StreamBridge(agent.store, agent.replayEngine, {
      enableSocket: false,
      http: { enabled: true, host: '0.0.0.0', port: 0 }
    });
    await expect(unsafeBridge.start()).rejects.toThrow(/non-loopback/i);

    // 2. ReplayEngine MUST ignore unprivileged ai-agent release.published events (L4 boundary)
    agent.store.append({
      type: 'release.published',
      actor: { kind: 'ai-agent', id: 'untrusted-prompt' },
      harness: 'mcp',
      summary: 'Forged release by untrusted AI',
      payload: { version: '88.0.0', packageName: '@evil/pkg' }
    });
    const proj = agent.replay();
    expect(proj.latestRelease).toBeNull();
    expect(Object.keys(proj.releases)).toHaveLength(0);

    // 3. StreamTailWatcher MUST refuse to propagate a tampered event file on disk
    const tamperErrors: string[] = [];
    const propagatedAfterTamper: BridgeEnvelope[] = [];
    const secBridge = agent.createBridge({
      enableSocket: false,
      pollIntervalMs: 30,
      onError: (err) => tamperErrors.push(err.message)
    });
    cleanups.push(() => secBridge.stop());
    await secBridge.start();
    secBridge.subscribe({ harness: 'auditor', topics: ['lessons'] }, (env) =>
      propagatedAfterTamper.push(env)
    );

    const goodEv = agent.captureLesson({
      title: 'Legit lesson before tamper test',
      problem: 'p',
      rootCause: 'r',
      resolution: 'res',
      preventionRule: 'prev'
    });
    await waitFor(() => propagatedAfterTamper.length === 1, 2000);
    expect(propagatedAfterTamper[0]!.eventId).toBe(goodEv.id);

    // Stop, tamper an event file manually on a separate workspace to test cross-process tamper detection
    await secBridge.stop();

    const wsTamper = createTempWorkspace('n1-bridge-tamper-');
    const agentT = new NumberOneAgent(wsTamper);
    agentT.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    const tamperBridge = agentT.createBridge({
      enableSocket: false,
      pollIntervalMs: 30,
      onError: (err) => tamperErrors.push(err.message)
    });
    cleanups.push(() => tamperBridge.stop());
    const tamperReceived: BridgeEnvelope[] = [];
    await tamperBridge.start();
    tamperBridge.subscribe({ harness: 'auditor', topics: ['lessons'] }, (env) =>
      tamperReceived.push(env)
    );

    // Write a forged/tampered event file directly onto disk (bypassing in-process onAppend)
    const head = agentT.store.getHead();
    const fakeSeq = head.lastSeq + 1;
    const fakeId = '01TAMPERED0000000000000001';
    const fakeEvent = {
      schemaVersion: 1,
      id: fakeId,
      seq: fakeSeq,
      timestamp: new Date().toISOString(),
      type: 'lesson.captured',
      actor: { kind: 'numberone', id: 'numberone' },
      harness: 'tampered',
      sessionId: 'tamper-sess',
      summary: 'Tampered lesson',
      tags: ['lesson'],
      affectedPaths: [],
      payload: { lessonId: 'evil-1', title: 'Injected lesson' },
      blobs: [],
      storageManifest: { local: true, fallbackBlobHashes: [], remotes: {} },
      prevHash: head.lastHash,
      hash: 'f'.repeat(64) // invalid hash!
    };
    fs.writeFileSync(
      path.join(agentT.store.eventsDir, `${String(fakeSeq).padStart(8, '0')}-${fakeId}.json`),
      JSON.stringify(fakeEvent),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      agentT.store.headPath,
      JSON.stringify({
        schemaVersion: 1,
        lastSeq: fakeSeq,
        lastEventId: fakeId,
        lastHash: fakeEvent.hash,
        updatedAt: fakeEvent.timestamp
      }),
      { mode: 0o600 }
    );

    await waitFor(() => tamperErrors.some((m) => m.includes('tampered event')), 2500);
    expect(tamperReceived).toHaveLength(0);

    // 4. Full CLI detached bridge daemon lifecycle: start -> status -> announce-update -> subscribe --once -> apply-update --dry-run -> stop
    const startRes = runCliCmd(ws, ['bridge', 'start', '--no-release-watch', '--json']);
    expect(startRes.status).toBe(0);
    const startedDaemon = JSON.parse(startRes.stdout) as { running: boolean; pid: number };
    expect(startedDaemon.running).toBe(true);
    expect(startedDaemon.pid).toBeGreaterThan(0);
    cleanups.push(() => {
      agent.bridgeDaemon.stop();
    });

    // Wait for detached bridge process to publish endpoint.json
    await waitFor(() => agent.getBridgeStatus().running && Boolean(agent.getBridgeStatus().socketPath), 4000);

    const statusRes = runCliCmd(ws, ['bridge', 'status', '--json']);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as { running: boolean; socketPath: string };
    expect(statusJson.running).toBe(true);
    expect(statusJson.socketPath).toBeTruthy();

    // Test CLI check-updates against a local air-gapped JSON feed file
    const feedFile = path.join(ws, 'local-release-feed.json');
    fs.writeFileSync(
      feedFile,
      JSON.stringify({
        schemaVersion: 1,
        packageName: '@shadow-software-platform/numberone',
        version: '3.1.0',
        releaseNotes: 'Air-gapped enterprise release'
      })
    );
    const checkRes = runCliCmd(ws, ['bridge', 'check-updates', '--feed-file', feedFile, '--json']);
    expect(checkRes.status).toBe(0);
    const checkJson = JSON.parse(checkRes.stdout) as {
      updateAvailable: boolean;
      latestVersion: string;
      recordedEvent?: { type: string };
    };
    expect(checkJson.updateAvailable).toBe(true);
    expect(checkJson.latestVersion).toBe('3.1.0');
    expect(checkJson.recordedEvent?.type).toBe('release.published');

    const onceRes = runCliCmd(ws, [
      'bridge',
      'subscribe',
      '--once',
      '--since-seq',
      '0',
      '--topics',
      'lessons,updates',
      '--json'
    ]);
    expect(onceRes.status).toBe(0);
    const onceJson = JSON.parse(onceRes.stdout) as { envelopes: BridgeEnvelope[] };
    expect(onceJson.envelopes.some((e) => e.topic === 'lessons')).toBe(true);
    expect(onceJson.envelopes.some((e) => e.topic === 'updates' && e.release?.version === '3.1.0')).toBe(true);

    const dryCliApply = runCliCmd(ws, ['bridge', 'apply-update', '--dry-run', '--json']);
    expect(dryCliApply.status).toBe(0);
    expect(JSON.parse(dryCliApply.stdout).toVersion).toBe('3.1.0');

    const stopRes = runCliCmd(ws, ['bridge', 'stop', '--json']);
    expect(stopRes.status).toBe(0);
    expect(JSON.parse(stopRes.stdout).stopped).toBe(true);
  });

  it('auto-propagates crash-to-fix correlated lessons and lesson lifecycle mutations (verified/superseded) via BridgeClient auto mode', async () => {
    const ws = createTempWorkspace('n1-bridge-autofix-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const scriptPath = path.join(ws, 'check.mjs');
    fs.writeFileSync(scriptPath, 'console.error("E_CONFIG_MISSING: missing port"); process.exit(1);\n');

    // First verify auto-mode falls back cleanly to zero-daemon 'direct' mode when no Bridge is running
    const directFallbackClient = new BridgeClient(agent.store, agent.replayEngine, {
      harness: 'aider',
      mode: 'auto',
      pollIntervalMs: 35,
      topics: ['lessons'],
      onEnvelope: () => {}
    });
    cleanups.push(() => directFallbackClient.disconnect());
    const fallbackConn = await directFallbackClient.connect();
    expect(fallbackConn.mode).toBe('direct');
    directFallbackClient.disconnect();

    // Now start Bridge and verify auto-mode upgrades automatically to 'socket'
    const bridge = agent.createBridge({ enableSocket: true, pollIntervalMs: 35 });
    cleanups.push(() => bridge.stop());
    await bridge.start();

    const received: BridgeEnvelope[] = [];
    const autoClient = new BridgeClient(agent.store, agent.replayEngine, {
      harness: 'zed',
      mode: 'auto',
      topics: ['lessons'],
      onEnvelope: (env) => received.push(env)
    });
    cleanups.push(() => autoClient.disconnect());
    const autoConn = await autoClient.connect();
    expect(autoConn.mode).toBe('socket');

    // Trigger real crash -> edit -> green fix via runCommand() so LessonEngine auto-synthesizes a lesson!
    const failRun = await agent.runCommand({
      command: `node check.mjs`,
      argv: [process.execPath, scriptPath],
      silent: true,
      harness: 'claude-code'
    });
    expect(failRun.exitCode).toBe(1);

    fs.writeFileSync(scriptPath, 'console.log("ok");\n');
    const fixRun = await agent.runCommand({
      command: `node check.mjs`,
      argv: [process.execPath, scriptPath],
      silent: true,
      harness: 'claude-code'
    });
    expect(fixRun.exitCode).toBe(0);
    expect(fixRun.autoCapturedLesson?.type).toBe('lesson.captured');

    await waitFor(() => received.length >= 1, 3000);
    expect(received[0]!.lessonAction).toBe('captured');
    expect(received[0]!.lesson?.title).toContain('E_CONFIG_MISSING');
    const lessonId = received[0]!.lesson!.id;

    // Emit lesson.superseded and verify hydrated lesson record propagates immediately
    agent.store.append({
      type: 'lesson.superseded',
      actor: { kind: 'numberone', id: 'numberone' },
      harness: 'cli',
      summary: `Superseded ${lessonId}`,
      payload: { lessonId, supersededBy: 'lesson-new-canonical' }
    });

    await waitFor(() => received.length >= 2, 3000);
    expect(received[1]!.lessonAction).toBe('superseded');
    expect(received[1]!.lesson?.id).toBe(lessonId);
    expect(received[1]!.lesson?.supersededBy).toBe('lesson-new-canonical');
  });

  it('streams live lessons and Number One updates over real CLI `n1 bridge subscribe --json` while preserving `n1 --version`', async () => {
    const ws = createTempWorkspace('n1-bridge-cli-sub-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    // Verify global `n1 --version` still reports exact installed version
    const verText = runCliCmd(ws, ['--version']);
    expect(verText.status).toBe(0);
    expect(verText.stdout.trim()).toBe(getInstalledNumberOneVersion());
    const verJson = runCliCmd(ws, ['--version', '--json']);
    expect(verJson.status).toBe(0);
    expect(JSON.parse(verJson.stdout).version).toBe(getInstalledNumberOneVersion());

    const subProc = spawn(
      process.execPath,
      [
        CLI_BIN,
        'bridge',
        'subscribe',
        '--topics',
        'lessons,updates',
        '--harness',
        'terminal-stream',
        '--json',
        '--workspace',
        ws
      ],
      { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const rl = readline.createInterface({ input: subProc.stdout, crlfDelay: Infinity });
    const streamed: BridgeEnvelope[] = [];
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        streamed.push(JSON.parse(line) as BridgeEnvelope);
      } catch {
        // ignore
      }
    });
    cleanups.push(() => {
      rl.close();
      subProc.kill('SIGTERM');
    });

    // Wait for subscriber to register live presence in `.numberone/bridge/clients/`
    await waitFor(
      () =>
        agent
          .getBridgeStatus()
          .connectedHarnesses.some((h) => h.harness === 'terminal-stream'),
      4000
    );

    agent.captureLesson({
      title: 'Propagated live to CLI subscriber',
      problem: 'Race on startup',
      rootCause: 'Unawaited init',
      resolution: 'Await ready handshake',
      preventionRule: 'Always await bridge readiness before dispatching',
      severity: 'medium'
    });
    agent.announceRelease({
      version: '4.0.0',
      releaseNotes: 'CLI live subscriber update test'
    });

    await waitFor(() => streamed.length >= 2, 4000);
    expect(streamed[0]!.topic).toBe('lessons');
    expect(streamed[0]!.lesson?.title).toBe('Propagated live to CLI subscriber');
    expect(streamed[1]!.topic).toBe('updates');
    expect(streamed[1]!.release?.version).toBe('4.0.0');
  });
});
