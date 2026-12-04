import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { hashObject } from './hash.js';
import { StreamStore } from './stream-store.js';
import {
  BridgeBootstrapManifest,
  CategoryDefinition,
  NumberOneConfig,
  StreamRegistrationConfig,
  TenantDefinition
} from './types.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readJsonSafe
} from '../utils/fs-helpers.js';
import { withFileLockSync } from '../utils/lock.js';
import { isSafeRecordKey, redactSecrets } from '../utils/redactor.js';

export const BRIDGE_BOOTSTRAP_CONTRACT = 'numberone-bridge-bootstrap/v1' as const;
export const DEFAULT_TENANT_SLUG = 'default';
export const DEFAULT_TENANT_NAME = 'Default Tenant';
export const DEFAULT_CATEGORY_SLUG = 'general';
export const DEFAULT_CATEGORY_NAME = 'General';
export const DEFAULT_CATEGORY_DESCRIPTION = 'Default workspace stream category';

/**
 * Exact parity with `SlugSchema` in `@shadow-software-platform/numberone-bridge`.
 */
export const BridgeSlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/, 'Slug must be lowercase alphanumeric with . _ or -');

/**
 * Exact parity with `PrincipalIdSchema` in `@shadow-software-platform/numberone-bridge`.
 */
export const BridgePrincipalIdSchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9:._@-]*$/, 'Invalid principal identifier');

export const TenantDefinitionSchema = z.object({
  slug: BridgeSlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: BridgePrincipalIdSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional()
});

export const CategoryDefinitionSchema = z.object({
  slug: BridgeSlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: BridgePrincipalIdSchema.optional(),
  tags: z.array(z.string().min(1).max(40)).max(16).default([]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional()
});

export const StreamRegistrationConfigSchema = z.object({
  slug: BridgeSlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: BridgePrincipalIdSchema,
  primaryCategory: BridgeSlugSchema,
  categories: z.array(BridgeSlugSchema).min(1).max(32),
  defaultBranch: z.string().min(1).max(80).default('main'),
  remoteUrl: z.string().url().optional(),
  tags: z.array(z.string().min(1).max(40)).max(24).default([])
});

export const BridgeBootstrapManifestSchema = z.object({
  schemaVersion: z.literal(1),
  contract: z.literal(BRIDGE_BOOTSTRAP_CONTRACT),
  generatedAt: z.string().min(1),
  manifestDigest: z.string().length(64),
  workspace: z.object({
    workspaceId: z.string().min(2).max(120),
    workspaceName: z.string().min(1).max(120),
    workspaceRoot: z.string().min(1),
    eventsDir: z.string().min(1),
    headPath: z.string().min(1),
    configPath: z.string().min(1)
  }),
  tenant: TenantDefinitionSchema,
  categories: z.array(CategoryDefinitionSchema).min(1).max(64),
  stream: StreamRegistrationConfigSchema.extend({
    workspaceId: z.string().min(2).max(120)
  }),
  bridgeBootstrap: z.object({
    autoCreateTenant: z.boolean(),
    autoCreateGroups: z.boolean(),
    autoRegisterRepo: z.boolean(),
    bridgeUrl: z.string().nullable(),
    tenant: z.object({
      slug: BridgeSlugSchema,
      name: z.string().min(2).max(120),
      description: z.string().max(500),
      ownerId: BridgePrincipalIdSchema
    }),
    groups: z
      .array(
        z.object({
          slug: BridgeSlugSchema,
          name: z.string().min(2).max(120),
          description: z.string().max(500),
          ownerId: BridgePrincipalIdSchema
        })
      )
      .min(1)
      .max(64),
    repo: z.object({
      groupSlug: BridgeSlugSchema,
      slug: BridgeSlugSchema,
      name: z.string().min(2).max(120),
      description: z.string().max(500),
      ownerId: BridgePrincipalIdSchema,
      workspaceId: z.string().min(2).max(120),
      defaultBranch: z.string().min(1).max(80),
      remoteUrl: z.string().url().optional(),
      tags: z.array(z.string().min(1).max(40)).max(24)
    })
  })
});

export const ProfileTenantEntrySchema = z.object({
  tenant: TenantDefinitionSchema,
  categories: z.array(CategoryDefinitionSchema).min(1).max(64),
  defaultCategory: BridgeSlugSchema.optional(),
  bridgeUrl: z.string().url().optional()
});

export type ProfileTenantEntry = z.infer<typeof ProfileTenantEntrySchema>;

export const UserTenantProfileSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  defaultTenant: BridgeSlugSchema.optional(),
  defaultOwnerId: BridgePrincipalIdSchema.optional(),
  defaultBridgeUrl: z.string().url().optional(),
  tenants: z.record(z.string(), ProfileTenantEntrySchema).default({})
});

export type UserTenantProfile = z.infer<typeof UserTenantProfileSchema>;

export interface CategoryInput {
  slug?: string;
  name?: string;
  description?: string;
  ownerId?: string;
  tags?: string[];
}

export type TenantTopologySource =
  | 'explicit'
  | 'workspace'
  | 'env'
  | 'profile'
  | 'git-remote'
  | 'default';

export interface ResolveTopologyInput {
  workspaceRoot: string;
  workspaceName: string;
  existingConfig?: NumberOneConfig | null;
  tenant?: string;
  tenantName?: string;
  tenantDescription?: string;
  ownerId?: string;
  categories?: Array<string | CategoryInput>;
  assignedCategories?: string[];
  primaryCategory?: string;
  repoSlug?: string;
  repoDescription?: string;
  streamTags?: string[];
  bridgeUrl?: string;
  profileDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedWorkspaceTopology {
  tenant: TenantDefinition;
  categories: CategoryDefinition[];
  stream: StreamRegistrationConfig;
  bridgeUrl?: string;
  source: TenantTopologySource;
}

export interface UpsertProfileTenantInput {
  slug: string;
  name?: string;
  description?: string;
  ownerId?: string;
  categories?: Array<string | CategoryInput>;
  defaultCategory?: string;
  bridgeUrl?: string;
  setAsDefault?: boolean;
}

export interface GitStreamMetadata {
  remoteUrl?: string;
  defaultBranch: string;
  inferredTenantSlug?: string;
  inferredTenantName?: string;
}

function isAsciiLowerAlnum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57)
  );
}

