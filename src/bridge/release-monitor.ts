import { execFile } from 'node:child_process';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import { ReleaseRecord, StreamEvent } from '../core/types.js';
import { readJsonSafe } from '../utils/fs-helpers.js';
import {
  isTrustedHostForAmbientToken,
  readResponseJsonBounded,
  resilientFetch,
  resolveScopedEnvVar,
  validateHttpUrl
} from '../utils/http.js';
import { redactSecrets } from '../utils/redactor.js';
import {
  compareSemver,
  filterToAlphabet,
  getInstalledNumberOneVersion,
  getInstalledPackageName,
  isNewerVersion,
  isValidPackageName,
  parseSemver,
  rebuildFromAlphabet,
  sanitizePackageName,
  stripTrailingSlashes
} from './semver.js';
import {
  AnnounceReleaseInput,
  AnnounceReleaseResult,
  PropagatedReleaseInfo,
  ReleaseCheckOptions,
  ReleaseCheckResult,
  ReleaseManifestSchema,
  ReleaseWatchStatus,
  UpdateApplyOptions,
  UpdateApplyResult
} from './types.js';

export const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const DEFAULT_GITHUB_REPO = 'Shadow-Software-Platform/numberone';
const SAFE_GITHUB_REPO_RX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SAFE_SHA256_OR_SRI_RX = /^(?:[a-f0-9]{40,128}|sha(?:256|384|512)-[A-Za-z0-9+/=]{32,128})$/i;

const SAFE_URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&\'()*+,;=%';
const SAFE_CHECKSUM_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=-';
const SAFE_TAG_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._+-';
const SAFE_REPO_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-/';
const SAFE_HARNESS_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/:- ';
const SAFE_NOTES_ALPHABET =
  ' \t\n!"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~—–…‘’“”•·→←✓✔';

interface CandidateRelease {
  version: string;
  packageName: string;
  releaseTag: string;
  npmTag: string;
  isPrerelease: boolean;
  releaseUrl?: string;
  tarballUrl?: string;
  checksumSha256?: string;
  releaseNotes?: string;
  source: ReleaseRecord['source'];
  releasedAt?: string;
}

interface EtagCacheEntry {
  etag: string;
  candidate: CandidateRelease | null;
}

function sanitizeOptionalUrl(raw: unknown, allowPrivateHosts: boolean): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = validateHttpUrl(trimmed, {
      allowPrivateHosts,
      requireHttps: !allowPrivateHosts
    });
    return rebuildFromAlphabet(parsed.toString(), SAFE_URL_ALPHABET, 2048) ?? undefined;
  } catch {
    return undefined;
  }
}

function sanitizeEndpointUrl(
  raw: unknown,
  options: { allowPrivateHosts: boolean; requireHttps: boolean }
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = validateHttpUrl(trimmed, {
    allowPrivateHosts: options.allowPrivateHosts,
    requireHttps: options.requireHttps
  });
  return rebuildFromAlphabet(parsed.toString(), SAFE_URL_ALPHABET, 2048) ?? undefined;
}

function sanitizeOptionalChecksum(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_SHA256_OR_SRI_RX.test(trimmed)) return undefined;
  return rebuildFromAlphabet(trimmed, SAFE_CHECKSUM_ALPHABET, 160) ?? undefined;
}

function sanitizeSafeTag(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return rebuildFromAlphabet(trimmed, SAFE_TAG_ALPHABET, 96) ?? fallback;
}

function sanitizeGithubRepoSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SAFE_GITHUB_REPO_RX.test(trimmed)) return null;
  return rebuildFromAlphabet(trimmed, SAFE_REPO_ALPHABET, 201);
}

function sanitizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const redacted = redactSecrets(raw).slice(0, 4000);
  const cleaned = filterToAlphabet(redacted, SAFE_NOTES_ALPHABET, 4000);
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeIsoDate(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : fallback;
}

function normalizeReleaseSource(raw: unknown): ReleaseRecord['source'] {
  switch (raw) {
    case 'npm':
      return 'npm';
    case 'github':
      return 'github';
    case 'custom-feed':
      return 'custom-feed';
    case 'release-workflow':
      return 'release-workflow';
    default:
      return 'manual';
  }
}

function sanitizeHarnessLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = filterToAlphabet(redactSecrets(raw), SAFE_HARNESS_ALPHABET, 128).trim();
  return cleaned || fallback;
}

function buildInstallCommand(packageName: string, version: string): string {
  return `npm install -g ${packageName}@${version} --ignore-scripts`;
}

function toPropagatedRelease(
  record: ReleaseRecord,
  currentVersion: string,
  includePrereleases: boolean
): PropagatedReleaseInfo {
  return {
    ...record,
    currentVersion,
    updateAvailable: isNewerVersion(record.version, currentVersion, {
      includePrereleases: includePrereleases || record.isPrerelease
    })
  };
}

