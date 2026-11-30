import path from 'node:path';
import { readTextFileSafe } from './fs-helpers.js';
import { MAX_GLOB_LENGTH, matchGlobLinear } from './safe-regex.js';

const DEFAULT_IGNORED_SEGMENTS = new Set([
  '.git',
  '.numberone',
  'node_modules',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  'coverage',
  '.idea',
  '.DS_Store'
]);

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  pattern: string;
}

function matchesIgnoreRule(normalizedPath: string, rule: IgnoreRule, isDir: boolean): boolean {
  let candidates: string[];
  if (rule.dirOnly && !isDir) {
    // A trailing-slash rule (e.g. `foo/`) must never match a regular file named `bar/foo`,
    // only files nested inside a matching directory (`foo/**` or `**/foo/**`).
    candidates = rule.anchored ? [`${rule.pattern}/**`] : [`${rule.pattern}/**`, `**/${rule.pattern}/**`];
  } else {
    candidates = rule.anchored
      ? [rule.pattern, `${rule.pattern}/**`]
      : [rule.pattern, `**/${rule.pattern}`, `${rule.pattern}/**`, `**/${rule.pattern}/**`];
  }

  for (const glob of candidates) {
    if (glob.length <= MAX_GLOB_LENGTH && matchGlobLinear(normalizedPath, glob)) {
      return true;
    }
  }
  return false;
}

/**
 * Linear-time `.gitignore` / `.numberoneignore` matcher (zero regex backtracking).
 */
export class WorkspaceIgnore {
  private readonly rules: IgnoreRule[] = [];
  private readonly extraSegments: Set<string>;

  constructor(workspaceRoot: string, extraIgnored: string[] = []) {
    const plainExtra: string[] = [];
    const globExtra: string[] = [];
    for (const entry of extraIgnored) {
      if (!entry) continue;
      if (entry.includes('/') || entry.includes('*') || entry.includes('?') || entry.startsWith('!')) {
        globExtra.push(entry);
      } else {
        plainExtra.push(entry);
      }
    }
    this.extraSegments = new Set([...DEFAULT_IGNORED_SEGMENTS, ...plainExtra]);
    const gitignore = readTextFileSafe(path.join(workspaceRoot, '.gitignore'), 256_000, workspaceRoot);
    if (gitignore) {
      this.parseRules(gitignore, 500);
    }
    const n1Ignore = readTextFileSafe(
      path.join(workspaceRoot, '.numberoneignore'),
      256_000,
      workspaceRoot
    );
    if (n1Ignore) {
      this.parseRules(n1Ignore, 500);
    }
    if (globExtra.length > 0) {
      this.parseRules(globExtra.join('\n'), 500);
    }
  }

  private parseRules(content: string, maxRulesForSource = 500): void {
    let added = 0;
    for (const rawLine of content.split(/\r?\n/)) {
      if (added >= maxRulesForSource) break;
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      let negated = false;
      let pattern = line;
      if (pattern.startsWith('!')) {
        negated = true;
        pattern = pattern.slice(1);
      }
      let dirOnly = false;
      if (pattern.endsWith('/')) {
        dirOnly = true;
        pattern = pattern.slice(0, -1);
      }
      let anchored = false;
      if (pattern.startsWith('/')) {
        anchored = true;
        pattern = pattern.slice(1);
      }
      if (!pattern || pattern.length > MAX_GLOB_LENGTH - 8) continue;
      if (pattern.includes('/')) anchored = true;

      this.rules.push({ negated, dirOnly, anchored, pattern });
      added++;
    }
  }

  public shouldIgnore(relPath: string, isDir = false): boolean {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized) return false;
    const segments = normalized.split('/');
    for (const seg of segments) {
      if (this.extraSegments.has(seg)) return true;
      if (seg.endsWith('.tmp') && seg.startsWith('.')) return true;
    }

    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir && !normalized.includes('/')) continue;
      if (matchesIgnoreRule(normalized, rule, isDir)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }
}
