import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { NumberOneAgent } from '../src/harness/number-one.js';
import { resolveDotPath, WhitepaperConfig } from '../src/core/whitepaper.js';

const tmpDirs: string[] = [];
const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliCmd(ws: string, args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args, '--workspace', ws], {
      cwd: ws,
      encoding: 'utf8',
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

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Living Whitepaper Engine — Evidence Sync, Anti-Hallucination & Cryptographic Ledger', () => {
  it('synchronizes template, receipt_table, and sor_summary blocks deterministically with fixed-point idempotency', () => {
    const ws = createTempDir('n1-wp-sync-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    agent.issueDirective({
      title: 'Zero Unsafe Invariant',
      directive: 'All core modules MUST forbid unsafe memory access.',
      rationale: 'Memory safety invariant',
      severity: 'blocking'
    });
    agent.recordDecision({
      title: 'ADR-01 Deterministic Fixed-Point Arithmetic',
      decision: 'Use Q16.16 fixed-point across embedded targets',
      rationale: 'Zero soft-float overhead on Cortex-M0+'
    });
    agent.captureLesson({
      title: 'Avoid Self-Referential Telemetry Counters',
      problem: '2-cycle oscillation when total tris includes own UI label digits',
      rootCause: 'UI counter depended on its own glyph mesh count',
      resolution: 'Display strictly 3D scene triangle counts inside HUD',
      preventionRule: 'Never display a metric whose rendering changes the metric itself',
      verified: true
    });

    writeJson(path.join(ws, 'proofs/adr/adr01.json'), {
      passed_count: 14,
      failed_count: 1,
      verdict: 'ACCEPTED_QUALIFIED',
      deterministic_payload_sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      metrics: {
        binary_bytes: 2608144,
        arena_peak_bytes: 5515509,
        median_ms: 13.604
      }
    });
    writeJson(path.join(ws, 'proofs/renders/manifest.json'), {
      artifacts: ['a.png', 'b.png', 'c.png']
    });

    const wpRel = 'docs/WHITEPAPER.md';
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, wpRel),
      [
        '# Research Whitepaper',
        '',
        '<!-- VUX_LIVING_BLOCK:PERF_SUMMARY -->',
        'stale placeholder',
        '<!-- /VUX_LIVING_BLOCK:PERF_SUMMARY -->',
        '',
        '<!-- N1_LIVING_BLOCK:LEDGER_TABLE -->',
        'stale table',
        '<!-- /N1_LIVING_BLOCK:LEDGER_TABLE -->',
        '',
        '<!-- N1_LIVING_BLOCK:SOR_GOVERNANCE -->',
        'stale governance',
        '<!-- /N1_LIVING_BLOCK:SOR_GOVERNANCE -->',
        ''
      ].join('\n'),
      'utf8'
    );

    const cfg: WhitepaperConfig = {
      schemaVersion: 1,
      whitepaperPath: wpRel,
      markerPrefix: 'N1_LIVING_BLOCK',
      receipts: {
        adr01: 'proofs/adr/adr01.json',
        renders: 'proofs/renders/manifest.json'
      },
      computed: {
        grand_passed: { op: 'sum', sources: ['adr01.passed_count', 'renders.artifacts.length'] },
        grand_total: {
          op: 'sum',
          sources: ['adr01.passed_count', 'adr01.failed_count', 'renders.artifacts.length']
        }
      },
      blocks: [
        {
          id: 'PERF_SUMMARY',
          kind: 'template',
          markerPrefix: 'VUX_LIVING_BLOCK',
          lines: [
            'Binary: `{{adr01.metrics.binary_bytes | commas}} B`, Peak: `{{adr01.metrics.arena_peak_bytes | mib:2}} MiB`, Median: `{{adr01.metrics.median_ms | fixed:2}} ms`, SHA: `{{adr01.deterministic_payload_sha256 | sha:16}}`'
          ]
        },
        {
          id: 'LEDGER_TABLE',
          kind: 'receipt_table',
          heading: '### Proof Ledger ({{computed.grand_passed}} / {{computed.grand_total}} PASS)',
          columns: [
            { header: 'Gate', align: 'left', template: '**{{row.label}}**' },
            {
              header: 'Checks',
              align: 'right',
              template: '`{{coalesce:rcpt.passed_count,rcpt.artifacts.length}} / {{sum:rcpt.passed_count,rcpt.failed_count,rcpt.artifacts.length}}`'
            },
            { header: 'Status', align: 'center', template: '`{{coalesce:rcpt.verdict,row.default_status}}`' },
            { header: 'Notes', align: 'left', template: '{{row.note}}' }
          ],
          rows: [
            {
              receipt: 'adr01',
              label: 'ADR-01',
              staticFields: { note: 'Size {{rcpt.metrics.binary_bytes | commas}} B' }
            },
            {
              receipt: 'renders',
              label: 'Renders',
              staticFields: { default_status: 'PASS', note: '{{rcpt.artifacts.length}} artifacts' }
            }
          ]
        },
        {
          id: 'SOR_GOVERNANCE',
          kind: 'sor_summary',
          includeDirectives: true,
          includeDecisions: true,
          includeLessons: true,
          includeKpis: true,
          maxItems: 10
        }
      ],
      ledger: {
        manifestPath: 'proofs/ledger_manifest.json',
        schemaVersion: 'n1-ledger-v1',
        sealedFiles: [wpRel],
        sealedDirs: ['proofs/adr', 'proofs/renders'],
        recursiveDirs: false,
        excludePaths: [],
        skipMissingOptionalFiles: true,
        telemetry: {
          total_passed: '{{computed.grand_passed}}',
          zero_unsafe: true
        }
      },
      claims: [
        {
          id: 'adr01-sha-present',
          description: 'ADR-01 SHA prefix appears in whitepaper',
          source: 'adr01.deterministic_payload_sha256',
          op: 'in_document',
          prefixLength: 16
        },
        {
          id: 'grand-pass-gte-17',
          description: 'At least 17 empirical checks pass',
          source: 'computed.grand_passed',
          op: 'gte',
          expected: 17
        }
      ]
    };
    writeJson(path.join(ws, '.numberone/whitepaper.json'), cfg);

    // Dry run must NOT modify disk, yet must compute exact post-sync ledger root SHA
    const dryRes = agent.syncWhitepaper({ dryRun: true });
    expect(dryRes.changed).toBe(true);
    expect(dryRes.failedClaims).toHaveLength(0);
    expect(fs.readFileSync(path.join(ws, wpRel), 'utf8')).toContain('stale placeholder');
    expect(fs.existsSync(path.join(ws, 'proofs/ledger_manifest.json'))).toBe(false);

    // Real sync writes whitepaper, seals ledger, and logs `whitepaper.synced` event
    const syncRes = agent.syncWhitepaper();
    expect(syncRes.synced).toBe(true);
    expect(syncRes.changed).toBe(true);
    expect(syncRes.blocksChanged).toEqual(['PERF_SUMMARY', 'LEDGER_TABLE', 'SOR_GOVERNANCE']);
    expect(syncRes.sealedFileCount).toBe(3);
    expect(syncRes.ledgerRootSha256).toBe(dryRes.ledgerRootSha256);

    const wpText = fs.readFileSync(path.join(ws, wpRel), 'utf8');
    expect(wpText).toContain('Binary: `2,608,144 B`, Peak: `5.26 MiB`, Median: `13.60 ms`, SHA: `abcdef0123456789`');
    expect(wpText).toContain('### Proof Ledger (17 / 18 PASS)');
    expect(wpText).toContain('| **ADR-01** | `14 / 15` | `ACCEPTED_QUALIFIED` | Size 2,608,144 B |');
    expect(wpText).toContain('| **Renders** | `3 / 3` | `PASS` | 3 artifacts |');
    expect(wpText).toContain('Zero Unsafe Invariant');
    expect(wpText).toContain('ADR-01 Deterministic Fixed-Point Arithmetic');
    expect(wpText).toContain('Avoid Self-Referential Telemetry Counters');

    // Fixed-point idempotency: verify immediately after sync (despite whitepaper.synced event!) MUST PASS
    const verify1 = agent.verifyWhitepaper({ recordAuditEvent: true });
    expect(verify1.valid).toBe(true);
    expect(verify1.driftedBlocks).toEqual([]);
    expect(verify1.ledgerDrift).toBe(false);
    expect(verify1.tamperedFiles).toEqual([]);

    // Second sync MUST be a no-op (`changed: false`)
    const sync2 = agent.syncWhitepaper();
    expect(sync2.changed).toBe(false);
    expect(sync2.blocksChanged).toEqual([]);
    expect(sync2.ledgerChanged).toBe(false);

    // New governance event MUST advance governance watermark and immediately trigger SOR_GOVERNANCE drift
    agent.recordDecision({
      title: 'ADR-02 Added After Sync',
      decision: 'Adopt hybrid BSP',
      rationale: '0 inversions'
    });
    const verifyAfterDecision = agent.verifyWhitepaper();
    expect(verifyAfterDecision.valid).toBe(false);
    expect(verifyAfterDecision.driftedBlocks).toEqual(['SOR_GOVERNANCE']);

    // Re-sync restores fixed point
    expect(agent.syncWhitepaper().synced).toBe(true);
    expect(agent.verifyWhitepaper().valid).toBe(true);
  });

  it('catches single-digit whitepaper mutations, single-byte sealed file tampering, unsealed files, and claim failures', () => {
    const ws = createTempDir('n1-wp-tamper-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    writeJson(path.join(ws, 'proofs/bench.json'), {
      passed_count: 100,
      failed_count: 0,
      status: 'PASS',
      deterministic_payload_sha256: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff'
    });
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'docs/WHITEPAPER.md'),
      '# Paper\n\n<!-- N1_LIVING_BLOCK:STATS -->\ninit\n<!-- /N1_LIVING_BLOCK:STATS -->\n',
      'utf8'
    );
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      schemaVersion: 1,
      whitepaperPath: 'docs/WHITEPAPER.md',
      markerPrefix: 'N1_LIVING_BLOCK',
      receipts: { bench: 'proofs/bench.json' },
      computed: {},
      blocks: [
        {
          id: 'STATS',
          kind: 'template',
          lines: ['Passed: {{bench.passed_count}} | SHA: {{bench.deterministic_payload_sha256 | sha:16}}']
        }
      ],
      ledger: {
        manifestPath: 'proofs/ledger_manifest.json',
        schemaVersion: 'n1-ledger-v1',
        sealedFiles: ['docs/WHITEPAPER.md'],
        sealedDirs: ['proofs'],
        recursiveDirs: true,
        excludePaths: [],
        skipMissingOptionalFiles: false,
        telemetry: {}
      },
      claims: [
        {
          id: 'must-have-100',
          description: 'Benchmark passes 100 checks',
          source: 'bench.passed_count',
          op: 'eq',
          expected: 100
        }
      ]
    });

    expect(agent.syncWhitepaper().synced).toBe(true);
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 1. Mutate 1 single digit in whitepaper: 100 -> 101
    const wpPath = path.join(ws, 'docs/WHITEPAPER.md');
    const origWp = fs.readFileSync(wpPath, 'utf8');
    fs.writeFileSync(wpPath, origWp.replace('100', '101'), 'utf8');
    const drift1 = agent.verifyWhitepaper();
    expect(drift1.valid).toBe(false);
    expect(drift1.driftedBlocks).toEqual(['STATS']);
    expect(drift1.ledgerDrift).toBe(true);
    expect(drift1.tamperedFiles).toContain('docs/WHITEPAPER.md');
    fs.writeFileSync(wpPath, origWp, 'utf8');
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 2. Tamper 1 byte in sealed receipt without updating ledger
    const receiptPath = path.join(ws, 'proofs/bench.json');
    const origReceipt = fs.readFileSync(receiptPath, 'utf8');
    fs.writeFileSync(receiptPath, origReceipt + ' ', 'utf8');
    const drift2 = agent.verifyWhitepaper();
    expect(drift2.valid).toBe(false);
    expect(drift2.ledgerDrift).toBe(true);
    expect(drift2.tamperedFiles).toEqual(['proofs/bench.json']);
    fs.writeFileSync(receiptPath, origReceipt, 'utf8');
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 3. Drop an unsealed rogue file in sealed directory
    const roguePath = path.join(ws, 'proofs/rogue.json');
    fs.writeFileSync(roguePath, '{"rogue":true}\n', 'utf8');
    const drift3 = agent.verifyWhitepaper();
    expect(drift3.valid).toBe(false);
    expect(drift3.extraSealedFiles).toEqual(['proofs/rogue.json']);
    fs.rmSync(roguePath);
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 4. Failing claim assertion when receipt drops below expected
    writeJson(receiptPath, {
      passed_count: 99,
      failed_count: 1,
      status: 'FAIL',
      deterministic_payload_sha256: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff'
    });
    const syncFail = agent.syncWhitepaper();
    expect(syncFail.synced).toBe(false);
    expect(syncFail.failedClaims).toHaveLength(1);
    expect(syncFail.failedClaims[0]!.id).toBe('must-have-100');
  });

  it('blocks path traversal (CWE-22), symlink/junction escapes (CWE-59), prototype pollution, SSTI, and duplicate markers', () => {
    const ws = createTempDir('n1-wp-sec-ws-');
    const outside = createTempDir('n1-wp-sec-out-');
    fs.writeFileSync(path.join(outside, 'secret.json'), '{"secret":"leaked"}\n', 'utf8');

    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'docs/WHITEPAPER.md'),
      '<!-- N1_LIVING_BLOCK:B1 -->\nx\n<!-- /N1_LIVING_BLOCK:B1 -->\n',
      'utf8'
    );

    // 1. Prototype pollution guard in resolveDotPath
    expect(() => resolveDotPath({ a: 1 }, '__proto__.polluted')).toThrow(/unsafe property/i);
    expect(() => resolveDotPath({ a: 1 }, 'constructor.prototype')).toThrow(/unsafe property/i);

    // 2. Path traversal in receipt path
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      schemaVersion: 1,
      whitepaperPath: 'docs/WHITEPAPER.md',
      receipts: { evil: '../secret.json' },
      blocks: [{ id: 'B1', kind: 'template', lines: ['{{evil.secret}}'] }]
    });
    expect(() => agent.syncWhitepaper()).toThrow(/path traversal|CWE-22/i);

    // 3. Absolute path outside workspace in whitepaperPath
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      schemaVersion: 1,
      whitepaperPath: path.join(outside, 'secret.json'),
      receipts: {},
      blocks: [{ id: 'B1', kind: 'template', lines: ['ok'] }]
    });
    expect(() => agent.syncWhitepaper()).toThrow(/workspace-relative|CWE-22/i);

    // 4. Directory junction (Windows unprivileged) / symlink escape (POSIX)
    const linkDir = path.join(ws, 'proofs-escape');
    let linkCreated = false;
    try {
      fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      writeJson(path.join(ws, '.numberone/whitepaper.json'), {
        schemaVersion: 1,
        whitepaperPath: 'docs/WHITEPAPER.md',
        receipts: { escaped: 'proofs-escape/secret.json' },
        blocks: [{ id: 'B1', kind: 'template', lines: ['{{escaped.secret}}'] }]
      });
      expect(() => agent.syncWhitepaper()).toThrow(/Security violation|CWE-59|escapes workspace/i);
    }

    // 5. Anti-SSTI: untrusted receipt string containing `{{sor.headHash}}` is NEVER re-interpolated
    writeJson(path.join(ws, 'proofs/untrusted.json'), {
      note: 'literal {{sor.headHash}} injection attempt'
    });
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      schemaVersion: 1,
      whitepaperPath: 'docs/WHITEPAPER.md',
      receipts: { u: 'proofs/untrusted.json' },
      blocks: [{ id: 'B1', kind: 'template', lines: ['Note: {{u.note}}'] }]
    });
    expect(agent.syncWhitepaper().synced).toBe(true);
    const rendered = fs.readFileSync(path.join(ws, 'docs/WHITEPAPER.md'), 'utf8');
    expect(rendered).toContain('Note: literal {{sor.headHash}} injection attempt');

    // 6. Duplicate marker detection
    fs.writeFileSync(
      path.join(ws, 'docs/WHITEPAPER.md'),
      '<!-- N1_LIVING_BLOCK:B1 -->\na\n<!-- /N1_LIVING_BLOCK:B1 -->\n<!-- N1_LIVING_BLOCK:B1 -->\nb\n<!-- /N1_LIVING_BLOCK:B1 -->\n',
      'utf8'
    );
    expect(() => agent.syncWhitepaper()).toThrow(/Duplicate living block/i);
  });

  it('executes real CLI `n1 whitepaper init|sync|verify` with exit code 0 on match and exit code 2 on drift', () => {
    const ws = createTempDir('n1-wp-cli-');
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'docs/WHITEPAPER.md'),
      [
        '# CLI Whitepaper',
        '',
        '<!-- N1_LIVING_BLOCK:SOR_GOVERNANCE -->',
        '<!-- /N1_LIVING_BLOCK:SOR_GOVERNANCE -->',
        '',
        '<!-- N1_LIVING_BLOCK:PROOF_RECEIPTS_LEDGER -->',
        '<!-- /N1_LIVING_BLOCK:PROOF_RECEIPTS_LEDGER -->',
        ''
      ].join('\n'),
      'utf8'
    );
    writeJson(path.join(ws, 'proofs/suite.json'), {
      passed_count: 42,
      failed_count: 0,
      status: 'ACCEPTED',
      verdict: 'PASS',
      deterministic_payload_sha256: 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567'
    });

    expect(runCliCmd(ws, ['attach', '--no-hooks', '--no-shims', '--json']).status).toBe(0);

    const initRes = runCliCmd(ws, ['whitepaper', 'init', '--json']);
    expect(initRes.status).toBe(0);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson.created).toBe(true);
    expect(initJson.whitepaperPath).toBe('docs/WHITEPAPER.md');
    expect(initJson.discoveredReceipts).toEqual(['proofs/suite.json']);

    const syncRes = runCliCmd(ws, ['whitepaper', 'sync', '--json']);
    expect(syncRes.status).toBe(0);
    const syncJson = JSON.parse(syncRes.stdout);
    expect(syncJson.synced).toBe(true);
    expect(syncJson.sealedFileCount).toBe(2);

    const verifyOk = runCliCmd(ws, ['whitepaper', 'verify', '--json']);
    expect(verifyOk.status).toBe(0);
    expect(JSON.parse(verifyOk.stdout).valid).toBe(true);

    // Mutate whitepaper -> verify MUST return exit code 2
    const wpAbs = path.join(ws, 'docs/WHITEPAPER.md');
    fs.writeFileSync(wpAbs, fs.readFileSync(wpAbs, 'utf8').replace('42', '43'), 'utf8');
    const verifyDrift = runCliCmd(ws, ['whitepaper', 'verify', '--json']);
    expect(verifyDrift.status).toBe(2);
    expect(JSON.parse(verifyDrift.stdout).valid).toBe(false);
  });

  it('exposes init_whitepaper, sync_whitepaper, verify_whitepaper, and numberone://whitepaper-status over real MCP stdio', async () => {
    const ws = createTempDir('n1-wp-mcp-');
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'docs/WHITEPAPER.md'),
      '# MCP Whitepaper\n\n<!-- N1_LIVING_BLOCK:SOR_GOVERNANCE -->\n<!-- /N1_LIVING_BLOCK:SOR_GOVERNANCE -->\n',
      'utf8'
    );

    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--workspace', ws], {
      cwd: ws,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    rl.on('line', (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id)!;
        pending.delete(parsed.id);
        resolve(parsed);
      }
    });

    const sendRpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      await sendRpc(1, 'initialize');
      const toolsRes = (await sendRpc(2, 'tools/list')) as { result: { tools: Array<{ name: string }> } };
      const toolNames = toolsRes.result.tools.map((t) => t.name);
      expect(toolNames).toContain('init_whitepaper');
      expect(toolNames).toContain('sync_whitepaper');
      expect(toolNames).toContain('verify_whitepaper');

      const initRes = (await sendRpc(3, 'tools/call', {
        name: 'init_whitepaper',
        arguments: { whitepaperPath: 'docs/WHITEPAPER.md' }
      })) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(initRes.result.content[0]!.text).created).toBe(true);

      const syncRes = (await sendRpc(4, 'tools/call', {
        name: 'sync_whitepaper',
        arguments: {}
      })) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(syncRes.result.content[0]!.text).synced).toBe(true);

      const verifyRes = (await sendRpc(5, 'tools/call', {
        name: 'verify_whitepaper',
        arguments: { recordAuditEvent: true }
      })) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(verifyRes.result.content[0]!.text).valid).toBe(true);

      const resRead = (await sendRpc(6, 'resources/read', {
        uri: 'numberone://whitepaper-status'
      })) as { result: { contents: Array<{ text: string }> } };
      expect(JSON.parse(resRead.result.contents[0]!.text).valid).toBe(true);

      // L4 MCP restrictions: overwrite: true MUST be rejected, and configPath outside .numberone/*.json MUST be rejected
      const overwriteRes = (await sendRpc(7, 'tools/call', {
        name: 'init_whitepaper',
        arguments: { whitepaperPath: 'docs/WHITEPAPER.md', overwrite: true }
      })) as { error?: { message: string } };
      expect(overwriteRes.error).toBeDefined();
      expect(overwriteRes.error!.message).toMatch(/overwrite/i);

      const badCfgRes = (await sendRpc(8, 'tools/call', {
        name: 'verify_whitepaper',
        arguments: { configPath: 'docs/evil.json' }
      })) as { error?: { message: string } };
      expect(badCfgRes.error).toBeDefined();
      expect(badCfgRes.error!.message).toMatch(/\.numberone/i);
    } finally {
      rl.close();
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve();
        }, 1500);
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    // Confirm MCP sync/verify events were attributed to ai-agent (L4), not system
    const agentAfterMcp = new NumberOneAgent(ws);
    const wpEvents = agentAfterMcp.store
      .readAllEvents()
      .filter((e) => e.type === 'whitepaper.synced' || e.type === 'whitepaper.verified');
    expect(wpEvents.length).toBeGreaterThanOrEqual(2);
    for (const ev of wpEvents) {
      expect(ev.actor.kind).toBe('ai-agent');
    }
  });

  it('enforces whitepaper hardening: falsy-zero filters, sensitive file guards, protected targets, marker injection, table escaping/redaction, strict claims, and ledger schema/order/telemetry verification', () => {
    const ws = createTempDir('n1-wp-hardening-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const fakeGhp = 'ghp_' + 'abcdef1234567890abcdef1234567890abcd';
    writeJson(path.join(ws, 'proofs/metrics.json'), {
      bytes: 2097152,
      kbytes: 4096,
      score: 99.6,
      nullVal: null,
      emptyStr: '',
      boolFalse: false,
      noteWithPipeAndSecret: `col1 \\| col2\nline2 token=${fakeGhp}`
    });
    // Place sensitive files in sealed dir and root to verify auto-skip & rejection
    fs.writeFileSync(path.join(ws, '.env'), `SECRET=${fakeGhp}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'proofs/.env'), `SECRET=${fakeGhp}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'proofs/credentials.json'), '{"secret":"nope"}\n', 'utf8');

    const wpRel = 'docs/WHITEPAPER.md';
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, wpRel),
      [
        '# Hardened Whitepaper',
        '',
        '<!-- N1_LIVING_BLOCK:FMT -->',
        'old',
        '<!-- /N1_LIVING_BLOCK:FMT -->',
        '',
        '<!-- N1_LIVING_BLOCK:TBL -->',
        'old',
        '<!-- /N1_LIVING_BLOCK:TBL -->',
        ''
      ].join('\n'),
      'utf8'
    );

    const baseCfg: WhitepaperConfig = {
      schemaVersion: 1,
      whitepaperPath: wpRel,
      markerPrefix: 'N1_LIVING_BLOCK',
      receipts: { m: 'proofs/metrics.json' },
      computed: {},
      blocks: [
        {
          id: 'FMT',
          kind: 'template',
          lines: [
            'Fixed0={{m.score | fixed:0}} MiB0={{m.bytes | mib:0}} KiB0={{m.kbytes | kib:0}}'
          ]
        },
        {
          id: 'TBL',
          kind: 'receipt_table',
          columns: [
            { header: 'Name', align: 'left', template: '{{row.label}}' },
            { header: 'Note', align: 'left', template: '{{rcpt.noteWithPipeAndSecret}}' }
          ],
          rows: [{ receipt: 'm', label: 'Metrics', staticFields: {} }]
        }
      ],
      ledger: {
        manifestPath: 'proofs/ledger_manifest.json',
        schemaVersion: 'n1-ledger-v1',
        sealedFiles: [wpRel],
        sealedDirs: ['proofs'],
        recursiveDirs: false,
        excludePaths: [],
        skipMissingOptionalFiles: false,
        telemetry: {
          score_int: '{{m.score | fixed:0}}'
        }
      },
      claims: []
    };
    writeJson(path.join(ws, '.numberone/whitepaper.json'), baseCfg);

    // 1. Falsy-zero filters (`fixed:0`, `mib:0`, `kib:0`), table escaping (`|` & `\n`), secret redaction, and auto-skip of sensitive files in sealedDirs
    const syncRes = agent.syncWhitepaper();
    expect(syncRes.synced).toBe(true);
    const wpContent = fs.readFileSync(path.join(ws, wpRel), 'utf8');
    expect(wpContent).toContain('Fixed0=100 MiB0=2 KiB0=4');
    expect(wpContent).not.toContain(fakeGhp);
    expect(wpContent).toContain('col1 \\\\\\| col2 line2 token=[REDACTED:');

    const ledgerPath = path.join(ws, 'proofs/ledger_manifest.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      schema_version: string;
      files: Array<{ path: string; sha256: string; bytes: number }>;
      audit_telemetry: Record<string, unknown>;
      root_sha256: string;
    };
    expect(ledger.files.map((f) => f.path)).not.toContain('proofs/.env');
    expect(ledger.files.map((f) => f.path)).not.toContain('proofs/credentials.json');
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 2. Tamper ledger schema_version, file ordering, and audit_telemetry -> verify MUST catch each
    const origLedgerText = fs.readFileSync(ledgerPath, 'utf8');
    writeJson(ledgerPath, { ...ledger, schema_version: 'tampered-v99' });
    expect(agent.verifyWhitepaper().valid).toBe(false);

    writeJson(ledgerPath, { ...ledger, files: [...ledger.files].reverse() });
    expect(agent.verifyWhitepaper().valid).toBe(false);

    writeJson(ledgerPath, { ...ledger, audit_telemetry: { score_int: '999' } });
    expect(agent.verifyWhitepaper().valid).toBe(false);

    fs.writeFileSync(ledgerPath, origLedgerText, 'utf8');
    expect(agent.verifyWhitepaper().valid).toBe(true);

    // 3. Strict typed claim assertions: null / "" / false MUST NOT coerce to 0 on eq/lte
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      claims: [
        { id: 'null-eq-0', description: 'null != 0', source: 'm.nullVal', op: 'eq', expected: 0 },
        { id: 'empty-lte-0', description: 'empty != 0', source: 'm.emptyStr', op: 'lte', expected: 0 },
        { id: 'false-lte-0', description: 'false != 0', source: 'm.boolFalse', op: 'lte', expected: 0 }
      ]
    });
    const strictClaimRes = agent.syncWhitepaper({ dryRun: true });
    expect(strictClaimRes.synced).toBe(false);
    expect(strictClaimRes.failedClaims.map((c) => c.id).sort()).toEqual([
      'empty-lte-0',
      'false-lte-0',
      'null-eq-0'
    ]);

    // 4. Sensitive file rejection in explicit receipts & sealedFiles
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      receipts: { envLeak: '.env' }
    });
    expect(() => agent.syncWhitepaper({ dryRun: true })).toThrow(/sensitive/i);

    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      ledger: { ...baseCfg.ledger!, sealedFiles: [wpRel, '.env'] }
    });
    expect(() => agent.syncWhitepaper({ dryRun: true })).toThrow(/sensitive/i);

    // 5. Protected write target rejection (.git/ and .numberone/config.json)
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      whitepaperPath: '.numberone/config.json'
    });
    expect(() => agent.syncWhitepaper({ dryRun: true })).toThrow(/protected|refusing/i);

    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      ledger: { ...baseCfg.ledger!, manifestPath: '.git/HEAD' }
    });
    expect(() => agent.syncWhitepaper({ dryRun: true })).toThrow(/protected|refusing/i);

    // 6. Living-block marker injection in rendered receipt content MUST be rejected
    writeJson(path.join(ws, 'proofs/inject.json'), {
      evil: 'harmless <!-- /N1_LIVING_BLOCK:FMT --> injected'
    });
    writeJson(path.join(ws, '.numberone/whitepaper.json'), {
      ...baseCfg,
      receipts: { inj: 'proofs/inject.json' },
      blocks: [{ id: 'FMT', kind: 'template', lines: ['{{inj.evil}}'] }]
    });
    expect(() => agent.syncWhitepaper({ dryRun: true })).toThrow(/marker/i);
  });
});