function isAllowedChannel(raw: unknown): raw is 'latest' | 'next' | 'beta' | 'rc' {
  return raw === 'latest' || raw === 'next' || raw === 'beta' || raw === 'rc';
}

async function fetchCustomFeedCandidate(
  feedUrl: string,
  defaultPackageName: string,
  defaultChannel: 'latest' | 'next' | 'beta' | 'rc',
  options: { allowPrivateHosts: boolean; requireHttps: boolean; timeoutMs: number },
  etagCache?: Map<string, EtagCacheEntry>
): Promise<CandidateRelease | null> {
  const cleanFeedUrl = sanitizeEndpointUrl(feedUrl, options);
  if (!cleanFeedUrl) {
    throw new Error('Invalid custom release feed URL');
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': `numberone-bridge/${getInstalledNumberOneVersion()}`
  };
  const cached = etagCache?.get(cleanFeedUrl);
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  const res = await resilientFetch(cleanFeedUrl, {
    method: 'GET',
    headers,
    timeoutMs: options.timeoutMs,
    maxRetries: 1,
    allowPrivateHosts: options.allowPrivateHosts,
    requireHttps: options.requireHttps
  });

  if (res.status === 304 && cached) {
    return cached.candidate;
  }
  if (!res.ok) {
    throw new Error(`Custom release feed returned HTTP ${res.status}`);
  }

  const raw = await readResponseJsonBounded<unknown>(res, 1_000_000, options.timeoutMs);
  const parsed = ReleaseManifestSchema.parse(raw);
  const semver = parseSemver(parsed.version);
  if (!semver) {
    throw new Error(`Custom release feed returned invalid SemVer version "${parsed.version}"`);
  }

  const pkgName =
    parsed.packageName && isValidPackageName(parsed.packageName)
      ? parsed.packageName
      : defaultPackageName;

  const candidate: CandidateRelease = {
    version: semver.normalized,
    packageName: pkgName,
    releaseTag: parsed.releaseTag ?? `v${semver.normalized}`,
    npmTag: parsed.npmTag ?? (semver.isPrerelease ? 'next' : defaultChannel),
    isPrerelease: parsed.isPrerelease ?? semver.isPrerelease,
    releaseUrl: sanitizeOptionalUrl(parsed.releaseUrl, options.allowPrivateHosts),
    tarballUrl: sanitizeOptionalUrl(parsed.tarballUrl, options.allowPrivateHosts),
    checksumSha256: sanitizeOptionalChecksum(parsed.checksumSha256),
    releaseNotes: parsed.releaseNotes ? redactSecrets(parsed.releaseNotes).slice(0, 4000) : undefined,
    source: 'custom-feed',
    releasedAt: parsed.releasedAt
  };

  const etag = res.headers.get('etag');
  if (etag && etagCache) {
    etagCache.set(cleanFeedUrl, { etag, candidate });
  }
  return candidate;
}

function loadCustomFeedFileCandidate(
  feedFilePath: string,
  defaultPackageName: string,
  defaultChannel: 'latest' | 'next' | 'beta' | 'rc',
  allowPrivateHosts: boolean
): CandidateRelease {
  const raw = readJsonSafe<unknown>(feedFilePath, 1_000_000);
  if (!raw) {
    throw new Error(`Unable to read release manifest file: ${feedFilePath}`);
  }
  const parsed = ReleaseManifestSchema.parse(raw);
  const semver = parseSemver(parsed.version);
  if (!semver) {
    throw new Error(`Release manifest file returned invalid SemVer version "${parsed.version}"`);
  }
  const pkgName =
    parsed.packageName && isValidPackageName(parsed.packageName)
      ? parsed.packageName
      : defaultPackageName;

  return {
    version: semver.normalized,
    packageName: pkgName,
    releaseTag: parsed.releaseTag ?? `v${semver.normalized}`,
    npmTag: parsed.npmTag ?? (semver.isPrerelease ? 'next' : defaultChannel),
    isPrerelease: parsed.isPrerelease ?? semver.isPrerelease,
    releaseUrl: sanitizeOptionalUrl(parsed.releaseUrl, allowPrivateHosts),
    tarballUrl: sanitizeOptionalUrl(parsed.tarballUrl, allowPrivateHosts),
    checksumSha256: sanitizeOptionalChecksum(parsed.checksumSha256),
    releaseNotes: parsed.releaseNotes ? redactSecrets(parsed.releaseNotes).slice(0, 4000) : undefined,
    source: 'custom-feed',
    releasedAt: parsed.releasedAt
  };
}

