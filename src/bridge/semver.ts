import fs from 'node:fs';

export interface ParsedSemver {
  raw: string;
  normalized: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
  isPrerelease: boolean;
}

/**
 * Strict linear-time SemVer 2.0.0 regex (anchored, non-backtracking, optional leading `v`).
 */
export const SEMVER_RX =
  /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * Strict npm package name validator (scoped or unscoped, no path traversal or shell metacharacters).
 */
export const NPM_PACKAGE_NAME_RX =
  /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;

const NUMERIC_IDENT_RX = /^(?:0|[1-9]\d*)$/;

let cachedPackageMeta: { name: string; version: string } | null = null;

export function getInstalledPackageMetadata(): { name: string; version: string } {
  if (cachedPackageMeta) return cachedPackageMeta;
  try {
    const raw = fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
    const name =
      typeof parsed.name === 'string' && NPM_PACKAGE_NAME_RX.test(parsed.name.trim())
        ? parsed.name.trim()
        : '@shadow-software-platform/numberone';
    const version =
      typeof parsed.version === 'string' && SEMVER_RX.test(parsed.version.trim())
        ? parsed.version.trim().replace(/^v/, '')
        : '1.2.0';
    cachedPackageMeta = { name, version };
    return cachedPackageMeta;
  } catch {
    return { name: '@shadow-software-platform/numberone', version: '1.2.0' };
  }
}

export function getInstalledNumberOneVersion(): string {
  return getInstalledPackageMetadata().version;
}

export function getInstalledPackageName(): string {
  return getInstalledPackageMetadata().name;
}

export function isValidPackageName(name: string): boolean {
  if (typeof name !== 'string' || name.length > 214) return false;
  if (name.includes('..')) return false;
  return NPM_PACKAGE_NAME_RX.test(name);
}

export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const m = SEMVER_RX.exec(trimmed);
  if (!m) return null;

  const major = Number.parseInt(m[1]!, 10);
  const minor = Number.parseInt(m[2]!, 10);
  const patch = Number.parseInt(m[3]!, 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prerelease = m[4] ? m[4].split('.') : [];
  for (const ident of prerelease) {
    // SemVer 2.0.0 forbids leading zeros on numeric prerelease identifiers
    if (/^\d+$/.test(ident) && ident.length > 1 && ident.startsWith('0')) {
      return null;
    }
  }
  const build = m[5] ? m[5].split('.') : [];
  const normalized =
    `${major}.${minor}.${patch}` +
    (prerelease.length > 0 ? `-${prerelease.join('.')}` : '') +
    (build.length > 0 ? `+${build.join('.')}` : '');

  return {
    raw: trimmed,
    normalized,
    major,
    minor,
    patch,
    prerelease,
    build,
    isPrerelease: prerelease.length > 0
  };
}

/**
 * Compares two SemVer 2.0.0 strings.
 * Returns -1 if a < b, 0 if equal (ignoring build metadata), 1 if a > b.
 * Throws if either string is not valid SemVer.
 */
export function compareSemver(aRaw: string, bRaw: string): -1 | 0 | 1 {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a) throw new Error(`Invalid SemVer string: "${aRaw}"`);
  if (!b) throw new Error(`Invalid SemVer string: "${bRaw}"`);

  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  // Release without prerelease has higher precedence than one with prerelease
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = NUMERIC_IDENT_RX.test(ai);
    const bNum = NUMERIC_IDENT_RX.test(bi);
    if (aNum && bNum) {
      const an = Number.parseInt(ai, 10);
      const bn = Number.parseInt(bi, 10);
      if (an !== bn) return an < bn ? -1 : 1;
    } else if (aNum) {
      // Numeric identifiers always have lower precedence than non-numeric identifiers
      return -1;
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }

  return 0;
}

/**
 * Returns true if `candidate` is a valid SemVer strictly newer than `current`
 * and satisfies the prerelease policy.
 */
export function isNewerVersion(
  candidate: string,
  current: string,
  options: { includePrereleases?: boolean } = {}
): boolean {
  const cand = parseSemver(candidate);
  const curr = parseSemver(current);
  if (!cand || !curr) return false;
  if (cand.isPrerelease && !options.includePrereleases) {
    return false;
  }
  return compareSemver(cand.normalized, curr.normalized) > 0;
}
