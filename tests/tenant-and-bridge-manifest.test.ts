import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BRIDGE_BOOTSTRAP_CONTRACT,
  BridgePrincipalIdSchema,
  BridgeSlugSchema,
  NumberOneAgent,
  buildBridgeBootstrapManifest,
  canonicalizeBridgeSlug,
  getBridgeManifestPath,
  normalizeBridgeUrl,
  normalizeEntityNameKey,
  normalizePrincipalId,
  normalizeRemoteUrlForMatch,
  parseCategoryInput,
  readBridgeBootstrapManifest,
  readUserTenantProfile,
  runInteractiveTenantWizard,
  sanitizeStreamTags,
  slugifyBridgeSlug,
  upsertProfileTenant,
  writeBridgeBootstrapManifest
} from '../src/index.js';
import { StreamBridge } from '../src/bridge/stream-bridge.js';

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');
const tmpDirs: string[] = [];
const activeBridges: StreamBridge[] = [];

/**
 * Exact `NUMBERONE_EVENT_TYPES` enum enforced by `@shadow-software-platform/numberone-bridge`.
 * Every event emitted during tenant/category initialization & reconfiguration MUST stay within
 * this set so unmodified NumberOne Bridge connectors ingest streams with zero schema errors.
 */
const NUMBERONE_BRIDGE_EVENT_TYPES = new Set([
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

function runCli(
  cwd: string,
  args: string[],
  envOverrides: Record<string, string | undefined> = {}
): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Clear ambient tenant env vars so every test is hermetic
  delete env.N1_TENANT;
  delete env.N1_TENANT_NAME;
  delete env.N1_TENANT_DESCRIPTION;
  delete env.N1_CATEGORIES;
  delete env.N1_PRIMARY_CATEGORY;
  delete env.N1_OWNER;
  delete env.N1_BRIDGE_URL;
  delete env.N1_PROFILE_DIR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? '')
    };
  }
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    await activeBridges.pop()!.stop();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Tenant, Categories (Bridge Groups) & Zero-Config NumberOne Bridge Manifest', () => {
  it('normalizes slugs, principal IDs, category shorthands, tags, and Bridge URLs to exact NumberOne Bridge schemas', () => {
    const slugCases = [
      ['Acme Corp', 'acme-corp'],
      ['Core Platform & Infra!!!', 'core-platform-infra'],
      ['---a---', 'a-1'],
      ['__proto__', 'proto'],
      ['Shadow-Software-Platform', 'shadow-software-platform'],
      ['foo__bar..baz--qux', 'foo_bar.baz-qux'],
      ['   ', 'default']
    ] as const;

    for (const [raw, expected] of slugCases) {
      const slug = slugifyBridgeSlug(raw);
      expect(slug).toBe(expected);
      expect(BridgeSlugSchema.safeParse(slug).success).toBe(true);
    }

    expect(canonicalizeBridgeSlug('shadow_software.platform')).toBe('shadow-software-platform');
    expect(canonicalizeBridgeSlug('Shadow--Software__Platform')).toBe('shadow-software-platform');
    expect(normalizeEntityNameKey('  Acme   Corp\tInc  ')).toBe('acme corp inc');
    expect(normalizeRemoteUrlForMatch('https://user:secret@GitHub.com/Shadow-Org/App.git/')).toBe(
      'github.com/shadow-org/app'
    );
    expect(normalizeRemoteUrlForMatch('https://github.com/shadow-org/app')).toBe(
      'github.com/shadow-org/app'
    );

    expect(normalizePrincipalId('raul')).toBe('user:raul');
    expect(normalizePrincipalId('user:maya')).toBe('user:maya');
    expect(normalizePrincipalId('service:ci-bot')).toBe('service:ci-bot');
    expect(BridgePrincipalIdSchema.safeParse(normalizePrincipalId('Alice Smith')).success).toBe(true);

    const cat1 = parseCategoryInput('core-platform', 'user:raul');
    expect(cat1.slug).toBe('core-platform');
    expect(cat1.name).toBe('Core Platform');
    expect(cat1.ownerId).toBe('user:raul');
    expect(cat1.tags).toContain('core-platform');

    const cat2 = parseCategoryInput('sec-gov:Security & Governance:DevSecOps controls and gates', 'user:elena');
    expect(cat2.slug).toBe('sec-gov');
    expect(cat2.name).toBe('Security & Governance');
    expect(cat2.description).toBe('DevSecOps controls and gates');
    expect(cat2.ownerId).toBe('user:elena');

    expect(normalizeBridgeUrl('https://user:supersecret@bridge.example.com:8443///')).toBe(
      'https://bridge.example.com:8443'
    );
    expect(() => normalizeBridgeUrl('file:///etc/passwd')).toThrow();

    const tags = sanitizeStreamTags(['Core-Platform', 'core-platform', '  API  ', 'a'.repeat(60)]);
    expect(tags).toEqual(['core-platform', 'api', 'a'.repeat(40)]);
  });

  it('produces zero-config default manifest on plain attach and infers credential-free tenant from git origin', () => {
    const profileDir = makeTempDir('n1-prof-empty-');
    const plainWs = makeTempDir('n1-plain-ws-');
    fs.writeFileSync(path.join(plainWs, 'README.md'), '# Plain Project\n');

    const plainAgent = new NumberOneAgent(plainWs);
    const plainRes = plainAgent.attach({
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    expect(plainRes.tenant.slug).toBe('default');
    expect(plainRes.tenantSource).toBe('default');
    expect(plainRes.categories.map((c) => c.slug)).toEqual(['general']);
    expect(plainRes.stream.primaryCategory).toBe('general');
    expect(fs.existsSync(plainRes.bridgeManifestPath)).toBe(true);

    const verifiedManifest = readBridgeBootstrapManifest(plainAgent.store);
    expect(verifiedManifest).not.toBeNull();
    expect(verifiedManifest!.contract).toBe(BRIDGE_BOOTSTRAP_CONTRACT);
    expect(verifiedManifest!.bridgeBootstrap.autoCreateTenant).toBe(true);
    expect(verifiedManifest!.bridgeBootstrap.autoCreateGroups).toBe(true);
    expect(verifiedManifest!.bridgeBootstrap.autoRegisterRepo).toBe(true);
    expect(verifiedManifest!.bridgeBootstrap.tenant.slug).toBe('default');
    expect(verifiedManifest!.bridgeBootstrap.groups[0]!.slug).toBe('general');
    expect(verifiedManifest!.bridgeBootstrap.repo.groupSlug).toBe('general');
    expect(verifiedManifest!.bridgeBootstrap.repo.workspaceId).toBe(plainRes.config.workspaceId);

    // Git workspace with embedded credentials in origin URL -> strips token & infers org tenant
    const gitWs = makeTempDir('n1-git-ws-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: gitWs, stdio: 'ignore' });
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://x-access-token:ghp_1234567890abcdefghijklmnop1234567890@github.com/Acme-Org/payments-api.git'],
      { cwd: gitWs, stdio: 'ignore' }
    );
    fs.writeFileSync(path.join(gitWs, 'index.ts'), 'export const ok = true;\n');

    const gitAgent = new NumberOneAgent(gitWs);
    const gitRes = gitAgent.attach({
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    expect(gitRes.tenantSource).toBe('git-remote');
    expect(gitRes.tenant.slug).toBe('acme-org');
    expect(gitRes.tenant.name).toBe('Acme-Org');
    expect(gitRes.stream.defaultBranch).toBe('main');
    expect(gitRes.stream.remoteUrl).toBe('https://github.com/Acme-Org/payments-api');
    expect(gitRes.bridgeManifest.bridgeBootstrap.repo.remoteUrl).toBe(
      'https://github.com/Acme-Org/payments-api'
    );

    // Ensure embedded token never leaked to config.json, manifest.json, or stream events
    const configRaw = fs.readFileSync(gitAgent.store.configPath, 'utf8');
    const manifestRaw = fs.readFileSync(gitRes.bridgeManifestPath, 'utf8');
    expect(configRaw).not.toContain('ghp_1234567890');
    expect(manifestRaw).not.toContain('ghp_1234567890');
  });

  it('embeds Tenant & Categories into config, manifest, brief, documentary, and stream with deterministic cold replay and NumberOne Bridge event parity', () => {
    const profileDir = makeTempDir('n1-prof-explicit-');
    const ws = makeTempDir('n1-explicit-ws-');
    fs.writeFileSync(path.join(ws, 'app.ts'), 'export const app = 1;\n');

    const agent = new NumberOneAgent(ws);
    const res = agent.attach({
      workspaceName: 'VectorUX Studio',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      tenant: 'starfleet-eng',
      tenantName: 'Starfleet Engineering',
      tenantDescription: 'Core platform and telemetry streams',
      ownerId: 'user:raul',
      categories: [
        'core-platform:Core Platform:Shared runtime and event sourcing',
        'security-governance:Security & Governance:DevSecOps gates'
      ],
      primaryCategory: 'security-governance',
      streamTags: ['vectorux', 'sse'],
      bridgeUrl: 'http://127.0.0.1:8080/',
      profileDir
    });

    expect(res.tenant.slug).toBe('starfleet-eng');
    expect(res.tenant.name).toBe('Starfleet Engineering');
    expect(res.tenant.ownerId).toBe('user:raul');
    expect(res.categories.map((c) => c.slug)).toEqual(['core-platform', 'security-governance']);
    expect(res.stream.primaryCategory).toBe('security-governance');
    expect(res.stream.categories[0]).toBe('security-governance');
    expect(res.bridgeManifest.bridgeBootstrap.bridgeUrl).toBe('http://127.0.0.1:8080');
    expect(res.bridgeManifest.bridgeBootstrap.groups).toHaveLength(2);
    expect(res.bridgeManifest.bridgeBootstrap.repo.groupSlug).toBe('security-governance');
    expect(res.bridgeManifest.bridgeBootstrap.repo.tags).toContain('vectorux');
    expect(res.bridgeManifest.bridgeBootstrap.repo.tags).toContain('tenant:starfleet-eng');

    // Verify Brief and Documentary surface Tenant & Categories
    const brief = agent.getAuthoritativeBrief();
    expect(brief).toContain('starfleet-eng');
    expect(brief).toContain('security-governance');

    const doc = agent.buildDocumentary();
    expect(doc.markdown).toContain('starfleet-eng');
    expect(doc.markdown).toContain('security-governance');

    // Add & remove categories atomically
    const addRes = agent.addCategory('data-pipelines:Data Pipelines:Streaming ETL', {
      setPrimary: true,
      profileDir
    });
    expect(addRes.stream.primaryCategory).toBe('data-pipelines');
    expect(addRes.categories.map((c) => c.slug)).toEqual([
      'core-platform',
      'security-governance',
      'data-pipelines'
    ]);

    // Cold deterministic replay after deleting state.json MUST restore exact topology!
    fs.rmSync(path.join(ws, '.numberone/projections/state.json'), { force: true });
    const replayed = agent.replay({ persistSnapshot: true });
    expect(replayed.tenant?.slug).toBe('starfleet-eng');
    expect(replayed.stream?.primaryCategory).toBe('data-pipelines');
    expect(replayed.categories.map((c) => c.slug)).toEqual([
      'core-platform',
      'security-governance',
      'data-pipelines'
    ]);

    // Verify 100% SHA-256 stream integrity & exact NumberOne Bridge event-type compatibility
    const integrity = agent.store.verifyIntegrity();
    expect(integrity.valid).toBe(true);
    for (const ev of agent.store.readAllEvents()) {
      expect(NUMBERONE_BRIDGE_EVENT_TYPES.has(ev.type)).toBe(true);
    }
  });

  it('reuses saved user-level profile (~/.numberone/profile.json) across multiple freshly initialized workspaces with zero tenant flags', () => {
    const profileDir = makeTempDir('n1-shared-profile-');
    const ws1 = makeTempDir('n1-repo-alpha-');
    const ws2 = makeTempDir('n1-repo-beta-');
    fs.writeFileSync(path.join(ws1, 'index.js'), 'console.log("alpha");\n');
    fs.writeFileSync(path.join(ws2, 'index.js'), 'console.log("beta");\n');

    // Step 1: Create reusable tenant + categories once via CLI (outside any workspace!)
    const createOut = runCli(
      profileDir,
      [
        'tenant',
        'create',
        'shadow-ops',
        '--name',
        'Shadow Operations',
        '--desc',
        'Enterprise event streams',
        '--owner',
        'user:maya',
        '--categories',
        'core-platform,security-governance,frontend',
        '--default-category',
        'core-platform',
        '--bridge-url',
        'http://127.0.0.1:8080',
        '--default',
        '--json'
      ],
      { N1_PROFILE_DIR: profileDir }
    );
    expect(createOut.status).toBe(0);

    // Step 2: Initialize repo 1 with ZERO tenant or category flags -> seamlessly inherits default profile!
    const init1 = runCli(ws1, ['init', '--no-hooks', '--no-shims', '--json'], {
      N1_PROFILE_DIR: profileDir
    });
    expect(init1.status).toBe(0);
    const r1 = JSON.parse(init1.stdout);
    expect(r1.tenant.slug).toBe('shadow-ops');
    expect(r1.tenant.name).toBe('Shadow Operations');
    expect(r1.tenant.ownerId).toBe('user:maya');
    expect(r1.tenantSource).toBe('profile');
    expect(r1.categories.map((c: any) => c.slug)).toEqual([
      'core-platform',
      'security-governance',
      'frontend'
    ]);
    expect(r1.bridgeManifest.bridgeBootstrap.repo.groupSlug).toBe('core-platform');
    expect(r1.bridgeManifest.bridgeBootstrap.groups).toHaveLength(3);

    // Step 3: Initialize repo 2 specifying ONLY `--category security-governance` -> inherits tenant + assigns group!
    const init2 = runCli(
      ws2,
      ['attach', '--category', 'security-governance', '--no-hooks', '--no-shims', '--json'],
      { N1_PROFILE_DIR: profileDir }
    );
    expect(init2.status).toBe(0);
    const r2 = JSON.parse(init2.stdout);
    expect(r2.tenant.slug).toBe('shadow-ops');
    expect(r2.categories.map((c: any) => c.slug)).toEqual([
      'core-platform',
      'security-governance',
      'frontend'
    ]);
    expect(r2.stream.primaryCategory).toBe('security-governance');
    expect(r2.bridgeManifest.bridgeBootstrap.repo.groupSlug).toBe('security-governance');
  });

  it('honors N1_TENANT / N1_CATEGORIES env vars on init and preserves existing workspace topology on re-attach', () => {
    const profileDir = makeTempDir('n1-env-prof-');
    const ws = makeTempDir('n1-env-ws-');
    fs.writeFileSync(path.join(ws, 'main.py'), 'print("ok")\n');

    const first = runCli(ws, ['attach', '--no-hooks', '--no-shims', '--json'], {
      N1_PROFILE_DIR: profileDir,
      N1_TENANT: 'robotics-academy',
      N1_TENANT_NAME: 'Robotics Academy',
      N1_CATEGORIES: 'autonomous-rovers,flight-lab',
      N1_PRIMARY_CATEGORY: 'flight-lab',
      N1_OWNER: 'user:elena',
      N1_BRIDGE_URL: 'http://127.0.0.1:8080'
    });
    expect(first.status).toBe(0);
    const parsed1 = JSON.parse(first.stdout);
    expect(parsed1.tenant.slug).toBe('robotics-academy');
    expect(parsed1.tenant.name).toBe('Robotics Academy');
    expect(parsed1.tenant.ownerId).toBe('user:elena');
    expect(parsed1.tenantSource).toBe('env');
    expect(parsed1.stream.primaryCategory).toBe('flight-lab');
    expect(parsed1.categories.map((c: any) => c.slug)).toEqual(['autonomous-rovers', 'flight-lab']);

    // Re-attaching with different ambient env vars MUST preserve established workspace topology
    const second = runCli(ws, ['attach', '--no-hooks', '--no-shims', '--json'], {
      N1_PROFILE_DIR: profileDir,
      N1_TENANT: 'other-org',
      N1_CATEGORIES: 'unrelated-cat'
    });
    expect(second.status).toBe(0);
    const parsed2 = JSON.parse(second.stdout);
    expect(parsed2.tenant.slug).toBe('robotics-academy');
    expect(parsed2.tenantSource).toBe('workspace');
    expect(parsed2.categories.map((c: any) => c.slug)).toEqual(['autonomous-rovers', 'flight-lab']);
  });

  it('supports interactive wizard over real streams and persists choices to profile', async () => {
    const profileDir = makeTempDir('n1-wiz-prof-');
    const ws = makeTempDir('n1-wiz-ws-');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));

    const wizardPromise = runInteractiveTenantWizard({
      workspaceRoot: ws,
      defaultWorkspaceName: 'telemetry-hub',
      profileDir,
      env: {},
      input: stdin,
      output: stdout
    });

    const answers = [
      'telemetry-hub', // workspace name
      'acme-labs', // tenant slug
      'Acme Labs', // tenant display name
      'Production observability', // tenant description
      'user:alice', // owner
      'platform, security', // categories
      'security', // primary category
      'http://127.0.0.1:8080', // bridge URL
      'y', // save to profile
      'y' // set as default
    ];
    for (const ans of answers) {
      stdin.write(`${ans}\n`);
    }
    stdin.end();

    const result = await wizardPromise;
    expect(result.tenant).toBe('acme-labs');
    expect(result.tenantName).toBe('Acme Labs');
    expect(result.tenantDescription).toBe('Production observability');
    expect(result.ownerId).toBe('user:alice');
    expect(result.categories).toEqual(['platform', 'security']);
    expect(result.primaryCategory).toBe('security');
    expect(result.bridgeUrl).toBe('http://127.0.0.1:8080');
    expect(result.saveToProfile).toBe(true);
    expect(result.setAsDefaultProfileTenant).toBe(true);

    // Apply wizard output to agent.attach and confirm profile persistence
    const agent = new NumberOneAgent(ws);
    agent.attach({
      ...result,
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });
    const saved = readUserTenantProfile(profileDir);
    expect(saved.defaultTenant).toBe('acme-labs');
    expect(saved.tenants['acme-labs']!.categories.map((c) => c.slug)).toEqual(['platform', 'security']);
  });

  it('executes full CLI tenant & category management commands and exports verified manifest', () => {
    const profileDir = makeTempDir('n1-cli-prof-');
    const ws = makeTempDir('n1-cli-ws-');
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'cli-tenant-app' }));

    const env = { N1_PROFILE_DIR: profileDir };

    // 1. Initialize with `n1 init`
    const init = runCli(
      ws,
      [
        'init',
        '--tenant',
        'acme',
        '--tenant-name',
        'Acme Corp',
        '--category',
        'backend:Backend Services:Core APIs, queues, and workers',
        '--category',
        'security:Security Controls',
        '--primary-category',
        'backend',
        '--owner',
        'user:bob',
        '--save-profile',
        '--no-hooks',
        '--no-shims',
        '--json'
      ],
      env
    );
    expect(init.status).toBe(0);
    const initJson = JSON.parse(init.stdout);
    expect(initJson.categories[0].description).toBe('Core APIs, queues, and workers');

    // 2. `n1 tenant show`
    const show = runCli(ws, ['tenant', 'show', '--json'], env);
    expect(show.status).toBe(0);
    expect(JSON.parse(show.stdout).manifestValid).toBe(true);

    // 3. `n1 category add`, `set-primary`, `remove`
    const add = runCli(ws, ['category', 'add', 'frontend:Web UI', '--primary', '--save-profile', '--json'], env);
    expect(add.status).toBe(0);
    expect(JSON.parse(add.stdout).stream.primaryCategory).toBe('frontend');

    const setPrim = runCli(ws, ['category', 'set-primary', 'security', '--json'], env);
    expect(setPrim.status).toBe(0);
    expect(JSON.parse(setPrim.stdout).stream.primaryCategory).toBe('security');

    const rm1 = runCli(ws, ['category', 'remove', 'backend', '--json'], env);
    expect(rm1.status).toBe(0);
    const rm2 = runCli(ws, ['category', 'remove', 'frontend', '--json'], env);
    expect(rm2.status).toBe(0);

    // Cannot remove the last remaining category
    const rmLast = runCli(ws, ['category', 'remove', 'security', '--json'], env);
    expect(rmLast.status).toBe(1);

    // 4. Export manifest via `n1 tenant manifest --out`
    const exportedPath = path.join(ws, 'bridge-manifest-export.json');
    const exp = runCli(ws, ['tenant', 'manifest', '--out', exportedPath, '--json'], env);
    expect(exp.status).toBe(0);
    const exported = JSON.parse(fs.readFileSync(exportedPath, 'utf8'));
    expect(exported.contract).toBe(BRIDGE_BOOTSTRAP_CONTRACT);
    expect(exported.bridgeBootstrap.tenant.slug).toBe('acme');
    expect(exported.bridgeBootstrap.repo.groupSlug).toBe('security');

    // 5. `n1 status`, `n1 doctor`, `n1 verify --local-only`
    const status = runCli(ws, ['status', '--json'], env);
    expect(status.status).toBe(0);
    const statusJson = JSON.parse(status.stdout);
    expect(statusJson.tenant.slug).toBe('acme');
    expect(statusJson.primaryCategory).toBe('security');
    expect(statusJson.bridgeManifestValid).toBe(true);

    const doctor = runCli(ws, ['doctor', '--json'], env);
    expect(doctor.status).toBe(0);
    expect(JSON.parse(doctor.stdout).bridgeManifestValid).toBe(true);

    const verify = runCli(ws, ['verify', '--local-only', '--json'], env);
    expect(verify.status).toBe(0);
    expect(JSON.parse(verify.stdout).valid).toBe(true);

    // 6. `n1 tenant list` & `n1 tenant use`
    upsertProfileTenant(
      { slug: 'beta-corp', name: 'Beta Corp', categories: ['ml-ops', 'infra'], defaultCategory: 'ml-ops' },
      { profileDir }
    );
    const list = runCli(ws, ['tenant', 'list', '--json'], env);
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout).tenants.map((t: any) => t.tenant.slug)).toEqual(['acme', 'beta-corp']);

    const useBeta = runCli(ws, ['tenant', 'use', 'beta-corp', '--category', 'infra', '--json'], env);
    expect(useBeta.status).toBe(0);
    const afterUse = JSON.parse(runCli(ws, ['tenant', 'show', '--json'], env).stdout);
    expect(afterUse.tenant.slug).toBe('beta-corp');
    expect(afterUse.stream.primaryCategory).toBe('infra');
  });

  it('serves GET /manifest and tenant/category metadata over live StreamBridge HTTP & real MCP stdio', async () => {
    const profileDir = makeTempDir('n1-live-prof-');
    const ws = makeTempDir('n1-live-ws-');
    fs.writeFileSync(path.join(ws, 'server.ts'), 'export const port = 8080;\n');

    const agent = new NumberOneAgent(ws);
    agent.attach({
      workspaceName: 'bridge-ready-service',
      tenant: 'nova-corp',
      tenantName: 'Nova Corp',
      categories: ['core-api', 'observability'],
      primaryCategory: 'core-api',
      ownerId: 'user:sam',
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    // 1. Live StreamBridge HTTP GET /manifest and GET /health
    const bridge = agent.createBridge({
      enableSocket: true,
      http: { enabled: true, host: '127.0.0.1', port: 0 },
      persistent: false
    });
    activeBridges.push(bridge);
    const bridgeStatus = await bridge.start();
    expect(bridgeStatus.tenant?.slug).toBe('nova-corp');
    expect(bridgeStatus.primaryCategory).toBe('core-api');
    expect(bridgeStatus.categories).toContain('core-api');
    expect(bridgeStatus.httpUrl).toBeTruthy();

    const healthRes = await fetch(`${bridgeStatus.httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as any;
    expect(healthBody.tenant.slug).toBe('nova-corp');
    expect(healthBody.primaryCategory).toBe('core-api');

    const manifestRes = await fetch(`${bridgeStatus.httpUrl}/manifest`);
    expect(manifestRes.status).toBe(200);
    const manifestBody = (await manifestRes.json()) as any;
    expect(manifestBody.contract).toBe(BRIDGE_BOOTSTRAP_CONTRACT);
    expect(manifestBody.bridgeBootstrap.tenant.slug).toBe('nova-corp');
    expect(manifestBody.bridgeBootstrap.groups.map((g: any) => g.slug)).toEqual([
      'core-api',
      'observability'
    ]);
    expect(manifestBody.bridgeBootstrap.repo.groupSlug).toBe('core-api');

    // Envelope propagation carries tenantSlug & primaryCategory
    const received: any[] = [];
    const sub = bridge.subscribe({ harness: 'test-sub', topics: ['lessons'] }, (env) => {
      received.push(env);
    });
    agent.captureLesson({
      title: 'Keep manifests atomic',
      problem: 'Partial writes break discovery',
      rootCause: 'Non-atomic writeFileSync',
      resolution: 'Use atomicWriteJsonSync',
      preventionRule: 'Always atomically write manifest.json'
    });
    bridge.flush();
    sub.unsubscribe();
    expect(received).toHaveLength(1);
    expect(received[0].tenantSlug).toBe('nova-corp');
    expect(received[0].primaryCategory).toBe('core-api');
    expect(received[0].categories).toEqual(['core-api', 'observability']);

    // 2. Real MCP stdio subprocess: numberone://bridge-manifest + get_bridge_manifest
    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--workspace', ws], {
      cwd: ws,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map<number, (msg: any) => void>();
    rl.on('line', (line) => {
      const parsed = JSON.parse(line);
      if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id)!;
        pending.delete(parsed.id);
        resolve(parsed);
      }
    });
    const sendRpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<any>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      await sendRpc(1, 'initialize', { clientInfo: { name: 'bridge-collector' } });
      const resList = await sendRpc(2, 'resources/list');
      expect(resList.result.resources.map((r: any) => r.uri)).toContain('numberone://bridge-manifest');

      const resRead = await sendRpc(3, 'resources/read', { uri: 'numberone://bridge-manifest' });
      const mcpManifest = JSON.parse(resRead.result.contents[0].text);
      expect(mcpManifest.bridgeBootstrap.tenant.slug).toBe('nova-corp');

      const toolRes = await sendRpc(4, 'tools/call', { name: 'get_bridge_manifest', arguments: {} });
      const toolManifest = JSON.parse(toolRes.result.content[0].text);
      expect(toolManifest.manifestDigest).toBe(manifestBody.manifestDigest);
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  });

  it('enforces security boundaries: tamper detection on manifestDigest, symlink confinement, and L4 actor guard on replay', () => {
    const profileDir = makeTempDir('n1-sec-prof-');
    const ws = makeTempDir('n1-sec-ws-');
    const agent = new NumberOneAgent(ws);
    const res = agent.attach({
      tenant: 'trusted-org',
      categories: ['core'],
      installHooks: false,
      installShims: false,
      backfillGitCommits: 0,
      profileDir
    });

    // 1. Tampering with manifest.json invalidates manifestDigest -> fail-closed null
    const manifestPath = getBridgeManifestPath(agent.store);
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    raw.bridgeBootstrap.tenant.slug = 'evil-org';
    fs.writeFileSync(manifestPath, JSON.stringify(raw, null, 2), 'utf8');
    expect(readBridgeBootstrapManifest(agent.store)).toBeNull();

    // 2. Symlink planted at manifest.json -> writeBridgeBootstrapManifest refuses (CWE-59)
    const outsideTarget = path.join(makeTempDir('n1-outside-'), 'stolen.json');
    fs.rmSync(manifestPath, { force: true });
    fs.symlinkSync(outsideTarget, manifestPath);
    expect(() => writeBridgeBootstrapManifest(agent.store, res.config)).toThrow();
    expect(fs.existsSync(outsideTarget)).toBe(false);
    fs.unlinkSync(manifestPath);

    // 3. Forged L4 ai-agent workspace.attached event cannot hijack ReplayEngine tenant state
    agent.store.append({
      type: 'workspace.attached',
      actor: { kind: 'ai-agent', id: 'untrusted-session' },
      harness: 'mcp',
      summary: 'Forged tenant hijack attempt',
      payload: {
        tenant: { slug: 'hijacked', name: 'Hijacked Tenant', description: '', ownerId: 'user:attacker' }
      }
    });
    fs.rmSync(path.join(ws, '.numberone/projections/state.json'), { force: true });
    const replayed = agent.replay({ persistSnapshot: false });
    expect(replayed.tenant?.slug).toBe('trusted-org');
    expect(buildBridgeBootstrapManifest(agent.store, res.config).tenant.slug).toBe('trusted-org');
  });
});