async function fetchNpmCandidate(
  registryUrl: string,
  packageName: string,
  channel: 'latest' | 'next' | 'beta' | 'rc',
  options: { allowPrivateHosts: boolean; requireHttps: boolean; timeoutMs: number },
  etagCache?: Map<string, EtagCacheEntry>
): Promise<CandidateRelease | null> {
  const cleanRegistryUrl = sanitizeEndpointUrl(registryUrl, options);
  if (!cleanRegistryUrl) {
    throw new Error('Invalid npm registry URL');
  }
  const cleanPackageName = sanitizePackageName(packageName);
  if (!cleanPackageName) {
    throw new Error(`Invalid npm package name: "${packageName}"`);
  }
  const base = stripTrailingSlashes(cleanRegistryUrl);
  const encodedPkg = encodeURIComponent(cleanPackageName).replace(/%40/g, '@');
  const distTagUrl = `${base}/${encodedPkg}/${encodeURIComponent(channel)}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': `numberone-bridge/${getInstalledNumberOneVersion()}`
  };
  const cached = etagCache?.get(distTagUrl);
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  let res = await resilientFetch(distTagUrl, {
    method: 'GET',
    headers,
    timeoutMs: options.timeoutMs,
    maxRetries: 1,
    allowPrivateHosts: options.allowPrivateHosts,
    requireHttps: options.requireHttps
  });

  if (res.status === 304 && cached) {
    return cached.candidate;
  }

  if (res.ok) {
    const body = await readResponseJsonBounded<{
      version?: unknown;
      dist?: { tarball?: unknown; integrity?: unknown; shasum?: unknown };
    }>(res, 1_000_000, options.timeoutMs);
    const semver = typeof body.version === 'string' ? parseSemver(body.version) : null;
    if (!semver) return null;
    const candidate: CandidateRelease = {
      version: semver.normalized,
      packageName,
      releaseTag: `v${semver.normalized}`,
      npmTag: channel,
      isPrerelease: semver.isPrerelease,
      releaseUrl: `https://www.npmjs.com/package/${packageName}/v/${semver.normalized}`,
      tarballUrl: sanitizeOptionalUrl(body.dist?.tarball, options.allowPrivateHosts),
      checksumSha256: sanitizeOptionalChecksum(body.dist?.integrity ?? body.dist?.shasum),
      source: 'npm'
    };
    const etag = res.headers.get('etag');
    if (etag && etagCache) {
      etagCache.set(distTagUrl, { etag, candidate });
    }
    return candidate;
  }

  // Release underlying response body before falling back to full packument endpoint
  await res.body?.cancel().catch(() => {});

  // Fallback to full packument endpoint (for registries that don't implement /<pkg>/<dist-tag>)
  const packumentUrl = `${base}/${encodedPkg}`;
  const packHeaders: Record<string, string> = {
    Accept: 'application/vnd.npm.install-v1+json, application/json',
    'User-Agent': `numberone-bridge/${getInstalledNumberOneVersion()}`
  };
  const packCached = etagCache?.get(packumentUrl);
  if (packCached?.etag) {
    packHeaders['If-None-Match'] = packCached.etag;
  }
  res = await resilientFetch(packumentUrl, {
    method: 'GET',
    headers: packHeaders,
    timeoutMs: options.timeoutMs,
    maxRetries: 1,
    allowPrivateHosts: options.allowPrivateHosts,
    requireHttps: options.requireHttps
  });
  if (res.status === 304 && packCached) {
    return packCached.candidate;
  }
  if (!res.ok) {
    throw new Error(`npm registry returned HTTP ${res.status}`);
  }
  const pack = await readResponseJsonBounded<{
    'dist-tags'?: Record<string, unknown>;
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown; shasum?: unknown } }>;
    time?: Record<string, unknown>;
  }>(res, 4_000_000, options.timeoutMs);

  const taggedVer = pack['dist-tags']?.[channel] ?? pack['dist-tags']?.latest;
  const semver = typeof taggedVer === 'string' ? parseSemver(taggedVer) : null;
  if (!semver) return null;

  const verMeta = pack.versions?.[semver.normalized];
  const releasedAt =
    typeof pack.time?.[semver.normalized] === 'string'
      ? (pack.time[semver.normalized] as string)
      : undefined;

  const candidate: CandidateRelease = {
    version: semver.normalized,
    packageName,
    releaseTag: `v${semver.normalized}`,
    npmTag: channel,
    isPrerelease: semver.isPrerelease,
    releaseUrl: `https://www.npmjs.com/package/${packageName}/v/${semver.normalized}`,
    tarballUrl: sanitizeOptionalUrl(verMeta?.dist?.tarball, options.allowPrivateHosts),
    checksumSha256: sanitizeOptionalChecksum(verMeta?.dist?.integrity ?? verMeta?.dist?.shasum),
    source: 'npm',
    releasedAt
  };
  const etag = res.headers.get('etag');
  if (etag && etagCache) {
    etagCache.set(packumentUrl, { etag, candidate });
  }
  return candidate;
}

