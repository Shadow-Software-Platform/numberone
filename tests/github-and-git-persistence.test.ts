import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GENESIS_HASH } from '../src/core/hash.js';
import { RemoteRecordRef, StreamEvent } from '../src/core/types.js';
import { NumberOneAgent } from '../src/harness/number-one.js';
import {
  DEFAULT_GIT_STREAM_REF,
  formatFastImportStream,
  GitPersistenceAdapter,
  validateGitRefName,
  validateGitRemoteName
} from '../src/persistence/git-adapter.js';
import {
  buildGitHubIssueBody,
  buildGitHubIssueBodyResult,
  GITHUB_MAX_BODY_CHARS,
  GitHubPersistenceAdapter,
  parseGitHubEmbeddedMeta,
  shouldSyncEventToGitHubIssues
} from '../src/persistence/github-adapter.js';
import {
  PermanentSyncError,
  PersistenceAdapter,
  PushEventContext,
  PushEventOutcome
} from '../src/persistence/types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(THIS_DIR, '../dist/cli.js');

const tmpDirs: string[] = [];
const activeServers: http.Server[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[], input?: Buffer | string): string {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  }).trim();
}

function initGitRepo(dir: string): void {
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'Test Engineer']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
}

interface FakeGitHubIssue {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface FakeGitHubComment {
  id: number;
  issueNumber: number;
  body: string;
  html_url: string;
}

interface FakeGitHubServer {
  url: string;
  issues: FakeGitHubIssue[];
  comments: FakeGitHubComment[];
  labels: string[];
  requestLog: Array<{ method: string; path: string; bodyLen: number }>;
  setMaxBodyChars: (limit: number) => void;
  setRejectTitleSubstring: (substr: string | null) => void;
  setFailNextIssuePostStatus: (status: number | null) => void;
  close: () => Promise<void>;
}

async function startLocalGitHubServer(owner: string, repo: string): Promise<FakeGitHubServer> {
  const issues: FakeGitHubIssue[] = [];
  const comments: FakeGitHubComment[] = [];
  const labels: string[] = [];
  const requestLog: Array<{ method: string; path: string; bodyLen: number }> = [];
  let maxBodyChars = GITHUB_MAX_BODY_CHARS;
  let rejectTitleSubstring: string | null = null;
  let failNextIssuePostStatus: number | null = null;
  let nextIssueNumber = 1;
  let nextCommentId = 1000;

  const repoPrefix = `/repos/${owner}/${repo}`;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;
      const method = (req.method ?? 'GET').toUpperCase();
      requestLog.push({ method, path: pathname, bodyLen: rawBody.length });

      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (method === 'GET' && pathname === `${repoPrefix}/labels`) {
        sendJson(
          200,
          labels.map((name) => ({ name }))
        );
        return;
      }

      if (method === 'POST' && pathname === `${repoPrefix}/labels`) {
        const name = String(parsedBody.name ?? '');
        if (!labels.includes(name)) labels.push(name);
        sendJson(201, { name });
        return;
      }

      if (method === 'GET' && pathname === `${repoPrefix}/issues`) {
        sendJson(
          200,
          issues.map((iss) => ({
            ...iss,
            user: { login: 'tester' },
            labels: iss.labels.map((n) => ({ name: n }))
          }))
        );
        return;
      }

      if (method === 'POST' && pathname === `${repoPrefix}/issues`) {
        if (failNextIssuePostStatus !== null) {
          const st = failNextIssuePostStatus;
          failNextIssuePostStatus = null;
          sendJson(st, { message: 'Temporary server error' });
          return;
        }
        const title = String(parsedBody.title ?? '');
        const body = String(parsedBody.body ?? '');
        if (rejectTitleSubstring && title.includes(rejectTitleSubstring)) {
          sendJson(422, {
            message: 'Validation Failed',
            errors: [
              {
                message: 'body is too long (maximum is 65536 characters)',
                resource: 'Issue',
                field: 'body',
                code: 'invalid'
              }
            ]
          });
          return;
        }
        if (body.length > maxBodyChars) {
          sendJson(422, {
            message: 'Validation Failed',
            errors: [
              {
                message: `body is too long (maximum is ${maxBodyChars} characters)`,
                resource: 'Issue',
                field: 'body',
                code: 'invalid'
              }
            ]
          });
          return;
        }
        const num = nextIssueNumber++;
        const now = new Date().toISOString();
        const created: FakeGitHubIssue = {
          id: 10_000 + num,
          node_id: `I_node_${num}`,
          number: num,
          title,
          body,
          state: 'open',
          labels: Array.isArray(parsedBody.labels) ? parsedBody.labels.map(String) : [],
          html_url: `https://github.com/${owner}/${repo}/issues/${num}`,
          created_at: now,
          updated_at: now
        };
        issues.push(created);
        sendJson(201, created);
        return;
      }

      const issueMatch = new RegExp(`^${repoPrefix}/issues/(\\d+)$`).exec(pathname);
      if (issueMatch?.[1]) {
        const num = Number.parseInt(issueMatch[1], 10);
        const found = issues.find((i) => i.number === num);
        if (!found) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        if (method === 'GET') {
          sendJson(200, found);
          return;
        }
        if (method === 'PATCH') {
          if (parsedBody.state === 'closed' || parsedBody.state === 'open') {
            found.state = parsedBody.state;
          }
          found.updated_at = new Date().toISOString();
          sendJson(200, found);
          return;
        }
      }

      const commentCreateMatch = new RegExp(`^${repoPrefix}/issues/(\\d+)/comments$`).exec(pathname);
      if (method === 'POST' && commentCreateMatch?.[1]) {
        const num = Number.parseInt(commentCreateMatch[1], 10);
        const body = String(parsedBody.body ?? '');
        if (body.length > maxBodyChars) {
          sendJson(422, {
            message: 'Validation Failed',
            errors: [
              {
                message: `body is too long (maximum is ${maxBodyChars} characters)`,
                resource: 'IssueComment',
                field: 'body',
                code: 'invalid'
              }
            ]
          });
          return;
        }
        const id = nextCommentId++;
        const created: FakeGitHubComment = {
          id,
          issueNumber: num,
          body,
          html_url: `https://github.com/${owner}/${repo}/issues/${num}#issuecomment-${id}`
        };
        comments.push(created);
        sendJson(201, created);
        return;
      }

      const commentGetMatch = new RegExp(`^${repoPrefix}/issues/comments/(\\d+)$`).exec(pathname);
      if (method === 'GET' && commentGetMatch?.[1]) {
        const id = Number.parseInt(commentGetMatch[1], 10);
        const found = comments.find((c) => c.id === id);
        if (!found) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        sendJson(200, found);
        return;
      }

      sendJson(404, { message: `Unhandled ${method} ${pathname}` });
    });
  });

  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    issues,
    comments,
    labels,
    requestLog,
    setMaxBodyChars: (limit: number) => {
      maxBodyChars = limit;
    },
    setRejectTitleSubstring: (substr: string | null) => {
      rejectTitleSubstring = substr;
    },
    setFailNextIssuePostStatus: (status: number | null) => {
      failNextIssuePostStatus = status;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

afterEach(async () => {
  for (const s of activeServers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Issues #29 & #30 — Native Git Stream Persistence, Issues-Only GitHub Sync & 65,536-Char Body Cap', () => {
  it('enforces GitHub 65,536-char body cap on >200 KB events while preserving integrity marker, redaction, and fallbackFields', () => {
    const ws = createTempDir('n1-body-cap-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const fakeGhp = 'ghp_' + '1234567890abcdef1234567890abcdef1234';
    const manyPaths = Array.from(
      { length: 4_000 },
      (_, i) => `assets/sprites/dungeon/level_${Math.floor(i / 100)}/tile_${i}_sprite.png`
    );

    // Reproduce exact >200 KB git.commit backfill shape from Issue #30
    const hugeEvent = agent.recordEvent({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: 'dev@example.com' },
      harness: 'git-backfill',
      summary: 'Initial commit with 4,000 repository files',
      affectedPaths: manyPaths,
      payload: {
        sha: 'a'.repeat(40),
        branch: 'main',
        changedFiles: manyPaths,
        extraDetail: 'X'.repeat(80_000) + ` --> <!-- spoof --> ${fakeGhp} --!> ` + '🚀'.repeat(2_000)
      }
    });

    // Raw event JSON is well over 200 KB
    expect(JSON.stringify(hugeEvent).length).toBeGreaterThan(200_000);

    const res = buildGitHubIssueBodyResult(hugeEvent, []);
    expect(res.body.length).toBeLessThanOrEqual(GITHUB_MAX_BODY_CHARS);
    expect(res.truncated).toBe(true);
    expect(res.truncatedFields).toContain('affectedPaths');
    expect(res.truncatedFields).toContain('payload');
    expect(res.fallbackFields).toContain('affectedPaths');
    expect(res.fallbackFields).toContain('payload');
    expect(res.body).not.toContain(fakeGhp);

    const meta = parseGitHubEmbeddedMeta(res.body);
    expect(meta).not.toBeNull();
    expect(meta?.eventId).toBe(hugeEvent.id);
    expect(meta?.hash).toBe(hugeEvent.hash);
    expect(meta?.fallbackFields).toContain('affectedPaths');
    expect(meta?.fallbackFields).toContain('payload');

    // Even under an extreme tight cap (1024 chars) + 200 synthetic blobs, body NEVER exceeds maxChars and marker stays valid
    const manyBlobs = Array.from({ length: 200 }, (_, i) => ({
      key: `blob-${i}`,
      sha256: i.toString(16).padStart(64, '0'),
      uri: `n1://fallback/${i.toString(16).padStart(64, '0')}`,
      sizeBytes: 1234,
      contentType: 'text/plain'
    }));
    const extremeEvent: StreamEvent = {
      ...hugeEvent,
      blobs: manyBlobs
    };
    const tightBody = buildGitHubIssueBody(extremeEvent, ['blobs'], { maxChars: 1024 });
    expect(tightBody.length).toBeLessThanOrEqual(1024);
    const tightMeta = parseGitHubEmbeddedMeta(tightBody);
    expect(tightMeta?.eventId).toBe(hugeEvent.id);
    expect(tightMeta?.hash).toBe(hugeEvent.hash);
  });

  it('filters GitHub Issues strictly to issue.* by default and validates Git ref/remote safety', () => {
    const ws = createTempDir('n1-filter-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const issueEv = agent.openIssue({
      title: 'Fix dungeon boss spawn rate',
      description: 'Boss spawns twice on floor 3',
      kind: 'bug',
      priority: 'high'
    });
    const resolvedEv = agent.resolveIssue(String(issueEv.payload.issueId), 'Guarded spawn flag');
    const lessonEv = agent.captureLesson({
      title: 'Guard boss spawner',
      problem: 'Double spawn',
      rootCause: 'Missing flag',
      resolution: 'Added flag',
      preventionRule: 'Check flag before spawn'
    });
    const decisionEv = agent.recordDecision({
      title: 'Use ECS for entity updates',
      decision: 'Adopt ECS',
      rationale: 'Predictable frame pacing'
    });
    const directiveEv = agent.issueDirective({
      title: 'Never mutate entity list during iteration',
      directive: 'Queue removals until end of tick',
      rationale: 'Prevents skipped entities'
    });
    const commitEv = agent.recordEvent({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: 'dev' },
      summary: 'Commit abc123'
    });
    const execEv = agent.recordEvent({
      type: 'exec.completed',
      actor: { kind: 'watcher', id: 'runner' },
      summary: 'npm test succeeded'
    });
    const attachedEv = agent.store.query({ types: ['workspace.attached'] })[0]!;

    // Default 'issues-only': ONLY issue.* syncs to GitHub Issues
    expect(shouldSyncEventToGitHubIssues(issueEv).sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(resolvedEv).sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(lessonEv).sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(decisionEv).sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(directiveEv).sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(commitEv).sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(execEv).sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(attachedEv).sync).toBe(false);

    // Opt-in 'governance': issue.* + lesson/decision/directive/crew, still excluding git/exec/workspace
    expect(shouldSyncEventToGitHubIssues(issueEv, 'governance').sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(lessonEv, 'governance').sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(decisionEv, 'governance').sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(directiveEv, 'governance').sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(commitEv, 'governance').sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(execEv, 'governance').sync).toBe(false);
    expect(shouldSyncEventToGitHubIssues(attachedEv, 'governance').sync).toBe(false);

    // Explicit 'all-legacy': includes git.commit & exec.completed
    expect(shouldSyncEventToGitHubIssues(commitEv, 'all-legacy').sync).toBe(true);
    expect(shouldSyncEventToGitHubIssues(execEv, 'all-legacy').sync).toBe(true);

    // Git ref & remote validation
    expect(validateGitRefName('refs/numberone/stream')).toBe('refs/numberone/stream');
    expect(validateGitRefName('refs/heads/numberone-stream')).toBe('refs/heads/numberone-stream');
    expect(() => validateGitRefName('main')).toThrow(/Invalid Git stream ref/);
    expect(() => validateGitRefName('--upload-pack=evil')).toThrow(/Invalid Git stream ref/);
    expect(() => validateGitRefName('refs/numberone/../HEAD')).toThrow(/Invalid Git stream ref/);
    expect(() => validateGitRefName('refs/numberone/stream.lock')).toThrow(/Invalid Git stream ref/);
    expect(() => validateGitRefName('refs/numberone/foo@{0}')).toThrow(/Invalid Git stream ref/);

    expect(validateGitRemoteName('origin')).toBe('origin');
    expect(validateGitRemoteName('')).toBe('');
    expect(() => validateGitRemoteName('--evil')).toThrow(/Invalid Git remote name/);
    expect(() => validateGitRemoteName('origin evil')).toThrow(/Invalid Git remote name/);
  });

  it('syncs only issue.* to real local GitHub HTTP API, truncates oversized issues with overflow blobs, and recovers from 422 without stalling syncedUpToSeq', async () => {
    const ghServer = await startLocalGitHubServer('fcstr', 'dungeon-crawler');
    const ws = createTempDir('n1-gh-http-');

    const ghAdapter = new GitHubPersistenceAdapter({
      enabled: true,
      owner: 'fcstr',
      repo: 'dungeon-crawler',
      apiBaseUrl: ghServer.url,
      token: 'test-token-local',
      useGhCli: false,
      allowPrivateHosts: true
    });

    const agent = new NumberOneAgent(ws, [ghAdapter]);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    // Record stream/telemetry/memory events (must NOT pollute GitHub Issues!)
    const hugePaths = Array.from({ length: 3_000 }, (_, i) => `src/dungeon/room_${i}.ts`);
    agent.recordEvent({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: 'fcstr' },
      summary: 'Initial commit with 3,000 files',
      affectedPaths: hugePaths,
      payload: { sha: 'b'.repeat(40), changedFiles: hugePaths }
    });
    agent.recordEvent({
      type: 'exec.completed',
      actor: { kind: 'watcher', id: 'runner' },
      summary: 'npm test passed'
    });
    agent.captureLesson({
      title: 'Never load all sprites synchronously',
      problem: 'Frame hitch',
      rootCause: 'Sync IO',
      resolution: 'Async streaming',
      preventionRule: 'Load textures asynchronously'
    });
    agent.recordDecision({
      title: 'Use Canvas2D tilemap renderer',
      decision: 'Canvas2D',
      rationale: 'Lightweight'
    });
    agent.issueDirective({
      title: 'Cap entity count per room',
      directive: 'Max 64 entities per room',
      rationale: 'Keep 60 FPS'
    });

    // Record an oversized real Scrum issue (>200 KB affectedPaths + description) and resolve it
    const oversizedIssue = agent.openIssue({
      title: 'Oversized tilemap memory spike on Floor 9',
      description: 'Detailed repro trace:\n' + 'M'.repeat(90_000),
      kind: 'bug',
      priority: 'critical',
      ownerOfficer: 'engineering',
      affectedPaths: hugePaths
    });
    const oversizedIssueId = String(oversizedIssue.payload.issueId);
    agent.resolveIssue(oversizedIssueId, 'Implemented LRU tile eviction cache');

    const [push1] = await agent.syncPush();
    expect(push1!.failedCount).toBe(0);
    expect(push1!.errors).toEqual([]);
    expect(push1!.pushedCount).toBe(2); // ONLY issue.opened + issue.resolved!
    expect(push1!.fallbackOnlyCount).toBeGreaterThanOrEqual(6);
    expect(push1!.syncedUpToSeq).toBeGreaterThanOrEqual(oversizedIssue.seq + 1);

    // GitHub repo has strictly 1 Issue (closed) + 1 comment — ZERO telemetry/commit/lesson issues!
    expect(ghServer.issues).toHaveLength(1);
    expect(ghServer.issues[0]!.title).toContain('Oversized tilemap memory spike');
    expect(ghServer.issues[0]!.state).toBe('closed');
    expect(ghServer.issues[0]!.body.length).toBeLessThanOrEqual(GITHUB_MAX_BODY_CHARS);
    expect(ghServer.comments).toHaveLength(1);

    // Overflow fallback blob was persisted in .numberone/stream/blobs/ and cited in the GitHub Issue!
    const issueMeta = parseGitHubEmbeddedMeta(ghServer.issues[0]!.body);
    expect(issueMeta?.hash).toBe(oversizedIssue.hash);
    expect(issueMeta?.fallbackFields).toContain('affectedPaths');
    expect(issueMeta?.fallbackFields).toContain('payload');
    const overflowBlobMeta = issueMeta?.fallbackBlobs.find((b) => b.key === 'github-overflow-payload');
    expect(overflowBlobMeta).toBeDefined();
    const storedOverflowJson = agent.store.readBlobUtf8(overflowBlobMeta!.sha256);
    expect(storedOverflowJson).toContain('src/dungeon/room_2999.ts');
    expect(storedOverflowJson).toContain('M'.repeat(1_000));

    // Only issue-relevant labels provisioned (no unused n1:party-mode / n1:lesson label spam)
    expect(ghServer.labels).toContain('n1:issue');
    expect(ghServer.labels).not.toContain('n1:party-mode');
    expect(ghServer.labels).not.toContain('n1:lesson');

    // Distributed integrity verification passes cleanly!
    const integrity = await agent.verifyIntegrity(true);
    expect(integrity.valid).toBe(true);
    expect(integrity.remoteChecks[0]!.driftErrors).toEqual([]);

    // Now test 422 compact-body automatic retry when server enforces a smaller body limit (6,000 chars)
    ghServer.setMaxBodyChars(6_000);
    const mediumIssue = agent.openIssue({
      title: 'Medium issue triggering server 422 compact retry',
      description: 'Z'.repeat(5_500),
      kind: 'story',
      priority: 'medium',
      affectedPaths: Array.from({ length: 40 }, (_, i) => `src/module_${i}.ts`)
    });
    const [push2] = await agent.syncPush();
    expect(push2!.failedCount).toBe(0);
    expect(push2!.pushedCount).toBe(1);
    expect(ghServer.issues).toHaveLength(2);
    expect(ghServer.issues[1]!.body.length).toBeLessThanOrEqual(4_096);
    expect(parseGitHubEmbeddedMeta(ghServer.issues[1]!.body)?.hash).toBe(mediumIssue.hash);

    // Now test permanent 422 rejection: must NOT stall syncedUpToSeq for subsequent events!
    ghServer.setMaxBodyChars(GITHUB_MAX_BODY_CHARS);
    ghServer.setRejectTitleSubstring('POISON_422_ISSUE');
    const poisonIssue = agent.openIssue({
      title: 'POISON_422_ISSUE rejected permanently by server',
      description: 'Will get HTTP 422 even on compact retry',
      kind: 'bug'
    });
    const healthyAfterPoison = agent.openIssue({
      title: 'Healthy issue immediately after poison 422 issue',
      description: 'Must still push and advance syncedUpToSeq',
      kind: 'task'
    });

    const [push3] = await agent.syncPush();
    expect(push3!.failedCount).toBe(1);
    expect(push3!.errors[0]).toContain(`Event #${poisonIssue.seq}`);
    expect(push3!.pushedCount).toBe(1);
    // syncedUpToSeq MUST advance all the way to healthyAfterPoison.seq — NOT stall at poisonIssue.seq - 1!
    expect(push3!.syncedUpToSeq).toBe(healthyAfterPoison.seq);
    expect(ghServer.issues.some((i) => i.title.includes('Healthy issue immediately after'))).toBe(true);

    // Next sync after a new issue must have 0 failures (poison event stays safely in .numberone fallback)
    const followUp = agent.openIssue({
      title: 'Follow-up issue on next sync',
      description: 'Sync must remain unstalled',
      kind: 'task'
    });
    const [push4] = await agent.syncPush();
    expect(push4!.failedCount).toBe(0);
    expect(push4!.errors).toEqual([]);
    expect(push4!.pushedCount).toBe(1);
    expect(push4!.syncedUpToSeq).toBe(followUp.seq);

    // Verify transient 500 error STILL stays retryable (does NOT permanently discard event)
    ghServer.setRejectTitleSubstring(null);
    ghServer.setFailNextIssuePostStatus(500);
    const transientIssue = agent.openIssue({
      title: 'Issue hitting transient 500 error',
      description: 'Should be retried on next sync',
      kind: 'bug'
    });
    const [push5] = await agent.syncPush();
    expect(push5!.failedCount).toBe(1);
    expect(push5!.syncedUpToSeq).toBeLessThan(transientIssue.seq);

    // Server recovers on next push -> transientIssue succeeds and watermark catches up!
    const [push6] = await agent.syncPush();
    expect(push6!.failedCount).toBe(0);
    expect(push6!.pushedCount).toBe(1);
    expect(push6!.syncedUpToSeq).toBe(transientIssue.seq);
  });

  it('auto-pairs native Git stream persistence (refs/numberone/stream) with GitHub sync, pushes >200 KB commits & binary blobs to a real bare remote without touching working tree, and detects tampering', async () => {
    const prevAllowPrivate = process.env.N1_ALLOW_PRIVATE_HOSTS;
    process.env.N1_ALLOW_PRIVATE_HOSTS = '1';
    const ghServer = await startLocalGitHubServer('fcstr', 'dungeon-crawler');

    try {
      const bareRemote = createTempDir('n1-bare-remote-');
      runGit(bareRemote, ['init', '--bare']);

      const wsA = createTempDir('n1-git-ws-a-');
      initGitRepo(wsA);
      runGit(wsA, ['remote', 'add', 'origin', bareRemote]);

      // Create an initial commit with 800 long-path files (reproducing >100 KB backfill git.commit)
      const assetsDir = path.join(wsA, 'assets', 'sprites', 'dungeon_crawler_tileset_v1');
      fs.mkdirSync(assetsDir, { recursive: true });
      for (let i = 0; i < 800; i++) {
        fs.writeFileSync(
          path.join(assetsDir, `dungeon_room_tile_${String(i).padStart(4, '0')}_albedo_specular.txt`),
          `t${i}\n`
        );
      }
      runGit(wsA, ['add', '.']);
      runGit(wsA, ['commit', '-m', 'Initial dungeon-crawler commit with 800 long-path assets']);
      runGit(wsA, ['push', '-u', 'origin', 'main']);

      // Attach WITH real git hooks installed (verifies `git push --no-verify` never triggers pre-push hook loop!)
      const agentA = new NumberOneAgent(wsA);
      agentA.attach({
        installHooks: true,
        installShims: false,
        backfillGitCommits: 10,
        config: {
          persistence: {
            github: {
              enabled: true,
              owner: 'fcstr',
              repo: 'dungeon-crawler',
              apiBaseUrl: ghServer.url,
              useGhCli: false,
              // Pass token + allowPrivateHosts via config (loaded by PersistenceFabric when N1_ALLOW_PRIVATE_HOSTS=1)
              ...({ token: 'local-test-token', allowPrivateHosts: true } as Record<string, unknown>)
            }
          }
        }
      });

      // Dirty both working tree and staging index AFTER attach & BEFORE syncPush to prove zero interference
      fs.writeFileSync(path.join(wsA, 'staged-work.txt'), 'staged content\n');
      runGit(wsA, ['add', 'staged-work.txt']);
      fs.writeFileSync(path.join(wsA, 'untracked-work.txt'), 'untracked content\n');

      const headBefore = runGit(wsA, ['rev-parse', 'HEAD']);
      const branchBefore = runGit(wsA, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const statusBefore = runGit(wsA, ['status', '--porcelain']);

      // Verify PersistenceFabric auto-paired GitPersistenceAdapter alongside GitHubPersistenceAdapter!
      const adapterBackends = agentA.persistence.getAdapters().map((a) => a.backend);
      expect(adapterBackends).toEqual(['git', 'github']);

      // Record diverse events including binary & text fallback blobs
      const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47]);
      const lessonEv = agentA.recordEvent({
        type: 'lesson.captured',
        actor: { kind: 'numberone', id: 'numberone' },
        summary: 'Lesson: Stream tile chunks asynchronously',
        payload: {
          lessonId: 'les-tile-async',
          title: 'Stream tile chunks asynchronously',
          problem: 'Stutter on level load',
          rootCause: 'Sync read',
          resolution: 'Async worker pool',
          preventionRule: 'Never block render thread'
        },
        fallbackBlobs: [
          { key: 'trace', content: 'Full profiler trace text', contentType: 'text/plain' },
          { key: 'frame-dump', content: binaryPayload, contentType: 'application/octet-stream' }
        ]
      });
      const openIssueEv = agentA.openIssue({
        title: 'Add minimap fog-of-war toggle',
        description: 'Allow players to toggle minimap overlay with M key',
        kind: 'story',
        priority: 'medium',
        ownerOfficer: 'engineering'
      });
      agentA.resolveIssue(String(openIssueEv.payload.issueId), 'Implemented M key toggle');

      // Run first syncPush!
      const pushReports1 = await agentA.syncPush();
      expect(pushReports1).toHaveLength(2);

      const gitPush1 = pushReports1.find((r) => r.backend.startsWith('git:'))!;
      const ghPush1 = pushReports1.find((r) => r.backend.startsWith('github:'))!;
      expect(gitPush1.failedCount).toBe(0);
      expect(gitPush1.errors).toEqual([]);
      expect(gitPush1.pushedCount).toBeGreaterThanOrEqual(6);
      expect(ghPush1.failedCount).toBe(0);
      expect(ghPush1.errors).toEqual([]);
      expect(ghPush1.pushedCount).toBe(2); // ONLY issue.opened + issue.resolved!

      // GitHub Issues has strictly 1 closed issue (ZERO git.commit / workspace.attached / lesson issues!)
      expect(ghServer.issues).toHaveLength(1);
      expect(ghServer.issues[0]!.state).toBe('closed');
      expect(ghServer.comments).toHaveLength(1);

      // Working tree, HEAD, branch, and staged index MUST be 100% untouched!
      expect(runGit(wsA, ['rev-parse', 'HEAD'])).toBe(headBefore);
      expect(runGit(wsA, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(branchBefore);
      expect(runGit(wsA, ['status', '--porcelain'])).toBe(statusBefore);

      // Bare remote received refs/numberone/stream and did NOT create any extra branch under refs/heads!
      const remoteStreamTip = runGit(bareRemote, ['rev-parse', '--verify', DEFAULT_GIT_STREAM_REF]);
      expect(remoteStreamTip).toMatch(/^[a-f0-9]{40,64}$/);
      const remoteHeads = runGit(bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
      expect(remoteHeads).toBe('refs/heads/main');

      // Read back full stream & blobs losslessly from the bare remote via GitPersistenceAdapter
      const gitAdapterA = agentA.persistence
        .getAdapters()
        .find((a): a is GitPersistenceAdapter => a.backend === 'git')!;
      const persistedEvents = gitAdapterA.readEventsFromRef();
      expect(persistedEvents.length).toBe(gitPush1.pushedCount);
      const persistedCommitEv = persistedEvents.find((e) => e.type === 'git.commit');
      expect(persistedCommitEv).toBeDefined();
      expect(persistedCommitEv!.affectedPaths.length).toBe(800);
      expect(JSON.stringify(persistedCommitEv).length).toBeGreaterThan(100_000);

      // Binary & text fallback blobs round-tripped bit-for-bit in Git!
      const textBlobRef = lessonEv.blobs.find((b) => b.key === 'trace')!;
      const binBlobRef = lessonEv.blobs.find((b) => b.key === 'frame-dump')!;
      expect(gitAdapterA.readBlobFromRef(textBlobRef.sha256)?.toString('utf8')).toBe(
        'Full profiler trace text'
      );
      expect(gitAdapterA.readBlobFromRef(binBlobRef.sha256)).toEqual(binaryPayload);

      // Second syncPush immediately after MUST be an idempotent no-op (zero new Git commits, zero sync loops!)
      const pushReports2 = await agentA.syncPush();
      const gitPush2 = pushReports2.find((r) => r.backend.startsWith('git:'))!;
      const ghPush2 = pushReports2.find((r) => r.backend.startsWith('github:'))!;
      expect(gitPush2.pushedCount).toBe(0);
      expect(gitPush2.failedCount).toBe(0);
      expect(ghPush2.pushedCount).toBe(0);
      expect(ghPush2.failedCount).toBe(0);
      expect(runGit(bareRemote, ['rev-parse', '--verify', DEFAULT_GIT_STREAM_REF])).toBe(remoteStreamTip);

      // Record one more substantive event -> next syncPush includes intervening sync.pushed so hash chain stays 100% contiguous!
      const nextDecision = agentA.recordDecision({
        title: 'Store save games as versioned JSON',
        decision: 'Versioned JSON saves',
        rationale: 'Easy migration'
      });
      const pushReports3 = await agentA.syncPush();
      const gitPush3 = pushReports3.find((r) => r.backend.startsWith('git:'))!;
      expect(gitPush3.failedCount).toBe(0);
      expect(gitPush3.pushedCount).toBeGreaterThanOrEqual(2); // intervening sync.pushed + decision.recorded

      const persistedAfter3 = gitAdapterA.readEventsFromRef();
      expect(persistedAfter3[persistedAfter3.length - 1]!.id).toBe(nextDecision.id);
      // Assert unbroken contiguous seq 1..N and SHA-256 hash chain inside Git ref!
      let prevHash = GENESIS_HASH;
      for (let i = 0; i < persistedAfter3.length; i++) {
        expect(persistedAfter3[i]!.seq).toBe(i + 1);
        expect(persistedAfter3[i]!.prevHash).toBe(prevHash);
        prevHash = persistedAfter3[i]!.hash;
      }

      // Distributed integrity check passes across local .numberone, Git refs/numberone/stream, AND GitHub Issues!
      const integrityOk = await agentA.verifyIntegrity(true);
      expect(integrityOk.valid).toBe(true);
      expect(integrityOk.remoteChecks).toHaveLength(2);
      expect(integrityOk.remoteChecks[0]!.driftErrors).toEqual([]);
      expect(integrityOk.remoteChecks[1]!.driftErrors).toEqual([]);

      // Multi-machine test: clone bare remote into Workspace B, attach independent workspaceId, push & pull cleanly!
      const wsB = createTempDir('n1-git-ws-b-');
      runGit(wsB, ['clone', bareRemote, '.']);
      runGit(wsB, ['config', 'user.name', 'Teammate B']);
      runGit(wsB, ['config', 'user.email', 'teammate-b@example.com']);

      const agentB = new NumberOneAgent(wsB);
      agentB.attach({
        installHooks: false,
        installShims: false,
        backfillGitCommits: 0,
        config: {
          persistence: {
            git: {
              enabled: true,
              ref: DEFAULT_GIT_STREAM_REF,
              remote: 'origin',
              pushRemote: true
            }
          }
        }
      });
      agentB.openIssue({
        title: 'Teammate B reported audio crackle on Linux',
        description: 'Buffer underrun in ALSA backend',
        kind: 'bug',
        priority: 'high'
      });

      const [pushB] = await agentB.syncPush();
      expect(pushB!.failedCount).toBe(0);
      expect(pushB!.pushedCount).toBeGreaterThanOrEqual(3);

      // Workspace A pulls from bare remote: gets Workspace B's stream WITHOUT clobbering Workspace A's stream!
      const pullReportsA = await agentA.syncPull();
      const gitPullA = pullReportsA.find((r) => r.backend.startsWith('git:'))!;
      expect(gitPullA.errors).toEqual([]);
      expect(gitPullA.ingestedCount).toBeGreaterThanOrEqual(1);
      expect(
        Object.values(agentA.getState().issues).some((i) => i.title.includes('audio crackle'))
      ).toBe(true);
      // Both workspaces coexist inside index.json on refs/numberone/stream!
      const allStreams = gitAdapterA.listRemoteStreams();
      expect(allStreams.length).toBe(2);

      // Tamper with an event file inside refs/numberone/stream -> verifyIntegrity(true) MUST catch drift!
      const tipNow = gitAdapterA.getRefTipSha()!;
      const targetEvent = persistedAfter3[0]!;
      const wsIdA = agentA.store.readConfig()!.workspaceId;
      const targetPath = `streams/${wsIdA}/events/00000/${String(targetEvent.seq).padStart(8, '0')}-${targetEvent.id}.json`;
      const tamperedEventJson = Buffer.from(
        JSON.stringify({ ...targetEvent, summary: 'TAMPERED SUMMARY IN GIT REF' }, null, 2) + '\n',
        'utf8'
      );
      const tamperImport = formatFastImportStream({
        ref: DEFAULT_GIT_STREAM_REF,
        committerName: 'Attacker',
        committerEmail: 'attacker@example.com',
        timestampSec: Math.floor(Date.now() / 1000),
        message: 'Tamper event in git ref',
        parentCommit: tipNow,
        files: [{ path: targetPath, content: tamperedEventJson }]
      });
      runGit(wsA, ['fast-import', '--quiet'], tamperImport);

      const drifted = await agentA.verifyIntegrity(true);
      expect(drifted.valid).toBe(false);
      const gitCheck = drifted.remoteChecks.find((c) => c.backend.startsWith('git:'))!;
      expect(gitCheck.driftErrors.length).toBeGreaterThanOrEqual(1);
      expect(gitCheck.driftErrors[0]).toContain('integrity hash mismatch');
    } finally {
      if (prevAllowPrivate === undefined) delete process.env.N1_ALLOW_PRIVATE_HOSTS;
      else process.env.N1_ALLOW_PRIVATE_HOSTS = prevAllowPrivate;
    }
  });

  it('supports custom orphan branches, local-only Git repos without remotes, refuses to clobber checked-out branch, and handles PermanentSyncError in PersistenceFabric', async () => {
    const ws = createTempDir('n1-git-orphan-');
    initGitRepo(ws);
    fs.writeFileSync(path.join(ws, 'app.ts'), 'export const v = 1;\n');
    runGit(ws, ['add', 'app.ts']);
    runGit(ws, ['commit', '-m', 'init']);

    // 1. Custom orphan branch in a local-only repo (no remote configured)
    const orphanAdapter = new GitPersistenceAdapter({
      enabled: true,
      workspaceRoot: ws,
      ref: 'refs/heads/numberone-stream',
      remote: 'origin',
      pushRemote: true
    });
    const agent = new NumberOneAgent(ws, [orphanAdapter]);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 1 });
    const [rep] = await agent.syncPush();
    expect(rep!.failedCount).toBe(0);
    expect(rep!.pushedCount).toBeGreaterThanOrEqual(3);
    expect(runGit(ws, ['rev-parse', '--verify', 'refs/heads/numberone-stream'])).toMatch(/^[a-f0-9]{40,64}$/);
    expect(runGit(ws, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');

    // 2. Refuses to fast-import onto currently checked-out branch `refs/heads/main`
    const badTargetAdapter = new GitPersistenceAdapter({
      enabled: true,
      workspaceRoot: ws,
      ref: 'refs/heads/main',
      remote: '',
      pushRemote: false
    });
    const agentBad = new NumberOneAgent(ws, [badTargetAdapter]);
    const [badRep] = await agentBad.syncPush();
    expect(badRep!.failedCount).toBeGreaterThan(0);
    expect(badRep!.errors[0]).toContain('checked-out branch');

    // 3. Direct PersistenceFabric unit check: PermanentSyncError routes parent & dependent events to fallback without stalling watermark
    const wsPerm = createTempDir('n1-perm-err-');
    let attemptsOnPoison = 0;
    const syntheticAdapter: PersistenceAdapter = {
      backend: 'github',
      name: 'github:test/perm',
      isConfigured: () => true,
      ensureTaxonomy: async () => {},
      pushEvent: async (ev: StreamEvent, _ctx: PushEventContext): Promise<PushEventOutcome> => {
        if (ev.type !== 'issue.opened' && ev.type !== 'issue.resolved') {
          return { synced: false, fallbackFields: ['fullEvent'] };
        }
        if (ev.summary.includes('OVERSIZED')) {
          attemptsOnPoison++;
          throw new PermanentSyncError('422 body is too long', 'oversizedBody', 422);
        }
        const ref: RemoteRecordRef = {
          backend: 'github',
          externalId: String(ev.seq),
          externalKey: String(ev.seq),
          entityType: 'issue',
          syncedAt: new Date().toISOString(),
          syncedHash: ev.hash,
          fallbackFields: []
        };
        return { synced: true, ref, entityKey: `issue:${String(ev.payload.issueId)}`, fallbackFields: [] };
      },
      pullExternalEvents: async () => [],
      verifyRemoteRef: async () => ({ ok: true })
    };
    const permAgent = new NumberOneAgent(wsPerm, [syntheticAdapter]);
    permAgent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    const badIssue = permAgent.openIssue({ title: 'OVERSIZED issue', description: 'too big' });
    // Dependent event on the permanently rejected issue must NOT stall watermark either!
    permAgent.resolveIssue(String(badIssue.payload.issueId), 'closed locally');
    const goodIssue = permAgent.openIssue({ title: 'NORMAL issue', description: 'ok' });

    const [p1] = await permAgent.syncPush();
    expect(p1!.failedCount).toBe(1);
    expect(p1!.pushedCount).toBe(1);
    expect(p1!.syncedUpToSeq).toBe(goodIssue.seq);
    expect(attemptsOnPoison).toBe(1);

    const [p2] = await permAgent.syncPush();
    expect(p2!.failedCount).toBe(0);
    expect(p2!.pushedCount).toBe(0);
    expect(attemptsOnPoison).toBe(1); // Not retried endlessly!
  });

  it('executes compiled CLI attach --git-stream --github, doctor, sync push, and verify end-to-end', async () => {
    const bareRemote = createTempDir('n1-cli-bare-');
    runGit(bareRemote, ['init', '--bare']);

    const ws = createTempDir('n1-cli-git-sync-');
    initGitRepo(ws);
    runGit(ws, ['remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(ws, 'index.ts'), 'export const hello = "world";\n');
    runGit(ws, ['add', '.']);
    runGit(ws, ['commit', '-m', 'initial commit']);
    runGit(ws, ['push', '-u', 'origin', 'main']);

    const runCliBin = (args: string[], extraEnv: Record<string, string> = {}) => {
      const stdout = execFileSync(process.execPath, [CLI_BIN, ...args, '--workspace', ws], {
        cwd: ws,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...extraEnv }
      });
      return JSON.parse(stdout);
    };

    // 1. Attach with native Git stream persistence via CLI
    const attached = runCliBin([
      'attach',
      '--no-shims',
      '--git-stream',
      '--git-ref',
      'refs/numberone/stream',
      '--git-remote',
      'origin',
      '--json'
    ]);
    expect(attached.config.persistence.git.enabled).toBe(true);
    expect(attached.config.persistence.git.ref).toBe('refs/numberone/stream');

    // 2. Doctor reports Git stream persistence accurately
    const doctor = runCliBin(['doctor', '--json']);
    expect(doctor.healthy).toBe(true);
    expect(doctor.backends.git.enabled).toBe(true);
    expect(doctor.backends.git.ref).toBe('refs/numberone/stream');
    expect(doctor.backends.github.issueSyncMode).toBe('issues-only');

    // 3. Record issue & lesson, then run `n1 sync push --json` and `n1 verify --json`
    runCliBin(['lesson', '--title', 'Persist stream in Git', '--resolution', 'Use refs/numberone/stream', '--json']);
    runCliBin(['issue', 'open', '--title', 'Add level editor', '--desc', 'Editor UI', '--json']);

    const syncRes = runCliBin(['sync', 'push', '--json']);
    expect(syncRes.push).toHaveLength(1);
    expect(syncRes.push[0].backend).toBe('git:origin@refs/numberone/stream');
    expect(syncRes.push[0].failedCount).toBe(0);
    expect(syncRes.push[0].pushedCount).toBeGreaterThanOrEqual(5);

    const verifyRes = runCliBin(['verify', '--json']);
    expect(verifyRes.valid).toBe(true);
    expect(verifyRes.remoteChecks[0].backend).toBe('git:origin@refs/numberone/stream');
    expect(verifyRes.remoteChecks[0].driftErrors).toEqual([]);

    // Confirm bare remote received the ref
    expect(runGit(bareRemote, ['rev-parse', '--verify', 'refs/numberone/stream'])).toMatch(
      /^[a-f0-9]{40,64}$/
    );
  });

  it('reconciles diverged multi-machine Git stream histories cleanly without force-push and caps >200 KB commits even in all-legacy GitHub mode', async () => {
    // 1. Diverged Git stream push reconciliation (both workspaces commit locally before pushing)
    const bareRemote = createTempDir('n1-diverge-bare-');
    runGit(bareRemote, ['init', '--bare']);

    const ws1 = createTempDir('n1-diverge-1-');
    initGitRepo(ws1);
    runGit(ws1, ['remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(ws1, 'README.md'), '# Shared repo\n');
    runGit(ws1, ['add', '.']);
    runGit(ws1, ['commit', '-m', 'init']);
    runGit(ws1, ['push', '-u', 'origin', 'main']);

    const ws2 = createTempDir('n1-diverge-2-');
    runGit(ws2, ['clone', bareRemote, '.']);
    runGit(ws2, ['config', 'user.name', 'Dev Two']);
    runGit(ws2, ['config', 'user.email', 'dev2@example.com']);

    // Both workspaces first commit locally (pushRemote: false) -> completely independent orphan commits on refs/numberone/stream!
    const agent1Local = new NumberOneAgent(ws1, [
      new GitPersistenceAdapter({
        enabled: true,
        workspaceRoot: ws1,
        ref: DEFAULT_GIT_STREAM_REF,
        remote: 'origin',
        pushRemote: false
      })
    ]);
    agent1Local.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    agent1Local.captureLesson({
      title: 'Dev 1 offline lesson',
      problem: 'Offline issue 1',
      rootCause: 'Cause 1',
      resolution: 'Fix 1',
      preventionRule: 'Rule 1'
    });
    expect((await agent1Local.syncPush())[0]!.failedCount).toBe(0);

    // Dev 2 attaches and pushes to remote first!
    const agent2 = new NumberOneAgent(ws2);
    agent2.attach({
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      config: {
        persistence: {
          git: { enabled: true, ref: DEFAULT_GIT_STREAM_REF, remote: 'origin', pushRemote: true }
        }
      }
    });
    agent2.captureLesson({
      title: 'Dev 2 remote lesson',
      problem: 'Issue 2',
      rootCause: 'Cause 2',
      resolution: 'Fix 2',
      preventionRule: 'Rule 2'
    });
    expect((await agent2.syncPush())[0]!.failedCount).toBe(0);

    // Now Dev 1 records another event and enables remote push -> local & remote histories have diverged!
    const ws1Cfg = agent1Local.store.readConfig()!;
    ws1Cfg.persistence.git = {
      enabled: true,
      ref: DEFAULT_GIT_STREAM_REF,
      remote: 'origin',
      pushRemote: true
    };
    agent1Local.store.writeConfig(ws1Cfg);
    const agent1Online = new NumberOneAgent(ws1);
    agent1Online.recordDecision({
      title: 'Dev 1 online decision',
      decision: 'Merge cleanly',
      rationale: 'Never force-push stream refs'
    });
    const [mergedPush] = await agent1Online.syncPush();
    expect(mergedPush!.failedCount).toBe(0);
    expect(mergedPush!.errors).toEqual([]);

    // Verify BOTH workspaces' streams AND earlier offline events from Dev 1 are intact on the remote!
    const gitAdapter1 = agent1Online.persistence
      .getAdapters()
      .find((a): a is GitPersistenceAdapter => a.backend === 'git')!;
    const remoteStreams = gitAdapter1.listRemoteStreams();
    expect(remoteStreams).toHaveLength(2);
    const dev1Events = gitAdapter1.readEventsFromRef(ws1Cfg.workspaceId);
    expect(dev1Events.some((e) => e.summary.includes('Dev 1 offline lesson'))).toBe(true);
    expect(dev1Events.some((e) => e.summary.includes('Dev 1 online decision'))).toBe(true);
    const ws2Id = agent2.store.readConfig()!.workspaceId;
    const dev2Events = gitAdapter1.readEventsFromRef(ws2Id);
    expect(dev2Events.some((e) => e.summary.includes('Dev 2 remote lesson'))).toBe(true);
    expect((await agent1Online.verifyIntegrity(true)).valid).toBe(true);

    // 2. Opt-in `all-legacy` mode with >200 KB `git.commit` still respects 65,536-char limit without 422
    const ghServer = await startLocalGitHubServer('fcstr', 'legacy-repo');
    const wsLegacy = createTempDir('n1-legacy-gh-');
    const legacyGh = new GitHubPersistenceAdapter({
      enabled: true,
      owner: 'fcstr',
      repo: 'legacy-repo',
      apiBaseUrl: ghServer.url,
      token: 'legacy-tok',
      useGhCli: false,
      allowPrivateHosts: true,
      issueSyncMode: 'all-legacy'
    });
    const legacyAgent = new NumberOneAgent(wsLegacy, [legacyGh]);
    legacyAgent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    const hugeFiles = Array.from({ length: 3_500 }, (_, i) => `packages/world/zone_${i}/chunk_${i}.json`);
    const hugeCommit = legacyAgent.recordEvent({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: 'fcstr' },
      summary: 'Giant initial commit backfill',
      affectedPaths: hugeFiles,
      payload: { sha: 'c'.repeat(40), changedFiles: hugeFiles }
    });
    expect(JSON.stringify(hugeCommit).length).toBeGreaterThan(200_000);

    const [legacyRep] = await legacyAgent.syncPush();
    expect(legacyRep!.failedCount).toBe(0);
    expect(legacyRep!.errors).toEqual([]);
    const commitIssue = ghServer.issues.find((i) => i.title.includes('Giant initial commit backfill'));
    expect(commitIssue).toBeDefined();
    expect(commitIssue!.body.length).toBeLessThanOrEqual(GITHUB_MAX_BODY_CHARS);
    expect(parseGitHubEmbeddedMeta(commitIssue!.body)?.hash).toBe(hugeCommit.hash);
    expect((await legacyAgent.verifyIntegrity(true)).valid).toBe(true);
  });
});

