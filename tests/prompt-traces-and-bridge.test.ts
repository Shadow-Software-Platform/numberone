import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEnvelope } from '../src/bridge/types.js';
import { NumberOneMcpServer } from '../src/harness/mcp-server.js';
import { NumberOneAgent } from '../src/harness/number-one.js';
import { ingestTranscriptFile } from '../src/watchers/transcript-ingestor.js';

const execFileAsync = promisify(execFile);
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

describe('Prompt Traces (Input, Inference/Thinking, Output) & Real-Time Bridge Production', () => {
  it('stores redacted input, inference, and output with fallback blobs, replays deterministically, and publishes over StreamBridge', async () => {
    const ws = makeTempDir('n1-prompt-trace-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const bridge = agent.createBridge({
      enableSocket: false,
      http: { enabled: false },
      syncLiveFeed: true
    });
    await bridge.start();

    const received: BridgeEnvelope[] = [];
    const sub = bridge.subscribe(
      {
        harness: 'bridge-consumer',
        topics: ['prompts']
      },
      (env) => received.push(env)
    );

    const longOutput = `Completed installation cleanly.\n${'details '.repeat(700)}`;
    const ev = agent.recordPrompt({
      input: 'Install bridge with token ghp_abcdefghijklmnopqrstuvwxyz1234',
      inference: 'Checking Debian 11 glibc compatibility before extracting Node 22 tarball.',
      output: longOutput,
      model: 'gemini-2.5-pro',
      latencyMs: 315,
      harness: 'antigravity',
      affectedPaths: ['deploy/linux/install-linux-service.sh']
    });

    expect(ev.type).toBe('chat.turn');
    expect(ev.payload.input).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(ev.payload.input).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
    expect(ev.payload.inference).toBe(
      'Checking Debian 11 glibc compatibility before extracting Node 22 tarball.'
    );
    expect(ev.blobs.some((b) => b.key === 'promptOutput')).toBe(true);

    // Bridge received the prompt trace in real time on the 'prompts' topic
    expect(received.length).toBe(1);
    expect(received[0]?.topic).toBe('prompts');
    expect(received[0]?.promptTrace?.input).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(received[0]?.promptTrace?.inference).toContain('Debian 11 glibc');
    expect(received[0]?.promptTrace?.output).toContain('Completed installation cleanly.');
    expect(received[0]?.promptTrace?.outputBlobHash).toMatch(/^[a-f0-9]{64}$/);
    expect(received[0]?.promptTrace?.model).toBe('gemini-2.5-pro');
    expect(received[0]?.promptTrace?.latencyMs).toBe(315);

    // Live feed file live-prompts.json was written atomically for file-based / external Bridge consumers
    const status = bridge.getStatus();
    expect(status.promptsPropagated).toBe(1);
    const livePrompts = JSON.parse(fs.readFileSync(status.liveFeedPaths.promptsJson, 'utf8')) as {
      promptCount: number;
      prompts: Array<{ input: string; inference: string; output: string }>;
    };
    expect(livePrompts.promptCount).toBe(1);
    expect(livePrompts.prompts[0]?.inference).toContain('Debian 11 glibc');

    // Cold deterministic replay rebuilds promptTraces identically
    const rebuilt = agent.replayEngine.replay({ persistSnapshot: false });
    expect(rebuilt.promptTraces.length).toBe(1);
    expect(rebuilt.promptTraces[0]?.eventId).toBe(ev.id);
    expect(agent.store.verifyIntegrity().valid).toBe(true);

    sub.unsubscribe();
    await bridge.stop();
  });

  it('correlates multi-turn JSONL transcripts into promptTraces and exposes record_prompt + numberone://prompts over MCP', async () => {
    const ws = makeTempDir('n1-prompt-mcp-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const transcriptPath = path.join(ws, 'antigravity-session.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ role: 'user', content: 'Connect my Shadow Software Platform tenant' }),
        JSON.stringify({
          role: 'assistant',
          model: 'gemini-2.5-pro',
          thinking: 'Verify TenantRecord uses tenantId instead of id.',
          content: 'Created tenant Shadow Software Platform under group Antigravity.'
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const ingested = ingestTranscriptFile(agent.store, {
      filePath: transcriptPath,
      harness: 'antigravity'
    });
    expect(ingested.thinkingCount).toBe(1);

    const tracesAfterIngest = agent.getPromptTraces({ harness: 'antigravity' });
    const assistantTrace = tracesAfterIngest.find((t) => t.output.includes('Created tenant'));
    expect(assistantTrace).toBeDefined();
    expect(assistantTrace!.input).toBe('Connect my Shadow Software Platform tenant');
    expect(assistantTrace!.inference).toBe('Verify TenantRecord uses tenantId instead of id.');
    expect(assistantTrace!.output).toBe('Created tenant Shadow Software Platform under group Antigravity.');

    // MCP record_prompt + numberone://prompts resource
    const mcp = new NumberOneMcpServer(agent);
    await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity' } } });
    const toolRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'record_prompt',
        arguments: {
          input: 'Run full test suite',
          inference: 'Executing vitest and typecheck before opening PR',
          output: 'All tests passed.',
          model: 'gemini-2.5-pro'
        }
      }
    });
    expect(toolRes?.error).toBeUndefined();

    const readRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'numberone://prompts' }
    });
    const contents = (readRes?.result as { contents: Array<{ text: string }> }).contents;
    const promptsJson = JSON.parse(contents[0]!.text) as Array<{ input: string; inference: string; output: string }>;
    const mcpTrace = promptsJson.find((p) => p.input === 'Run full test suite');
    expect(mcpTrace?.inference).toBe('Executing vitest and typecheck before opening PR');
    expect(mcpTrace?.output).toBe('All tests passed.');
  });

  it('executes compiled CLI `n1 prompt` and `n1 prompts --json` cleanly', async () => {
    const ws = makeTempDir('n1-prompt-cli-');
    const cliPath = path.resolve(process.cwd(), 'dist', 'cli.js');
    await execFileAsync(process.execPath, [cliPath, 'attach', ws, '--no-hooks', '--no-shims', '--json']);

    await execFileAsync(process.execPath, [
      cliPath,
      'prompt',
      '--workspace',
      ws,
      '--input',
      'Explain event sourcing',
      '--inference',
      'Summarizing append-only SHA-256 hash-chained stream store',
      '--output',
      'All state changes are appended as immutable hash-chained events.',
      '--harness',
      'antigravity',
      '--model',
      'gemini-2.5-pro',
      '--json'
    ]);

    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'prompts',
      '--workspace',
      ws,
      '--json'
    ]);
    const parsed = JSON.parse(stdout) as {
      count: number;
      prompts: Array<{ input: string; inference: string; output: string; harness: string }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.prompts[0]?.input).toBe('Explain event sourcing');
    expect(parsed.prompts[0]?.inference).toContain('SHA-256');
    expect(parsed.prompts[0]?.output).toContain('immutable hash-chained events');
    expect(parsed.prompts[0]?.harness).toBe('antigravity');
  });
});
