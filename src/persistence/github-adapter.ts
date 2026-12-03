import { execFileSync } from 'node:child_process';
import { BlobRef, RemoteRecordRef, StreamEvent } from '../core/types.js';
import {
  isTrustedHostForAmbientToken,
  readResponseJsonBounded,
  readResponseTextBounded,
  resilientFetch,
  resolveScopedEnvVar
} from '../utils/http.js';
import { redactSecrets } from '../utils/redactor.js';
import {
  PermanentSyncError,
  PersistenceAdapter,
  PulledExternalEvent,
  PushEventContext,
  PushEventOutcome
} from './types.js';

export const GITHUB_MAX_BODY_CHARS = 65_536;

export type GitHubIssueSyncMode = 'issues-only' | 'governance' | 'all-legacy';

export interface GitHubAdapterConfig {
  enabled: boolean;
  owner: string;
  repo: string;
  projectNumber?: number;
  apiBaseUrl?: string;
  token?: string;
  tokenEnvVar?: string;
  useGhCli?: boolean;
  allowPrivateHosts?: boolean;
  /**
   * Controls which Number One events mirror to GitHub Issues / Projects v2.
   * - `'issues-only'` (default): Strictly Scrum/issue items (`issue.opened`, `issue.updated`, `issue.resolved`, `issue.reopened`).
   * - `'governance'`: Issue items plus institutional governance (`issue.*`, `lesson.*`, `decision.*`, `directive.*`, `crew.*`).
   * - `'all-legacy'`: Legacy behavior mirroring all non-high-frequency events.
   */
  issueSyncMode?: GitHubIssueSyncMode;
  persistStreamInGit?: boolean;
  gitStreamRef?: string;
  gitRemote?: string;
  pushGitStream?: boolean;
}

export class GitHubApiError extends Error {
  public readonly status: number;
  public readonly method: string;
  public readonly apiPath: string;
  public readonly responseText: string;

  constructor(method: string, apiPath: string, status: number, responseText: string) {
    const redacted = redactSecrets(responseText);
    super(`GitHub API ${method} ${apiPath} failed (${status}): ${redacted.slice(0, 300)}`);
    this.name = 'GitHubApiError';
    this.status = status;
    this.method = method;
    this.apiPath = apiPath;
    this.responseText = redacted;
  }
}

export const GITHUB_LABELS: Array<{ name: string; color: string; description: string }> = [
  { name: 'n1:stream', color: '0052cc', description: 'Managed by Number One Event Stream' },
  { name: 'n1:lesson', color: '0e8a16', description: 'Institutional memory / Lesson learned' },
  { name: 'n1:decision', color: '5319e7', description: 'Architectural or process decision (ADR)' },
  { name: 'n1:directive', color: 'b60205', description: 'Authoritative Number One directive' },
  { name: 'n1:crash', color: 'd93f0b', description: 'Recorded crash or execution failure' },
  { name: 'n1:issue', color: '1d76db', description: 'Tracked project issue' },
  { name: 'n1:party-mode', color: 'fbca04', description: 'Bridge Crew audit session' },
  { name: 'n1:evolution', color: '006b75', description: 'Empirically verified officer knowledge update' },
  { name: 'n1:officer:engineering', color: 'c5def5', description: 'Engineering Officer (Infra & Runtime)' },
  { name: 'n1:officer:security', color: 'f9d0c4', description: 'Security Officer (AppSec/InfraSec/Quality)' },
  { name: 'n1:officer:bridge', color: 'bfdadc', description: 'Bridge Officer (Release & Continuous Delivery)' }
];

const ISSUE_ONLY_LABEL_NAMES = new Set([
  'n1:stream',
  'n1:issue',
  'n1:officer:engineering',
  'n1:officer:security',
  'n1:officer:bridge'
]);

const EMBEDDED_MARKER_PREFIX = 'numberone:event';
const SAFE_GH_SEGMENT_RX = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_NUMERIC_ID_RX = /^\d{1,20}$/;

function isSafeGitHubSegment(value: string): boolean {
  return SAFE_GH_SEGMENT_RX.test(value) && value !== '.' && value !== '..';
}

function neutralizeHtmlComment(text: string): string {
  return text.replaceAll('-->', '--\\>').replaceAll('--!>', '--!\\>');
}

function safeSliceChars(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  // Avoid splitting a UTF-16 surrogate pair
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === url.length ? url : url.slice(0, end);
}

export interface GitHubEmbeddedMeta {
  schemaVersion: 1;
  eventId: string;
  seq: number;
  type: string;
  hash: string;
  prevHash: string;
  harness: string;
  sessionId: string;
  fallbackBlobs: Array<{ key: string; uri: string; sha256: string }>;
  fallbackFields: string[];
}

export interface BuildGitHubIssueBodyOptions {
  maxChars?: number;
  maxAffectedPaths?: number;
  maxAffectedPathsChars?: number;
  maxPayloadChars?: number;
  maxBlobsListed?: number;
  maxMetaBlobs?: number;
  extraFallbackBlobs?: BlobRef[];
}

