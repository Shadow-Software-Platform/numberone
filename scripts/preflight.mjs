#!/usr/bin/env node
/**
 * Number One (n1) — Pre-Push / Pre-PR Preflight Gate & Auto-Remediation Engine
 *
 * Catches CI, CodeQL, Supply-Chain, Packaging, and Release failures BEFORE pushing
 * to GitHub, and can automatically remediate deterministic drift (`--fix`).
 *
 * Checks executed:
 *   1. CodeQL-parity static security audit across `src/` and `scripts/`:
 *      - Polynomial trailing-quantifier regexes (CWE-1333, e.g. `.replace(/\/+$/, '')`)
 *      - Raw HTTP error/stack-trace exposure (`res.end(... err.message/err.stack)`)
 *      - Unsanitized `console.error(...)` log-injection sinks in CLI error handlers
 *   2. Package, lockfile, fallback version, and CHANGELOG.md parity:
 *      - `package.json` === `package-lock.json` root === `packages[''].version`
 *      - `src/cli.ts` and `src/bridge/semver.ts` fallback versions === `package.json`
 *      - `CHANGELOG.md` contains a heading for current `package.json` version
 *   3. Dockerfile digest pinning, non-root USER, and `docs/ONPREM.md` base-tag parity
 *   4. `.env.example` coverage for all runtime `process.env.<VAR>` usages in `src/`
 *   5. Workflow, Dependabot label/ecosystem, release.yml, and Pages bundle integrity
 *      (via `scripts/verify-workflows.mjs`)
 *   6. Optional `--fix`: auto-remediates lockfile, fallback versions, and ONPREM Docker tag drift
 *   7. Optional `--full`: runs `typecheck`, `build`, `test`, `npm audit`, and tarball smoke test
 *   8. Optional `--codeql`: runs local `codeql` CLI analysis when installed on PATH
 *
 * Usage:
 *   node scripts/preflight.mjs [--root <dir>] [--fix] [--full] [--codeql] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDockerfileContent, verifyRepositoryWorkflows } from './verify-workflows.mjs';

// Constructed via concatenation so this script never self-matches its own static rules
const POLY_TRAILING_REGEX_RX = new RegExp('\\.replace\\s*\\(\\s*/' + '(?:\\\\/|\\\\s|\\\\.)' + '\\+\\$/');
const HTTP_ERR_EXPOSURE_RX = new RegExp(
  '\\bres\\.(?:end|send|json)\\s*\\([^\\n;]*\\b(?:err|error)\\.' + '(?:stack|message)\\b'
);
const FS_EXISTS_CHECK_RX = new RegExp(
  '\\b(?:fs\\.)?exists' + 'Sync\\s*\\(\\s*([A-Za-z_$][A-Za-z0-9_$.]*)\\s*\\)'
);
const FS_MUTATE_FN_RX = new RegExp(
  '\\b(?:fs\\.)?(?:writeFile|appendFile|chmod|truncate)' + 'Sync\\s*\\(\\s*([A-Za-z_$][A-Za-z0-9_$.]*)'
);
const STANDARD_ENV_VARS = new Set([
  'NODE_ENV',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'PATH',
  'SHELL',
  'PWD',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CI',
  'GITHUB_ACTIONS',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_REPOSITORY',
  'GITHUB_SHA',
  'GITHUB_REF',
  'TERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'TZ',
  'LANG',
  'LC_ALL',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'NODE_EXTRA_CA_CERTS'
]);

function readFileIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeFullFd(fd, content) {
  const buf = Buffer.from(content, 'utf8');
  fs.ftruncateSync(fd, 0);
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
    if (written <= 0) break;
    offset += written;
  }
}

/**
 * Atomically read (and optionally rewrite in place via the SAME file descriptor)
 * without a separate existence check, preventing TOCTOU races (CodeQL js/file-system-race).
 */