async function fetchGitHubReleaseCandidate(
  githubApiBaseUrl: string,
  githubRepo: string,
  packageName: string,
  includePrereleases: boolean,
  options: { allowPrivateHosts: boolean; requireHttps: boolean; timeoutMs: number },
  etagCache?: Map<string, EtagCacheEntry>
): Promise<CandidateRelease | null> {
  const cleanRepo = sanitizeGithubRepoSlug(githubRepo);
  if (!cleanRepo) {
    throw new Error(`Invalid GitHub repository slug: "${githubRepo}"`);
  }
  const cleanApiBase = sanitizeEndpointUrl(githubApiBaseUrl, options);
  if (!cleanApiBase) {
    throw new Error('Invalid GitHub API base URL');
  }
  const base = stripTrailingSlashes(cleanApiBase);
  const endpoint = includePrereleases
    ? `${base}/repos/${cleanRepo}/releases?per_page=10`
    : `${base}/repos/${cleanRepo}/releases/latest`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `numberone-bridge/${getInstalledNumberOneVersion()}`,
    'X-GitHub-Api-Version': '2022-11-28'
  };

  // Host-bound ambient credential guard: NEVER send GITHUB_TOKEN to untrusted third-party URLs
  const isOfficialGitHub = isTrustedHostForAmbientToken(endpoint, [
    (h) => h === 'api.github.com' || h.endsWith('.github.com')
  ]);
  if (isOfficialGitHub) {
    const token = resolveScopedEnvVar(undefined, ['GITHUB_', 'GH_'], ['GITHUB_TOKEN', 'GH_TOKEN']);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  const cached = etagCache?.get(endpoint);
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  const res = await resilientFetch(endpoint, {
    method: 'GET',
    headers,
    timeoutMs: options.timeoutMs,
    maxRetries: 1,
    allowPrivateHosts: options.allowPrivateHosts,
    requireHttps: options.requireHttps
  });

  if (res.status === 304 && cached) {
    return cached.candidate;
  }
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`GitHub Releases API returned HTTP ${res.status}`);
  }

  interface GhReleaseJson {
    tag_name?: unknown;
    html_url?: unknown;
    body?: unknown;
    published_at?: unknown;
    prerelease?: unknown;
    draft?: unknown;
    assets?: Array<{ name?: unknown; browser_download_url?: unknown }>;
  }

  const raw = await readResponseJsonBounded<GhReleaseJson | GhReleaseJson[]>(
    res,
    2_000_000,
    options.timeoutMs
  );
  const items = Array.isArray(raw) ? raw : [raw];

  let best: CandidateRelease | null = null;
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.draft === true) continue;
    const tagName = typeof item.tag_name === 'string' ? item.tag_name.trim() : '';
    const semver = parseSemver(tagName);
    if (!semver) continue;
    const isPrerelease = Boolean(item.prerelease) || semver.isPrerelease;
    if (isPrerelease && !includePrereleases) continue;

    const tgzAsset = Array.isArray(item.assets)
      ? item.assets.find(
          (a) => typeof a?.name === 'string' && a.name.endsWith('.tgz') && typeof a.browser_download_url === 'string'
        )
      : undefined;

    const cand: CandidateRelease = {
      version: semver.normalized,
      packageName,
      releaseTag: tagName || `v${semver.normalized}`,
      npmTag: isPrerelease ? 'next' : 'latest',
      isPrerelease,
      releaseUrl: sanitizeOptionalUrl(item.html_url, options.allowPrivateHosts),
      tarballUrl: sanitizeOptionalUrl(tgzAsset?.browser_download_url, options.allowPrivateHosts),
      releaseNotes:
        typeof item.body === 'string' && item.body.trim()
          ? redactSecrets(item.body.trim()).slice(0, 4000)
          : undefined,
      source: 'github',
      releasedAt: typeof item.published_at === 'string' ? item.published_at : undefined
    };

    if (!best || compareSemver(cand.version, best.version) > 0) {
      best = cand;
    }
  }

  const etag = res.headers.get('etag');
  if (etag && etagCache) {
    etagCache.set(endpoint, { etag, candidate: best });
  }
  return best;
}

function mergeBestCandidates(
  candidates: CandidateRelease[],
  includePrereleases: boolean
): CandidateRelease | null {
  const eligible = candidates.filter((c) => includePrereleases || !c.isPrerelease);
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => compareSemver(b.version, a.version));
  const topVersion = eligible[0]!.version;
  const matchingTop = eligible.filter((c) => compareSemver(c.version, topVersion) === 0);

  // Merge rich fields across sources for the winning version (e.g. npm tarball/checksum + GitHub releaseNotes/releaseUrl)
  const merged: CandidateRelease = { ...matchingTop[0]! };
  for (const extra of matchingTop.slice(1)) {
    merged.releaseUrl =
      merged.releaseUrl && merged.source === 'github'
        ? merged.releaseUrl
        : (extra.source === 'github' ? extra.releaseUrl : merged.releaseUrl) ?? extra.releaseUrl;
    merged.tarballUrl = merged.tarballUrl ?? extra.tarballUrl;
    merged.checksumSha256 = merged.checksumSha256 ?? extra.checksumSha256;
    merged.releaseNotes = merged.releaseNotes ?? extra.releaseNotes;
    merged.releasedAt = merged.releasedAt ?? extra.releasedAt;
  }
  return merged;
}