export interface BuildGitHubIssueBodyResult {
  body: string;
  fallbackFields: string[];
  truncatedFields: string[];
  truncated: boolean;
  meta: GitHubEmbeddedMeta;
}

/**
 * Determines whether a Number One stream event should be mirrored to GitHub Issues / Projects v2.
 * Defaults to `'issues-only'` so raw stream/telemetry events persist natively in Git (`refs/numberone/stream`)
 * instead of polluting the repository's GitHub Issues tracker.
 */
export function shouldSyncEventToGitHubIssues(
  event: StreamEvent,
  mode: GitHubIssueSyncMode = 'issues-only'
): { sync: boolean; reason?: string } {
  if (
    event.type === 'workspace.snapshot' ||
    event.type === 'fs.created' ||
    event.type === 'fs.modified' ||
    event.type === 'fs.deleted' ||
    event.type === 'fs.renamed' ||
    event.type === 'exec.started' ||
    event.type === 'sync.pushed' ||
    event.type === 'sync.pulled' ||
    event.type === 'sync.reconciled'
  ) {
    return {
      sync: false,
      reason: `Routed to .numberone / Git stream persistence (high-frequency local event ${event.type})`
    };
  }

  if (mode === 'all-legacy') {
    return { sync: true };
  }

  if (
    event.type === 'issue.opened' ||
    event.type === 'issue.updated' ||
    event.type === 'issue.resolved' ||
    event.type === 'issue.reopened'
  ) {
    return { sync: true };
  }

  if (mode === 'governance') {
    if (
      event.type.startsWith('lesson.') ||
      event.type === 'decision.recorded' ||
      event.type.startsWith('directive.') ||
      event.type.startsWith('crew.')
    ) {
      return { sync: true };
    }
    return {
      sync: false,
      reason: `GitHub Issues governance mode excludes telemetry/stream event ${event.type} (persisted in local .numberone / Git stream instead)`
    };
  }

  return {
    sync: false,
    reason: `GitHub Issues sync is reserved for issue.* Scrum items (event ${event.type} persisted in local .numberone / Git stream instead)`
  };
}

/**
 * Pure deterministic builder for GitHub Issue/Comment markdown body with embedded integrity block.
 * Strictly enforces GitHub's 65,536-character body limit, neutralizes `-->` and `--!>` in payload
 * previews, redacts metadata BEFORE JSON serialization, and records any truncated fields as fallbackFields.
 */
