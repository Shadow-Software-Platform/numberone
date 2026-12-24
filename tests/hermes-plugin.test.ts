import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getHermesPluginStatus,
  HERMES_PLUGIN_FILES,
  installHermesPlugin,
  isHermesPluginEnabledInYaml,
  resolveHermesPluginSourceDir,
  upsertHermesConfigYaml
} from '../src/harness/hermes-plugin.js';
import { NumberOneMcpServer } from '../src/harness/mcp-server.js';
import { NumberOneAgent } from '../src/harness/number-one.js';
import { installHarnessShims } from '../src/harness/shims.js';

const tmpDirs: string[] = [];
const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function findPython3(): string | null {
  for (const cand of [
    process.env.PYTHON,
    'python3',
    'python',
    'C:\\Program Files\\Python312\\python.exe'
  ]) {
    if (!cand) continue;
    const probe = spawnSync(cand, ['-c', 'import sys; assert sys.version_info >= (3, 11)'], {
      stdio: 'ignore'
    });
    if (probe.status === 0) return cand;
  }
  return null;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hermes Agent Plugin Installer, YAML Config Merger & Shims', () => {
  it('merges Hermes config.yaml safely across all YAML shapes without clobbering sibling sections', () => {
    // 1. Empty config
    const fromEmpty = upsertHermesConfigYaml(null, {
      enable: true,
      settings: { bridge_url: 'https://bridge.example.com', harness_name: 'hermes' }
    });
    expect(isHermesPluginEnabledInYaml(fromEmpty)).toBe(true);
    expect(fromEmpty).toContain('bridge_url: "https://bridge.example.com"');
    expect(fromEmpty).toContain('harness_name: "hermes"');

    // 2. Existing inline `enabled: [security-guidance]` + sibling top-level keys preserved
    const inlineYaml = [
      'model: gemini-4-neon',
      'plugins:',
      '  enabled: [security-guidance]',
      '  entries:',
      '    security-guidance:',
      '      settings:',
      '        mode: warn',
      'terminal:',
      '  backend: local',
      ''
    ].join('\n');
    const mergedInline = upsertHermesConfigYaml(inlineYaml, {
      enable: true,
      settings: { bridge_url: 'https://bridge.example.com', auto_stream: true }
    });
    expect(mergedInline).toContain('model: gemini-4-neon');
    expect(mergedInline).toContain('backend: local');
    expect(mergedInline).toContain('- security-guidance');
    expect(mergedInline).toContain('- numberone');
    expect(mergedInline).toContain('mode: warn');
    expect(mergedInline).toContain('auto_stream: true');
    expect(isHermesPluginEnabledInYaml(mergedInline)).toBe(true);

    // 3. Re-running merges existing `plugins.entries.numberone.settings` preserving user custom keys
    const updatedAgain = upsertHermesConfigYaml(mergedInline, {
      enable: true,
      settings: { repo_slug: 'hermes-agent' }
    });
    expect(updatedAgain).toContain('bridge_url: "https://bridge.example.com"');
    expect(updatedAgain).toContain('repo_slug: "hermes-agent"');
    expect(updatedAgain.match(/- numberone/g)?.length).toBe(1);

    // 4. Inline `plugins: {}`
    const emptyBlock = upsertHermesConfigYaml('plugins: {}\n', {
      enable: true,
      settings: { harness_name: 'hermes' }
    });
    expect(isHermesPluginEnabledInYaml(emptyBlock)).toBe(true);
    expect(emptyBlock).toContain('harness_name: "hermes"');
  });

  it('installs the bundled Hermes plugin via API & CLI and verifies status without leaking tokens', () => {
    const hermesHome = createTempDir('n1-hermes-home-');
    const profileDir = createTempDir('n1-profile-dir-');
    const sourceDir = resolveHermesPluginSourceDir();
    expect(fs.existsSync(path.join(sourceDir, 'plugin.yaml'))).toBe(true);

    const before = getHermesPluginStatus({ hermesHome, profileDir });
    expect(before.installed).toBe(false);
    expect(before.missingFiles.length).toBe(HERMES_PLUGIN_FILES.length);

    const installed = installHermesPlugin({
      hermesHome,
      profileDir,
      bridgeUrl: 'https://bridge.example.com',
      tenantSlug: 'shadow-software-platform',
      groupSlug: 'agents',
      repoSlug: 'hermes-agent',
      enableInConfig: true
    });
    expect(installed.ok).toBe(true);
    expect(installed.installedFiles.length).toBe(HERMES_PLUGIN_FILES.length);
    expect(installed.enabledInConfig).toBe(true);
    expect(installed.configUpdated).toBe(true);

    const configText = fs.readFileSync(path.join(hermesHome, 'config.yaml'), 'utf8');
    expect(configText).toContain('- numberone');
    expect(configText).toContain('bridge_url: "https://bridge.example.com"');
    expect(configText).toContain('harness_name: "hermes"');
    expect(configText).not.toContain('bridge_token');

    const after = getHermesPluginStatus({ hermesHome, profileDir });
    expect(after.installed).toBe(true);
    expect(after.enabledInConfig).toBe(true);
    expect(after.missingFiles).toEqual([]);

    // Verify CLI `n1 hermes install-plugin` and `n1 hermes status`
    const hermesHomeCli = createTempDir('n1-hermes-cli-');
    const cliInstallOut = execFileSync(
      process.execPath,
      [
        CLI_BIN,
        'hermes',
        'install-plugin',
        '--hermes-home',
        hermesHomeCli,
        '--profile-dir',
        profileDir,
        '--bridge-url',
        'https://bridge.example.com',
        '--enable',
        '--json'
      ],
      { encoding: 'utf8' }
    );
    const cliInstall = JSON.parse(cliInstallOut);
    expect(cliInstall.ok).toBe(true);
    expect(cliInstall.enabledInConfig).toBe(true);

    const cliStatusOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'hermes', 'status', '--hermes-home', hermesHomeCli, '--profile-dir', profileDir, '--json'],
      { encoding: 'utf8' }
    );
    const cliStatus = JSON.parse(cliStatusOut);
    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.enabledInConfig).toBe(true);
  });

  it('supports opt-in hermes shim (.hermes.md) without altering default shims', () => {
    const ws = createTempDir('n1-hermes-shim-');
    const defaultRes = installHarnessShims(ws, 'demo-ws');
    expect(defaultRes.updatedFiles).not.toContain('.hermes.md');
    expect(fs.existsSync(path.join(ws, '.hermes.md'))).toBe(false);

    const hermesRes = installHarnessShims(ws, 'demo-ws', ['hermes']);
    expect(hermesRes.updatedFiles).toEqual(['.hermes.md']);
    const content = fs.readFileSync(path.join(ws, '.hermes.md'), 'utf8');
    expect(content).toContain('<!-- NUMBERONE:BEGIN -->');
    expect(content).toContain('harness: "hermes"');
  });
});

