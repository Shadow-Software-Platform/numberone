import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StreamStore } from '../src/core/stream-store.js';
import { runWatchedCommand } from '../src/watchers/command-runner.js';
import { recordGitHookEvent } from '../src/watchers/git-hooks.js';
import { ingestTranscriptFile } from '../src/watchers/transcript-ingestor.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('High-Resolution Upstream Number One Event Producers', () => {
  it('captures numeric insertions, deletions, and filesChanged on git.commit hook', () => {
    const dir = makeTempDir('n1-hires-git-');
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test Author'], { cwd: dir, stdio: 'ignore' });

    fs.writeFileSync(path.join(dir, 'sample.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    execFileSync('git', ['add', 'sample.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: add sample'], { cwd: dir, stdio: 'ignore' });

    const store = new StreamStore(dir);
    store.init({ workspaceName: 'test-git' });

    const ev = recordGitHookEvent(store, 'post-commit');
    expect(ev).not.toBeNull();
    expect(ev!.type).toBe('git.commit');
    expect(ev!.payload.filesChanged).toBe(1);
    expect(ev!.payload.insertions).toBe(3);
    expect(ev!.payload.deletions).toBe(0);
  });

  it('captures stdoutBytes and stderrBytes alongside redacted excerpts on exec.completed', async () => {
    const dir = makeTempDir('n1-hires-exec-');
    const store = new StreamStore(dir);
    store.init({ workspaceName: 'test-exec' });

    const res = await runWatchedCommand(store, {
      command: 'node -e "console.log(12345)"',
      argv: [process.execPath, '-e', 'console.log("telemetry-ok-12345")'],
      silent: true,
      enrich: false,
      pushToBridge: false
    });

    expect(res.exitCode).toBe(0);
    expect(res.endEvent.type).toBe('exec.completed');
    expect(Number(res.endEvent.payload.stdoutBytes)).toBeGreaterThan(0);
    expect(res.endEvent.payload.stderrBytes).toBe(0);
    expect(String(res.endEvent.payload.stdoutExcerpt)).toContain('telemetry-ok-12345');
  });

  it('parses native Antigravity transcript lines with tokens, stepIndex, and redacted toolCalls', () => {
    const dir = makeTempDir('n1-hires-transcript-');
    const store = new StreamStore(dir);
    store.init({ workspaceName: 'test-transcript' });

    const transcriptPath = path.join(dir, 'antigravity-transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-24T15:10:00.000Z',
        content: 'Audit telemetry resolution'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-24T15:10:03.000Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 31000,
        cache_read_tokens: 22000,
        output_tokens: 890,
        thinking: 'Checking src/core/types.ts',
        tool_calls: [
          { name: 'read_file', args: { Path: 'src/core/types.ts', apiKey: 'sk-proj-secret1234567890abcdefghij' } }
        ]
      })
    ];
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');

    const res = ingestTranscriptFile(store, { filePath: transcriptPath, harness: 'antigravity' });
    expect(res.detectedFormat).toBe('jsonl');
    const turns = res.eventsIngested.filter((e) => e.type === 'chat.turn');
    expect(turns.length).toBeGreaterThanOrEqual(2);
    expect(turns[0]!.actor.kind).toBe('human');
    const planner = turns[1]!;
    expect(planner.actor.kind).toBe('ai-agent');
    expect(planner.payload.inputTokens).toBe(31000);
    expect(planner.payload.cacheReadTokens).toBe(22000);
    expect(planner.payload.outputTokens).toBe(890);
    expect(planner.payload.stepIndex).toBe(1);
    expect(planner.payload.toolCallCount).toBe(1);
    const tc = (planner.payload.toolCalls as Array<{ name: string; argsPreview?: string }>)[0]!;
    expect(tc.name).toBe('read_file');
    expect(tc.argsPreview).not.toContain('sk-proj-secret');
  });
});