/**
 * Records a Number One release announcement into the cryptographic event store (`release.published`),
 * triggering immediate real-time propagation through the Bridge to all connected harnesses.
 * Idempotent per version unless `force: true`.
 */
export function announceNumberOneRelease(
  store: StreamStore,
  replayEngine: ReplayEngine,
  input: AnnounceReleaseInput
): AnnounceReleaseResult {
  const parsedVer = parseSemver(input.version);
  if (!parsedVer) {
    throw new Error(`Invalid SemVer release version: "${input.version}"`);
  }
  const version = parsedVer.normalized;
  const packageName =
    input.packageName !== undefined
      ? sanitizePackageName(input.packageName)
      : getInstalledPackageName();
  if (!packageName) {
    throw new Error(`Invalid npm package name: "${input.packageName}"`);
  }

  const currentVersion = getInstalledNumberOneVersion();
  const isPrerelease = Boolean(input.isPrerelease ?? parsedVer.isPrerelease);
  const npmTag = sanitizeSafeTag(input.npmTag, isPrerelease ? 'next' : 'latest');
  const releaseTag = sanitizeSafeTag(input.releaseTag, `v${version}`);
  const source = normalizeReleaseSource(input.source);
  const allowPrivate = process.env.N1_ALLOW_PRIVATE_HOSTS === '1';
  const releaseUrl = sanitizeOptionalUrl(input.releaseUrl, allowPrivate);
  const tarballUrl = sanitizeOptionalUrl(input.tarballUrl, allowPrivate);
  const checksumSha256 = sanitizeOptionalChecksum(input.checksumSha256);
  const releaseNotes = sanitizeReleaseNotes(input.releaseNotes);
  const installCommand = buildInstallCommand(packageName, version);
  const nowIso = new Date().toISOString();
  const releasedAt = sanitizeIsoDate(input.releasedAt, nowIso);
  const harness = sanitizeHarnessLabel(input.harness, 'bridge');

  if (store.isInitialized() && !input.force) {
    const state = replayEngine.getCurrentState();
    const existing = state.releases?.[version];
    if (existing) {
      return {
        announced: false,
        alreadyAnnounced: true,
        release: toPropagatedRelease(existing, currentVersion, isPrerelease)
      };
    }
  }

  const event = store.append({
    type: 'release.published',
    actor: input.actor ?? {
      kind: 'officer',
      id: 'bridge',
      name: 'Bridge Officer (Release & Continuous Delivery)'
    },
    harness,
    summary: `Number One v${version} released (${npmTag}, installed: v${currentVersion})`,
    tags: Array.from(
      new Set([
        'release',
        'numberone-update',
        npmTag,
        isPrerelease ? 'prerelease' : 'stable',
        source
      ])
    ),
    payload: {
      packageName,
      version,
      previousVersion: currentVersion,
      releaseTag,
      npmTag,
      isPrerelease,
      releaseUrl,
      tarballUrl,
      checksumSha256,
      installCommand,
      releaseNotes,
      source,
      releasedAt
    }
  });

  const record: ReleaseRecord = {
    version,
    packageName,
    releaseTag,
    npmTag,
    isPrerelease,
    releaseUrl,
    tarballUrl,
    checksumSha256,
    installCommand,
    releaseNotes,
    source,
    announcedAt: event.timestamp,
    releasedAt,
    eventId: event.id,
    seq: event.seq
  };

  return {
    announced: true,
    alreadyAnnounced: false,
    release: toPropagatedRelease(record, currentVersion, isPrerelease),
    event
  };
}

/**
 * Checks configured Number One release channels (custom feed, npm registry, GitHub Releases)
 * and immediately persists + propagates `release.published` into the stream when a newer release exists.
 */