function stripTrailingChar(input: string, ch: string): string {
  let end = input.length;
  while (end > 0 && input[end - 1] === ch) {
    end -= 1;
  }
  return input.slice(0, end);
}

function trimEdgeNonAlnumLower(input: string): string {
  let start = 0;
  while (start < input.length && !isAsciiLowerAlnum(input.charCodeAt(start))) {
    start += 1;
  }
  let end = input.length;
  while (end > start && !isAsciiLowerAlnum(input.charCodeAt(end - 1))) {
    end -= 1;
  }
  return input.slice(start, end);
}

/**
 * Deterministic O(n) slugifier guaranteed to satisfy NumberOne Bridge's `SlugSchema`
 * (`^[a-z0-9][a-z0-9._-]*[a-z0-9]$`, length 2..64).
 */
export function slugifyBridgeSlug(raw: string, fallback = DEFAULT_TENANT_SLUG): string {
  const safeFallback = fallback.length >= 2 ? fallback : DEFAULT_TENANT_SLUG;
  const cleaned = redactSecrets(raw).toLowerCase();
  const out: string[] = [];
  let prevSep = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    const code = ch.charCodeAt(0);
    if (isAsciiLowerAlnum(code)) {
      out.push(ch);
      prevSep = false;
    } else if (ch === '.' || ch === '_' || ch === '-') {
      if (out.length > 0 && !prevSep) {
        out.push(ch);
        prevSep = true;
      }
    } else if (!prevSep && out.length > 0) {
      out.push('-');
      prevSep = true;
    }
  }

  let candidate = trimEdgeNonAlnumLower(out.join(''));
  if (candidate.length > 64) {
    candidate = trimEdgeNonAlnumLower(candidate.slice(0, 64));
  }
  if (candidate.length === 1) {
    candidate = `${candidate}-1`;
  }
  if (candidate.length < 2 || !BridgeSlugSchema.safeParse(candidate).success || !isSafeRecordKey(candidate)) {
    const fb = trimEdgeNonAlnumLower(safeFallback.toLowerCase());
    return BridgeSlugSchema.safeParse(fb).success ? fb : DEFAULT_TENANT_SLUG;
  }
  return candidate;
}

/**
 * Linear-time canonical slug comparison key matching `@shadow-software-platform/numberone-bridge`.
 * Treats `-`, `_`, and `.` separators equivalently so `shadow_corp`, `shadow.corp`, and `shadow-corp`
 * resolve to the exact same canonical key (`shadow-corp`) without creating duplicate tenants/categories/streams.
 */
export function canonicalizeBridgeSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const out: string[] = [];
  let prevDash = false;
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    const code = ch.charCodeAt(0);
    if (isAsciiLowerAlnum(code)) {
      out.push(ch);
      prevDash = false;
    } else if (out.length > 0 && !prevDash) {
      out.push('-');
      prevDash = true;
    }
  }
  return stripTrailingChar(out.join(''), '-');
}

/**
 * Linear-time case- and whitespace-normalized entity display-name comparison key.
 */
export function normalizeEntityNameKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const out: string[] = [];
  let prevSpace = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (!prevSpace) {
        out.push(' ');
        prevSpace = true;
      }
    } else {
      out.push(ch);
      prevSpace = false;
    }
  }
  return out.join('');
}

/**
 * Linear-time canonical remote Git URL key (host + lowercase path, stripping credentials, `.git`, and trailing `/`)
 * matching `@shadow-software-platform/numberone-bridge`'s `normalizeRemoteUrlKey`.
 */