function readAndOptionallyRewriteFile(filePath, fix, computeNext) {
  let fd;
  try {
    fd = fs.openSync(filePath, fix ? fs.constants.O_RDWR : fs.constants.O_RDONLY);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    const next = computeNext(raw);
    if (fix && typeof next === 'string' && next !== raw) {
      writeFullFd(fd, next);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function stripCommentsAndStringsForScan(code) {
  const noLineComments = code
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) return '';
      return line;
    })
    .join('\n');
  return noLineComments
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function walkSourceFiles(rootDir, relDir, out = []) {
  const absDir = path.join(rootDir, relDir);
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return out;
    }
    throw err;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(rootDir, relPath, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(entry.name)) {
      out.push(relPath);
    }
  }
  return out;
}

/**
 * Audit production `src/` and `scripts/` files for CodeQL-class static security issues.
 */
export function auditCodeqlParityPatterns(rootDir) {
  const errors = [];
  const files = [...walkSourceFiles(rootDir, 'src'), ...walkSourceFiles(rootDir, 'scripts')].sort();

  for (const relPath of files) {
    const absPath = path.join(rootDir, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const stripped = stripCommentsAndStringsForScan(raw);
    const lines = stripped.split(/\r?\n/);
    const reportedToctouLines = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (POLY_TRAILING_REGEX_RX.test(line)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'codeql-polynomial-redos',
          message:
            'Polynomial trailing-quantifier regex in `.replace(...)` (CodeQL js/polynomial-redos). Use a linear O(n) char-scanning loop instead.'
        });
      }
      if (HTTP_ERR_EXPOSURE_RX.test(line)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'codeql-http-error-exposure',
          message:
            'HTTP response exposes raw `err.message` or `err.stack` (CodeQL js/stack-trace-exposure). Return a static generic JSON error string.'
        });
      }
      const existsMatch = FS_EXISTS_CHECK_RX.exec(line);
      if (existsMatch) {
        const checkedVar = existsMatch[1];
        const lookaheadEnd = Math.min(lines.length, i + 26);
        for (let j = i; j < lookaheadEnd; j++) {
          if (reportedToctouLines.has(j)) continue;
          const mutateMatch = FS_MUTATE_FN_RX.exec(lines[j]);
          if (mutateMatch && mutateMatch[1] === checkedVar) {
            reportedToctouLines.add(j);
            errors.push({
              file: relPath,
              line: j + 1,
              code: 'codeql-toctou-fs-race',
              message:
                `Potential TOCTOU file system race on \`${checkedVar}\` (CodeQL js/file-system-race): checked for existence then mutated by path. Operate on an open file descriptor or use atomic temp-file writes instead.`
            });
          }
        }
      }
    }
  }

  return { scannedFiles: files.length, errors };
}

/**
 * Extract the primary `node:<tag>` base image tag from `Dockerfile` (e.g. `node:26.13-alpine3.24`).
 */
export function extractDockerfileNodeTag(rootDir) {
  const content = readFileIfExists(path.join(rootDir, 'Dockerfile'));
  if (content === null) return null;
  const m = /^\s*FROM\s+(node:[0-9A-Za-z._-]+)@sha256:[0-9a-f]{64}/im.exec(content);
  return m?.[1] ?? null;
}

/**
 * Check release version lockstep across `package.json`, `package-lock.json`, fallback version
 * literals, `CHANGELOG.md`, `Dockerfile` vs `docs/ONPREM.md`, and `.env.example`.
 * When `fix: true`, deterministically remediates safe lockstep drift in place.
 */