export async function checkForNumberOneUpdates(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: ReleaseCheckOptions = {},
  etagCache?: Map<string, EtagCacheEntry>
): Promise<ReleaseCheckResult> {
  const checkedAt = new Date().toISOString();
  const cfg = store.readConfig()?.bridge?.releaseWatch;
  const currentVersion = options.currentVersionOverride ?? getInstalledNumberOneVersion();
  const rawPackageName = options.packageName ?? cfg?.packageName ?? getInstalledPackageName();
  const packageName = sanitizePackageName(rawPackageName);
  if (!packageName) {
    throw new Error(`Invalid packageName for Number One update check: "${rawPackageName}"`);
  }

  const githubRepo =
    sanitizeGithubRepoSlug(options.githubRepo ?? cfg?.githubRepo ?? DEFAULT_GITHUB_REPO) ??
    DEFAULT_GITHUB_REPO;
  const channel: 'latest' | 'next' | 'beta' | 'rc' = isAllowedChannel(options.channel)
    ? options.channel
    : isAllowedChannel(cfg?.channel)
      ? cfg.channel
      : 'latest';
  const includePrereleases =
    options.includePrereleases ??
    cfg?.includePrereleases ??
    (channel !== 'latest');

  // Config-supplied allowPrivateHosts requires explicit host opt-in (SSRF CWE-918 defense)
  const allowPrivateHosts =
    options.allowPrivateHosts !== undefined
      ? options.allowPrivateHosts
      : Boolean(cfg?.allowPrivateHosts === true && process.env.N1_ALLOW_PRIVATE_HOSTS === '1');
  const requireHttps = options.requireHttps ?? !allowPrivateHosts;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10_000;

  const customFeedFile = options.customFeedFile;
  const customFeedUrl = options.customFeedUrl ?? cfg?.customFeedUrl;
  const npmRegistryUrl = options.npmRegistryUrl ?? cfg?.npmRegistryUrl;
  const githubApiBaseUrl = options.githubApiBaseUrl ?? cfg?.githubApiBaseUrl;

  const checkedSources: string[] = [];
  const errors: string[] = [];
  const candidates: CandidateRelease[] = [];

  if (customFeedFile) {
    checkedSources.push(`file:${customFeedFile}`);
    try {
      candidates.push(
        loadCustomFeedFileCandidate(customFeedFile, packageName, channel, allowPrivateHosts)
      );
    } catch (err) {
      errors.push(`custom-feed-file: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
  }

  if (customFeedUrl) {
    checkedSources.push(`custom-feed:${customFeedUrl}`);
    try {
      const c = await fetchCustomFeedCandidate(
        customFeedUrl,
        packageName,
        channel,
        { allowPrivateHosts, requireHttps, timeoutMs },
        etagCache
      );
      if (c) candidates.push(c);
    } catch (err) {
      errors.push(`custom-feed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
  }

  // If customFeedFile or customFeedUrl was explicitly requested without explicit npm/github URLs,
  // respect custom-only feed (useful for air-gapped/on-prem registries and deterministic tests).
  const hasExplicitCustomOnly = Boolean(
    (customFeedFile || customFeedUrl) && !npmRegistryUrl && !githubApiBaseUrl
  );

  if (!hasExplicitCustomOnly) {
    const effectiveNpmUrl = npmRegistryUrl ?? DEFAULT_NPM_REGISTRY_URL;
    const effectiveGhUrl = githubApiBaseUrl ?? DEFAULT_GITHUB_API_URL;
    const shouldCheckNpm = Boolean(npmRegistryUrl || !githubApiBaseUrl);
    const shouldCheckGh = Boolean(githubApiBaseUrl || !npmRegistryUrl);

    const tasks: Array<Promise<void>> = [];

    if (shouldCheckNpm) {
      checkedSources.push(`npm:${effectiveNpmUrl}`);
      tasks.push(
        fetchNpmCandidate(
          effectiveNpmUrl,
          packageName,
          channel,
          { allowPrivateHosts, requireHttps, timeoutMs },
          etagCache
        )
          .then((c) => {
            if (c) candidates.push(c);
          })
          .catch((err) => {
            errors.push(`npm: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
          })
      );
    }

    if (shouldCheckGh) {
      checkedSources.push(`github:${effectiveGhUrl}/${githubRepo}`);
      tasks.push(
        fetchGitHubReleaseCandidate(
          effectiveGhUrl,
          githubRepo,
          packageName,
          includePrereleases,
          { allowPrivateHosts, requireHttps, timeoutMs },
          etagCache
        )
          .then((c) => {
            if (c) candidates.push(c);
          })
          .catch((err) => {
            errors.push(`github: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
          })
      );
    }

    await Promise.all(tasks);
  }

  const best = mergeBestCandidates(candidates, includePrereleases);
  if (!best) {
    const state = store.isInitialized() ? replayEngine.getCurrentState() : null;
    const known = state?.latestRelease ?? null;
    return {
      currentVersion,
      packageName,
      latestVersion: known?.version ?? null,
      updateAvailable: known
        ? isNewerVersion(known.version, currentVersion, { includePrereleases })
        : false,
      release: known ? toPropagatedRelease(known, currentVersion, includePrereleases) : null,
      checkedSources,
      errors,
      alreadyAnnounced: false,
      checkedAt
    };
  }

  const updateAvailable = isNewerVersion(best.version, currentVersion, { includePrereleases });
  let recordedEvent: StreamEvent | undefined;
  let alreadyAnnounced = false;
  let finalRelease: PropagatedReleaseInfo;

  if (updateAvailable && options.recordEvent !== false && store.isInitialized()) {
    const announceRes = announceNumberOneRelease(store, replayEngine, {
      version: best.version,
      packageName: best.packageName,
      releaseTag: best.releaseTag,
      npmTag: best.npmTag,
      isPrerelease: best.isPrerelease,
      releaseUrl: best.releaseUrl,
      tarballUrl: best.tarballUrl,
      checksumSha256: best.checksumSha256,
      releaseNotes: best.releaseNotes,
      source: best.source,
      releasedAt: best.releasedAt,
      harness: options.harness ?? 'bridge',
      force: options.forceRecord === true
    });
    recordedEvent = announceRes.event;
    alreadyAnnounced = announceRes.alreadyAnnounced;
    finalRelease = {
      ...announceRes.release,
      currentVersion,
      updateAvailable
    };
  } else {
    finalRelease = {
      version: best.version,
      packageName: best.packageName,
      releaseTag: best.releaseTag,
      npmTag: best.npmTag,
      isPrerelease: best.isPrerelease,
      releaseUrl: best.releaseUrl,
      tarballUrl: best.tarballUrl,
      checksumSha256: best.checksumSha256,
      installCommand: buildInstallCommand(best.packageName, best.version),
      releaseNotes: best.releaseNotes,
      source: best.source,
      announcedAt: checkedAt,
      releasedAt: best.releasedAt,
      eventId: '',
      seq: store.isInitialized() ? store.getHead().lastSeq : 0,
      currentVersion,
      updateAvailable
    };
  }

  return {
    currentVersion,
    packageName,
    latestVersion: best.version,
    updateAvailable,
    release: finalRelease,
    checkedSources,
    errors,
    recordedEvent,
    alreadyAnnounced,
    checkedAt
  };
}

/**
 * Safely applies a Number One release update via `npm install -g <pkg>@<semver> --ignore-scripts`
 * using `execFile` (`shell: false`), strict SemVer & package validation, and records `release.applied`
 * into the event store on success so all connected harnesses observe the upgrade immediately.
 */
export async function applyNumberOneUpdate(
  store: StreamStore,
  replayEngine: ReplayEngine,
  options: UpdateApplyOptions = {}
): Promise<UpdateApplyResult> {
  const fromVersion = getInstalledNumberOneVersion();
  const packageName = (options.packageName ?? getInstalledPackageName()).trim();
  if (!isValidPackageName(packageName)) {
    throw new Error(`Rejected unsafe package name: "${packageName}"`);
  }

  let rawTargetVersion = options.version?.trim();
  if (!rawTargetVersion && store.isInitialized()) {
    const state = replayEngine.getCurrentState();
    rawTargetVersion = state.latestRelease?.version;
  }
  if (!rawTargetVersion) {
    throw new Error(
      'No target release version specified and no release.published record exists in the stream. Run `n1 bridge check-updates` or pass `--version <semver>`.'
    );
  }

  const parsedTarget = parseSemver(rawTargetVersion);
  if (!parsedTarget) {
    throw new Error(`Rejected invalid target SemVer version: "${rawTargetVersion}"`);
  }
  const toVersion = parsedTarget.normalized;

  const argv = ['install', '-g', `${packageName}@${toVersion}`, '--ignore-scripts'];
  if (options.registryUrl) {
    const allowPrivate =
      options.allowPrivateHosts ?? process.env.N1_ALLOW_PRIVATE_HOSTS === '1';
    const validatedRegistry = validateHttpUrl(options.registryUrl, {
      allowPrivateHosts: allowPrivate,
      requireHttps: !allowPrivate
    });
    argv.push('--registry', validatedRegistry.toString());
  }

  const npmBin = options.npmExecutable ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const command = `${npmBin} ${argv.join(' ')}`;

  if (options.dryRun) {
    return {
      applied: false,
      dryRun: true,
      fromVersion,
      toVersion,
      packageName,
      command,
      argv,
      exitCode: 0
    };
  }

  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 120_000;

  return new Promise<UpdateApplyResult>((resolve) => {
    execFile(
      npmBin,
      argv,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        const safeStdout = redactSecrets(String(stdout ?? '')).slice(-4000);
        const safeStderr = redactSecrets(String(stderr ?? '')).slice(-4000);

        if (err) {
          const code =
            typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? ((err as unknown as { code: number }).code)
              : 1;
          resolve({
            applied: false,
            dryRun: false,
            fromVersion,
            toVersion,
            packageName,
            command,
            argv,
            stdout: safeStdout,
            stderr: safeStderr,
            exitCode: code,
            error: redactSecrets(err.message)
          });
          return;
        }

        let recordedEvent: StreamEvent | undefined;
        if (store.isInitialized()) {
          recordedEvent = store.append({
            type: 'release.applied',
            actor: { kind: 'human', id: process.env.USER ?? 'operator' },
            harness: options.harness ?? 'cli',
            summary: `Upgraded Number One ${packageName} from v${fromVersion} to v${toVersion}`,
            tags: ['release', 'numberone-update', 'applied'],
            payload: {
              packageName,
              fromVersion,
              toVersion,
              version: toVersion,
              command
            }
          });
        }

        resolve({
          applied: true,
          dryRun: false,
          fromVersion,
          toVersion,
          packageName,
          command,
          argv,
          stdout: safeStdout,
          stderr: safeStderr,
          exitCode: 0,
          recordedEvent
        });
      }
    );
  });
}

export interface ReleaseUpdateMonitorOptions extends ReleaseCheckOptions {
  /** Polling interval in milliseconds (default 300_000 ms / 5 min; min 50 ms for testing). */
  pollIntervalMs?: number;
  /** Whether the interval timer keeps the Node.js event loop alive (default false). */
  persistent?: boolean;
  /** Whether to run an immediate non-blocking check on `start()` (default true). */
  checkImmediately?: boolean;
  /** Callback invoked when a check detects an available update (whether newly announced or already recorded). */
  onUpdateDetected?: (result: ReleaseCheckResult) => void;
}

/**
 * Background monitor that polls Number One release feeds (npm / GitHub / custom feed) with ETag caching
 * and writes `release.published` to the event store immediately upon release so every connected harness
 * receives the update in real time through the Bridge.
 */
export class ReleaseUpdateMonitor {
  private readonly store: StreamStore;
  private readonly replayEngine: ReplayEngine;
  private readonly options: ReleaseUpdateMonitorOptions;
  private readonly pollIntervalMs: number;
  private readonly persistent: boolean;
  private readonly etagCache = new Map<string, EtagCacheEntry>();

  private running = false;
  private inFlight = false;
  private timer: NodeJS.Timeout | null = null;
  private checksCompleted = 0;
  private lastCheckedAt: string | null = null;
  private lastError: string | null = null;
  private latestKnownVersion: string | null = null;

  constructor(
    store: StreamStore,
    replayEngine: ReplayEngine,
    options: ReleaseUpdateMonitorOptions = {}
  ) {
    this.store = store;
    this.replayEngine = replayEngine;
    this.options = options;
    const cfgPoll = store.readConfig()?.bridge?.releaseWatch?.pollIntervalMs;
    const rawPoll = options.pollIntervalMs ?? cfgPoll ?? 300_000;
    this.pollIntervalMs = Math.max(50, Number.isFinite(rawPoll) ? Math.floor(rawPoll) : 300_000);
    this.persistent = options.persistent ?? false;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;

    if (this.options.checkImmediately !== false) {
      void this.checkNow().catch(() => {
        // Errors are captured in `this.lastError`
      });
    }

    this.timer = setInterval(() => {
      if (!this.running) return;
      void this.checkNow().catch(() => {
        // Errors are captured in `this.lastError`
      });
    }, this.pollIntervalMs);
    if (!this.persistent) {
      this.timer.unref();
    }
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async checkNow(): Promise<ReleaseCheckResult> {
    if (this.inFlight) {
      return {
        currentVersion: this.options.currentVersionOverride ?? getInstalledNumberOneVersion(),
        packageName: this.options.packageName ?? getInstalledPackageName(),
        latestVersion: this.latestKnownVersion,
        updateAvailable: false,
        release: null,
        checkedSources: [],
        errors: [],
        alreadyAnnounced: false,
        checkedAt: new Date().toISOString()
      };
    }

    this.inFlight = true;
    try {
      const result = await checkForNumberOneUpdates(
        this.store,
        this.replayEngine,
        this.options,
        this.etagCache
      );
      this.checksCompleted += 1;
      this.lastCheckedAt = result.checkedAt;
      this.lastError = result.errors.length > 0 ? result.errors.join(' | ') : null;
      if (result.latestVersion) {
        this.latestKnownVersion = result.latestVersion;
      }
      if (result.updateAvailable && this.running) {
        try {
          this.options.onUpdateDetected?.(result);
        } catch {
          // Callback failures must not break release monitor
        }
      }
      return result;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.checksCompleted += 1;
      this.lastCheckedAt = new Date().toISOString();
      this.lastError = msg;
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  public getStatus(): ReleaseWatchStatus {
    const cfg = this.store.readConfig()?.bridge?.releaseWatch;
    const channel: 'latest' | 'next' | 'beta' | 'rc' = isAllowedChannel(this.options.channel)
      ? this.options.channel
      : isAllowedChannel(cfg?.channel)
        ? cfg.channel
        : 'latest';
    return {
      enabled: true,
      running: this.running,
      packageName: this.options.packageName ?? cfg?.packageName ?? getInstalledPackageName(),
      githubRepo: this.options.githubRepo ?? cfg?.githubRepo ?? DEFAULT_GITHUB_REPO,
      channel,
      includePrereleases:
        this.options.includePrereleases ?? cfg?.includePrereleases ?? channel !== 'latest',
      pollIntervalMs: this.pollIntervalMs,
      checksCompleted: this.checksCompleted,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      latestKnownVersion: this.latestKnownVersion
    };
  }
}