export function normalizeRemoteUrlForMatch(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    let pathname = stripTrailingChar(parsed.pathname.toLowerCase(), '/');
    if (pathname.endsWith('.git')) {
      pathname = stripTrailingChar(pathname.slice(0, -4), '/');
    }
    return host && pathname ? `${host}${pathname}` : '';
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Converts a Bridge slug like `core-platform` into a clean display label (`Core Platform`).
 */
export function titleizeSlug(slug: string): string {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < slug.length; i += 1) {
    const ch = slug[i]!;
    if (ch === '-' || ch === '_' || ch === '.') {
      if (current) {
        parts.push(current[0]!.toUpperCase() + current.slice(1));
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) {
    parts.push(current[0]!.toUpperCase() + current.slice(1));
  }
  const title = parts.join(' ').trim();
  return title.length >= 2 ? title.slice(0, 120) : `${slug} Tenant`.slice(0, 120);
}

export function normalizeDisplayName(raw: string | undefined, fallbackSlug: string): string {
  const cleaned = raw ? redactSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim() : '';
  if (cleaned.length >= 2) {
    return cleaned.slice(0, 120);
  }
  if (cleaned.length === 1) {
    return `${cleaned} (${fallbackSlug})`.slice(0, 120);
  }
  return titleizeSlug(fallbackSlug);
}

export function normalizeDescription(raw: string | undefined): string {
  if (!raw) return '';
  return redactSecrets(raw).replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
}

function detectOsUsername(): string | undefined {
  try {
    const info = os.userInfo();
    return info.username?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalizes a principal / owner identifier to satisfy NumberOne Bridge's `PrincipalIdSchema`
 * (`^[a-zA-Z0-9][a-zA-Z0-9:._@-]*$`, length 2..128).
 * Plain usernames (e.g. `raul`) are prefixed with `user:` (`user:raul`) to match Bridge conventions.
 */
export function normalizePrincipalId(raw?: string): string {
  const fallbackUser = process.env.USER || detectOsUsername() || 'operator';
  const source = redactSecrets((raw ?? '').trim() || fallbackUser);
  const chars: string[] = [];

  for (let i = 0; i < source.length && chars.length < 120; i += 1) {
    const ch = source[i]!;
    const code = ch.charCodeAt(0);
    if (isAsciiAlnum(code) || ch === ':' || ch === '.' || ch === '_' || ch === '@' || ch === '-') {
      chars.push(ch);
    } else if (ch === ' ' || ch === '/' || ch === '\\') {
      chars.push('-');
    }
  }

  let candidate = chars.join('');
  let start = 0;
  while (start < candidate.length && !isAsciiAlnum(candidate.charCodeAt(start))) {
    start += 1;
  }
  candidate = candidate.slice(start);

  if (!candidate) {
    candidate = 'operator';
  }
  if (!candidate.includes(':')) {
    candidate = `user:${candidate}`;
  }
  if (candidate.length > 128) {
    candidate = candidate.slice(0, 128);
  }
  if (candidate.length < 2 || !BridgePrincipalIdSchema.safeParse(candidate).success) {
    return 'user:operator';
  }
  return candidate;
}

/**
 * Sanitizes stream tags to satisfy Bridge's `RegisterRepoInputSchema.tags` (max 24, each 1..40 chars).
 */
export function sanitizeStreamTags(rawTags: string[], maxCount = 24): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of rawTags) {
    const cleaned = redactSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim().toLowerCase();
    if (!cleaned) continue;
    const bounded = cleaned.slice(0, 40);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= maxCount) break;
  }

  return out;
}

/**
 * Normalizes an optional Bridge HTTP(S) URL for manifest metadata, stripping any embedded credentials.
 */
export function normalizeBridgeUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Bridge URL must use http:// or https:// (received: "${trimmed}")`);
    }
    parsed.username = '';
    parsed.password = '';
    return stripTrailingChar(parsed.toString(), '/');
  } catch (err) {
    throw new Error(
      `Invalid Number One Bridge URL "${redactSecrets(trimmed)}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Parses a category specification from either a structured object or shorthand string:
 *  - `"core-platform"` -> slug `core-platform`, name `Core Platform`
 *  - `"Core Platform"` -> slug `core-platform`, name `Core Platform`
 *  - `"core-platform:Core Platform"` -> slug `core-platform`, name `Core Platform`
 *  - `"core-platform:Core Platform:Shared runtime services"` -> slug, name, description
 */
export function parseCategoryInput(
  input: string | CategoryInput,
  defaultOwnerId?: string
): CategoryDefinition {
  const now = new Date().toISOString();
  if (typeof input === 'string') {
    const trimmed = redactSecrets(input).trim();
    const firstColon = trimmed.indexOf(':');
    let rawSlug = trimmed;
    let rawName: string | undefined;
    let rawDesc = '';

    if (firstColon !== -1) {
      rawSlug = trimmed.slice(0, firstColon).trim();
      const rest = trimmed.slice(firstColon + 1);
      const secondColon = rest.indexOf(':');
      if (secondColon !== -1) {
        rawName = rest.slice(0, secondColon).trim();
        rawDesc = rest.slice(secondColon + 1).trim();
      } else {
        rawName = rest.trim();
      }
    } else if (trimmed.length >= 2 && /[A-Z\s&/]/.test(trimmed)) {
      rawName = trimmed;
    }

    const slug = slugifyBridgeSlug(rawSlug || rawName || DEFAULT_CATEGORY_SLUG, DEFAULT_CATEGORY_SLUG);
    const name = normalizeDisplayName(rawName, slug);
    const description = normalizeDescription(rawDesc);
    const ownerId = defaultOwnerId ? normalizePrincipalId(defaultOwnerId) : undefined;
    return CategoryDefinitionSchema.parse({
      slug,
      name,
      description,
      ownerId,
      tags: sanitizeStreamTags([slug], 16),
      createdAt: now,
      updatedAt: now
    });
  }

  const slug = slugifyBridgeSlug(
    input.slug ?? input.name ?? DEFAULT_CATEGORY_SLUG,
    DEFAULT_CATEGORY_SLUG
  );
  const name = normalizeDisplayName(input.name, slug);
  const description = normalizeDescription(input.description);
  const ownerId =
    input.ownerId !== undefined
      ? normalizePrincipalId(input.ownerId)
      : defaultOwnerId
        ? normalizePrincipalId(defaultOwnerId)
        : undefined;
  const tags = sanitizeStreamTags([slug, ...(input.tags ?? [])], 16);

  return CategoryDefinitionSchema.parse({
    slug,
    name,
    description,
    ownerId,
    tags,
    createdAt: now,
    updatedAt: now
  });
}

function mergeCategoryLists(
  base: CategoryDefinition[],
  additions: CategoryDefinition[],
  defaultOwnerId: string
): CategoryDefinition[] {
  const bySlug = new Map<string, CategoryDefinition>();
  const order: string[] = [];

  const upsert = (cat: CategoryDefinition, preferIncoming: boolean) => {
    const existing = bySlug.get(cat.slug);
    if (!existing) {
      bySlug.set(cat.slug, {
        ...cat,
        ownerId: cat.ownerId ?? defaultOwnerId,
        tags: sanitizeStreamTags([cat.slug, ...cat.tags], 16)
      });
      order.push(cat.slug);
      return;
    }
    const mergedTags = sanitizeStreamTags([cat.slug, ...existing.tags, ...cat.tags], 16);
    bySlug.set(cat.slug, {
      slug: cat.slug,
      name: preferIncoming && cat.name ? cat.name : existing.name,
      description: preferIncoming && cat.description ? cat.description : existing.description,
      ownerId: (preferIncoming ? cat.ownerId : existing.ownerId) ?? existing.ownerId ?? cat.ownerId ?? defaultOwnerId,
      tags: mergedTags,
      createdAt: existing.createdAt ?? cat.createdAt,
      updatedAt: cat.updatedAt ?? existing.updatedAt
    });
  };

  for (const cat of base) upsert(cat, false);
  for (const cat of additions) upsert(cat, true);

  return order.map((slug) => bySlug.get(slug)!);
}

function parseGitRemoteUrl(rawUrl: string): { remoteUrl: string; orgName?: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Handle SCP-style SSH remotes like git@github.com:Shadow-Software-Platform/numberone.git
  const atIdx = trimmed.indexOf('@');
  const colonIdx = atIdx !== -1 ? trimmed.indexOf(':', atIdx + 1) : -1;
  let normalizedUrl: string | null = null;
  if (
    atIdx > 0 &&
    colonIdx > atIdx + 1 &&
    !trimmed.includes('://') &&
    !trimmed.includes(' ')
  ) {
    const host = trimmed.slice(atIdx + 1, colonIdx).trim();
    let repoPath = trimmed.slice(colonIdx + 1).trim();
    if (repoPath.endsWith('.git')) {
      repoPath = repoPath.slice(0, -4);
    }
    while (repoPath.startsWith('/')) {
      repoPath = repoPath.slice(1);
    }
    if (host && repoPath) {
      normalizedUrl = `https://${host}/${repoPath}`;
    }
  } else if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    normalizedUrl = trimmed;
  } else if (trimmed.startsWith('ssh://')) {
    try {
      const sshParsed = new URL(trimmed);
      let repoPath = sshParsed.pathname;
      if (repoPath.endsWith('.git')) repoPath = repoPath.slice(0, -4);
      if (sshParsed.hostname && repoPath.length > 1) {
        normalizedUrl = `https://${sshParsed.hostname}${repoPath}`;
      }
    } catch {
      return null;
    }
  }

  if (!normalizedUrl) return null;

  try {
    const parsed = new URL(normalizedUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    if (parsed.pathname.endsWith('.git')) {
      parsed.pathname = parsed.pathname.slice(0, -4);
    }
    const cleanUrl = stripTrailingChar(parsed.toString(), '/');
    const segments = parsed.pathname.split('/').filter(Boolean);
    const orgName = segments.length >= 2 ? segments[0] : undefined;
    return { remoteUrl: cleanUrl, orgName };
  } catch {
    return null;
  }
}