describe('NumberOneMcpServer Hermes Identity & ReadOnlyHint Annotations', () => {
  it('propagates clientInfo.name="hermes" across MCP tools and sets readOnlyHint on read-only tools', async () => {
    const ws = createTempDir('n1-mcp-hermes-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });
    const server = new NumberOneMcpServer(agent);

    const init = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'hermes', version: '1.0.8' } }
    });
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('numberone');

    const toolsRes = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (toolsRes?.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('get_authoritative_brief')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('consult_number_one')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('verify_integrity')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('capture_lesson')?.annotations?.readOnlyHint).toBeUndefined();

    const lessonRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'capture_lesson',
        arguments: {
          title: 'Hermes lesson attribution',
          problem: 'Hardcoded mcp harness',
          rootCause: 'Missing clientHarness propagation',
          resolution: 'Use this.clientHarness',
          preventionRule: 'Always propagate clientInfo.name',
          severity: 'medium'
        }
      }
    });
    const lessonEv = JSON.parse(
      (lessonRes?.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect(lessonEv.harness).toBe('hermes');
    expect(lessonEv.actor.id).toBe('hermes');

    const dirRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'issue_directive',
        arguments: {
          title: 'Hermes advisory note',
          directive: 'Prefer read-only local checks on remote hosts',
          rationale: 'Prevent cross-host stream drift',
          severity: 'blocking'
        }
      }
    });
    const dirEv = JSON.parse(
      (dirRes?.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect(dirEv.harness).toBe('hermes');
    expect(dirEv.payload.severity).toBe('advisory');
  });
});