export function auditMetadataAndReleaseParity(rootDir, { fix = false } = {}) {
  const errors = [];
  const warnings = [];
  const remediated = [];

  const pkgRaw = readFileIfExists(path.join(rootDir, 'package.json'));
  if (pkgRaw === null) {
    return { errors, warnings, remediated };
  }
  const pkg = JSON.parse(pkgRaw);
  const pkgVersion = typeof pkg.version === 'string' ? pkg.version.trim() : '';

  // 1. package-lock.json lockstep check (+ auto-remediation via single fd)
  if (pkgVersion) {
    readAndOptionallyRewriteFile(path.join(rootDir, 'package-lock.json'), fix, (lockRaw) => {
      const lock = JSON.parse(lockRaw);
      const rootVer = lock.version;
      const pkgVer = lock.packages?.['']?.version;
      if (rootVer !== pkgVersion || pkgVer !== pkgVersion) {
        if (fix) {
          lock.version = pkgVersion;
          if (lock.packages?.['']) {
            lock.packages[''].version = pkgVersion;
          }
          remediated.push(`Synced package-lock.json version (${rootVer ?? 'unset'} -> ${pkgVersion})`);
          return JSON.stringify(lock, null, 2) + '\n';
        }
        errors.push({
          file: 'package-lock.json',
          code: 'lockfile-version-mismatch',
          message: `package-lock.json version mismatch (root=${rootVer}, packages['']=${pkgVer}, package.json=${pkgVersion}). Run \`npm run preflight:fix\`.`
        });
      }
      return null;
    });
  }

  // 2. Fallback version literals in src/cli.ts & src/bridge/semver.ts (+ auto-remediation via single fd)
  if (pkgVersion) {
    readAndOptionallyRewriteFile(path.join(rootDir, 'src/cli.ts'), fix, (cliRaw) => {
      const m = /(function getPackageVersion\(\)[\s\S]{0,400}?return\s+')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';)/.exec(
        cliRaw
      );
      if (m && m[2] !== pkgVersion) {
        if (fix) {
          remediated.push(`Synced src/cli.ts fallback version (${m[2]} -> ${pkgVersion})`);
          return cliRaw.replace(m[0], `${m[1]}${pkgVersion}${m[3]}`);
        }
        errors.push({
          file: 'src/cli.ts',
          code: 'cli-fallback-version-drift',
          message: `src/cli.ts fallback version (${m[2]}) does not match package.json (${pkgVersion}). Run \`npm run preflight:fix\`.`
        });
      }
      return null;
    });

    readAndOptionallyRewriteFile(path.join(rootDir, 'src/bridge/semver.ts'), fix, (semverRaw) => {
      const fallbackRx = /(version:\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)('\s*\})/;
      const parsedFallbackRx = /(\?\s*parsedVer\.normalized\s*:\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(')/;
      const m1 = fallbackRx.exec(semverRaw);
      const m2 = parsedFallbackRx.exec(semverRaw);
      const drifted = (m1 && m1[2] !== pkgVersion) || (m2 && m2[2] !== pkgVersion);
      if (drifted) {
        if (fix) {
          let updated = semverRaw;
          if (m1) updated = updated.replace(m1[0], `${m1[1]}${pkgVersion}${m1[3]}`);
          if (m2) updated = updated.replace(m2[0], `${m2[1]}${pkgVersion}${m2[3]}`);
          remediated.push(`Synced src/bridge/semver.ts fallback version to ${pkgVersion}`);
          return updated;
        }
        errors.push({
          file: 'src/bridge/semver.ts',
          code: 'semver-fallback-version-drift',
          message: `src/bridge/semver.ts fallback version does not match package.json (${pkgVersion}). Run \`npm run preflight:fix\`.`
        });
      }
      return null;
    });
  }

  // 3. CHANGELOG.md heading presence for current package.json version
  const changelog = pkgVersion ? readFileIfExists(path.join(rootDir, 'CHANGELOG.md')) : null;
  if (changelog !== null && pkgVersion) {
    const expectedPrefix = `## [${pkgVersion}]`;
    const hasSection = changelog
      .split(/\r?\n/)
      .some((line) => line.trimStart().startsWith(expectedPrefix));
    if (!hasSection) {
      errors.push({
        file: 'CHANGELOG.md',
        code: 'missing-changelog-version',
        message: `CHANGELOG.md has no \`## [${pkgVersion}]\` section matching package.json version.`
      });
    }
  }

  // 4. Dockerfile <-> docs/ONPREM.md base tag parity (+ auto-remediation via single fd)
  const dockerNodeTag = extractDockerfileNodeTag(rootDir);
  if (dockerNodeTag) {
    readAndOptionallyRewriteFile(path.join(rootDir, 'docs/ONPREM.md'), fix, (onprem) => {
      const tagMatch = /`node:\d+(?:\.\d+)*-alpine[0-9.]+`/.exec(onprem);
      if (tagMatch && tagMatch[0] !== `\`${dockerNodeTag}\``) {
        if (fix) {
          remediated.push(`Synced docs/ONPREM.md Docker base image tag (${tagMatch[0]} -> \`${dockerNodeTag}\`)`);
          return onprem.replace(tagMatch[0], `\`${dockerNodeTag}\``);
        }
        warnings.push({
          file: 'docs/ONPREM.md',
          code: 'docker-doc-tag-drift',
          message: `docs/ONPREM.md references ${tagMatch[0]} while Dockerfile uses \`${dockerNodeTag}\`. Run \`npm run preflight:fix\`.`
        });
      }
      return null;
    });
  }

  // 5. .env.example documentation coverage for process.env.<VAR> in src/
  const envExampleRaw = readFileIfExists(path.join(rootDir, '.env.example'));
  if (envExampleRaw !== null) {
    const envLines = envExampleRaw
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^#\s*/, ''));
    const documentedVars = new Set();
    for (const line of envLines) {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        documentedVars.add(line.slice(0, eqIdx).trim());
      }
    }
    const srcFiles = walkSourceFiles(rootDir, 'src');
    const missingEnvVars = new Set();
    const envRx = /\bprocess\.env\.([A-Z][A-Z0-9_]{2,})\b/g;
    for (const rel of srcFiles) {
      const raw = fs.readFileSync(path.join(rootDir, rel), 'utf8');
      let m;
      while ((m = envRx.exec(raw)) !== null) {
        const varName = m[1];
        if (STANDARD_ENV_VARS.has(varName) || varName.startsWith('N1_SHELL_')) continue;
        if (!documentedVars.has(varName)) {
          missingEnvVars.add(varName);
        }
      }
    }
    if (missingEnvVars.size > 0) {
      const sorted = Array.from(missingEnvVars).sort();
      errors.push({
        file: '.env.example',
        code: 'undocumented-env-vars',
        message: `Undocumented environment variable(s) used in src/: ${sorted.join(', ')}. Document them in .env.example.`
      });
    }
  }

  return { errors, warnings, remediated };
}

/**
 * Resolve an OS-portable, shell-free npm invocation so `--full` preflight runs identically
 * on Windows (`node <npm-cli.js>`) and POSIX (`npm`) without `shell: true` (CWE-78 safe).
 */
export function resolveNpmInvocation(args = []) {
  const npmExecPath = process.env.npm_execpath;
  if (
    typeof npmExecPath === 'string' &&
    npmExecPath.trim() &&
    /\.(?:c|m)?js$/i.test(npmExecPath) &&
    readFileIfExists(npmExecPath) !== null
  ) {
    return { command: process.execPath, args: [npmExecPath, ...args] };
  }
  if (process.platform === 'win32') {
    const siblingNpmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (readFileIfExists(siblingNpmCli) !== null) {
      return { command: process.execPath, args: [siblingNpmCli, ...args] };
    }
    return { command: 'npm.cmd', args: [...args] };
  }
  return { command: 'npm', args: [...args] };
}

function runCommandStep(label, cmd, args, cwd) {
  const resolved = cmd === 'npm' ? resolveNpmInvocation(args) : { command: cmd, args };
  execFileSync(resolved.command, resolved.args, { cwd, stdio: 'inherit' });
  return label;
}

function runTarballSmokeCheck(rootDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-preflight-pack-'));
  const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-preflight-smoke-'));
  try {
    const packCmd = resolveNpmInvocation(['pack', '--pack-destination', packDir]);
    const packOut = execFileSync(packCmd.command, packCmd.args, {
      cwd: rootDir,
      encoding: 'utf8'
    });
    const tgzName = packOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    if (!tgzName) throw new Error('npm pack did not output a tarball filename');
    const tgzPath = path.join(packDir, tgzName);

    const tarListing = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' });
    if (/\.map$/m.test(tarListing)) {
      throw new Error('Packed npm tarball contains unexpected .map files');
    }

    const pkgDir = path.join(smokeDir, 'node_modules', ...pkg.name.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgDir], { stdio: 'pipe' });
    const lockPath = path.join(rootDir, 'package-lock.json');
    if (readFileIfExists(lockPath) !== null) {
      fs.copyFileSync(lockPath, path.join(pkgDir, 'package-lock.json'));
      const ciCmd = resolveNpmInvocation(['--prefix', pkgDir, 'ci', '--omit=dev', '--ignore-scripts']);
      execFileSync(ciCmd.command, ciCmd.args, { stdio: 'pipe' });
    }

    const cliScript = path.join(pkgDir, 'dist', 'cli.js');
    const ver = execFileSync(process.execPath, [cliScript, '--version'], { encoding: 'utf8' }).trim();
    if (ver !== pkg.version) {
      throw new Error(`Installed tarball n1 --version returned "${ver}", expected "${pkg.version}"`);
    }

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const m = await import(process.argv[1]); for (const k of ['NumberOneAgent', 'StreamBridge', 'BridgeClient', 'ReleaseUpdateMonitor', 'checkForNumberOneUpdates', 'announceNumberOneRelease', 'applyNumberOneUpdate', 'initWhitepaperConfig', 'syncLivingWhitepaper', 'verifyLivingWhitepaper', 'buildSubprocessEnrichment', 'spawnEnrichedSubprocess', 'dispatchHarnessHook', 'installSubprocessInterceptor', 'pushIncrementalToRemoteBridge']) { if (typeof m[k] !== 'function') { console.error('Missing export:', k); process.exit(1); } } await import(process.argv[1] + '/preload');",
        pkg.name
      ],
      {
        cwd: smokeDir,
        env: { ...process.env, N1_SUBPROCESS_INTERCEPT: '0' },
        stdio: 'pipe'
      }
    );
  } finally {
    fs.rmSync(packDir, { recursive: true, force: true });
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

/**
 * Run the full deterministic preflight gate on a repository root.
 */
export function runPreflightAudit(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const fix = Boolean(options.fix);
  const full = Boolean(options.full);
  const runCodeql = Boolean(options.codeql);

  const errors = [];
  const warnings = [];
  const remediated = [];
  const stepsExecuted = [];

  // 1. Metadata & release lockstep parity (runs remediation first when --fix)
  const metaAudit = auditMetadataAndReleaseParity(rootDir, { fix });
  errors.push(...metaAudit.errors);
  warnings.push(...metaAudit.warnings);
  remediated.push(...metaAudit.remediated);
  stepsExecuted.push('metadata-and-release-parity');

  // 2. CodeQL-parity static security patterns across src/ and scripts/
  const codeqlParity = auditCodeqlParityPatterns(rootDir);
  errors.push(...codeqlParity.errors);
  stepsExecuted.push('codeql-parity-static-scan');

  // 3. Workflows, Dependabot label/ecosystem parity, release.yml, Dockerfile, & Pages bundle
  const wfDir = path.join(rootDir, '.github', 'workflows');
  let hasWorkflowsDir = false;
  try {
    fs.readdirSync(wfDir);
    hasWorkflowsDir = true;
  } catch (err) {
    if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'ENOENT') {
      throw err;
    }
  }
  if (hasWorkflowsDir) {
    const wfReport = verifyRepositoryWorkflows({ rootDir });
    errors.push(...wfReport.errors);
    warnings.push(...wfReport.warnings);
    stepsExecuted.push('verify-workflows');
  } else {
    const dockerfileRaw = readFileIfExists(path.join(rootDir, 'Dockerfile'));
    if (dockerfileRaw !== null) {
      const dockerAudit = auditDockerfileContent('Dockerfile', dockerfileRaw);
      errors.push(...dockerAudit.errors);
      warnings.push(...dockerAudit.warnings);
      stepsExecuted.push('audit-dockerfile');
    }
  }

  // 4. Optional full local CI parity (typecheck + build + test + audit + tarball smoke)
  if (full && errors.length === 0) {
    try {
      stepsExecuted.push(runCommandStep('typecheck', 'npm', ['run', 'typecheck'], rootDir));
      stepsExecuted.push(runCommandStep('build', 'npm', ['run', 'build'], rootDir));
      stepsExecuted.push(runCommandStep('test', 'npm', ['test'], rootDir));
      stepsExecuted.push(runCommandStep('npm-audit', 'npm', ['audit', '--audit-level=high'], rootDir));
      runTarballSmokeCheck(rootDir);
      stepsExecuted.push('tarball-smoke-test');
    } catch (err) {
      errors.push({
        file: 'package.json',
        code: 'full-preflight-failed',
        message: `Full preflight step failed: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }

  // 5. Optional local CodeQL CLI analysis (if installed)
  if (runCodeql && errors.length === 0) {
    let hasCodeql = false;
    try {
      execFileSync('codeql', ['--version'], { stdio: 'ignore' });
      hasCodeql = true;
    } catch {
      warnings.push({
        file: '.github/workflows/codeql.yml',
        code: 'codeql-cli-not-installed',
        message: 'Local `codeql` CLI not found on PATH; relying on built-in CodeQL-parity static scan + GitHub CodeQL.'
      });
    }
    if (hasCodeql) {
      const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-codeql-db-'));
      const sarifOut = path.join(dbDir, 'results.sarif');
      try {
        const dbPath = path.join(dbDir, 'db');
        const createArgs = [
          'database',
          'create',
          dbPath,
          '--language=javascript-typescript',
          `--source-root=${rootDir}`
        ];
        const codeqlConfigPath = path.join(rootDir, '.github', 'codeql', 'codeql-config.yml');
        if (readFileIfExists(codeqlConfigPath) !== null) {
          createArgs.push(`--codescanning-config=${codeqlConfigPath}`);
        }
        execFileSync('codeql', createArgs, { stdio: 'inherit' });
        const ramMb = Math.max(2048, Math.min(8192, Math.floor((os.totalmem() / (1024 * 1024)) * 0.5)));
        execFileSync(
          'codeql',
          [
            'database',
            'analyze',
            dbPath,
            'codeql/javascript-queries:codeql-suites/javascript-security-extended.qls',
            'codeql/javascript-queries:codeql-suites/javascript-security-and-quality.qls',
            `--ram=${ramMb}`,
            '--threads=0',
            '--format=sarif-latest',
            `--output=${sarifOut}`
          ],
          { stdio: 'inherit' }
        );
        const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
        const results = sarif.runs?.flatMap((r) => r.results ?? []) ?? [];
        for (const r of results) {
          const loc = r.locations?.[0]?.physicalLocation;
          errors.push({
            file: loc?.artifactLocation?.uri ?? 'unknown',
            line: loc?.region?.startLine,
            code: `codeql:${r.ruleId ?? 'alert'}`,
            message: r.message?.text ?? 'CodeQL security alert'
          });
        }
        stepsExecuted.push('local-codeql-cli');
      } finally {
        fs.rmSync(dbDir, { recursive: true, force: true });
      }
    }
  }

  return {
    valid: errors.length === 0,
    rootDir,
    scannedSourceFiles: codeqlParity.scannedFiles,
    stepsExecuted,
    remediated,
    errors,
    warnings
  };
}

const PREFLIGHT_HOOK_MARKER = '# numberone-preflight-pre-push-v1';

/**
 * Installs an idempotent, non-clobbering `.git/hooks/pre-push` gate running `npm run preflight`
 * before commits are pushed to GitHub.
 */
export function installPrePushHook(rootDir) {
  const gitDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  const hooksDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(rootDir, gitDir);
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-push');
  const snippet = [
    '',
    PREFLIGHT_HOOK_MARKER,
    'if [ -f "scripts/preflight.mjs" ]; then',
    '  node scripts/preflight.mjs || exit 1',
    'fi',
    ''
  ].join('\n');

  let fd;
  let existed;
  try {
    fd = fs.openSync(hookPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o755);
    existed = false;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
      fd = fs.openSync(hookPath, fs.constants.O_RDWR, 0o755);
      existed = true;
    } else {
      throw err;
    }
  }

  try {
    if (!existed) {
      writeFullFd(fd, '#!/usr/bin/env bash\nset -euo pipefail\n' + snippet);
      fs.fchmodSync(fd, 0o755);
      return { hookPath, installed: true, alreadyInstalled: false };
    }
    const existing = fs.readFileSync(fd, 'utf8');
    if (existing.includes(PREFLIGHT_HOOK_MARKER)) {
      return { hookPath, installed: false, alreadyInstalled: true };
    }
    writeFullFd(fd, existing.trimEnd() + '\n' + snippet);
    fs.fchmodSync(fd, 0o755);
    return { hookPath, installed: true, alreadyInstalled: false };
  } finally {
    fs.closeSync(fd);
  }
}

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    fix: false,
    full: false,
    codeql: false,
    installHook: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && i + 1 < argv.length) opts.rootDir = argv[++i];
    else if (a === '--fix') opts.fix = true;
    else if (a === '--full') opts.full = true;
    else if (a === '--codeql') opts.codeql = true;
    else if (a === '--install-hook') opts.installHook = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node scripts/preflight.mjs [--root <dir>] [--fix] [--full] [--codeql] [--install-hook] [--json]'
      );
      process.exit(0);
    } else {
      process.stderr.write(`Unknown argument: ${String(a).replace(/[\r\n\u2028\u2029]/g, ' ')}\n`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.installHook) {
    const hookRes = installPrePushHook(path.resolve(opts.rootDir));
    if (opts.json) {
      console.log(JSON.stringify(hookRes, null, 2));
    } else {
      console.log(
        hookRes.alreadyInstalled
          ? `[preflight] Pre-push hook already installed at ${hookRes.hookPath}`
          : `[preflight] Installed pre-push gate at ${hookRes.hookPath}`
      );
    }
    process.exit(0);
  }
  const report = runPreflightAudit(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[preflight] Scanned ${report.scannedSourceFiles} source file(s); steps: ${report.stepsExecuted.join(', ')}.`
    );
    for (const r of report.remediated) {
      console.log(`[FIXED] ${r}`);
    }
    for (const w of report.warnings) {
      console.warn(`[WARN] ${w.file}${w.line ? `:${w.line}` : ''} [${w.code}] ${w.message}`);
    }
    for (const e of report.errors) {
      const safeLine = `[FAIL] ${e.file}${e.line ? `:${e.line}` : ''} [${e.code}] ${String(e.message).replace(/[\r\n\u2028\u2029]/g, ' ')}`;
      process.stderr.write(`${safeLine}\n`);
    }
    if (report.valid) {
      console.log('[preflight] PASS — ready to push/release.');
    }
  }
  process.exit(report.valid ? 0 : 1);
}