function runGitSafe(workspaceRoot: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Safely inspects a workspace's own Git repository (refusing to inherit a parent repo's
 * remote URL for unrelated nested folders) and extracts credential-free remote URL,
 * default branch, and optional organization-derived tenant hint.
 */
export function detectGitStreamMetadata(workspaceRoot: string): GitStreamMetadata {
  const resolvedRoot = path.resolve(workspaceRoot);
  const topLevel = runGitSafe(resolvedRoot, ['rev-parse', '--show-toplevel']);
  if (!topLevel) {
    return { defaultBranch: 'main' };
  }

  let sameRepo = false;
  try {
    sameRepo = fs.realpathSync(topLevel) === fs.realpathSync(resolvedRoot);
  } catch {
    sameRepo = path.resolve(topLevel) === resolvedRoot;
  }
  if (!sameRepo) {
    return { defaultBranch: 'main' };
  }

  const branchRaw =
    runGitSafe(resolvedRoot, ['symbolic-ref', '--short', 'HEAD']) ??
    runGitSafe(resolvedRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const defaultBranch =
    branchRaw && branchRaw !== 'HEAD' ? branchRaw.slice(0, 80) : 'main';

  const originRaw = runGitSafe(resolvedRoot, ['remote', 'get-url', 'origin']);
  if (!originRaw) {
    return { defaultBranch };
  }

  const parsedRemote = parseGitRemoteUrl(originRaw);
  if (!parsedRemote) {
    return { defaultBranch };
  }

  const inferredTenantName = parsedRemote.orgName
    ? normalizeDisplayName(parsedRemote.orgName, slugifyBridgeSlug(parsedRemote.orgName))
    : undefined;
  const inferredTenantSlug = parsedRemote.orgName
    ? slugifyBridgeSlug(parsedRemote.orgName)
    : undefined;

  return {
    remoteUrl: parsedRemote.remoteUrl,
    defaultBranch,
    inferredTenantSlug,
    inferredTenantName
  };
}

function tryResolveProfileDir(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = overrideDir?.trim() || env.N1_PROFILE_DIR?.trim();
  if (raw) {
    return path.resolve(raw);
  }
  try {
    const home = os.homedir();
    return home ? path.join(home, '.numberone') : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the user-level Number One profile directory (`~/.numberone` by default,
 * overridable via `N1_PROFILE_DIR` or explicit `overrideDir`).
 */
export function resolveProfileDir(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const resolved = tryResolveProfileDir(overrideDir, env);
  if (!resolved) {
    throw new Error(
      'Unable to resolve user home directory for Number One profile. Set N1_PROFILE_DIR to an explicit private directory.'
    );
  }
  return resolved;
}

export function getUserProfilePath(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveProfileDir(overrideDir, env), 'profile.json');
}

function createEmptyUserProfile(): UserTenantProfile {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    tenants: {}
  };
}

/**
 * Safely reads `~/.numberone/profile.json` without creating any files if absent.
 */
export function readUserTenantProfile(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): UserTenantProfile {
  const dir = tryResolveProfileDir(overrideDir, env);
  if (!dir) {
    return createEmptyUserProfile();
  }
  const profilePath = path.join(dir, 'profile.json');
  const raw = readJsonSafe<unknown>(profilePath, 512_000, dir);
  if (!raw) {
    return createEmptyUserProfile();
  }
  const parsed = UserTenantProfileSchema.safeParse(raw);
  if (!parsed.success) {
    return createEmptyUserProfile();
  }
  const cleanTenants: Record<string, ProfileTenantEntry> = {};
  for (const [k, v] of Object.entries(parsed.data.tenants)) {
    if (isSafeRecordKey(k) && BridgeSlugSchema.safeParse(k).success) {
      cleanTenants[k] = v;
    }
  }
  return {
    ...parsed.data,
    tenants: cleanTenants
  };
}

function writeUserTenantProfileLocked(dir: string, profile: UserTenantProfile): UserTenantProfile {
  ensureDir(dir, 0o700);
  const profilePath = path.join(dir, 'profile.json');
  if (!isWritablePathConfinedToRoot(dir, profilePath)) {
    throw new Error(`Refusing to write user profile outside profile directory: ${profilePath}`);
  }
  const validated = UserTenantProfileSchema.parse({
    ...profile,
    updatedAt: new Date().toISOString()
  });
  atomicWriteJsonSync(profilePath, validated, 0o600);
  return validated;
}

function withUserProfileLock<T>(
  overrideDir: string | undefined,
  env: NodeJS.ProcessEnv,
  fn: (dir: string, current: UserTenantProfile) => T
): T {
  const dir = resolveProfileDir(overrideDir, env);
  ensureDir(dir, 0o700);
  const lockPath = path.join(dir, '.profile.lock');
  if (!isWritablePathConfinedToRoot(dir, lockPath)) {
    throw new Error(`Refusing to acquire profile lock outside profile directory: ${lockPath}`);
  }
  return withFileLockSync(lockPath, () => {
    const current = readUserTenantProfile(dir, env);
    return fn(dir, current);
  });
}

/**
 * Creates or updates a reusable Tenant + Categories definition in `~/.numberone/profile.json`
 * so every newly initialized repository can inherit the tenant seamlessly without re-configuring it.
 */
export function upsertProfileTenant(
  input: UpsertProfileTenantInput,
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): { profile: UserTenantProfile; entry: ProfileTenantEntry } {
  const env = options.env ?? process.env;
  return withUserProfileLock(options.profileDir, env, (dir, current) => {
    const slug = slugifyBridgeSlug(input.slug, DEFAULT_TENANT_SLUG);
    const existing = Object.prototype.hasOwnProperty.call(current.tenants, slug)
      ? current.tenants[slug]
      : undefined;
    const now = new Date().toISOString();

    const ownerId = normalizePrincipalId(
      input.ownerId ?? existing?.tenant.ownerId ?? current.defaultOwnerId ?? env.N1_OWNER
    );
    const name = input.name
      ? normalizeDisplayName(input.name, slug)
      : existing?.tenant.name ?? normalizeDisplayName(undefined, slug);
    const description =
      input.description !== undefined
        ? normalizeDescription(input.description)
        : existing?.tenant.description ?? '';

    const tenant: TenantDefinition = TenantDefinitionSchema.parse({
      slug,
      name,
      description,
      ownerId,
      createdAt: existing?.tenant.createdAt ?? now,
      updatedAt: now
    });

    const parsedIncoming = (input.categories ?? []).map((c) => parseCategoryInput(c, ownerId));
    let categories = mergeCategoryLists(existing?.categories ?? [], parsedIncoming, ownerId);
    if (categories.length === 0) {
      categories = [
        parseCategoryInput(
          {
            slug: DEFAULT_CATEGORY_SLUG,
            name: DEFAULT_CATEGORY_NAME,
            description: DEFAULT_CATEGORY_DESCRIPTION,
            ownerId
          },
          ownerId
        )
      ];
    }

    let defaultCategory = existing?.defaultCategory ?? categories[0]!.slug;
    if (input.defaultCategory) {
      const targetSlug = slugifyBridgeSlug(input.defaultCategory, DEFAULT_CATEGORY_SLUG);
      if (!categories.some((c) => c.slug === targetSlug)) {
        categories = mergeCategoryLists(
          categories,
          [parseCategoryInput(input.defaultCategory, ownerId)],
          ownerId
        );
      }
      defaultCategory = targetSlug;
    } else if (!categories.some((c) => c.slug === defaultCategory)) {
      defaultCategory = categories[0]!.slug;
    }

    const bridgeUrl =
      input.bridgeUrl !== undefined
        ? normalizeBridgeUrl(input.bridgeUrl)
        : existing?.bridgeUrl;

    const entry: ProfileTenantEntry = ProfileTenantEntrySchema.parse({
      tenant,
      categories,
      defaultCategory,
      ...(bridgeUrl ? { bridgeUrl } : {})
    });

    const nextTenants = {
      ...current.tenants,
      [slug]: entry
    };

    const nextProfile: UserTenantProfile = {
      schemaVersion: 1,
      updatedAt: now,
      defaultTenant: input.setAsDefault || !current.defaultTenant ? slug : current.defaultTenant,
      defaultOwnerId: input.setAsDefault || !current.defaultOwnerId ? ownerId : current.defaultOwnerId,
      defaultBridgeUrl:
        (input.setAsDefault && bridgeUrl) || current.defaultBridgeUrl || bridgeUrl || undefined,
      tenants: nextTenants
    };

    const saved = writeUserTenantProfileLocked(dir, nextProfile);
    return { profile: saved, entry };
  });
}

export function addProfileCategory(
  tenantSlug: string,
  category: string | CategoryInput,
  options: { profileDir?: string; setAsDefault?: boolean; env?: NodeJS.ProcessEnv } = {}
): { profile: UserTenantProfile; entry: ProfileTenantEntry; category: CategoryDefinition } {
  const env = options.env ?? process.env;
  return withUserProfileLock(options.profileDir, env, (dir, current) => {
    const slug = slugifyBridgeSlug(tenantSlug, DEFAULT_TENANT_SLUG);
    const existing = Object.prototype.hasOwnProperty.call(current.tenants, slug)
      ? current.tenants[slug]
      : undefined;
    if (!existing) {
      throw new Error(`Tenant "${slug}" does not exist in user profile (${path.join(dir, 'profile.json')}).`);
    }
    const parsedCat = parseCategoryInput(category, existing.tenant.ownerId);
    const merged = mergeCategoryLists(existing.categories, [parsedCat], existing.tenant.ownerId);
    const updatedEntry: ProfileTenantEntry = ProfileTenantEntrySchema.parse({
      ...existing,
      categories: merged,
      defaultCategory: options.setAsDefault ? parsedCat.slug : existing.defaultCategory ?? merged[0]!.slug
    });
    const nextProfile: UserTenantProfile = {
      ...current,
      tenants: {
        ...current.tenants,
        [slug]: updatedEntry
      }
    };
    const saved = writeUserTenantProfileLocked(dir, nextProfile);
    return {
      profile: saved,
      entry: updatedEntry,
      category: merged.find((c) => c.slug === parsedCat.slug)!
    };
  });
}

export function removeProfileCategory(
  tenantSlug: string,
  categorySlug: string,
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): { profile: UserTenantProfile; entry: ProfileTenantEntry } {
  const env = options.env ?? process.env;
  return withUserProfileLock(options.profileDir, env, (dir, current) => {
    const slug = slugifyBridgeSlug(tenantSlug, DEFAULT_TENANT_SLUG);
    const existing = Object.prototype.hasOwnProperty.call(current.tenants, slug)
      ? current.tenants[slug]
      : undefined;
    if (!existing) {
      throw new Error(`Tenant "${slug}" does not exist in user profile.`);
    }
    const target = slugifyBridgeSlug(categorySlug, DEFAULT_CATEGORY_SLUG);
    const remaining = existing.categories.filter((c) => c.slug !== target);
    if (remaining.length === existing.categories.length) {
      throw new Error(`Category "${target}" not found in profile tenant "${slug}".`);
    }
    if (remaining.length === 0) {
      throw new Error(`Cannot remove the last remaining category "${target}" from tenant "${slug}".`);
    }
    const updatedEntry: ProfileTenantEntry = ProfileTenantEntrySchema.parse({
      ...existing,
      categories: remaining,
      defaultCategory:
        existing.defaultCategory === target ? remaining[0]!.slug : existing.defaultCategory
    });
    const nextProfile: UserTenantProfile = {
      ...current,
      tenants: {
        ...current.tenants,
        [slug]: updatedEntry
      }
    };
    const saved = writeUserTenantProfileLocked(dir, nextProfile);
    return { profile: saved, entry: updatedEntry };
  });
}

export function setProfileDefaultTenant(
  tenantSlug: string,
  options: { profileDir?: string; env?: NodeJS.ProcessEnv } = {}
): UserTenantProfile {
  const env = options.env ?? process.env;
  return withUserProfileLock(options.profileDir, env, (dir, current) => {
    const slug = slugifyBridgeSlug(tenantSlug, DEFAULT_TENANT_SLUG);
    if (!Object.prototype.hasOwnProperty.call(current.tenants, slug)) {
      throw new Error(
        `Tenant "${slug}" not found in profile. Create it first with \`n1 tenant create ${slug}\`.`
      );
    }
    return writeUserTenantProfileLocked(dir, {
      ...current,
      defaultTenant: slug
    });
  });
}

export function listProfileTenants(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): {
  profilePath: string;
  defaultTenant?: string;
  defaultOwnerId?: string;
  defaultBridgeUrl?: string;
  tenants: ProfileTenantEntry[];
} {
  const profile = readUserTenantProfile(overrideDir, env);
  const tenants = Object.values(profile.tenants).sort((a, b) =>
    a.tenant.slug.localeCompare(b.tenant.slug)
  );
  const resolvedDir = tryResolveProfileDir(overrideDir, env);
  return {
    profilePath: resolvedDir ? path.join(resolvedDir, 'profile.json') : '(unset — set N1_PROFILE_DIR)',
    defaultTenant: profile.defaultTenant,
    defaultOwnerId: profile.defaultOwnerId,
    defaultBridgeUrl: profile.defaultBridgeUrl,
    tenants
  };
}

function splitCommaCategories(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Deterministic topology resolver that produces a NumberOne Bridge-compatible Tenant,
 * Categories (Bridge Groups), and Stream registration config during initialization or reconfiguration.
 *
 * Resolution precedence:
 *   1. Explicit CLI / API arguments
 *   2. Existing workspace `.numberone/config.json` (preserves established topology on re-attach)
 *   3. Environment variables (`N1_TENANT`, `N1_CATEGORIES`, `N1_OWNER`, `N1_BRIDGE_URL`, ...)
 *   4. User-level profile (`~/.numberone/profile.json`)
 *   5. Git remote organization inference (credential-free)
 *   6. Deterministic zero-config default (`default` / `general`)
 */
export function resolveWorkspaceTopology(input: ResolveTopologyInput): ResolvedWorkspaceTopology {
  const env = input.env ?? process.env;
  const profile = readUserTenantProfile(input.profileDir, env);
  const existing = input.existingConfig ?? null;
  const gitMeta = detectGitStreamMetadata(input.workspaceRoot);

  const envTenant = env.N1_TENANT?.trim() || undefined;
  const envTenantName = env.N1_TENANT_NAME?.trim() || undefined;
  const envTenantDesc = env.N1_TENANT_DESCRIPTION?.trim() || undefined;
  const envOwner = env.N1_OWNER?.trim() || undefined;
  const envCategories = splitCommaCategories(env.N1_CATEGORIES);
  const envPrimaryCategory = env.N1_PRIMARY_CATEGORY?.trim() || undefined;
  const envBridgeUrl = env.N1_BRIDGE_URL?.trim() || undefined;

  let rawTenantInput: string | undefined;
  let source: TenantTopologySource;

  if (input.tenant?.trim()) {
    rawTenantInput = input.tenant.trim();
    source = 'explicit';
  } else if (existing?.tenant?.slug) {
    rawTenantInput = existing.tenant.slug;
    source = 'workspace';
  } else if (envTenant) {
    rawTenantInput = envTenant;
    source = 'env';
  } else if (profile.defaultTenant && Object.prototype.hasOwnProperty.call(profile.tenants, profile.defaultTenant)) {
    rawTenantInput = profile.defaultTenant;
    source = 'profile';
  } else if (gitMeta.inferredTenantSlug) {
    rawTenantInput = gitMeta.inferredTenantSlug;
    source = 'git-remote';
  } else {
    rawTenantInput = DEFAULT_TENANT_SLUG;
    source = 'default';
  }

  const tenantSlug = slugifyBridgeSlug(rawTenantInput, DEFAULT_TENANT_SLUG);
  const matchedProfileEntry = Object.prototype.hasOwnProperty.call(profile.tenants, tenantSlug)
    ? profile.tenants[tenantSlug]
    : undefined;
  const sameExistingTenant = existing?.tenant?.slug === tenantSlug;

  const ownerId = normalizePrincipalId(
    input.ownerId ??
      (sameExistingTenant ? existing?.tenant?.ownerId : undefined) ??
      envOwner ??
      matchedProfileEntry?.tenant.ownerId ??
      profile.defaultOwnerId
  );

  const rawTenantNameFromInput =
    input.tenantName ??
    (input.tenant && /[A-Z\s&/]/.test(input.tenant.trim()) ? input.tenant.trim() : undefined);

  const tenantName = normalizeDisplayName(
    rawTenantNameFromInput ??
      (sameExistingTenant ? existing?.tenant?.name : undefined) ??
      envTenantName ??
      matchedProfileEntry?.tenant.name ??
      (source === 'git-remote' ? gitMeta.inferredTenantName : undefined) ??
      (tenantSlug === DEFAULT_TENANT_SLUG ? DEFAULT_TENANT_NAME : undefined),
    tenantSlug
  );

  const tenantDescription = normalizeDescription(
    input.tenantDescription ??
      (sameExistingTenant ? existing?.tenant?.description : undefined) ??
      envTenantDesc ??
      matchedProfileEntry?.tenant.description ??
      ''
  );

  const now = new Date().toISOString();
  const tenant: TenantDefinition = TenantDefinitionSchema.parse({
    slug: tenantSlug,
    name: tenantName,
    description: tenantDescription,
    ownerId,
    createdAt: (sameExistingTenant ? existing?.tenant?.createdAt : undefined) ?? matchedProfileEntry?.tenant.createdAt ?? now,
    updatedAt: now
  });

  // Collect categories from profile + existing workspace + env + explicit input
  let categories: CategoryDefinition[] = [];
  if (matchedProfileEntry?.categories?.length) {
    categories = mergeCategoryLists(categories, matchedProfileEntry.categories, ownerId);
  }
  if (sameExistingTenant && existing?.categories?.length) {
    categories = mergeCategoryLists(categories, existing.categories, ownerId);
  }
  if (
    envCategories.length > 0 &&
    !(input.categories && input.categories.length > 0) &&
    !(sameExistingTenant && existing?.categories?.length)
  ) {
    const parsedEnvCats = envCategories.map((c) => parseCategoryInput(c, ownerId));
    categories = mergeCategoryLists(categories, parsedEnvCats, ownerId);
  }
  if (input.categories && input.categories.length > 0) {
    const parsedExplicitCats = input.categories.map((c) => parseCategoryInput(c, ownerId));
    categories = mergeCategoryLists(categories, parsedExplicitCats, ownerId);
  }
  if (categories.length === 0) {
    categories = [
      parseCategoryInput(
        {
          slug: DEFAULT_CATEGORY_SLUG,
          name: DEFAULT_CATEGORY_NAME,
          description: DEFAULT_CATEGORY_DESCRIPTION,
          ownerId
        },
        ownerId
      )
    ];
  }

  // Resolve primaryCategory (maps directly to the owning Bridge Group for this Repo Stream)
  const explicitFirstCategory =
    input.categories && input.categories.length > 0
      ? parseCategoryInput(input.categories[0]!, ownerId).slug
      : undefined;

  const requestedPrimary =
    input.primaryCategory?.trim() ??
    explicitFirstCategory ??
    (sameExistingTenant ? existing?.stream?.primaryCategory : undefined) ??
    envPrimaryCategory ??
    matchedProfileEntry?.defaultCategory ??
    categories[0]!.slug;

  const primaryCategorySlug = slugifyBridgeSlug(requestedPrimary, categories[0]!.slug);
  if (!categories.some((c) => c.slug === primaryCategorySlug)) {
    categories = mergeCategoryLists(
      categories,
      [parseCategoryInput(requestedPrimary, ownerId)],
      ownerId
    );
  }

  // Order assigned stream categories with primaryCategory first
  const explicitAssignedSlugs =
    input.assignedCategories && input.assignedCategories.length > 0
      ? input.assignedCategories.map((s) => slugifyBridgeSlug(s, primaryCategorySlug))
      : input.categories && input.categories.length > 0
        ? input.categories.map((c) => parseCategoryInput(c, ownerId).slug)
        : sameExistingTenant && existing?.stream?.categories?.length
          ? existing.stream.categories
          : envCategories.length > 0
            ? envCategories.map((c) => parseCategoryInput(c, ownerId).slug)
            : [primaryCategorySlug];

  const assignedCategories = Array.from(
    new Set([primaryCategorySlug, ...explicitAssignedSlugs.filter((s) => categories.some((c) => c.slug === s))])
  ).slice(0, 32);

  const repoSlug = slugifyBridgeSlug(
    input.repoSlug ?? existing?.stream?.slug ?? input.workspaceName,
    'workspace'
  );
  const repoName = normalizeDisplayName(input.workspaceName || existing?.stream?.name, repoSlug);
  const repoDescription = normalizeDescription(
    input.repoDescription ?? existing?.stream?.description ?? ''
  );

  const categoryTagPool: string[] = [];
  for (const catSlug of assignedCategories) {
    const found = categories.find((c) => c.slug === catSlug);
    if (found) {
      categoryTagPool.push(found.slug, ...found.tags);
    }
  }

  const streamTags = sanitizeStreamTags(
    [
      ...assignedCategories,
      `tenant:${tenant.slug}`,
      ...categoryTagPool,
      ...(existing?.stream?.tags ?? []),
      ...(input.streamTags ?? [])
    ],
    24
  );

  const remoteUrl = gitMeta.remoteUrl ?? existing?.stream?.remoteUrl;
  const defaultBranch = gitMeta.defaultBranch || existing?.stream?.defaultBranch || 'main';

  const stream: StreamRegistrationConfig = StreamRegistrationConfigSchema.parse({
    slug: repoSlug,
    name: repoName,
    description: repoDescription,
    ownerId,
    primaryCategory: primaryCategorySlug,
    categories: assignedCategories,
    defaultBranch,
    ...(remoteUrl ? { remoteUrl } : {}),
    tags: streamTags
  });

  const bridgeUrl = normalizeBridgeUrl(
    input.bridgeUrl ??
      existing?.bridge?.remoteUrl ??
      envBridgeUrl ??
      matchedProfileEntry?.bridgeUrl ??
      profile.defaultBridgeUrl
  );

  return {
    tenant,
    categories,
    stream,
    ...(bridgeUrl ? { bridgeUrl } : {}),
    source
  };
}

export function getBridgeManifestPath(store: StreamStore): string {
  return path.join(store.bridgeDir, 'manifest.json');
}

export function computeBridgeManifestDigest(
  manifest: Omit<BridgeBootstrapManifest, 'manifestDigest' | 'generatedAt'>
): string {
  return hashObject(manifest);
}

/**
 * Builds the canonical, self-describing `.numberone/bridge/manifest.json` payload
 * (`numberone-bridge-bootstrap/v1`) that NumberOne Bridge can consume directly to
 * auto-create the Tenant, Groups (categories), and Repo Stream without manual setup.
 */
export function buildBridgeBootstrapManifest(
  store: StreamStore,
  config: NumberOneConfig
): BridgeBootstrapManifest {
  const topology =
    config.tenant && config.categories && config.categories.length > 0 && config.stream
      ? {
          tenant: config.tenant,
          categories: config.categories,
          stream: config.stream,
          bridgeUrl: config.bridge?.remoteUrl
        }
      : resolveWorkspaceTopology({
          workspaceRoot: store.workspaceRoot,
          workspaceName: config.workspaceName,
          existingConfig: config
        });

  const ownerId = normalizePrincipalId(topology.tenant.ownerId);
  const tenantPayload = {
    slug: topology.tenant.slug,
    name: topology.tenant.name,
    description: topology.tenant.description,
    ownerId
  };

  const groupsPayload = topology.categories.map((cat) => ({
    slug: cat.slug,
    name: cat.name,
    description: cat.description,
    ownerId: normalizePrincipalId(cat.ownerId ?? ownerId)
  }));

  const repoPayload = {
    groupSlug: topology.stream.primaryCategory,
    slug: topology.stream.slug,
    name: topology.stream.name,
    description: topology.stream.description,
    ownerId: normalizePrincipalId(topology.stream.ownerId),
    workspaceId: config.workspaceId,
    defaultBranch: topology.stream.defaultBranch,
    ...(topology.stream.remoteUrl ? { remoteUrl: topology.stream.remoteUrl } : {}),
    tags: sanitizeStreamTags(topology.stream.tags, 24)
  };

  const body: Omit<BridgeBootstrapManifest, 'manifestDigest' | 'generatedAt'> = {
    schemaVersion: 1,
    contract: BRIDGE_BOOTSTRAP_CONTRACT,
    workspace: {
      workspaceId: config.workspaceId,
      workspaceName: config.workspaceName,
      workspaceRoot: store.workspaceRoot,
      eventsDir: '.numberone/stream/events',
      headPath: '.numberone/stream/head.json',
      configPath: '.numberone/config.json'
    },
    tenant: topology.tenant,
    categories: topology.categories,
    stream: {
      ...topology.stream,
      workspaceId: config.workspaceId
    },
    bridgeBootstrap: {
      autoCreateTenant: config.bridge?.autoProvision !== false,
      autoCreateGroups: config.bridge?.autoProvision !== false,
      autoRegisterRepo: config.bridge?.autoProvision !== false,
      bridgeUrl: topology.bridgeUrl ?? config.bridge?.remoteUrl ?? null,
      tenant: tenantPayload,
      groups: groupsPayload,
      repo: repoPayload
    }
  };

  const manifestDigest = computeBridgeManifestDigest(body);
  return BridgeBootstrapManifestSchema.parse({
    ...body,
    generatedAt: new Date().toISOString(),
    manifestDigest
  });
}

/**
 * Atomically writes `.numberone/bridge/manifest.json` (`0o600`, symlink-confined).
 */
export function writeBridgeBootstrapManifest(
  store: StreamStore,
  config: NumberOneConfig
): { path: string; manifest: BridgeBootstrapManifest } {
  ensureDir(store.bridgeDir, 0o700);
  const manifestPath = getBridgeManifestPath(store);
  if (!isWritablePathConfinedToRoot(store.bridgeDir, manifestPath)) {
    throw new Error(`Refusing to write Bridge manifest outside .numberone/bridge/: ${manifestPath}`);
  }
  const manifest = buildBridgeBootstrapManifest(store, config);
  atomicWriteJsonSync(manifestPath, manifest, 0o600);
  return { path: manifestPath, manifest };
}

/**
 * Reads and cryptographically verifies `.numberone/bridge/manifest.json` (`manifestDigest`).
 * Returns `null` if absent, malformed, or tampered.
 */
export function readBridgeBootstrapManifest(store: StreamStore): BridgeBootstrapManifest | null {
  const manifestPath = getBridgeManifestPath(store);
  const raw = readJsonSafe<unknown>(manifestPath, 256_000, store.bridgeDir);
  if (!raw) return null;
  const parsed = BridgeBootstrapManifestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { manifestDigest, generatedAt: _generatedAt, ...body } = parsed.data;
  if (computeBridgeManifestDigest(body) !== manifestDigest) {
    return null;
  }
  return parsed.data;
}