export function buildGitHubIssueBodyResult(
  event: StreamEvent,
  fallbackFields: string[],
  options: BuildGitHubIssueBodyOptions = {}
): BuildGitHubIssueBodyResult {
  const maxChars = Math.max(
    512,
    Math.min(
      typeof options.maxChars === 'number' && Number.isFinite(options.maxChars)
        ? Math.floor(options.maxChars)
        : GITHUB_MAX_BODY_CHARS,
      GITHUB_MAX_BODY_CHARS
    )
  );
  const maxAffectedPaths = Math.max(0, options.maxAffectedPaths ?? 50);
  const maxAffectedPathsChars = Math.max(256, options.maxAffectedPathsChars ?? 4_000);
  const maxPayloadChars = Math.min(
    Math.max(128, options.maxPayloadChars ?? 6_000),
    Math.max(256, maxChars - 1_536)
  );
  const maxBlobsListed = Math.max(0, options.maxBlobsListed ?? 30);
  const maxMetaBlobs = Math.max(0, options.maxMetaBlobs ?? 32);

  const truncatedFields: string[] = [];
  const allFallbackFields = new Set<string>(
    fallbackFields.map((f) => neutralizeHtmlComment(redactSecrets(f)).slice(0, 80)).filter(Boolean)
  );
  const markTruncated = (field: string): void => {
    if (!truncatedFields.includes(field)) truncatedFields.push(field);
    allFallbackFields.add(field);
  };

  // Deduplicate event blobs + optional overflow fallback blobs by sha256
  const combinedBlobs: BlobRef[] = [];
  const seenBlobSha = new Set<string>();
  for (const b of event.blobs) {
    if (!seenBlobSha.has(b.sha256)) {
      seenBlobSha.add(b.sha256);
      combinedBlobs.push(b);
    }
  }
  for (const b of options.extraFallbackBlobs ?? []) {
    if (!seenBlobSha.has(b.sha256)) {
      seenBlobSha.add(b.sha256);
      combinedBlobs.push(b);
    }
  }

  const safeHarness = safeSliceChars(neutralizeHtmlComment(redactSecrets(event.harness)), 120);
  const safeSessionId = safeSliceChars(neutralizeHtmlComment(redactSecrets(event.sessionId)), 120);
  const safeActorId = safeSliceChars(neutralizeHtmlComment(redactSecrets(event.actor.id)), 200);

  const lines: string[] = [
    `## Number One Stream Event \`#${event.seq}\` (\`${event.type}\`)`,
    '',
    `- **Event ID**: \`${event.id}\``,
    `- **Timestamp**: ${event.timestamp}`,
    `- **Actor**: \`${event.actor.kind}:${safeActorId}\``,
    `- **Harness / Session**: \`${safeHarness}\` / \`${safeSessionId}\``,
    `- **Integrity Hash**: \`${event.hash}\``,
    ''
  ];

  // Bounded Affected Paths section
  if (event.affectedPaths.length > 0) {
    const pathLines: string[] = [];
    let usedPathChars = 0;
    for (const rawPath of event.affectedPaths) {
      if (pathLines.length >= maxAffectedPaths) break;
      const safePath = safeSliceChars(neutralizeHtmlComment(redactSecrets(rawPath)), 300);
      const formatted = `- \`${safePath}\``;
      if (pathLines.length > 0 && usedPathChars + formatted.length + 1 > maxAffectedPathsChars) {
        break;
      }
      pathLines.push(formatted);
      usedPathChars += formatted.length + 1;
    }
    if (pathLines.length < event.affectedPaths.length) {
      const omitted = event.affectedPaths.length - pathLines.length;
      pathLines.push(
        `- … and ${omitted} more path(s) (${event.affectedPaths.length} total; full list preserved in \`.numberone\`)`
      );
      markTruncated('affectedPaths');
    }
    lines.push('### Affected Paths', ...pathLines, '');
  }

  // Bounded Details (payload) section
  const redactedPayloadJson = redactSecrets(JSON.stringify(event.payload, null, 2));
  let payloadPreview: string;
  if (redactedPayloadJson.length > maxPayloadChars) {
    const omitted = redactedPayloadJson.length - maxPayloadChars;
    payloadPreview =
      neutralizeHtmlComment(safeSliceChars(redactedPayloadJson, maxPayloadChars)) +
      `\n... [truncated ${omitted} chars; full payload preserved in .numberone]`;
    markTruncated('payload');
  } else {
    payloadPreview = neutralizeHtmlComment(redactedPayloadJson);
  }
  lines.push('### Details', '```json', payloadPreview, '```', '');

  // Bounded Fallback Integrity Pointers section
  if (combinedBlobs.length > 0 || allFallbackFields.size > 0) {
    const blobLines: string[] = [];
    let usedBlobChars = 0;
    for (const blob of combinedBlobs) {
      if (blobLines.length >= maxBlobsListed) break;
      const safeKey = safeSliceChars(neutralizeHtmlComment(redactSecrets(blob.key)), 120);
      const formatted = `- **${safeKey}**: \`${blob.uri}\` (${blob.sizeBytes} bytes, ${blob.contentType})`;
      if (blobLines.length > 0 && usedBlobChars + formatted.length + 1 > 4_000) break;
      blobLines.push(formatted);
      usedBlobChars += formatted.length + 1;
    }
    if (blobLines.length < combinedBlobs.length) {
      const omittedBlobs = combinedBlobs.length - blobLines.length;
      blobLines.push(`- … and ${omittedBlobs} more fallback blob(s) in \`.numberone\``);
      markTruncated('blobs');
    }
    lines.push('### `.numberone` Fallback Integrity Pointers', ...blobLines);
    if (allFallbackFields.size > 0) {
      lines.push(`- **Local Fallback Fields**: ${Array.from(allFallbackFields).slice(0, 32).join(', ')}`);
    }
    lines.push('');
  }

  // Build bounded embedded integrity metadata footer (always valid JSON and never truncated)
  const extraShas = new Set((options.extraFallbackBlobs ?? []).map((b) => b.sha256));
  const metaBlobs: Array<{ key: string; uri: string; sha256: string }> = [];
  for (const b of combinedBlobs) {
    if (metaBlobs.length >= maxMetaBlobs && !extraShas.has(b.sha256)) continue;
    metaBlobs.push({
      key: safeSliceChars(neutralizeHtmlComment(redactSecrets(b.key)), 80),
      uri: b.uri,
      sha256: b.sha256
    });
  }
  if (metaBlobs.length < combinedBlobs.length) {
    markTruncated('blobs');
  }

  const meta: GitHubEmbeddedMeta = {
    schemaVersion: 1,
    eventId: event.id,
    seq: event.seq,
    type: event.type,
    hash: event.hash,
    prevHash: event.prevHash,
    harness: safeHarness,
    sessionId: safeSessionId,
    fallbackBlobs: metaBlobs,
    fallbackFields: Array.from(allFallbackFields).slice(0, 32)
  };

  const maxFooterChars = Math.min(8_192, Math.floor(maxChars * 0.5));
  const buildFooter = (): string => `\n<!-- numberone:event ${JSON.stringify(meta)} -->`;
  let footer = buildFooter();
  while (footer.length > maxFooterChars && meta.fallbackBlobs.length > 0) {
    meta.fallbackBlobs.pop();
    markTruncated('blobs');
    meta.fallbackFields = Array.from(allFallbackFields).slice(0, 32);
    footer = buildFooter();
  }

  let narrative = neutralizeHtmlComment(redactSecrets(lines.join('\n')));
  let availableNarrative = maxChars - footer.length;

  if (narrative.length > availableNarrative) {
    markTruncated('bodyTruncated');
    meta.fallbackFields = Array.from(allFallbackFields).slice(0, 32);
    footer = buildFooter();
    availableNarrative = maxChars - footer.length;

    const notice = `\n\n_[Truncated to fit GitHub's ${maxChars}-character body limit; full event preserved in \`.numberone\`]_`;
    if (availableNarrative > notice.length) {
      let cut = safeSliceChars(narrative, availableNarrative - notice.length);
      // Close an unclosed fenced code block if slicing landed inside one
      const fenceCount = (cut.match(/```/g) ?? []).length;
      if (fenceCount % 2 === 1 && cut.length + 5 <= availableNarrative - notice.length) {
        cut = `${cut}\n\`\`\``;
      } else if (fenceCount % 2 === 1) {
        cut = `${safeSliceChars(cut, Math.max(0, availableNarrative - notice.length - 5))}\n\`\`\``;
      }
      // Avoid leaving a dangling `--` or `--!` that could interact with HTML comment parsing
      if (cut.endsWith('--!') || cut.endsWith('--')) {
        cut = cut.slice(0, cut.length - (cut.endsWith('--!') ? 3 : 2));
      }
      narrative = `${cut}${notice}`;
    } else {
      narrative = safeSliceChars(narrative, Math.max(0, availableNarrative));
    }
  }

  const finalBody = `${narrative}${footer}`;
  return {
    body: finalBody,
    fallbackFields: Array.from(allFallbackFields),
    truncatedFields,
    truncated: truncatedFields.length > 0,
    meta
  };
}

/**
 * Pure deterministic builder for GitHub Issue/Comment markdown body with embedded integrity block.
 * Neutralizes `-->` and `--!>` in payload previews, redacts metadata BEFORE JSON serialization,
 * and guarantees output length never exceeds GitHub's 65,536-character limit.
 */
export function buildGitHubIssueBody(
  event: StreamEvent,
  fallbackFields: string[],
  options?: BuildGitHubIssueBodyOptions
): string {
  return buildGitHubIssueBodyResult(event, fallbackFields, options).body;
}

/**
 * Extracts the LAST embedded integrity marker in linear O(n) time
 * (immune to ReDoS and spoofed markers inside payload previews).
 */
export function parseGitHubEmbeddedMeta(body: string): GitHubEmbeddedMeta | null {
  let lastJson: string | null = null;
  let cursor = 0;
  let end = -1;

  while (cursor < body.length) {
    const start = body.indexOf('<!--', cursor);
    if (start === -1) break;
    if (end < start + 4) {
      end = body.indexOf('-->', start + 4);
      if (end === -1) break;
    }

    const nextOpen = body.indexOf('<!--', start + 4);
    if (nextOpen !== -1 && nextOpen < end) {
      cursor = nextOpen;
      continue;
    }

    const inner = body.slice(start + 4, end).trim();
    if (inner.startsWith(EMBEDDED_MARKER_PREFIX)) {
      const rest = inner.slice(EMBEDDED_MARKER_PREFIX.length);
      if (rest.length > 0 && /\s/.test(rest[0]!)) {
        const candidate = rest.trim();
        if (candidate.startsWith('{') && candidate.endsWith('}')) {
          lastJson = candidate;
        }
      }
    }
    cursor = end + 3;
  }

  if (!lastJson) return null;
  try {
    return JSON.parse(lastJson) as GitHubEmbeddedMeta;
  } catch {
    return null;
  }
}

export function labelsForGitHubEvent(event: StreamEvent): string[] {
  const labels = new Set<string>(['n1:stream']);
  if (event.type.startsWith('lesson.')) labels.add('n1:lesson');
  if (event.type === 'decision.recorded') labels.add('n1:decision');
  if (event.type.startsWith('directive.')) labels.add('n1:directive');
  if (event.type === 'exec.crashed' || event.type === 'exec.failed') labels.add('n1:crash');
  if (event.type.startsWith('issue.')) labels.add('n1:issue');
  if (event.type.startsWith('crew.')) labels.add('n1:party-mode');
  if (event.type.startsWith('officer.')) labels.add('n1:evolution');

  const officer = event.payload.ownerOfficer ?? event.payload.officer ?? event.payload.issuedBy;
  if (officer === 'engineering' || officer === 'security' || officer === 'bridge') {
    labels.add(`n1:officer:${officer}`);
  }
  return Array.from(labels);
}

/**
 * Builds GraphQL queries covering Repository, Organization, and User scopes for GitHub Projects v2.
 */
export function buildGitHubProjectV2LookupQueries(owner: string, repo: string, number: number) {
  return [
    {
      scope: 'repository' as const,
      query: `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { projectV2(number: $number) { id } } }`,
      variables: { owner, repo, number }
    },
    {
      scope: 'organization' as const,
      query: `query($owner: String!, $number: Int!) { organization(login: $owner) { projectV2(number: $number) { id } } }`,
      variables: { owner, number }
    },
    {
      scope: 'user' as const,
      query: `query($owner: String!, $number: Int!) { user(login: $owner) { projectV2(number: $number) { id } } }`,
      variables: { owner, number }
    }
  ];
}

function isGitHubBodyTooLongError(err: unknown): boolean {
  if (err instanceof GitHubApiError && err.status === 422) {
    return /body.*too long|maximum is 65536|too large|length/i.test(err.responseText);
  }
  return false;
}

/**
 * GitHub Issues + Labels + Milestones + Comments + Projects v2 persistence adapter.
 * Defaults to `issueSyncMode: 'issues-only'` so only Scrum / issue-tracking items (`issue.*`)
 * are mirrored to GitHub Issues while raw stream events persist natively in Git (`refs/numberone/stream`).
 */
export class GitHubPersistenceAdapter implements PersistenceAdapter {
  public readonly backend = 'github' as const;
  public readonly name: string;
  public readonly issueSyncMode: GitHubIssueSyncMode;
  private readonly config: GitHubAdapterConfig;
  private readonly apiBaseUrl: string;
  private readonly repoBasePath: string;
  private taxonomyReady = false;
  private availableLabels = new Set<string>();
  private milestoneCache = new Map<string, number>();
  private ghCliTokenChecked = false;
  private ghCliTokenCache: string | null = null;

  constructor(config: GitHubAdapterConfig) {
    this.config = config;
    this.apiBaseUrl = stripTrailingSlashes(config.apiBaseUrl ?? 'https://api.github.com');
    this.issueSyncMode = config.issueSyncMode ?? 'issues-only';
    this.name = `github:${config.owner}/${config.repo}`;
    if (
      config.enabled &&
      (!isSafeGitHubSegment(config.owner) || !isSafeGitHubSegment(config.repo))
    ) {
      throw new Error(`Invalid GitHub owner/repo: "${config.owner}/${config.repo}"`);
    }
    this.repoBasePath = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  }

  public isConfigured(): boolean {
    return Boolean(this.config.enabled && this.config.owner && this.config.repo && this.resolveToken());
  }

  private isTrustedGitHubHost(): boolean {
    return isTrustedHostForAmbientToken(this.apiBaseUrl, [
      (h) => h === 'api.github.com' || h.endsWith('.github.com')
    ]);
  }

  private resolveToken(): string | null {
    if (this.config.token) return this.config.token;
    // Never forward ambient env tokens or `gh auth token` to arbitrary untrusted hosts (SEC-03)
    if (!this.isTrustedGitHubHost()) return null;
    const fromEnv = resolveScopedEnvVar(
      this.config.tokenEnvVar,
      ['GITHUB_', 'GH_'],
      ['GITHUB_TOKEN', 'GH_TOKEN']
    );
    if (fromEnv) return fromEnv;
    if (this.config.useGhCli !== false) {
      if (!this.ghCliTokenChecked) {
        this.ghCliTokenChecked = true;
        try {
          const out = execFileSync('gh', ['auth', 'token'], {
            encoding: 'utf8',
            timeout: 5_000,
            stdio: ['ignore', 'pipe', 'ignore']
          }).trim();
          this.ghCliTokenCache = out || null;
        } catch {
          this.ghCliTokenCache = null;
        }
      }
      if (this.ghCliTokenCache) return this.ghCliTokenCache;
    }
    return null;
  }

  private async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const token = this.resolveToken();
    if (!token) {
      throw new Error(`GitHub token unavailable for ${this.name}`);
    }
    const res = await resilientFetch(`${this.apiBaseUrl}${apiPath}`, {
      method,
      allowPrivateHosts: this.config.allowPrivateHosts,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'numberone-agent/1.0'
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const txt = await readResponseTextBounded(res, 100_000).catch(() => '');
      throw new GitHubApiError(method, apiPath, res.status, txt);
    }
    if (res.status === 204) return undefined as T;
    return await readResponseJsonBounded<T>(res, 5_000_000);
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const data = await this.request<{ data?: T; errors?: Array<{ message: string }> }>(
      'POST',
      '/graphql',
      { query, variables }
    );
    if (data.errors && data.errors.length > 0) {
      throw new Error(`GitHub GraphQL error: ${data.errors.map((e) => e.message).join('; ')}`);
    }
    return data.data as T;
  }

  public async ensureTaxonomy(): Promise<void> {
    if (this.taxonomyReady) return;
    let discoveredOk = false;
    try {
      for (let page = 1; page <= 5; page++) {
        const existing = await this.request<Array<{ name: string }>>(
          'GET',
          `${this.repoBasePath}/labels?per_page=100&page=${page}`
        );
        discoveredOk = true;
        for (const l of existing) {
          this.availableLabels.add(l.name);
        }
        if (existing.length < 100) break;
      }
    } catch {
      // Do not cache taxonomyReady on transient discovery failure
      return;
    }

    const targetLabels =
      this.issueSyncMode === 'issues-only'
        ? GITHUB_LABELS.filter((l) => ISSUE_ONLY_LABEL_NAMES.has(l.name))
        : GITHUB_LABELS;

    for (const label of targetLabels) {
      if (!this.availableLabels.has(label.name)) {
        try {
          const created = await this.request<{ name: string }>('POST', `${this.repoBasePath}/labels`, label);
          if (created?.name) this.availableLabels.add(created.name);
        } catch (err) {
          if (err instanceof Error && err.message.includes('(422)')) {
            this.availableLabels.add(label.name);
          }
        }
      }
    }
    if (discoveredOk) this.taxonomyReady = true;
  }

  private async ensureMilestone(title: string): Promise<number | undefined> {
    if (this.milestoneCache.has(title)) return this.milestoneCache.get(title);
    try {
      for (let page = 1; page <= 5; page++) {
        const milestones = await this.request<Array<{ number: number; title: string }>>(
          'GET',
          `${this.repoBasePath}/milestones?state=all&per_page=100&page=${page}`
        );
        for (const m of milestones) {
          this.milestoneCache.set(m.title, m.number);
        }
        if (this.milestoneCache.has(title)) return this.milestoneCache.get(title);
        if (milestones.length < 100) break;
      }
      const created = await this.request<{ number: number }>('POST', `${this.repoBasePath}/milestones`, {
        title,
        description: `Number One milestone: ${title}`
      });
      this.milestoneCache.set(title, created.number);
      return created.number;
    } catch {
      return undefined;
    }
  }

  private async attachToProjectV2(issueNodeId: string): Promise<void> {
    if (!this.config.projectNumber || !issueNodeId) return;
    const lookups = buildGitHubProjectV2LookupQueries(
      this.config.owner,
      this.config.repo,
      this.config.projectNumber
    );
    let projectId: string | undefined;

    for (const lookup of lookups) {
      try {
        const data = await this.graphql<{
          repository?: { projectV2?: { id: string } };
          organization?: { projectV2?: { id: string } };
          user?: { projectV2?: { id: string } };
        }>(lookup.query, lookup.variables);
        projectId =
          data?.repository?.projectV2?.id ??
          data?.organization?.projectV2?.id ??
          data?.user?.projectV2?.id;
        if (projectId) break;
      } catch {
        // Continue to next owner scope
      }
    }

    if (!projectId) return;
    try {
      await this.graphql(
        `mutation($projectId: ID!, $contentId: ID!) {
          addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
            item { id }
          }
        }`,
        { projectId, contentId: issueNodeId }
      );
    } catch {
      // Optional enrichment if token lacks `project` scope
    }
  }

  private resolveParentEntityKey(event: StreamEvent): string | null {
    const p = event.payload;
    if (typeof p.issueId === 'string') return `issue:${p.issueId}`;
    if (typeof p.partySessionId === 'string') return `party:${p.partySessionId}`;
    if (typeof p.lessonId === 'string') return `lesson:${p.lessonId}`;
    if (typeof p.directiveId === 'string') return `directive:${p.directiveId}`;
    if (event.correlationId) return `corr:${event.correlationId}`;
    return null;
  }

  private storeOverflowPayloadBlob(event: StreamEvent, context: PushEventContext): BlobRef | undefined {
    if (!context.storeFallbackBlob) return undefined;
    try {
      const overflowPayload = JSON.stringify(
        {
          eventId: event.id,
          seq: event.seq,
          type: event.type,
          summary: event.summary,
          affectedPaths: event.affectedPaths,
          payload: event.payload
        },
        null,
        2
      );
      return context.storeFallbackBlob(
        'github-overflow-payload',
        overflowPayload,
        'application/json'
      );
    } catch {
      return undefined;
    }
  }

  private prepareBoundedBody(
    event: StreamEvent,
    baseFallbackFields: string[],
    context: PushEventContext,
    options?: BuildGitHubIssueBodyOptions
  ): { bodyResult: BuildGitHubIssueBodyResult; overflowBlob?: BlobRef } {
    const initial = buildGitHubIssueBodyResult(event, baseFallbackFields, options);
    if (!initial.truncated) {
      return { bodyResult: initial };
    }
    const overflowBlob = this.storeOverflowPayloadBlob(event, context);
    if (!overflowBlob) {
      return { bodyResult: initial };
    }
    const rebuilt = buildGitHubIssueBodyResult(event, initial.fallbackFields, {
      ...options,
      extraFallbackBlobs: [...(options?.extraFallbackBlobs ?? []), overflowBlob]
    });
    return { bodyResult: rebuilt, overflowBlob };
  }

  private async postWithBodyLimitRecovery<T>(
    apiPath: string,
    payloadBuilder: (body: string) => Record<string, unknown>,
    event: StreamEvent,
    baseFallbackFields: string[],
    context: PushEventContext
  ): Promise<{ response: T; fallbackFields: string[] }> {
    const { bodyResult, overflowBlob } = this.prepareBoundedBody(event, baseFallbackFields, context);
    try {
      const response = await this.request<T>('POST', apiPath, payloadBuilder(bodyResult.body));
      return { response, fallbackFields: bodyResult.fallbackFields };
    } catch (err) {
      if (isGitHubBodyTooLongError(err)) {
        const extraBlob = overflowBlob ?? this.storeOverflowPayloadBlob(event, context);
        const compact = buildGitHubIssueBodyResult(
          event,
          [...bodyResult.fallbackFields, 'compactBodyRetry'],
          {
            maxChars: 4_096,
            maxAffectedPaths: 5,
            maxAffectedPathsChars: 512,
            maxPayloadChars: 512,
            maxBlobsListed: 5,
            maxMetaBlobs: 4,
            extraFallbackBlobs: extraBlob ? [extraBlob] : []
          }
        );
        try {
          const response = await this.request<T>('POST', apiPath, payloadBuilder(compact.body));
          return { response, fallbackFields: compact.fallbackFields };
        } catch (retryErr) {
          if (retryErr instanceof GitHubApiError && retryErr.status === 422) {
            throw new PermanentSyncError(retryErr.message, 'oversizedBody', 422);
          }
          throw retryErr;
        }
      }
      if (err instanceof GitHubApiError && err.status === 422) {
        throw new PermanentSyncError(err.message, 'githubValidation422', 422);
      }
      throw err;
    }
  }

  public async pushEvent(event: StreamEvent, context: PushEventContext): Promise<PushEventOutcome> {
    // Check issue sync filter BEFORE calling ensureTaxonomy() so non-issue stream events
    // make zero GitHub API calls and never pollute Issues or Labels.
    const filterDecision = shouldSyncEventToGitHubIssues(event, this.issueSyncMode);
    if (!filterDecision.sync) {
      const localFallbackFields =
        event.type === 'workspace.snapshot' ||
        event.type.startsWith('fs.') ||
        event.type === 'exec.started' ||
        event.type.startsWith('sync.')
          ? ['fullEvent', 'rawDiffs', 'blobs']
          : ['fullEvent'];
      return {
        synced: false,
        fallbackFields: localFallbackFields,
        skippedReason: filterDecision.reason
      };
    }

    await this.ensureTaxonomy();

    const baseFallbackFields: string[] = [];
    if (event.blobs.length > 0) baseFallbackFields.push('blobs');

    const entityKey = this.resolveParentEntityKey(event);
    const existingEntityRef = entityKey ? context.ledger.entities[entityKey]?.[this.backend] : undefined;

    if (
      existingEntityRef &&
      (event.type === 'issue.updated' ||
        event.type === 'issue.resolved' ||
        event.type === 'issue.reopened' ||
        event.type === 'crew.opinion' ||
        event.type === 'crew.challenge' ||
        event.type === 'crew.consensus' ||
        event.type === 'crew.veto' ||
        event.type === 'lesson.verified' ||
        event.type === 'lesson.applied' ||
        event.type === 'lesson.superseded' ||
        event.type === 'directive.superseded' ||
        event.type === 'chat.thinking')
    ) {
      const rawNum = (existingEntityRef.externalKey ?? existingEntityRef.externalId).replace(/^#/, '').split('#')[0]!;
      if (!SAFE_NUMERIC_ID_RX.test(rawNum)) {
        throw new Error(`Invalid GitHub issue number in sync ledger: "${rawNum}"`);
      }
      const issueNumber = encodeURIComponent(rawNum);
      const { response: comment, fallbackFields } = await this.postWithBodyLimitRecovery<{
        id: number;
        html_url: string;
      }>(
        `${this.repoBasePath}/issues/${issueNumber}/comments`,
        (body) => ({ body }),
        event,
        baseFallbackFields,
        context
      );

      // Best-effort state transition after comment creation so comment ref is never lost on PATCH error
      try {
        if (event.type === 'issue.resolved' || event.type === 'directive.superseded') {
          await this.request('PATCH', `${this.repoBasePath}/issues/${issueNumber}`, { state: 'closed' });
        } else if (event.type === 'issue.reopened') {
          await this.request('PATCH', `${this.repoBasePath}/issues/${issueNumber}`, { state: 'open' });
        }
      } catch {
        // Comment already persisted; preserve ref
      }

      const ref: RemoteRecordRef = {
        backend: 'github',
        externalId: String(comment.id),
        externalKey: `${rawNum}#comment-${comment.id}`,
        entityType: 'issue_comment',
        url: comment.html_url,
        syncedAt: new Date().toISOString(),
        syncedHash: event.hash,
        fallbackFields
      };

      return { synced: true, ref, fallbackFields };
    }

    const milestoneName =
      typeof event.payload.milestone === 'string'
        ? event.payload.milestone
        : event.type.startsWith('crew.')
          ? 'Number One Bridge Crew'
          : event.type.startsWith('lesson.')
            ? 'Institutional Memory'
            : undefined;
    const milestoneNumber = milestoneName ? await this.ensureMilestone(milestoneName) : undefined;

    const desiredLabels = labelsForGitHubEvent(event).filter((l) => this.availableLabels.has(l));
    const title = redactSecrets(`[N1 #${event.seq}] ${event.summary}`).slice(0, 240);

    const { response: created, fallbackFields } = await this.postWithBodyLimitRecovery<{
      id: number;
      node_id?: string;
      number: number;
      html_url: string;
    }>(
      `${this.repoBasePath}/issues`,
      (body) => {
        const payload: Record<string, unknown> = { title, body };
        if (desiredLabels.length > 0) payload.labels = desiredLabels;
        if (milestoneNumber !== undefined) payload.milestone = milestoneNumber;
        return payload;
      },
      event,
      baseFallbackFields,
      context
    );

    if (created.node_id && this.config.projectNumber) {
      await this.attachToProjectV2(created.node_id);
    }

    const ref: RemoteRecordRef = {
      backend: 'github',
      externalId: String(created.id),
      externalKey: String(created.number),
      entityType: 'issue',
      url: created.html_url,
      syncedAt: new Date().toISOString(),
      syncedHash: event.hash,
      fallbackFields
    };

    return {
      synced: true,
      ref,
      entityKey: entityKey ?? `event:${event.id}`,
      fallbackFields
    };
  }

  public async pullExternalEvents(sinceTimestamp?: string, maxPages = 10): Promise<PulledExternalEvent[]> {
    const sinceParam = sinceTimestamp ? `&since=${encodeURIComponent(sinceTimestamp)}` : '';
    const direction = sinceTimestamp ? 'asc' : 'desc';
    const pulled: PulledExternalEvent[] = [];

    for (let page = 1; page <= maxPages; page++) {
      const issues = await this.request<
        Array<{
          id: number;
          number: number;
          title: string;
          body: string | null;
          state: string;
          created_at: string;
          updated_at: string;
          user?: { login: string };
          labels?: Array<{ name: string }>;
          pull_request?: unknown;
        }>
      >(
        'GET',
        `${this.repoBasePath}/issues?state=all&sort=updated&direction=${direction}&per_page=100&page=${page}${sinceParam}`
      );

      for (const issue of issues) {
        if (issue.pull_request) continue;
        const body = issue.body ?? '';
        const meta = parseGitHubEmbeddedMeta(body);

        pulled.push({
          externalId: String(issue.id),
          externalKey: String(issue.number),
          backend: 'github',
          type: issue.state === 'closed' ? 'issue.resolved' : 'issue.opened',
          summary: issue.title,
          actorName: issue.user?.login ?? 'github-user',
          timestamp: issue.updated_at || issue.created_at,
          tags: (issue.labels ?? []).map((l) => l.name),
          payload: {
            issueId: `gh-${issue.number}`,
            githubNumber: issue.number,
            title: issue.title,
            description: body,
            state: issue.state
          },
          embeddedEventId: meta?.eventId
        });
      }

      if (issues.length < 100) break;
    }

    return pulled;
  }

  public async verifyRemoteRef(
    event: StreamEvent,
    ref: RemoteRecordRef
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const rawKey = (ref.externalKey ?? ref.externalId).replace(/^#/, '').split('#')[0]!;
      if (ref.entityType === 'issue') {
        if (!SAFE_NUMERIC_ID_RX.test(rawKey)) {
          return { ok: false, reason: `Invalid GitHub issue number "${rawKey}"` };
        }
        const issue = await this.request<{ id: number; body: string | null }>(
          'GET',
          `${this.repoBasePath}/issues/${encodeURIComponent(rawKey)}`
        );
        const meta = parseGitHubEmbeddedMeta(issue.body ?? '');
        if (!meta || meta.hash !== event.hash) {
          return {
            ok: false,
            reason: `GitHub issue #${rawKey} integrity hash mismatch (expected ${event.hash})`
          };
        }
        return { ok: true };
      }
      if (ref.entityType === 'issue_comment') {
        if (!SAFE_NUMERIC_ID_RX.test(ref.externalId)) {
          return { ok: false, reason: `Invalid GitHub comment ID "${ref.externalId}"` };
        }
        const comment = await this.request<{ id: number; body: string | null }>(
          'GET',
          `${this.repoBasePath}/issues/comments/${encodeURIComponent(ref.externalId)}`
        );
        const meta = parseGitHubEmbeddedMeta(comment.body ?? '');
        if (!meta || meta.hash !== event.hash) {
          return {
            ok: false,
            reason: `GitHub comment ${ref.externalId} integrity hash mismatch (expected ${event.hash})`
          };
        }
        return { ok: true };
      }
      if (ref.entityType === 'external_issue') {
        if (!SAFE_NUMERIC_ID_RX.test(rawKey)) {
          return { ok: false, reason: `Invalid GitHub issue number "${rawKey}"` };
        }
        await this.request<{ id: number }>('GET', `${this.repoBasePath}/issues/${encodeURIComponent(rawKey)}`);
        return { ok: true };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