describe('Hermes Python Plugin Full Verification (Python unittest + Real n1 CLI)', () => {
  it('passes all Python unit/contract/HTTP tests and interacts with a real attached .numberone workspace via n1', () => {
    const py = findPython3();
    if (!py) {
      return;
    }

    const pluginDir = resolveHermesPluginSourceDir();
    const testsDir = path.join(pluginDir, 'tests');
    const suiteRes = spawnSync(py, ['-m', 'unittest', 'discover', '-s', testsDir, '-v'], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    });
    if (suiteRes.status !== 0) {
      throw new Error(`Python unittest failed:\n${suiteRes.stdout}\n${suiteRes.stderr}`);
    }
    expect(suiteRes.status).toBe(0);

    // Real n1 CLI integration test driven from the Python plugin
    const ws = createTempDir('n1-py-real-cli-');
    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'PyRealIntegration',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0
    });
    agent.captureLesson({
      title: 'Never bypass Bridge auth',
      problem: 'Unauthenticated ingest rejected with 401',
      rootCause: 'Missing Bearer header',
      resolution: 'Load ~/.numberone/credentials.json or N1_BRIDGE_TOKEN',
      preventionRule: 'Always attach Bearer token from credentials store',
      tags: ['bridge', 'auth'],
      severity: 'high'
    });

    // Wrapper executable invoking compiled local dist/cli.js via node
    const wrapperDir = createTempDir('n1-py-bin-');
    const isWin = process.platform === 'win32';
    const n1Wrapper = path.join(wrapperDir, isWin ? 'n1.cmd' : 'n1');
    if (isWin) {
      fs.writeFileSync(n1Wrapper, `@echo off\r\n"${process.execPath}" "${CLI_BIN}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(n1Wrapper, `#!/usr/bin/env sh\nexec "${process.execPath}" "${CLI_BIN}" "$@"\n`, {
        mode: 0o755
      });
    }

    const probeScript = [
      'import importlib.util, json, sys, types',
      'from pathlib import Path',
      `plugin_dir = Path(${JSON.stringify(pluginDir)})`,
      'ns = types.ModuleType("hermes_plugins"); ns.__path__ = []; sys.modules["hermes_plugins"] = ns',
      'spec = importlib.util.spec_from_file_location("hermes_plugins.numberone", plugin_dir / "__init__.py", submodule_search_locations=[str(plugin_dir)])',
      'mod = importlib.util.module_from_spec(spec); mod.__package__ = "hermes_plugins.numberone"; mod.__path__ = [str(plugin_dir)]; sys.modules["hermes_plugins.numberone"] = mod',
      'spec.loader.exec_module(mod)',
      'class Ctx:',
      '    profile_name = "default"',
      '    def __init__(self): self.tools = {}',
      `    def get_config(self, k, d=None): return {"n1_bin": ${JSON.stringify(n1Wrapper)}, "local_write_mode": False}.get(k, d)`,
      `    def session_cwd(self): return ${JSON.stringify(ws)}`,
      '    def register_tool(self, name, toolset, schema, handler, **kw): self.tools[name] = handler',
      '    def register_hook(self, *a, **kw): pass',
      '    def on_unload(self, cb): self._unload = cb',
      'ctx = Ctx()',
      'mod.register(ctx)',
      'brief = json.loads(ctx.tools["numberone_brief"]({}))',
      'consult = json.loads(ctx.tools["numberone_consult"]({"intent": "configure bridge auth"}))',
      'arb = json.loads(ctx.tools["numberone_arbitrate"]({"action": "Add auth header", "intent": "Authenticate to Bridge"}))',
      'verify = json.loads(ctx.tools["numberone_crew"]({"action": "verify"}))',
      'ctx._unload()',
      'print(json.dumps({"brief": brief, "consult": consult, "arb": arb, "verify": verify}))'
    ].join('\n');

    const seqBeforeProbe = agent.store.getHead().lastSeq;
    const pyRun = spawnSync(py, ['-c', probeScript], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    });
    if (pyRun.status !== 0) {
      throw new Error(`Python real-n1 probe failed:\n${pyRun.stdout}\n${pyRun.stderr}`);
    }
    const result = JSON.parse(pyRun.stdout.trim());
    expect(result.brief.ok).toBe(true);
    expect(result.brief.harness).toBe('hermes');
    expect(result.consult.ok).toBe(true);
    expect(result.consult.local.lessons.length).toBeGreaterThanOrEqual(1);
    expect(result.arb.ok).toBe(true);
    expect(result.arb.arbitration.verdict).toBe('APPROVE');
    expect(result.verify.ok).toBe(true);
    expect(result.verify.data.valid).toBe(true);
    // local_write_mode=False must NOT mutate .numberone/ (verified via arbitrate --dry-run)
    expect(agent.store.getHead().lastSeq).toBe(seqBeforeProbe);

    // Verify `n1 record --actor-kind ai-agent --actor agent:hermes --actor-name Hermes --harness hermes`
    const recOut = execFileSync(
      process.execPath,
      [
        CLI_BIN,
        'record',
        '--workspace',
        ws,
        '--type',
        'chat.thinking',
        '--summary',
        'Hermes verified local record',
        '--harness',
        'hermes',
        '--actor-kind',
        'ai-agent',
        '--actor',
        'agent:hermes',
        '--actor-name',
        'Hermes',
        '--json'
      ],
      { encoding: 'utf8' }
    );
    const recEv = JSON.parse(recOut);
    expect(recEv.harness).toBe('hermes');
    expect(recEv.actor).toEqual({ kind: 'ai-agent', id: 'agent:hermes', name: 'Hermes' });
  });
});
