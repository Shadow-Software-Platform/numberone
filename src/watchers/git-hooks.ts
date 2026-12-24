import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamStore } from '../core/stream-store.js';
import { StreamEvent } from '../core/types.js';
import {
  atomicWriteFileSync,
  isWritablePathConfinedToRoot,
  readTextFileSafe
} from '../utils/fs-helpers.js';

const HOOK_MARKER = '# NUMBERONE-MANAGED-HOOK';
const SUPPORTED_HOOKS = ['post-commit', 'post-checkout', 'post-merge', 'pre-push'] as const;
export type SupportedGitHook = (typeof SUPPORTED_HOOKS)[number];

/**
 * Strict POSIX single-quote escaping: neutralizes $, backticks, quotes, newlines, and globs.
 */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function assertSafeCliCommand(cliCommand: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(cliCommand)) {
    throw new Error(`Unsafe CLI command name for hook generation: ${cliCommand}`);
  }
  return cliCommand;
}

function runGit(workspaceRoot: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

export function isGitRepository(workspaceRoot: string): boolean {
  return runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

function resolveLocalCliInvocation(): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  // Check compiled dist/cli.js relative to dist/watchers/git-hooks.js or package root
  const candidates = [
    path.resolve(thisDir, '../cli.js'),
    path.resolve(thisDir, '../../dist/cli.js')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return `${shellSingleQuote(process.execPath)} ${shellSingleQuote(candidate)}`;
    }
  }
  return null;
}

/**
 * Installs non-destructive Git hooks that forward commit, checkout, merge, and push
 * events to Number One while preserving any pre-existing user hooks.
 * Uses `git rev-parse --git-path hooks` (worktree safe), refuses external core.hooksPath
 * escapes and symlink hook targets, and uses strict POSIX single-quoting with `--workspace` before `-- "$@"`.
 */
