import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createInitialProjection } from '../src/core/replay-engine.js';
import { BridgeOfficer } from '../src/crew/bridge-officer.js';
import { EngineeringOfficer } from '../src/crew/engineering-officer.js';
import { SecurityOfficer } from '../src/crew/security-officer.js';

const REPO_ROOT = process.cwd();
const VERIFY_SCRIPT = path.resolve(REPO_ROOT, 'scripts/verify-workflows.mjs');
const PR_AUTOMATION_SCRIPT = path.resolve(REPO_ROOT, 'scripts/pr-automation.mjs');
const tmpDirs: string[] = [];

function createTempDir(prefix = 'n1-pr-auto-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function runNodeScript(scriptPath: string, args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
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

function evalPolicyPayload(payload: Record<string, unknown>, extraArgs: string[] = []) {
  const dir = createTempDir('n1-policy-');
  const file = path.join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  const res = runNodeScript(PR_AUTOMATION_SCRIPT, ['evaluate-json', file, ...extraArgs]);
  return { status: res.status, result: JSON.parse(res.stdout) };
}

const VALID_CHECKS = [
  { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'Analyze (javascript-typescript)', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'dependency-review', status: 'COMPLETED', conclusion: 'SUCCESS' }
];

const VALID_COMMITS = [
  {
    oid: 'abcdef1234567890abcdef1234567890abcdef12',
    authorLogin: 'dependabot[bot]',
    authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
    signatureValid: true,
    signatureState: 'VALID'
  }
];

const REPO_PKG = {
  dependencies: { zod: '^4.6.7' },
  devDependencies: { typescript: '^7.0.2', vitest: '^5.1.1' }
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workflow & Supply-Chain Integrity Verifier (scripts/verify-workflows.mjs)', () => {
  it('passes on the live repository with zero errors across all workflows, dependabot.yml, and Pages bundle', () => {
    const res = runNodeScript(VERIFY_SCRIPT, ['--root', REPO_ROOT, '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.auditedWorkflows).toContain('.github/workflows/ci.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/codeql.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/dependabot-triage.yml');
    expect(report.pagesBundleFilesChecked).toBeGreaterThanOrEqual(7);
  });

  it('catches github/codeql-action/* step version skew and missing Dependabot codeql-action group', () => {
    const ws = createTempDir('n1-wf-skew-');
    writeFile(
      ws,
      '.github/workflows/codeql.yml',
      [
        'name: CodeQL',
        'on: [pull_request]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  analyze:',
        '    runs-on: ubuntu-latest',
        '    permissions:',
        '      contents: read',
        '      security-events: write',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
        '      - uses: github/codeql-action/init@d2aacf54c2fbc910db8d7ec338fdb54ea48c692d # v3',
        '      - uses: github/codeql-action/autobuild@d2aacf54c2fbc910db8d7ec338fdb54ea48c692d # v3',
        '      - uses: github/codeql-action/analyze@1bd86f2fdb4b86187fa4059f16f31a3202acc9ea # v4.39.4'
      ].join('\n')
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      [
        'version: 2',
        'updates:',
        '  - package-ecosystem: github-actions',
        '    directory: /',
        '    schedule:',
        '      interval: weekly'
      ].join('\n')
    );

    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report.valid).toBe(false);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('subaction-version-skew');
    expect(codes).toContain('missing-codeql-dependabot-group');
  });

  it('catches unpinned actions, write-all permissions, unsafe pull_request_target checkout, and missing Pages files', () => {
    const ws = createTempDir('n1-wf-unsafe-');
    writeFile(
      ws,
      '.github/workflows/bad.yml',
      [
        'name: Unsafe',
        'on:',
        '  pull_request_target:',
        'permissions: write-all',
        'jobs:',
        '  pwn:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v7',
        '        with:',
        '          ref: ${{ github.event.pull_request.head.sha }}'
      ].join('\n')
    );
    writeFile(
      ws,
      '.github/workflows/pages.yml',
      [
        'name: Pages',
        'on: [push]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          test -f docs/site/index.html'
      ].join('\n')
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
    );

    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('write-all-permissions');
    expect(codes).toContain('unpinned-action');
    expect(codes).toContain('unsafe-pull-request-target-checkout');
    expect(codes).toContain('missing-pages-bundle-file');
  });
});

describe('Dependabot PR Triage & Merge Policy Engine (scripts/pr-automation.mjs)', () => {
  it('marks github-actions major/minor/patch/grouped PRs as READY_TO_MERGE when checks & signatures pass', () => {
    for (const [title, updateType] of [
      ['build(deps): bump actions/checkout from 4.2.2 to 7.0.1', 'version-update:semver-major'],
      ['build(deps): bump actions/setup-node from 7.0.0 to 7.1.0', 'version-update:semver-minor'],
      ['build(deps): bump actions/deploy-pages from 5.0.0 to 5.0.1', 'version-update:semver-patch'],
      ['build(deps): bump the codeql-action group with 3 updates', '']
    ] as const) {
      const { status, result } = evalPolicyPayload({
        pr: {
          number: 42,
          title,
          authorLogin: 'dependabot[bot]',
          headRefName: 'dependabot/github_actions/example',
          files: ['.github/workflows/ci.yml'],
          commits: VALID_COMMITS,
          checks: VALID_CHECKS,
          mergeable: 'MERGEABLE',
          packageEcosystem: 'github-actions',
          updateType
        },
        pkgJson: REPO_PKG
      });
      expect(status).toBe(0);
      expect(result.policyEligible).toBe(true);
      expect(result.status).toBe('READY_TO_MERGE');
      expect(result.recommendedLabel).toBe('automerge-eligible');
    }
  });

  it('marks npm patch & minor updates as READY_TO_MERGE but holds major npm runtime updates for manual review', () => {
    const minorRun = evalPolicyPayload({
      pr: {
        number: 51,
        title: 'build(deps): bump zod from 4.6.7 to 4.7.0',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/zod-4.7.0',
        files: ['package.json', 'package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'npm',
        updateType: 'version-update:semver-minor',
        dependencyType: 'direct:production',
        dependencyNames: ['zod']
      },
      pkgJson: REPO_PKG
    });
    expect(minorRun.status).toBe(0);
    expect(minorRun.result.policyEligible).toBe(true);
    expect(minorRun.result.status).toBe('READY_TO_MERGE');

    const majorRuntime = evalPolicyPayload({
      pr: {
        number: 52,
        title: 'build(deps): bump zod from 4.6.7 to 5.0.0',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/zod-5.0.0',
        files: ['package.json', 'package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'npm',
        updateType: 'version-update:semver-major',
        dependencyType: 'direct:production',
        dependencyNames: ['zod']
      },
      pkgJson: REPO_PKG
    });
    expect(majorRuntime.status).toBe(0);
    expect(majorRuntime.result.policyEligible).toBe(false);
    expect(majorRuntime.result.status).toBe('HELD_POLICY');
    expect(majorRuntime.result.recommendedLabel).toBe('manual-review-required');
    expect(majorRuntime.result.policyHoldReasons.join(' ')).toContain('runtime dependency');

    const majorDevDefault = evalPolicyPayload({
      pr: {
        number: 53,
        title: 'build(deps-dev): bump typescript from 7.0.2 to 8.0.0',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/typescript-8.0.0',
        files: ['package.json', 'package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'npm',
        updateType: 'version-update:semver-major',
        dependencyType: 'direct:development',
        dependencyNames: ['typescript']
      },
      pkgJson: REPO_PKG
    });
    expect(majorDevDefault.result.status).toBe('HELD_POLICY');

    const majorDevOptIn = evalPolicyPayload(
      {
        pr: {
          number: 53,
          title: 'build(deps-dev): bump typescript from 7.0.2 to 8.0.0',
          authorLogin: 'dependabot[bot]',
          headRefName: 'dependabot/npm_and_yarn/typescript-8.0.0',
          files: ['package.json', 'package-lock.json'],
          commits: VALID_COMMITS,
          checks: VALID_CHECKS,
          mergeable: 'MERGEABLE',
          packageEcosystem: 'npm',
          updateType: 'version-update:semver-major',
          dependencyType: 'direct:development',
          dependencyNames: ['typescript']
        },
        pkgJson: REPO_PKG
      },
      ['--allow-npm-dev-major']
    );
    expect(majorDevOptIn.result.status).toBe('READY_TO_MERGE');
  });

  it('blocks tampered commits, disallowed files, tag-to-SHA mismatches, pending checks, conflicts, and maintainer changes', () => {
    const unsignedCommit = evalPolicyPayload({
      pr: {
        number: 60,
        title: 'build(deps): bump actions/checkout from 7.0.1 to 7.0.2',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/github_actions/actions/checkout-7.0.2',
        files: ['.github/workflows/ci.yml'],
        commits: [{ ...VALID_COMMITS[0], signatureValid: false, signatureState: 'UNSIGNED' }],
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE'
      }
    });
    expect(unsignedCommit.status).toBe(1);
    expect(unsignedCommit.result.status).toBe('BLOCKED_INTEGRITY');

    const disallowedFile = evalPolicyPayload({
      pr: {
        number: 61,
        title: 'build(deps): bump zod from 4.6.7 to 4.6.8',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/zod-4.6.8',
        files: ['package.json', 'src/cli.ts'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE'
      }
    });
    expect(disallowedFile.status).toBe(1);
    expect(disallowedFile.result.status).toBe('BLOCKED_INTEGRITY');

    const shaMismatch = evalPolicyPayload({
      pr: {
        number: 62,
        title: 'build(deps): bump actions/checkout from 7.0.1 to 7.0.2',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/github_actions/actions/checkout-7.0.2',
        files: ['.github/workflows/ci.yml'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        remoteTagChecks: [
          {
            repo: 'actions/checkout',
            tag: 'v7.0.2',
            pinnedSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            resolvedSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            matched: false
          }
        ]
      }
    });
    expect(shaMismatch.status).toBe(1);
    expect(shaMismatch.result.status).toBe('BLOCKED_INTEGRITY');

    const failedCheck = evalPolicyPayload({
      pr: {
        number: 63,
        title: 'build(deps): bump actions/checkout from 7.0.1 to 7.0.2',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/github_actions/actions/checkout-7.0.2',
        files: ['.github/workflows/ci.yml'],
        commits: VALID_COMMITS,
        checks: [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'Analyze (javascript-typescript)', status: 'COMPLETED', conclusion: 'FAILURE' },
          { name: 'dependency-review', status: 'COMPLETED', conclusion: 'SUCCESS' }
        ],
        mergeable: 'MERGEABLE'
      }
    });
    expect(failedCheck.status).toBe(0);
    expect(failedCheck.result.status).toBe('BLOCKED_CHECKS');

    const conflictingPr = evalPolicyPayload({
      pr: {
        number: 64,
        title: 'build(deps): bump actions/checkout from 7.0.1 to 7.0.2',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/github_actions/actions/checkout-7.0.2',
        files: ['.github/workflows/ci.yml'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'CONFLICTING'
      }
    });
    expect(conflictingPr.result.status).toBe('CONFLICT');

    const maintainerChange = evalPolicyPayload({
      pr: {
        number: 65,
        title: 'build(deps): bump zod from 4.6.7 to 4.6.8',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/zod-4.6.8',
        files: ['package.json', 'package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        maintainerChanges: true
      }
    });
    expect(maintainerChange.result.status).toBe('HELD_POLICY');
  });
});

describe('Bridge Crew Self-Audit on Live Repository', () => {
  it('maintains 100/100 KPI scores across Engineering, Security, and Bridge officers with the new PR automation', () => {
    const projection = createInitialProjection(REPO_ROOT);
    const eng = new EngineeringOfficer().assess(REPO_ROOT, projection);
    const sec = new SecurityOfficer().assess(REPO_ROOT, projection);
    const bridge = new BridgeOfficer().assess(REPO_ROOT, projection);

    expect(eng.findings).toEqual([]);
    expect(eng.kpiScore).toBe(100);
    expect(sec.findings).toEqual([]);
    expect(sec.kpiScore).toBe(100);
    expect(bridge.findings).toEqual([]);
    expect(bridge.kpiScore).toBe(100);
  });
});

describe('npm Release Pipeline & Package Publishability', () => {
  it('configures package.json and package-lock.json for scoped public npm publishing with matching provenance repo URL', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));

    expect(pkg.name).toBe('@shadow-software-platform/numberone');
    expect(lock.name).toBe('@shadow-software-platform/numberone');
    expect(lock.packages?.['']?.name).toBe('@shadow-software-platform/numberone');
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages?.['']?.version).toBe(pkg.version);
    expect(pkg.publishConfig).toEqual({ access: 'public' });
    expect(pkg.repository?.url).toBe('git+https://github.com/Shadow-Software-Platform/numberone.git');
    expect(pkg.bin).toEqual({
      numberone: 'dist/cli.js',
      n1: 'dist/cli.js'
    });
    expect(pkg.files).toEqual(
      expect.arrayContaining(['dist', '!dist/**/*.map', 'README.md', 'LICENSE', 'NOTICE'])
    );
  });

  it('hardens .github/workflows/release.yml for OIDC Trusted Publishing, NPM_TOKEN bootstrap, dry-run dispatch, and zero script injection', () => {
    const wf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');

    expect(wf).toContain("tags:\n      - 'v*.*.*'");
    expect(wf).toContain('release:\n    types: [published]');
    expect(wf).toContain('RELEASE_EVENT_TAG: ${{ github.event.release.tag_name }}');
    expect(wf).toContain('workflow_dispatch:');
    expect(wf).toContain('dry_run:');
    expect(wf).toContain('id-token: write');
    expect(wf).toContain('name: npm');
    expect(wf).toContain("node-version: '24'");
    expect(wf).toContain('package-manager-cache: false');
    expect(wf).toContain('npm ci --ignore-scripts');
    expect(wf).toContain('npm publish --provenance --access public');
    expect(wf).toContain('npm publish --dry-run --access public');
    expect(wf).toContain('find "$(pwd)/release-artifacts"');
    expect(wf).toContain('gh release create');
    expect(wf).toContain('const maxAttempts = 60;');
    expect(wf).toContain('const delayMs = 10_000;');
    expect(wf).toContain('Cache-Control');
    expect(wf).not.toMatch(/registry-url\s*:/);

    // Ensure no direct ${{ inputs.* }} or ${{ github.event.release.* }} interpolation inside shell `run:` commands
    const runBlocks = wf.split(/^\s*run:\s*\|$/m).slice(1);
    for (const block of runBlocks) {
      for (const line of block.split(/\r?\n/)) {
        if (/^\s{0,6}[a-z_-]+:/i.test(line)) break;
        expect(line).not.toMatch(/\$\{\{\s*inputs\./);
        expect(line).not.toMatch(/\$\{\{\s*github\.event\.release\./);
      }
    }
  });

  it('executes scripts/rollback.sh --dry-run targeting @shadow-software-platform/numberone', () => {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const bashBin = process.platform === 'win32' && fs.existsSync(gitBash) ? gitBash : 'bash';
    const out = execFileSync(
      bashBin,
      [
        path.resolve(REPO_ROOT, 'scripts/rollback.sh'),
        '--good-version',
        '1.0.0',
        '--bad-version',
        '1.0.1',
        '--reason',
        'Verification dry-run',
        '--dry-run'
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    expect(out).toContain('Rolling back @shadow-software-platform/numberone: 1.0.1 -> 1.0.0');
    expect(out).toContain('@shadow-software-platform/numberone@1.0.0');
    expect(out).toContain('@shadow-software-platform/numberone@1.0.1');
  });

  it('classifies grouped single-package Dependabot minor/patch PRs (PR #17 shape) as READY_TO_MERGE', () => {
    const payload = {
      pkgJson: {
        dependencies: { zod: '^4.6.7' },
        devDependencies: { '@types/node': '^26.6.6', typescript: '^7.0.2' }
      },
      pr: {
        number: 17,
        title: 'build(deps-dev): bump @types/node',
        body: [
          'Bumps `@types/node` from 26.6.6 to 26.6.7.',
          '```yaml',
          'updated-dependencies:',
          '- dependency-name: "@types/node"',
          '  dependency-version: 26.6.7',
          '  dependency-type: direct:development',
          '  update-type: version-update:semver-patch',
          '```'
        ].join('\n'),
        authorLogin: 'dependabot[bot]',
        isDraft: false,
        headRefName: 'dependabot/npm_and_yarn/minor-and-patch-8abf7ca31e',
        mergeable: 'MERGEABLE',
        files: ['package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS
      }
    };
    const { status, result } = evalPolicyPayload(payload);
    expect(status).toBe(0);
    expect(result.policyEligible).toBe(true);
    expect(result.status).toBe('READY_TO_MERGE');
    expect(result.ecosystem).toBe('npm');
  });

  it('rejects job-only permissions, pull_request_target PR head checkouts, and ../ traversal in verify-workflows.mjs', () => {
    const ws = createTempDir('n1-wf-hardening-');
    writeFile(
      ws,
      '.github/workflows/bad.yml',
      [
        'name: Bad Workflow',
        'on:',
        '  pull_request_target:',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    permissions:',
        '      contents: read',
        '    steps:',
        '      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.2',
        '        with:',
        '          ref: refs/pull/${{ github.event.pull_request.number }}/head',
        '      - uses: org/repo/../../evil@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v1.0.0'
      ].join('\n') + '\n'
    );
    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report.valid).toBe(false);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('missing-permissions');
    expect(codes).toContain('unsafe-pull-request-target-checkout');
    expect(codes).toContain('invalid-action-path');
  });

  it('catches relative release tarball path, unpinned Dockerfile FROM, and missing Dependabot label/ecosystem parity', () => {
    const ws = createTempDir('n1-wf-release-docker-');
    writeFile(
      ws,
      '.github/workflows/release.yml',
      [
        'name: Release',
        'on:',
        '  push:',
        '    tags: ["v*.*.*"]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  publish:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
        '        with:',
        '          registry-url: https://registry.npmjs.org',
        '      - run: |',
        '          TGZ_PATH="$(find release-artifacts -maxdepth 1 -name *.tgz | head -n 1)"'
      ].join('\n') + '\n'
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      [
        'version: 2',
        'updates:',
        '  - package-ecosystem: github-actions',
        '    directory: /',
        '    labels:',
        '      - dependencies',
        '  - package-ecosystem: docker',
        '    directory: /',
        '    labels:',
        '      - missing-docker-label'
      ].join('\n') + '\n'
    );
    writeFile(ws, 'scripts/configure-github.sh', 'LABELS=(\n  "dependencies|0366d6|Deps"\n)\n');
    writeFile(ws, 'scripts/pr-automation.mjs', "const ecos = ['github-actions', 'npm'];\n");
    writeFile(ws, 'Dockerfile', 'FROM node:22-alpine\nCOPY . /app\n');

    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('release-relative-tarball-path');
    expect(codes).toContain('release-setup-node-registry-url');
    expect(codes).toContain('release-missing-oidc-permission');
    expect(codes).toContain('release-missing-cache-disable');
    expect(codes).toContain('missing-dependabot-label-provisioning');
    expect(codes).toContain('unsupported-dependabot-ecosystem');
    expect(codes).toContain('unpinned-docker-from');
    expect(codes).toContain('docker-root-user');
  });

  it('triages docker Dependabot PRs accurately (auto-eligible for digest-pinned patch/minor, held on major, blocked on unpinned/root)', () => {
    const dockerPatch = evalPolicyPayload({
      pr: {
        number: 70,
        title: 'build(deps): bump node from 26.13.0-alpine3.24 to 26.13.1-alpine3.24',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/docker/node-26.13.1-alpine3.24',
        files: ['Dockerfile'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'docker',
        dockerfileAudits: [{ file: 'Dockerfile', fromCount: 2, errors: [], warnings: [] }]
      }
    });
    expect(dockerPatch.status).toBe(0);
    expect(dockerPatch.result.ecosystem).toBe('docker');
    expect(dockerPatch.result.updateType).toBe('patch');
    expect(dockerPatch.result.status).toBe('READY_TO_MERGE');

    const dockerMajorHeld = evalPolicyPayload({
      pr: {
        number: 71,
        title: 'build(deps): bump node from 22.22-alpine3.24 to 26.13-alpine3.24',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/docker/node-26.13-alpine3.24',
        files: ['Dockerfile'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'docker'
      }
    });
    expect(dockerMajorHeld.status).toBe(0);
    expect(dockerMajorHeld.result.ecosystem).toBe('docker');
    expect(dockerMajorHeld.result.updateType).toBe('major');
    expect(dockerMajorHeld.result.status).toBe('HELD_POLICY');

    const dockerMajorOptIn = evalPolicyPayload(
      {
        pr: {
          number: 71,
          title: 'build(deps): bump node from 22.22-alpine3.24 to 26.13-alpine3.24',
          authorLogin: 'dependabot[bot]',
          headRefName: 'dependabot/docker/node-26.13-alpine3.24',
          files: ['Dockerfile'],
          commits: VALID_COMMITS,
          checks: VALID_CHECKS,
          mergeable: 'MERGEABLE',
          packageEcosystem: 'docker'
        }
      },
      ['--allow-docker-major']
    );
    expect(dockerMajorOptIn.result.status).toBe('READY_TO_MERGE');

    const dockerUnpinned = evalPolicyPayload({
      pr: {
        number: 72,
        title: 'build(deps): bump node from 26.13.0-alpine3.24 to 26.13.1-alpine3.24',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/docker/node-26.13.1-alpine3.24',
        files: ['Dockerfile'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'docker',
        dockerfileAudits: [
          {
            file: 'Dockerfile',
            fromCount: 1,
            errors: [{ file: 'Dockerfile', line: 1, code: 'unpinned-docker-from', message: 'not pinned' }],
            warnings: []
          }
        ]
      }
    });
    expect(dockerUnpinned.status).toBe(1);
    expect(dockerUnpinned.result.status).toBe('BLOCKED_INTEGRITY');
  });

  it('passes scripts/preflight.mjs on the live repo and catches + auto-remediates drift and CodeQL-parity patterns', () => {
    const preflightScript = path.resolve(REPO_ROOT, 'scripts/preflight.mjs');
    const live = runNodeScript(preflightScript, ['--root', REPO_ROOT, '--json']);
    expect(live.status).toBe(0);
    const liveReport = JSON.parse(live.stdout);
    expect(liveReport.valid).toBe(true);
    expect(liveReport.errors).toEqual([]);

    // Verify preflight catches CodeQL-parity polynomial regex, HTTP error exposure, lockfile drift, and auto-fixes drift
    const ws = createTempDir('n1-preflight-');
    writeFile(ws, 'package.json', JSON.stringify({ name: '@test/pkg', version: '2.0.0' }, null, 2) + '\n');
    writeFile(
      ws,
      'package-lock.json',
      JSON.stringify({ name: '@test/pkg', version: '1.9.0', packages: { '': { version: '1.9.0' } } }, null, 2) + '\n'
    );
    writeFile(ws, 'CHANGELOG.md', '# Changelog\n\n## [2.0.0] - 2026-11-30\n');
    writeFile(
      ws,
      'Dockerfile',
      'FROM node:26.13-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5\nUSER node\n'
    );
    writeFile(ws, 'docs/ONPREM.md', 'Uses `node:22.22-alpine3.24` base image.\n');
    writeFile(
      ws,
      'src/bad.ts',
      [
        "import fs from 'node:fs';",
        "export function strip(s: string) { return s.replace(/\\/+$/, ''); }",
        'export function fail(res: { end: (s: string) => void }, err: Error) { res.end(err.message); }',
        'export function racy(p: string) { if (fs.existsSync(p)) { fs.writeFileSync(p, "x"); } }'
      ].join('\n') + '\n'
    );

    const badRun = runNodeScript(preflightScript, ['--root', ws, '--json']);
    expect(badRun.status).toBe(1);
    const badReport = JSON.parse(badRun.stdout);
    const badCodes = badReport.errors.map((e: { code: string }) => e.code);
    expect(badCodes).toContain('lockfile-version-mismatch');
    expect(badCodes).toContain('codeql-polynomial-redos');
    expect(badCodes).toContain('codeql-http-error-exposure');
    expect(badCodes).toContain('codeql-toctou-fs-race');
    expect(badReport.warnings.map((w: { code: string }) => w.code)).toContain('docker-doc-tag-drift');

    // SecurityOfficer must ALSO catch polynomial ReDoS and HTTP error exposure on src/bad.ts!
    const secAudit = new SecurityOfficer().assess(ws, createInitialProjection(ws));
    expect(secAudit.findings.some((f) => f.id.includes('sec-polynomial-redos'))).toBe(true);
    expect(secAudit.findings.some((f) => f.id.includes('sec-http-error-exposure'))).toBe(true);

    // Run --fix after removing src/bad.ts and confirm auto-remediation heals lockfile & ONPREM.md cleanly
    fs.unlinkSync(path.join(ws, 'src/bad.ts'));
    const fixRun = runNodeScript(preflightScript, ['--root', ws, '--fix', '--json']);
    expect(fixRun.status).toBe(0);
    const fixReport = JSON.parse(fixRun.stdout);
    expect(fixReport.valid).toBe(true);
    expect(fixReport.remediated.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package-lock.json'), 'utf8')).version).toBe('2.0.0');
    expect(fs.readFileSync(path.join(ws, 'docs/ONPREM.md'), 'utf8')).toContain('`node:26.13-alpine3.24`');
  });

  it('verifies release.yml contains OIDC preflight diagnostics and verbose OIDC publish logging', () => {
    const wf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
    expect(wf).toContain('check_oidc:');
    expect(wf).toContain('preflight-oidc:');
    expect(wf).toContain('oidc/token/exchange/package/');
    expect(wf).toContain('::add-mask::');
    expect(wf).toContain('--loglevel verbose');
  });

  it('hardens dependabot-triage.yml with least-privilege pull_request (zero pull_request_target/workflow_run or shell interpolation) and catches unsafe workflow_run checkouts', () => {
    const wf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/dependabot-triage.yml'), 'utf8');
    expect(wf).toContain('pull_request:');
    expect(wf).not.toMatch(/^\s*pull_request_target\s*:/m);
    expect(wf).not.toMatch(/^\s*workflow_run\s*:/m);
    expect(wf).toContain('persist-credentials: false');
    expect(wf).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(wf).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");

    // Ensure zero ${{ ... }} interpolations inside shell `run:` blocks
    const runBlocks = wf.split(/^\s*run:\s*\|$/m).slice(1);
    for (const block of runBlocks) {
      for (const line of block.split(/\r?\n/)) {
        if (/^\s{0,6}[a-z_-]+:/i.test(line)) break;
        expect(line).not.toContain('${{');
      }
    }

    // verify-workflows.mjs must reject unsafe workflow_run head checkouts
    const ws = createTempDir('n1-wf-run-unsafe-');
    writeFile(
      ws,
      '.github/workflows/bad-wfr.yml',
      [
        'name: Bad Workflow Run',
        'on:',
        '  workflow_run:',
        '    workflows: [CI]',
        '    types: [completed]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  pwn:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
        '        with:',
        '          ref: ${{ github.event.workflow_run.head_sha }}'
      ].join('\n') + '\n'
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
    );
    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report.errors.map((e: { code: string }) => e.code)).toContain('unsafe-workflow-run-checkout');
  });

  it('maintains CodeQL security-and-quality parity in scripts/preflight.mjs and codifies the repository standing mandate across agent instructions', () => {
    const preflightSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight.mjs'), 'utf8');
    expect(preflightSrc).toContain('javascript-security-extended.qls');
    expect(preflightSrc).toContain('javascript-security-and-quality.qls');
    expect(preflightSrc).toContain('codeql-config.yml');

    for (const rel of ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/numberone.mdc', '.github/copilot-instructions.md']) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const endMarkerIdx = content.indexOf('<!-- NUMBERONE:END -->');
      const mandateIdx = content.indexOf('## Repository Standing Mandate');
      expect(endMarkerIdx).toBeGreaterThan(-1);
      expect(mandateIdx).toBeGreaterThan(endMarkerIdx);
      expect(content).toContain('open pull requests');
      expect(content).toContain('CodeQL');
    }
  });

  it('enforces job-scoped write permissions, lockfile-pinned npm ci, zizmor workflow-security, and cross-platform npm resolution', async () => {
    // 1. Live repository must include workflow-security.yml (zizmor) and zero top-level write or npm install violations
    const liveRes = runNodeScript(VERIFY_SCRIPT, ['--root', REPO_ROOT, '--json']);
    expect(liveRes.status).toBe(0);
    const liveReport = JSON.parse(liveRes.stdout);
    expect(liveReport.valid).toBe(true);
    expect(liveReport.auditedWorkflows).toContain('.github/workflows/workflow-security.yml');

    // 2. Synthetic workflow with top-level write permission and unpinned npm install must fail deterministically
    const ws = createTempDir('n1-wf-perms-npm-');
    writeFile(
      ws,
      '.github/workflows/bad-perms.yml',
      [
        'name: Bad Perms',
        'on: [pull_request]',
        'permissions:',
        '  contents: read',
        '  security-events: write',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
        '        with:',
        '          persist-credentials: false',
        '      - run: |',
        '          npm --prefix /tmp/smoke install --omit=dev ./pkg.tgz'
      ].join('\n') + '\n'
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
    );
    const badRes = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(badRes.status).toBe(1);
    const badCodes = JSON.parse(badRes.stdout).errors.map((e: { code: string }) => e.code);
    expect(badCodes).toContain('top-level-write-permissions');
    expect(badCodes).toContain('unpinned-npm-install');

    // 3. Cross-platform npm invocation resolves cleanly on both Windows and POSIX
    const preflightUrl = pathToFileURL(path.resolve(REPO_ROOT, 'scripts/preflight.mjs')).href;
    const preflightMod = (await import(preflightUrl)) as {
      resolveNpmInvocation: (args: string[]) => { command: string; args: string[] };
    };
    const inv = preflightMod.resolveNpmInvocation(['--version']);
    expect(inv.command.length).toBeGreaterThan(0);
    expect(inv.args).toContain('--version');
    const ver = execFileSync(inv.command, inv.args, { encoding: 'utf8' }).trim();
    expect(ver).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('deterministically prepares releases via scripts/release.mjs (dry-run, apply, lockstep sync, and fail-closed validation)', async () => {
    const releaseScript = path.resolve(REPO_ROOT, 'scripts/release.mjs');
    const releaseMod = (await import(pathToFileURL(releaseScript).href)) as {
      parseSemver: (v: string) => { major: number; minor: number; patch: number; prerelease: string | null };
      computeNextVersion: (cur: string, target: string) => string;
      promoteChangelog: (md: string, nextVer: string, date: string) => string;
    };

    expect(releaseMod.parseSemver('1.2.3-rc.1')).toMatchObject({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: 'rc.1'
    });
    expect(() => releaseMod.parseSemver('1.2.0-01')).toThrow();
    expect(releaseMod.computeNextVersion('1.2.0', 'patch')).toBe('1.2.1');
    expect(releaseMod.computeNextVersion('1.2.0', 'minor')).toBe('1.3.0');
    expect(releaseMod.computeNextVersion('1.2.0', 'major')).toBe('2.0.0');
    expect(releaseMod.computeNextVersion('1.2.0', 'v1.4.0-rc.1')).toBe('1.4.0-rc.1');
    expect(() => releaseMod.computeNextVersion('1.2.0', '1.2.0')).toThrow();
    expect(() => releaseMod.computeNextVersion('1.2.0', 'not-semver')).toThrow();

    const sampleChangelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Added',
      '- Automated OIDC release pipeline.',
      '',
      '## [1.2.0] - 2026-11-30',
      '',
      '### Added',
      '- Prior feature.',
      ''
    ].join('\n');

    const promoted = releaseMod.promoteChangelog(sampleChangelog, '1.3.0', '2026-12-22');
    expect(promoted).toContain('## [Unreleased]\n\n## [1.3.0] - 2026-12-22\n\n### Added\n- Automated OIDC release pipeline.');
    expect(() => releaseMod.promoteChangelog(promoted, '1.3.0', '2026-12-22')).toThrow(/already contains/);
    expect(() => releaseMod.promoteChangelog(promoted, '1.4.0', '2026-12-22')).toThrow(/is empty/);

    // End-to-end temp workspace test: dry-run must not mutate; apply must sync all lockstep files
    const ws = createTempDir('n1-release-prepare-');
    writeFile(
      ws,
      'package.json',
      JSON.stringify({ name: '@shadow-software-platform/numberone', version: '1.2.0' }, null, 2) + '\n'
    );
    writeFile(
      ws,
      'package-lock.json',
      JSON.stringify(
        {
          name: '@shadow-software-platform/numberone',
          version: '1.2.0',
          packages: { '': { name: '@shadow-software-platform/numberone', version: '1.2.0' } }
        },
        null,
        2
      ) + '\n'
    );
    writeFile(
      ws,
      'src/cli.ts',
      "function getPackageVersion() {\n  return '1.2.0';\n}\n"
    );
    writeFile(
      ws,
      'src/bridge/semver.ts',
      "const version = parsedVer ? parsedVer.normalized : '1.2.0';\nreturn { name: '@shadow-software-platform/numberone', version: '1.2.0' };\n"
    );
    writeFile(ws, 'CHANGELOG.md', sampleChangelog);

    const dryRun = runNodeScript(releaseScript, ['minor', '--date', '2026-12-22', '--root', ws, '--json']);
    expect(dryRun.status).toBe(0);
    const dryReport = JSON.parse(dryRun.stdout);
    expect(dryReport.applied).toBe(false);
    expect(dryReport.version).toBe('1.3.0');
    expect(dryReport.releaseTag).toBe('v1.3.0');
    expect(dryReport.npmTag).toBe('latest');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).version).toBe('1.2.0');

    const applyRun = runNodeScript(releaseScript, ['minor', '--apply', '--date', '2026-12-22', '--root', ws, '--json']);
    expect(applyRun.status).toBe(0);
    const applyReport = JSON.parse(applyRun.stdout);
    expect(applyReport.applied).toBe(true);
    expect(applyReport.version).toBe('1.3.0');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).version).toBe('1.3.0');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package-lock.json'), 'utf8')).version).toBe('1.3.0');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package-lock.json'), 'utf8')).packages[''].version).toBe('1.3.0');
    expect(fs.readFileSync(path.join(ws, 'src/cli.ts'), 'utf8')).toContain("return '1.3.0';");
    expect(fs.readFileSync(path.join(ws, 'src/bridge/semver.ts'), 'utf8')).toContain("version: '1.3.0'");
    expect(fs.readFileSync(path.join(ws, 'CHANGELOG.md'), 'utf8')).toContain('## [1.3.0] - 2026-12-22');
  });
});