export function installGitHooks(workspaceRoot: string, cliCommand = 'numberone'): {
  installed: string[];
  skippedReason?: string;
} {
  const safeCli = assertSafeCliCommand(cliCommand);
  const hooksPathRel =
    runGit(workspaceRoot, ['rev-parse', '--git-path', 'hooks']) ??
    (() => {
      const gitDirRel = runGit(workspaceRoot, ['rev-parse', '--git-dir']);
      return gitDirRel ? path.join(gitDirRel, 'hooks') : null;
    })();
  if (!hooksPathRel) {
    return { installed: [], skippedReason: 'Workspace is not a git repository' };
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const hooksDir = path.resolve(resolvedRoot, hooksPathRel);
  const gitCommonDirRel = runGit(workspaceRoot, ['rev-parse', '--git-common-dir']);
  const resolvedGitCommonDir = gitCommonDirRel ? path.resolve(resolvedRoot, gitCommonDirRel) : null;

  const hooksInsideWorkspace =
    hooksDir === resolvedRoot || hooksDir.startsWith(`${resolvedRoot}${path.sep}`);
  const hooksInsideGitCommonDir = Boolean(
    resolvedGitCommonDir &&
      (hooksDir === resolvedGitCommonDir || hooksDir.startsWith(`${resolvedGitCommonDir}${path.sep}`))
  );

  let confinementRoot: string;
  if (hooksInsideWorkspace) {
    confinementRoot = resolvedRoot;
  } else if (hooksInsideGitCommonDir && resolvedGitCommonDir) {
    confinementRoot = resolvedGitCommonDir;
  } else {
    throw new Error(
      `Refusing to write git hooks outside workspace or git common directory: ${hooksDir}`
    );
  }

  if (!isWritablePathConfinedToRoot(confinementRoot, hooksDir)) {
    throw new Error(`Refusing to write git hooks through symlinked path: ${hooksDir}`);
  }
  try {
    if (fs.lstatSync(hooksDir).isSymbolicLink()) {
      throw new Error(`Refusing to write into symlinked hooks directory: ${hooksDir}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  fs.mkdirSync(hooksDir, { recursive: true });

  const localFallback = resolveLocalCliInvocation();
  const quotedWorkspace = shellSingleQuote(workspaceRoot);
  const quotedCli = shellSingleQuote(safeCli);

  const installed: string[] = [];
  for (const hook of SUPPORTED_HOOKS) {
    const hookPath = path.join(hooksDir, hook);
    if (!isWritablePathConfinedToRoot(confinementRoot, hookPath)) {
      throw new Error(`Refusing to write git hook outside confinement root: ${hookPath}`);
    }
    let hookExists = false;
    try {
      const st = fs.lstatSync(hookPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing to overwrite symlinked or non-regular git hook: ${hookPath}`);
      }
      hookExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    const runnerLines = localFallback
      ? [
          `if command -v ${quotedCli} >/dev/null 2>&1; then`,
          `  ${quotedCli} git-hook ${hook} --workspace ${quotedWorkspace} -- "$@" >/dev/null 2>&1 || true`,
          `else`,
          `  ${localFallback} git-hook ${hook} --workspace ${quotedWorkspace} -- "$@" >/dev/null 2>&1 || true`,
          `fi`
        ]
      : [
          `if command -v ${quotedCli} >/dev/null 2>&1; then`,
          `  ${quotedCli} git-hook ${hook} --workspace ${quotedWorkspace} -- "$@" >/dev/null 2>&1 || true`,
          `fi`
        ];

    const snippet = ['', HOOK_MARKER, ...runnerLines, ''].join('\n');

    if (hookExists) {
      const existing = readTextFileSafe(hookPath, 512_000, confinementRoot);
      if (existing === null) {
        throw new Error(`Refusing to modify oversized or unreadable git hook: ${hookPath}`);
      }
      if (!existing.includes(HOOK_MARKER)) {
        atomicWriteFileSync(hookPath, existing.trimEnd() + '\n' + snippet, 0o755);
      }
    } else {
      atomicWriteFileSync(hookPath, `#!/usr/bin/env sh\n${snippet}`, 0o755);
    }
    fs.chmodSync(hookPath, 0o755);
    installed.push(hook);
  }

  return { installed };
}

/**
 * Records a live Git hook invocation as an atomic Number One stream event.
 */
export function recordGitHookEvent(
  store: StreamStore,
  hook: SupportedGitHook,
  hookArgs: string[] = []
): StreamEvent | null {
  const root = store.workspaceRoot;
  if (!isGitRepository(root)) return null;

  const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'detached';
  const sha = runGit(root, ['rev-parse', 'HEAD']) ?? '';
  const authorName = runGit(root, ['log', '-1', '--format=%an']) ?? 'git-user';
  const authorEmail = runGit(root, ['log', '-1', '--format=%ae']) ?? '';

  if (hook === 'post-commit') {
    const subject = runGit(root, ['log', '-1', '--format=%s']) ?? 'Commit';
    const body = runGit(root, ['log', '-1', '--format=%b']) ?? '';
    // `--root` handles initial commit in a brand-new repository as well as subsequent commits
    const filesRaw = runGit(root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha]) ?? '';
    const changedFiles = filesRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const diffStat = runGit(root, ['show', '--stat', '--format=', sha]) ?? '';
    const numstatRaw = runGit(root, ['show', '--numstat', '--format=', sha]) ?? '';
    let insertions = 0;
    let deletions = 0;
    let filesChanged = changedFiles.length;
    if (numstatRaw) {
      let numstatFiles = 0;
      for (const line of numstatRaw.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        numstatFiles += 1;
        const ins = Number.parseInt(parts[0] ?? '', 10);
        const del = Number.parseInt(parts[1] ?? '', 10);
        if (Number.isFinite(ins) && ins > 0) insertions += ins;
        if (Number.isFinite(del) && del > 0) deletions += del;
      }
      if (numstatFiles > 0) filesChanged = numstatFiles;
    }

    return store.append({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: authorEmail || authorName, name: authorName },
      harness: 'git',
      summary: `Commit ${sha.slice(0, 8)} on ${branch}: ${subject}`,
      affectedPaths: changedFiles,
      tags: ['git', 'commit', branch],
      payload: {
        sha,
        branch,
        subject,
        body,
        authorName,
        authorEmail,
        changedFiles,
        filesChanged,
        insertions,
        deletions,
        diffStat
      }
    });
  }

  if (hook === 'post-checkout') {
    const [prevHead, newHead, branchFlag] = hookArgs;
    if (branchFlag === '0') return null;
    return store.append({
      type: 'git.checkout',
      actor: { kind: 'git-hook', id: authorEmail || authorName, name: authorName },
      harness: 'git',
      summary: `Checked out branch ${branch} (${(newHead ?? sha).slice(0, 8)})`,
      tags: ['git', 'checkout', branch],
      payload: {
        branch,
        fromSha: prevHead ?? null,
        toSha: newHead ?? sha
      }
    });
  }

  if (hook === 'post-merge') {
    const subject = runGit(root, ['log', '-1', '--format=%s']) ?? 'Merge';
    return store.append({
      type: 'git.merge',
      actor: { kind: 'git-hook', id: authorEmail || authorName, name: authorName },
      harness: 'git',
      summary: `Merged into ${branch}: ${subject}`,
      tags: ['git', 'merge', branch],
      payload: {
        branch,
        sha,
        subject,
        isSquash: hookArgs[0] === '1'
      }
    });
  }

  if (hook === 'pre-push') {
    const [remoteName, remoteUrl] = hookArgs;
    return store.append({
      type: 'git.push',
      actor: { kind: 'git-hook', id: authorEmail || authorName, name: authorName },
      harness: 'git',
      summary: `Pushing ${branch} (${sha.slice(0, 8)}) to ${remoteName ?? 'origin'}`,
      tags: ['git', 'push', branch],
      payload: {
        branch,
        sha,
        remoteName: remoteName ?? 'origin',
        remoteUrl: remoteUrl ?? ''
      }
    });
  }

  return null;
}

/**
 * Backfills existing Git commit history into the Number One stream on initial attachment.
 */
export function importGitHistory(store: StreamStore, limit = 50): StreamEvent[] {
  const root = store.workspaceRoot;
  if (!isGitRepository(root)) return [];

  const existingShas = new Set(
    store
      .query({ types: ['git.commit'] })
      .map((e) => String(e.payload.sha ?? ''))
      .filter(Boolean)
  );

  const raw = runGit(root, [
    'log',
    '-n',
    String(limit),
    '--reverse',
    '--format=%H%x1f%aI%x1f%an%x1f%ae%x1f%s'
  ]);
  if (!raw) return [];

  const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'main';
  const imported: StreamEvent[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, isoDate, authorName, authorEmail, subject] = line.split('\x1f');
    if (!sha || existingShas.has(sha)) continue;

    const filesRaw = runGit(root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha]) ?? '';
    const changedFiles = filesRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const ev = store.append({
      type: 'git.commit',
      actor: { kind: 'git-hook', id: authorEmail || authorName || 'git', name: authorName },
      harness: 'git-backfill',
      summary: `Historical commit ${sha.slice(0, 8)}: ${subject ?? ''}`,
      affectedPaths: changedFiles,
      tags: ['git', 'commit', 'backfill'],
      timestamp: isoDate || undefined,
      payload: {
        sha,
        branch,
        subject: subject ?? '',
        authorName,
        authorEmail,
        changedFiles
      }
    });
    imported.push(ev);
  }

  return imported;
}
