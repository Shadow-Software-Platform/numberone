import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from './hash.js';
import { StreamEvent, WorkspaceProjection } from './types.js';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  isPathConfinedToRoot,
  isWritablePathConfinedToRoot,
  readFileBufferSafe,
  readTextFileSafe,
  walkWorkspaceFiles
} from '../utils/fs-helpers.js';
import { isSafeRecordKey, isSensitiveSecretFile, redactSecrets } from '../utils/redactor.js';

export const WHITEPAPER_CONFIG_REL_PATH = '.numberone/whitepaper.json';
export const DEFAULT_MARKER_PREFIX = 'N1_LIVING_BLOCK';

const MAX_WHITEPAPER_BYTES = 5_000_000;
const MAX_RECEIPT_BYTES = 5_000_000;
const MAX_SEALED_ARTIFACT_BYTES = 64_000_000;
const MAX_SEALED_FILES = 2_000;

const SAFE_ID_RX = /^[A-Za-z0-9_.-]{1,64}$/;

const ReceiptBindingSchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    optional: z.boolean().optional()
  })
]);

const ComputedMetricSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('sum'),
    sources: z.array(z.union([z.string().min(1), z.number()])).min(1)
  }),
  z.object({
    op: z.literal('sub'),
    left: z.union([z.string().min(1), z.number()]),
    right: z.union([z.string().min(1), z.number()])
  }),
  z.object({
    op: z.literal('mul'),
    sources: z.array(z.union([z.string().min(1), z.number()])).min(1)
  }),
  z.object({
    op: z.literal('div'),
    numerator: z.union([z.string().min(1), z.number()]),
    denominator: z.union([z.string().min(1), z.number()])
  }),
  z.object({
    op: z.literal('count'),
    source: z.string().min(1)
  })
]);

const TableColumnSchema = z.object({
  header: z.string().min(1),
  align: z.enum(['left', 'center', 'right']).default('left'),
  template: z.string()
});

const TableRowSchema = z.object({
  receipt: z.string().min(1),
  label: z.string().optional(),
  optional: z.boolean().optional(),
  staticFields: z.record(z.string(), z.string()).default({})
});

const TemplateBlockSchema = z.object({
  id: z.string().regex(SAFE_ID_RX, 'Invalid living block id'),
  kind: z.literal('template'),
  markerPrefix: z.string().regex(SAFE_ID_RX, 'Invalid marker prefix').optional(),
  whenPresent: z.string().min(1).optional(),
  fallbackMarkdown: z.string().optional(),
  lines: z.array(z.string())
});

const ReceiptTableBlockSchema = z.object({
  id: z.string().regex(SAFE_ID_RX, 'Invalid living block id'),
  kind: z.literal('receipt_table'),
  markerPrefix: z.string().regex(SAFE_ID_RX, 'Invalid marker prefix').optional(),
  heading: z.string().optional(),
  columns: z.array(TableColumnSchema).min(1),
  rows: z.array(TableRowSchema)
});

const SorSummaryBlockSchema = z.object({
  id: z.string().regex(SAFE_ID_RX, 'Invalid living block id'),
  kind: z.literal('sor_summary'),
  markerPrefix: z.string().regex(SAFE_ID_RX, 'Invalid marker prefix').optional(),
  heading: z.string().optional(),
  includeDirectives: z.boolean().default(true),
  includeDecisions: z.boolean().default(true),
  includeLessons: z.boolean().default(true),
  includeKpis: z.boolean().default(true),
  maxItems: z.number().int().min(1).max(50).default(12)
});

const LivingBlockSpecSchema = z.discriminatedUnion('kind', [
  TemplateBlockSchema,
  ReceiptTableBlockSchema,
  SorSummaryBlockSchema
]);

const LedgerConfigSchema = z.object({
  manifestPath: z.string().min(1),
  schemaVersion: z.string().min(1).default('n1-ledger-v1'),
  sealedFiles: z.array(z.string().min(1)).default([]),
  sealedDirs: z.array(z.string().min(1)).default([]),
  recursiveDirs: z.boolean().default(false),
  excludePaths: z.array(z.string().min(1)).default([]),
  skipMissingOptionalFiles: z.boolean().default(true),
  telemetry: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({})
});

const ClaimAssertionSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  source: z.string().min(1),
  op: z.enum(['eq', 'neq', 'gte', 'lte', 'contains', 'in_document']),
  expected: z.union([z.string(), z.number(), z.boolean()]).optional(),
  prefixLength: z.number().int().min(4).max(64).optional()
});

export const WhitepaperConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  whitepaperPath: z.string().min(1),
  markerPrefix: z.string().regex(SAFE_ID_RX, 'Invalid marker prefix').default(DEFAULT_MARKER_PREFIX),
  receipts: z.record(z.string(), ReceiptBindingSchema).default({}),
  computed: z.record(z.string(), ComputedMetricSchema).default({}),
  blocks: z.array(LivingBlockSpecSchema).min(1),
  ledger: LedgerConfigSchema.optional(),
  claims: z.array(ClaimAssertionSchema).default([])
});

export type WhitepaperConfig = z.infer<typeof WhitepaperConfigSchema>;
export type LivingBlockSpec = z.infer<typeof LivingBlockSpecSchema>;

export interface SealedFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface LedgerManifest {
  schema_version: string;
  total_files_sealed: number;
  deterministic_ledger_root_sha256: string;
  audit_telemetry?: Record<string, string | number | boolean>;
  files: SealedFileEntry[];
}

export interface ClaimEvaluationResult {
  id: string;
  description: string;
  passed: boolean;
  actual: string;
  expected: string;
}

export interface WhitepaperInitOptions {
  configPath?: string;
  whitepaperPath?: string;
  ledgerManifestPath?: string;
  markerPrefix?: string;
  overwrite?: boolean;
}

export interface WhitepaperInitResult {
  configPath: string;
  whitepaperPath: string;
  discoveredReceipts: string[];
  created: boolean;
  config: WhitepaperConfig;
}

export interface WhitepaperSyncOptions {
  configPath?: string;
  dryRun?: boolean;
}

export interface WhitepaperSyncResult {
  synced: boolean;
  changed: boolean;
  whitepaperPath: string;
  whitepaperSha256: string;
  blocksEvaluated: string[];
  blocksChanged: string[];
  ledgerManifestPath: string | null;
  ledgerChanged: boolean;
  ledgerRootSha256: string | null;
  sealedFileCount: number;
  receiptsLoaded: string[];
  claimsEvaluated: ClaimEvaluationResult[];
  failedClaims: ClaimEvaluationResult[];
}

export interface WhitepaperVerifyResult {
  valid: boolean;
  whitepaperPath: string;
  whitepaperSha256: string;
  driftedBlocks: string[];
  missingMarkers: string[];
  ledgerManifestPath: string | null;
  ledgerDrift: boolean;
  expectedLedgerRootSha256: string | null;
  actualLedgerRootSha256: string | null;
  tamperedFiles: string[];
  missingSealedFiles: string[];
  extraSealedFiles: string[];
  sealedFileCount: number;
  failedClaims: ClaimEvaluationResult[];
  errors: string[];
}

interface GovernanceWatermark {
  governanceSeq: number;
  governanceHash: string;
  governanceHash12: string;
}

interface EvaluationContext {
  receipts: Record<string, unknown>;
  receiptPaths: Record<string, string>;
  computed: Record<string, number>;
  sor: Record<string, string | number | boolean | null>;
}

const MAX_EXPR_DEPTH = 16;

const PROTECTED_NUMBERONE_EXACT = new Set([
  '.numberone/config.json',
  '.numberone/daemon.pid',
  '.numberone/daemon.log',
  '.numberone/.daemon.lock'
]);

const PROTECTED_NUMBERONE_PREFIXES = [
  '.numberone/stream/',
  '.numberone/projections/',
  '.numberone/sync/',
  '.numberone/locks/'
];

function normalizeRelPosix(rel: string): string {
  let norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  while (norm.startsWith('./')) {
    norm = norm.slice(2);
  }
  let end = norm.length;
  while (end > 0 && norm.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  if (end !== norm.length) {
    norm = norm.slice(0, end);
  }
  return norm === '.' ? '' : norm;
}

function assertSafeRelativeWorkspacePath(workspaceRoot: string, relPath: string, label: string): string {
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`Invalid ${label}: empty or contains null byte.`);
  }
  if (
    path.isAbsolute(relPath) ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    throw new Error(`Invalid ${label} "${relPath}": must be a workspace-relative path (CWE-22).`);
  }
  const rawSegments = relPath.replace(/\\/g, '/').split('/');
  if (rawSegments.some((s) => s === '..')) {
    throw new Error(`Rejected ${label} "${relPath}": path traversal ("..") is forbidden (CWE-22).`);
  }
  const normalized = normalizeRelPosix(relPath);
  if (!normalized || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Rejected ${label} "${relPath}": path resolves outside workspace root (CWE-22).`);
  }
  const abs = path.resolve(workspaceRoot, normalized);
  return abs;
}

function assertNonProtectedWriteTarget(
  relPath: string,
  label: string,
  targetKind: 'config' | 'whitepaper' | 'ledger'
): void {
  const norm = normalizeRelPosix(relPath);
  const lower = norm.toLowerCase();

  if (lower === '.git' || lower.startsWith('.git/')) {
    throw new Error(`Security violation (CWE-22): refusing to write ${label} inside .git/ ("${relPath}").`);
  }
  if (isSensitiveSecretFile(norm)) {
    throw new Error(`Security violation (CWE-200): refusing to write ${label} to sensitive secret file "${relPath}".`);
  }
  if (targetKind === 'whitepaper' || targetKind === 'ledger') {
    if (lower === '.numberone' || lower.startsWith('.numberone/')) {
      throw new Error(
        `Security violation (CWE-22): refusing to write ${label} inside .numberone/ SoR directory ("${relPath}").`
      );
    }
  } else if (targetKind === 'config') {
    if (
      PROTECTED_NUMBERONE_EXACT.has(lower) ||
      PROTECTED_NUMBERONE_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
      lower === '.numberone/stream' ||
      lower === '.numberone/projections' ||
      lower === '.numberone/sync'
    ) {
      throw new Error(
        `Security violation (CWE-22): refusing to overwrite protected Number One internal state "${relPath}".`
      );
    }
  }
}

function resolveConfinedReadPath(workspaceRoot: string, relPath: string, label: string): string {
  const abs = assertSafeRelativeWorkspacePath(workspaceRoot, relPath, label);
  if (!fs.existsSync(abs)) {
    throw new Error(`Missing ${label}: "${relPath}" does not exist.`);
  }
  if (!isPathConfinedToRoot(workspaceRoot, abs)) {
    throw new Error(`Security violation (CWE-22/CWE-59): ${label} "${relPath}" escapes workspace root or traverses symlink.`);
  }
  return abs;
}

function resolveConfinedWritePath(
  workspaceRoot: string,
  relPath: string,
  label: string,
  targetKind: 'config' | 'whitepaper' | 'ledger'
): string {
  const abs = assertSafeRelativeWorkspacePath(workspaceRoot, relPath, label);
  assertNonProtectedWriteTarget(relPath, label, targetKind);
  if (!isWritablePathConfinedToRoot(workspaceRoot, abs)) {
    throw new Error(`Security violation (CWE-22/CWE-59): writable ${label} "${relPath}" escapes workspace root or traverses symlink.`);
  }
  return abs;
}

function formatCommas(num: number): string {
  if (!Number.isFinite(num)) return '0';
  const neg = num < 0;
  const rounded = Math.trunc(Math.abs(num));
  const raw = String(rounded);
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (i > 0 && (raw.length - i) % 3 === 0) out += ',';
    out += raw[i]!;
  }
  return neg ? `-${out}` : out;
}

function parseBoundedInt(arg: string, fallback: number, min: number, max: number): number {
  if (arg === '') return fallback;
  if (!/^-?\d+$/.test(arg)) return fallback;
  const parsed = Number.parseInt(arg, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

/**
 * Prototype-pollution-safe dot-path traversal.
 * Supports object keys (guarded by `isSafeRecordKey` + `Object.hasOwn`),
 * numeric array indices (`arr.0`), and `.length` on arrays/strings.
 */
export function resolveDotPath(root: unknown, dotPath: string): unknown {
  if (!dotPath) return undefined;
  const parts = dotPath.split('.').filter(Boolean);
  let cur: unknown = root;

  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;

    if (Array.isArray(cur)) {
      if (part === 'length') {
        cur = cur.length;
        continue;
      }
      if (/^\d+$/.test(part)) {
        const idx = Number.parseInt(part, 10);
        cur = idx >= 0 && idx < cur.length ? cur[idx] : undefined;
        continue;
      }
      return undefined;
    }

    if (typeof cur === 'string') {
      if (part === 'length') {
        cur = cur.length;
        continue;
      }
      return undefined;
    }

    if (typeof cur === 'object') {
      if (!isSafeRecordKey(part)) {
        throw new Error(`Rejected unsafe property segment "${part}" in path "${dotPath}".`);
      }
      const rec = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rec, part)) {
        return undefined;
      }
      cur = rec[part];
      continue;
    }

    return undefined;
  }

  return cur;
}

function resolveExpression(
  expr: string,
  ctx: EvaluationContext,
  rowScope?: { receipt: unknown; row: Record<string, string> },
  depth = 0
): unknown {
  if (depth > MAX_EXPR_DEPTH) {
    throw new Error(`Living-whitepaper expression recursion exceeded max depth (${MAX_EXPR_DEPTH}).`);
  }
  const trimmed = expr.trim();
  if (!trimmed) return '';

  // Safe declarative sum shorthand: `sum:expr1,expr2,...`
  if (trimmed.startsWith('sum:')) {
    const terms = trimmed
      .slice(4)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let acc = 0;
    for (const t of terms) {
      const val = resolveExpression(t, ctx, rowScope, depth + 1);
      const n = typeof val === 'number' ? val : Number(val);
      if (Number.isFinite(n)) acc += n;
    }
    return Number.isFinite(acc) ? (Object.is(acc, -0) ? 0 : acc) : 0;
  }

  // Safe declarative coalesce shorthand: `coalesce:expr1,expr2,...`
  if (trimmed.startsWith('coalesce:')) {
    const terms = trimmed
      .slice(9)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const t of terms) {
      const val = resolveExpression(t, ctx, rowScope, depth + 1);
      if (val !== undefined && val !== null && val !== '') {
        return val;
      }
    }
    return '';
  }

  // Row-scoped lookup inside receipt_table
  if (rowScope) {
    if (trimmed.startsWith('rcpt.')) {
      return resolveDotPath(rowScope.receipt, trimmed.slice(5));
    }
    if (trimmed.startsWith('row.')) {
      const k = trimmed.slice(4);
      if (!isSafeRecordKey(k)) {
        throw new Error(`Rejected unsafe row field "${k}".`);
      }
      return Object.prototype.hasOwnProperty.call(rowScope.row, k) ? rowScope.row[k] : '';
    }
  }

  if (trimmed.startsWith('sor.')) {
    const k = trimmed.slice(4);
    if (!isSafeRecordKey(k)) {
      throw new Error(`Rejected unsafe SoR field "${k}".`);
    }
    return Object.prototype.hasOwnProperty.call(ctx.sor, k) ? ctx.sor[k] : undefined;
  }

  if (trimmed.startsWith('computed.')) {
    const k = trimmed.slice(9);
    if (!isSafeRecordKey(k)) {
      throw new Error(`Rejected unsafe computed metric "${k}".`);
    }
    return Object.prototype.hasOwnProperty.call(ctx.computed, k) ? ctx.computed[k] : undefined;
  }

  if (trimmed.startsWith('receipts.')) {
    const rest = trimmed.slice(9);
    const dotIdx = rest.indexOf('.');
    if (dotIdx === -1) {
      return isSafeRecordKey(rest) && Object.prototype.hasOwnProperty.call(ctx.receipts, rest)
        ? ctx.receipts[rest]
        : undefined;
    }
    const alias = rest.slice(0, dotIdx);
    const subPath = rest.slice(dotIdx + 1);
    if (!isSafeRecordKey(alias)) {
      throw new Error(`Rejected unsafe receipt alias "${alias}".`);
    }
    if (!Object.prototype.hasOwnProperty.call(ctx.receipts, alias)) return undefined;
    return resolveDotPath(ctx.receipts[alias], subPath);
  }

  // Direct alias shorthand: `<alias>.<path>`
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx !== -1) {
    const alias = trimmed.slice(0, dotIdx);
    const subPath = trimmed.slice(dotIdx + 1);
    if (isSafeRecordKey(alias) && Object.prototype.hasOwnProperty.call(ctx.receipts, alias)) {
      return resolveDotPath(ctx.receipts[alias], subPath);
    }
  }

  return undefined;
}

function applyFilter(value: unknown, rawFilter: string): unknown {
  const colonIdx = rawFilter.indexOf(':');
  const name = (colonIdx === -1 ? rawFilter : rawFilter.slice(0, colonIdx)).trim();
  const arg = colonIdx === -1 ? '' : rawFilter.slice(colonIdx + 1).trim();

  switch (name) {
    case 'commas': {
      const n = typeof value === 'number' ? value : Number(value ?? 0);
      return formatCommas(Number.isFinite(n) ? n : 0);
    }
    case 'fixed': {
      const digits = parseBoundedInt(arg, 2, 0, 10);
      const n = typeof value === 'number' ? value : Number(value ?? 0);
      return (Number.isFinite(n) ? n : 0).toFixed(digits);
    }
    case 'mib': {
      const digits = parseBoundedInt(arg, 2, 0, 10);
      const n = typeof value === 'number' ? value : Number(value ?? 0);
      return ((Number.isFinite(n) ? n : 0) / (1024 * 1024)).toFixed(digits);
    }
    case 'kib': {
      const digits = parseBoundedInt(arg, 2, 0, 10);
      const n = typeof value === 'number' ? value : Number(value ?? 0);
      return ((Number.isFinite(n) ? n : 0) / 1024).toFixed(digits);
    }
    case 'sha':
    case 'prefix': {
      const len = parseBoundedInt(arg, 16, 1, 128);
      return String(value ?? '').slice(0, len);
    }
    case 'upper':
      return String(value ?? '').toUpperCase();
    case 'lower':
      return String(value ?? '').toLowerCase();
    case 'trim':
      return String(value ?? '').trim();
    case 'default':
      return value === undefined || value === null || value === '' ? arg : value;
    default:
      throw new Error(`Unknown living-whitepaper template filter "${name}".`);
  }
}

function sanitizeInterpolatedValue(raw: string, escapeTableCellValue: boolean): string {
  const redacted = redactSecrets(raw);
  if (!escapeTableCellValue) return redacted;
  return redacted.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function interpolateTemplate(
  template: string,
  ctx: EvaluationContext,
  rowScope?: { receipt: unknown; row: Record<string, string> },
  escapeTableCellValue = false
): string {
  return template.replace(/\{\{([^{}]+)\}\}/g, (_match, rawExpr: string) => {
    const segments = rawExpr.split('|').map((s) => s.trim());
    const baseExpr = segments[0] ?? '';
    let value = resolveExpression(baseExpr, ctx, rowScope);
    for (let i = 1; i < segments.length; i++) {
      value = applyFilter(value, segments[i]!);
    }
    if (value === undefined || value === null) return '';
    return sanitizeInterpolatedValue(String(value), escapeTableCellValue);
  });
}

function toNumeric(term: string | number, ctx: EvaluationContext): number {
  if (typeof term === 'number') return Number.isFinite(term) ? term : 0;
  const val = resolveExpression(term, ctx);
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (Array.isArray(val)) return val.length;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : 0;
}

function computeGovernanceWatermark(state: WorkspaceProjection, events?: StreamEvent[]): GovernanceWatermark {
  if (events && events.length > 0) {
    // Fixed-point invariant: exclude `whitepaper.synced` and `whitepaper.verified`
    // so running sync -> verify never self-invalidates the governance watermark.
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type !== 'whitepaper.synced' && ev.type !== 'whitepaper.verified') {
        return {
          governanceSeq: ev.seq,
          governanceHash: ev.hash,
          governanceHash12: ev.hash.slice(0, 12)
        };
      }
    }
  }
  return {
    governanceSeq: state.lastSeq,
    governanceHash: state.lastEventHash,
    governanceHash12: state.lastEventHash.slice(0, 12)
  };
}

function buildSorContext(state: WorkspaceProjection, events?: StreamEvent[]): Record<string, string | number | boolean | null> {
  const wm = computeGovernanceWatermark(state, events);
  const directives = Object.values(state.directives);
  const activeDirectives = directives.filter((d) => d.active);
  const decisions = Object.values(state.decisions);
  const activeDecisions = decisions.filter((d) => d.status === 'active');
  const lessons = Object.values(state.lessons);
  const verifiedLessons = lessons.filter((l) => l.verified && !l.supersededBy);
  const openIssues = Object.values(state.issues).filter((i) => i.status !== 'resolved');
  const unresolvedCrashes = state.crashes.filter((c) => !c.resolvedByEventId);

  const out = Object.create(null) as Record<string, string | number | boolean | null>;
  out.governanceSeq = wm.governanceSeq;
  out.governanceHash = wm.governanceHash;
  out.governanceHash12 = wm.governanceHash12;
  out.lastSeq = wm.governanceSeq;
  out.headHash = wm.governanceHash;
  out.headHash12 = wm.governanceHash12;
  out.decisionsCount = decisions.length;
  out.activeDecisionsCount = activeDecisions.length;
  out.lessonsCount = lessons.length;
  out.verifiedLessonsCount = verifiedLessons.length;
  out.directivesCount = directives.length;
  out.activeDirectivesCount = activeDirectives.length;
  out.openIssuesCount = openIssues.length;
  out.unresolvedCrashesCount = unresolvedCrashes.length;
  out.partySessionsCount = Object.keys(state.partySessions).length;
  out.engineeringKpi = state.officers.engineering.currentKpiScore;
  out.securityKpi = state.officers.security.currentKpiScore;
  out.bridgeKpi = state.officers.bridge.currentKpiScore;
  return out;
}

function escapeTableCell(raw: string, maxLen = 280): string {
  const cleaned = raw
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function renderSorSummaryBlock(
  spec: z.infer<typeof SorSummaryBlockSchema>,
  state: WorkspaceProjection,
  events?: StreamEvent[]
): string {
  const wm = computeGovernanceWatermark(state, events);
  const directives = Object.values(state.directives)
    .filter((d) => d.active)
    .sort((a, b) => a.seq - b.seq);
  const decisions = Object.values(state.decisions)
    .filter((d) => d.status === 'active')
    .sort((a, b) => a.seq - b.seq);
  const lessons = Object.values(state.lessons)
    .filter((l) => !l.supersededBy)
    .sort((a, b) => a.seq - b.seq);
  const unresolvedCrashes = state.crashes.filter((c) => !c.resolvedByEventId);

  const lines: string[] = [];
  lines.push(
    spec.heading ??
      `### Number One System of Record (SoR) Governance Ledger (seq \`#${wm.governanceSeq}\`, \`${wm.governanceHash12}\`)`
  );
  lines.push('');
  lines.push('| Governance Metric | Verified Value |');
  lines.push('|---|---:|');
  lines.push(`| **Governance Stream Watermark** | \`seq #${wm.governanceSeq}\` (\`${wm.governanceHash12}\`) |`);
  lines.push(`| **Active Authoritative Directives (L2)** | \`${directives.length}\` |`);
  lines.push(`| **Active Architectural Decisions (ADRs)** | \`${decisions.length}\` |`);
  lines.push(
    `| **Institutional Lessons Learned** | \`${lessons.length}\` (\`${lessons.filter((l) => l.verified).length}\` verified) |`
  );
  lines.push(`| **Unresolved Execution Crashes** | \`${unresolvedCrashes.length}\` |`);
  if (spec.includeKpis) {
    const fmtKpi = (v: number | null) => (v === null ? 'unmeasured' : `${v}/100`);
    lines.push(
      `| **Bridge Crew KPI Scores** | Eng \`${fmtKpi(state.officers.engineering.currentKpiScore)}\` · Sec \`${fmtKpi(state.officers.security.currentKpiScore)}\` · Bridge \`${fmtKpi(state.officers.bridge.currentKpiScore)}\` |`
    );
  }

  if (spec.includeDirectives && directives.length > 0) {
    lines.push('');
    lines.push('| Seq | Severity | Active Directive |');
    lines.push('|---:|:---:|---|');
    for (const d of directives.slice(-spec.maxItems)) {
      lines.push(`| \`#${d.seq}\` | \`${d.severity.toUpperCase()}\` | **${escapeTableCell(d.title)}** — ${escapeTableCell(d.directive)} |`);
    }
  }

  if (spec.includeDecisions && decisions.length > 0) {
    lines.push('');
    lines.push('| Seq | Decision (ADR) | Rationale |');
    lines.push('|---:|---|---|');
    for (const d of decisions.slice(-spec.maxItems)) {
      lines.push(`| \`#${d.seq}\` | **${escapeTableCell(d.title)}** | ${escapeTableCell(d.rationale || d.decision)} |`);
    }
  }

  if (spec.includeLessons && lessons.length > 0) {
    lines.push('');
    lines.push('| Seq | Verified | Institutional Lesson | Prevention Rule |');
    lines.push('|---:|:---:|---|---|');
    for (const l of lessons.slice(-spec.maxItems)) {
      lines.push(
        `| \`#${l.seq}\` | \`${l.verified ? 'YES' : 'NO'}\` | **${escapeTableCell(l.title)}** | ${escapeTableCell(l.preventionRule)} |`
      );
    }
  }

  return lines.join('\n').trimEnd();
}

function renderReceiptTableBlock(
  spec: z.infer<typeof ReceiptTableBlockSchema>,
  ctx: EvaluationContext
): string {
  const lines: string[] = [];
  if (spec.heading) {
    lines.push(interpolateTemplate(spec.heading, ctx));
    lines.push('');
  }

  const headers = spec.columns.map((c) => c.header);
  const aligns = spec.columns.map((c) => {
    if (c.align === 'right') return '---:';
    if (c.align === 'center') return ':---:';
    return '---';
  });
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`|${aligns.join('|')}|`);

  for (const row of spec.rows) {
    if (!isSafeRecordKey(row.receipt)) {
      throw new Error(`Rejected unsafe receipt alias "${row.receipt}" in table block "${spec.id}".`);
    }
    const hasReceipt = Object.prototype.hasOwnProperty.call(ctx.receipts, row.receipt);
    if (!hasReceipt) {
      if (row.optional) continue;
      throw new Error(`Missing receipt "${row.receipt}" referenced by table block "${spec.id}".`);
    }

    const baseRowMap = Object.create(null) as Record<string, string>;
    baseRowMap.receipt = row.receipt;
    baseRowMap.label = row.label ?? row.receipt;
    baseRowMap.path = ctx.receiptPaths[row.receipt] ?? '';

    const rowMap = Object.create(null) as Record<string, string>;
    rowMap.receipt = baseRowMap.receipt;
    rowMap.label = baseRowMap.label;
    rowMap.path = baseRowMap.path;
    const baseScope = { receipt: ctx.receipts[row.receipt], row: baseRowMap };
    for (const [k, v] of Object.entries(row.staticFields)) {
      if (isSafeRecordKey(k)) {
        // Single-pass config interpolation against receipt/global context (never re-interpolates receipt strings)
        rowMap[k] = v.includes('{{') ? interpolateTemplate(v, ctx, baseScope) : v;
      }
    }

    const rowScope = { receipt: ctx.receipts[row.receipt], row: rowMap };
    const cells = spec.columns.map((col) => interpolateTemplate(col.template, ctx, rowScope, true));
    lines.push(`| ${cells.join(' | ')} |`);
  }

  return lines.join('\n').trimEnd();
}

function renderLivingBlock(
  spec: LivingBlockSpec,
  ctx: EvaluationContext,
  state: WorkspaceProjection,
  events?: StreamEvent[]
): string {
  switch (spec.kind) {
    case 'template': {
      if (spec.whenPresent) {
        if (!isSafeRecordKey(spec.whenPresent) || !Object.prototype.hasOwnProperty.call(ctx.receipts, spec.whenPresent)) {
          return redactSecrets((spec.fallbackMarkdown ?? `_Pending receipt \`${spec.whenPresent}\`._`).trimEnd());
        }
      }
      return spec.lines.map((line) => interpolateTemplate(line, ctx)).join('\n').trimEnd();
    }
    case 'receipt_table':
      return renderReceiptTableBlock(spec, ctx);
    case 'sor_summary':
      return renderSorSummaryBlock(spec, state, events);
  }
}

export function replaceLivingBlockInDocument(
  doc: string,
  markerPrefix: string,
  blockId: string,
  body: string
): { updated: string; changed: boolean; startMarker: string; endMarker: string } {
  const startMarker = `<!-- ${markerPrefix}:${blockId} -->`;
  const endMarker = `<!-- /${markerPrefix}:${blockId} -->`;

  const startIdx = doc.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error(`Missing living block start marker: ${startMarker}`);
  }
  const secondStart = doc.indexOf(startMarker, startIdx + startMarker.length);
  if (secondStart !== -1) {
    throw new Error(`Duplicate living block start marker: ${startMarker}`);
  }

  const endIdx = doc.indexOf(endMarker);
  if (endIdx === -1) {
    throw new Error(`Missing living block end marker: ${endMarker}`);
  }
  const secondEnd = doc.indexOf(endMarker, endIdx + endMarker.length);
  if (secondEnd !== -1) {
    throw new Error(`Duplicate living block end marker: ${endMarker}`);
  }

  if (endIdx < startIdx) {
    throw new Error(`Malformed living block marker order for ${blockId}`);
  }

  const eol = doc.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBody = eol === '\r\n' ? body.replace(/\r?\n/g, '\r\n') : body.replace(/\r\n/g, '\n');

  if (normalizedBody.includes(startMarker) || normalizedBody.includes(endMarker)) {
    throw new Error(
      `Security violation: rendered living block "${blockId}" contains embedded block marker token.`
    );
  }

  const afterStart = startIdx + startMarker.length;
  const updated = doc.slice(0, afterStart) + eol + normalizedBody + eol + doc.slice(endIdx);
  return {
    updated,
    changed: updated !== doc,
    startMarker,
    endMarker
  };
}

function finiteOrZero(n: number): number {
  if (!Number.isFinite(n) || Object.is(n, -0)) return 0;
  return n;
}

function loadEvaluationContext(
  workspaceRoot: string,
  config: WhitepaperConfig,
  state: WorkspaceProjection,
  events?: StreamEvent[]
): { ctx: EvaluationContext; loadedAliases: string[] } {
  const receipts = Object.create(null) as Record<string, unknown>;
  const receiptPaths = Object.create(null) as Record<string, string>;
  const loadedAliases: string[] = [];

  for (const [alias, binding] of Object.entries(config.receipts)) {
    if (!isSafeRecordKey(alias)) {
      throw new Error(`Rejected unsafe receipt alias "${alias}" in whitepaper config.`);
    }
    const relPath = typeof binding === 'string' ? binding : binding.path;
    const isOptional = typeof binding === 'string' ? false : Boolean(binding.optional);
    const abs = assertSafeRelativeWorkspacePath(workspaceRoot, relPath, `receipt "${alias}"`);
    const normRel = normalizeRelPosix(relPath);

    if (isSensitiveSecretFile(normRel)) {
      throw new Error(
        `Security violation (CWE-200): refusing to load sensitive secret file "${relPath}" as proof receipt "${alias}".`
      );
    }

    if (!fs.existsSync(abs)) {
      if (isOptional) continue;
      throw new Error(`Missing required proof receipt "${alias}" at "${relPath}".`);
    }
    if (!isPathConfinedToRoot(workspaceRoot, abs)) {
      throw new Error(`Security violation (CWE-22/CWE-59): receipt "${alias}" ("${relPath}") escapes workspace root or traverses symlink.`);
    }

    const rawText = readTextFileSafe(abs, MAX_RECEIPT_BYTES, workspaceRoot);
    if (rawText === null) {
      throw new Error(`Receipt "${alias}" ("${relPath}") is unreadable, binary, or exceeds ${MAX_RECEIPT_BYTES} bytes.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error(
        `Invalid JSON in receipt "${alias}" ("${relPath}"): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    receipts[alias] = parsed;
    receiptPaths[alias] = normRel;
    loadedAliases.push(alias);
  }

  const computed = Object.create(null) as Record<string, number>;
  const ctx: EvaluationContext = {
    receipts,
    receiptPaths,
    computed,
    sor: buildSorContext(state, events)
  };

  for (const [metricName, spec] of Object.entries(config.computed)) {
    if (!isSafeRecordKey(metricName)) {
      throw new Error(`Rejected unsafe computed metric name "${metricName}".`);
    }
    switch (spec.op) {
      case 'sum': {
        let acc = 0;
        for (const src of spec.sources) acc += toNumeric(src, ctx);
        computed[metricName] = finiteOrZero(acc);
        break;
      }
      case 'sub': {
        computed[metricName] = finiteOrZero(toNumeric(spec.left, ctx) - toNumeric(spec.right, ctx));
        break;
      }
      case 'mul': {
        let acc = 1;
        for (const src of spec.sources) acc *= toNumeric(src, ctx);
        computed[metricName] = finiteOrZero(acc);
        break;
      }
      case 'div': {
        const num = toNumeric(spec.numerator, ctx);
        const den = toNumeric(spec.denominator, ctx);
        computed[metricName] = den === 0 ? 0 : finiteOrZero(num / den);
        break;
      }
      case 'count': {
        const val = resolveExpression(spec.source, ctx);
        if (Array.isArray(val)) computed[metricName] = val.length;
        else if (val && typeof val === 'object') computed[metricName] = Object.keys(val).length;
        else computed[metricName] = 0;
        break;
      }
    }
  }

  return { ctx, loadedAliases };
}

function collectSealedRelativePaths(workspaceRoot: string, ledger: z.infer<typeof LedgerConfigSchema>): string[] {
  const excluded = new Set<string>(ledger.excludePaths.map(normalizeRelPosix));
  excluded.add(normalizeRelPosix(ledger.manifestPath));

  const set = new Set<string>();

  for (const rel of ledger.sealedFiles) {
    const abs = assertSafeRelativeWorkspacePath(workspaceRoot, rel, `sealed file "${rel}"`);
    const norm = normalizeRelPosix(rel);
    if (excluded.has(norm)) continue;
    if (isSensitiveSecretFile(norm)) {
      throw new Error(`Security violation (CWE-200): refusing to seal sensitive secret file "${rel}".`);
    }
    if (!fs.existsSync(abs)) {
      if (ledger.skipMissingOptionalFiles) continue;
      throw new Error(`Missing required sealed file "${rel}".`);
    }
    if (!isPathConfinedToRoot(workspaceRoot, abs)) {
      throw new Error(`Security violation (CWE-22/CWE-59): sealed file "${rel}" escapes workspace root or traverses symlink.`);
    }
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Sealed file "${rel}" must be a confined regular file (symlinks rejected).`);
    }
    set.add(norm);
  }

  for (const dirRel of ledger.sealedDirs) {
    const absDir = assertSafeRelativeWorkspacePath(workspaceRoot, dirRel, `sealed dir "${dirRel}"`);
    if (!fs.existsSync(absDir)) continue;
    if (!isPathConfinedToRoot(workspaceRoot, absDir)) {
      throw new Error(`Security violation (CWE-22/CWE-59): sealed dir "${dirRel}" escapes workspace root or traverses symlink.`);
    }
    const stDir = fs.lstatSync(absDir);
    if (stDir.isSymbolicLink() || !stDir.isDirectory()) {
      throw new Error(`Sealed directory "${dirRel}" must be a confined directory.`);
    }

    if (ledger.recursiveDirs) {
      // Request MAX_SEALED_FILES + 1 so exceeding the limit fails closed instead of silently truncating
      const files = walkWorkspaceFiles(absDir, () => false, MAX_SEALED_FILES + 1);
      for (const sub of files) {
        const fullRel = normalizeRelPosix(`${dirRel}/${sub}`);
        if (excluded.has(fullRel) || isSensitiveSecretFile(fullRel)) continue;
        const fullAbs = path.join(absDir, sub);
        if (isPathConfinedToRoot(workspaceRoot, fullAbs)) {
          set.add(fullRel);
        }
      }
    } else {
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const fullRel = normalizeRelPosix(`${dirRel}/${entry.name}`);
        if (excluded.has(fullRel) || isSensitiveSecretFile(fullRel)) continue;
        const fullAbs = path.join(absDir, entry.name);
        if (isPathConfinedToRoot(workspaceRoot, fullAbs)) {
          set.add(fullRel);
        }
      }
    }
  }

  if (set.size > MAX_SEALED_FILES) {
    throw new Error(`Sealed file count (${set.size}) exceeds maximum allowed (${MAX_SEALED_FILES}).`);
  }

  // Bytewise ASCII codepoint sort to match Rust `Vec<String>::sort()` identically across locales
  return Array.from(set).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function buildLedgerManifest(
  workspaceRoot: string,
  ledger: z.infer<typeof LedgerConfigSchema>,
  ctx: EvaluationContext,
  inMemoryOverrides?: Map<string, Buffer>
): LedgerManifest {
  const relPaths = collectSealedRelativePaths(workspaceRoot, ledger);
  const entries: SealedFileEntry[] = [];
  let rootInput = '';

  for (const rel of relPaths) {
    const override = inMemoryOverrides?.get(rel);
    let buf: Buffer | null;
    if (override) {
      buf = override;
    } else {
      const abs = resolveConfinedReadPath(workspaceRoot, rel, `sealed file "${rel}"`);
      buf = readFileBufferSafe(abs, MAX_SEALED_ARTIFACT_BYTES, workspaceRoot);
    }
    if (!buf) {
      throw new Error(`Failed to read confined sealed file "${rel}" (exceeds ${MAX_SEALED_ARTIFACT_BYTES} bytes or not regular file).`);
    }
    const digest = sha256Hex(buf);
    rootInput += `${rel}:${buf.length}:${digest}\n`;
    entries.push({
      path: rel,
      bytes: buf.length,
      sha256: digest
    });
  }

  const rootSha = sha256Hex(rootInput);
  const manifest: LedgerManifest = {
    schema_version: ledger.schemaVersion,
    total_files_sealed: entries.length,
    deterministic_ledger_root_sha256: rootSha,
    files: entries
  };

  const telemetryKeys = Object.keys(ledger.telemetry);
  if (telemetryKeys.length > 0) {
    const evaluatedTelemetry: Record<string, string | number | boolean> = {};
    for (const k of telemetryKeys.sort()) {
      if (!isSafeRecordKey(k)) continue;
      const raw = ledger.telemetry[k]!;
      if (typeof raw === 'string' && raw.includes('{{')) {
        const singleMatch = /^\{\{([^{}|]+)\}\}$/.exec(raw.trim());
        if (singleMatch) {
          const val = resolveExpression(singleMatch[1]!, ctx);
          if (typeof val === 'number' || typeof val === 'boolean') {
            evaluatedTelemetry[k] = val;
            continue;
          }
          if (typeof val === 'string') {
            evaluatedTelemetry[k] = redactSecrets(val);
            continue;
          }
        }
        evaluatedTelemetry[k] = redactSecrets(interpolateTemplate(raw, ctx));
      } else {
        evaluatedTelemetry[k] = typeof raw === 'string' ? redactSecrets(raw) : raw;
      }
    }
    manifest.audit_telemetry = evaluatedTelemetry;
  }

  return manifest;
}

function parseStrictFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const t = val.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseStrictBoolean(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return null;
}

function evaluateClaims(
  config: WhitepaperConfig,
  ctx: EvaluationContext,
  docContent: string
): ClaimEvaluationResult[] {
  const results: ClaimEvaluationResult[] = [];
  for (const claim of config.claims) {
    const rawVal = resolveExpression(claim.source, ctx);
    let actualStr = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    if (claim.prefixLength && actualStr.length > claim.prefixLength) {
      actualStr = actualStr.slice(0, claim.prefixLength);
    }

    let passed = false;
    let expectedStr = claim.expected === undefined ? '' : String(claim.expected);

    switch (claim.op) {
      case 'eq':
        if (claim.expected === undefined) {
          passed = false;
        } else if (typeof claim.expected === 'number') {
          const actualNum = parseStrictFiniteNumber(rawVal);
          passed = actualNum !== null && actualNum === claim.expected;
        } else if (typeof claim.expected === 'boolean') {
          const actualBool = parseStrictBoolean(rawVal);
          passed = actualBool !== null && actualBool === claim.expected;
        } else {
          passed = rawVal !== undefined && rawVal !== null && actualStr === expectedStr;
        }
        break;
      case 'neq':
        if (claim.expected === undefined) {
          passed = false;
        } else if (typeof claim.expected === 'number') {
          const actualNum = parseStrictFiniteNumber(rawVal);
          passed = actualNum !== null && actualNum !== claim.expected;
        } else if (typeof claim.expected === 'boolean') {
          const actualBool = parseStrictBoolean(rawVal);
          passed = actualBool !== null && actualBool !== claim.expected;
        } else {
          passed = rawVal !== undefined && rawVal !== null && actualStr !== expectedStr;
        }
        break;
      case 'gte': {
        const actualNum = parseStrictFiniteNumber(rawVal);
        const expNum = parseStrictFiniteNumber(claim.expected);
        passed = actualNum !== null && expNum !== null && actualNum >= expNum;
        break;
      }
      case 'lte': {
        const actualNum = parseStrictFiniteNumber(rawVal);
        const expNum = parseStrictFiniteNumber(claim.expected);
        passed = actualNum !== null && expNum !== null && actualNum <= expNum;
        break;
      }
      case 'contains':
        passed = claim.expected !== undefined && expectedStr.length > 0 && actualStr.includes(expectedStr);
        break;
      case 'in_document':
        expectedStr = `document contains "${actualStr}"`;
        passed = actualStr.length > 0 && docContent.includes(actualStr);
        break;
    }

    results.push({
      id: claim.id,
      description: claim.description,
      passed,
      actual: actualStr,
      expected: expectedStr
    });
  }
  return results;
}

export function loadWhitepaperConfig(workspaceRoot: string, configRelPath = WHITEPAPER_CONFIG_REL_PATH): WhitepaperConfig {
  const abs = resolveConfinedReadPath(workspaceRoot, configRelPath, 'whitepaper config');
  const raw = readTextFileSafe(abs, MAX_RECEIPT_BYTES, workspaceRoot);
  if (raw === null) {
    throw new Error(`Whitepaper config "${configRelPath}" is unreadable.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in whitepaper config "${configRelPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const validated = WhitepaperConfigSchema.safeParse(parsed);
  if (!validated.success) {
    const details = validated.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
    throw new Error(`Invalid whitepaper config "${configRelPath}": ${details}`);
  }
  return validated.data;
}

export function initWhitepaperConfig(
  workspaceRoot: string,
  options: WhitepaperInitOptions = {}
): WhitepaperInitResult {
  const configRel = options.configPath ?? WHITEPAPER_CONFIG_REL_PATH;
  const absConfig = resolveConfinedWritePath(workspaceRoot, configRel, 'whitepaper config', 'config');
  const normConfigRel = normalizeRelPosix(configRel);

  if (fs.existsSync(absConfig) && !options.overwrite) {
    const existing = loadWhitepaperConfig(workspaceRoot, configRel);
    return {
      configPath: normConfigRel,
      whitepaperPath: existing.whitepaperPath,
      discoveredReceipts: Object.values(existing.receipts).map((r) => (typeof r === 'string' ? r : r.path)),
      created: false,
      config: existing
    };
  }

  // Discover candidate whitepaper markdown and JSON proof receipts deterministically
  let whitepaperPath = options.whitepaperPath;
  if (!whitepaperPath) {
    const candidates = walkWorkspaceFiles(
      workspaceRoot,
      (rel, isDir) =>
        rel === '.git' ||
        rel === '.numberone' ||
        rel === 'node_modules' ||
        rel === 'target' ||
        rel === 'dist' ||
        (!isDir && !rel.toLowerCase().endsWith('.md')),
      500
    );
    whitepaperPath =
      candidates.find((f) => /whitepaper/i.test(f)) ??
      candidates.find((f) => /^docs\/.+\.md$/i.test(f)) ??
      'docs/WHITEPAPER.md';
  }
  assertSafeRelativeWorkspacePath(workspaceRoot, whitepaperPath, 'whitepaperPath');
  assertNonProtectedWriteTarget(whitepaperPath, 'whitepaperPath', 'whitepaper');

  const receipts: Record<string, string> = {};
  const discoveredReceipts: string[] = [];
  const proofsDir = path.join(workspaceRoot, 'proofs');
  if (fs.existsSync(proofsDir) && isPathConfinedToRoot(workspaceRoot, proofsDir) && fs.lstatSync(proofsDir).isDirectory()) {
    const proofJsonFiles = walkWorkspaceFiles(
      proofsDir,
      (_rel, isDir) => isDir && false,
      200
    ).filter((f) => f.endsWith('.json') && path.basename(f) !== 'ledger_manifest.json');

    for (const relSub of proofJsonFiles) {
      const fullRel = normalizeRelPosix(`proofs/${relSub}`);
      if (isSensitiveSecretFile(fullRel)) continue;
      const base = path
        .basename(relSub, '.json')
        .replace(/[^A-Za-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const alias = base && isSafeRecordKey(base) ? base : `receipt_${discoveredReceipts.length + 1}`;
      let uniqueAlias = alias;
      let suffix = 2;
      while (Object.prototype.hasOwnProperty.call(receipts, uniqueAlias)) {
        uniqueAlias = `${alias}_${suffix++}`;
      }
      receipts[uniqueAlias] = fullRel;
      discoveredReceipts.push(fullRel);
    }
  }

  const markerPrefix = options.markerPrefix ?? DEFAULT_MARKER_PREFIX;
  const blocks: LivingBlockSpec[] = [
    {
      id: 'SOR_GOVERNANCE',
      kind: 'sor_summary',
      includeDirectives: true,
      includeDecisions: true,
      includeLessons: true,
      includeKpis: true,
      maxItems: 12
    }
  ];

  if (discoveredReceipts.length > 0) {
    blocks.push({
      id: 'PROOF_RECEIPTS_LEDGER',
      kind: 'receipt_table',
      heading: '### Synchronized Empirical Proof Receipts (Auto-Bound via `n1 whitepaper sync`)',
      columns: [
        { header: 'Receipt', align: 'left', template: '**{{row.label}}**' },
        { header: 'Path', align: 'left', template: '`{{row.path}}`' },
        { header: 'Passed', align: 'right', template: '`{{rcpt.passed_count | default:0}}`' },
        { header: 'Status / Verdict', align: 'center', template: '`{{rcpt.status | default:N/A}}` / `{{rcpt.verdict | default:N/A}}`' },
        { header: 'SHA-256 Prefix', align: 'left', template: '`{{rcpt.deterministic_payload_sha256 | sha:16 | default:n/a}}`' }
      ],
      rows: Object.keys(receipts).map((alias) => ({
        receipt: alias,
        label: alias,
        staticFields: {}
      }))
    });
  }

  const ledgerManifestPath = options.ledgerManifestPath ?? 'proofs/ledger_manifest.json';
  assertSafeRelativeWorkspacePath(workspaceRoot, ledgerManifestPath, 'ledgerManifestPath');
  assertNonProtectedWriteTarget(ledgerManifestPath, 'ledgerManifestPath', 'ledger');

  const config: WhitepaperConfig = WhitepaperConfigSchema.parse({
    schemaVersion: 1,
    whitepaperPath: normalizeRelPosix(whitepaperPath),
    markerPrefix,
    receipts,
    computed: {},
    blocks,
    ledger: {
      manifestPath: normalizeRelPosix(ledgerManifestPath),
      schemaVersion: 'n1-ledger-v1',
      sealedFiles: [normalizeRelPosix(whitepaperPath)],
      sealedDirs: fs.existsSync(proofsDir) ? ['proofs'] : [],
      recursiveDirs: true,
      excludePaths: [],
      skipMissingOptionalFiles: true,
      telemetry: {}
    },
    claims: []
  });

  const configFileMode = normConfigRel.toLowerCase().startsWith('.numberone/') ? 0o600 : 0o644;
  atomicWriteJsonSync(absConfig, config, configFileMode);
  return {
    configPath: normConfigRel,
    whitepaperPath: config.whitepaperPath,
    discoveredReceipts,
    created: true,
    config
  };
}

export function syncLivingWhitepaper(
  workspaceRoot: string,
  state: WorkspaceProjection,
  events?: StreamEvent[],
  options: WhitepaperSyncOptions = {}
): WhitepaperSyncResult {
  const config = loadWhitepaperConfig(workspaceRoot, options.configPath);
  const wpAbs = resolveConfinedReadPath(workspaceRoot, config.whitepaperPath, 'whitepaper');
  if (!options.dryRun) {
    resolveConfinedWritePath(workspaceRoot, config.whitepaperPath, 'whitepaper', 'whitepaper');
  } else {
    assertNonProtectedWriteTarget(config.whitepaperPath, 'whitepaper', 'whitepaper');
  }

  const origDoc = readTextFileSafe(wpAbs, MAX_WHITEPAPER_BYTES, workspaceRoot);
  if (origDoc === null) {
    throw new Error(`Whitepaper "${config.whitepaperPath}" is unreadable or exceeds ${MAX_WHITEPAPER_BYTES} bytes.`);
  }

  const { ctx, loadedAliases } = loadEvaluationContext(workspaceRoot, config, state, events);
  let currentDoc = origDoc;
  const blocksEvaluated: string[] = [];
  const blocksChanged: string[] = [];

  for (const block of config.blocks) {
    const prefix = block.markerPrefix ?? config.markerPrefix;
    const body = renderLivingBlock(block, ctx, state, events);
    const replaced = replaceLivingBlockInDocument(currentDoc, prefix, block.id, body);
    blocksEvaluated.push(block.id);
    if (replaced.changed) {
      blocksChanged.push(block.id);
    }
    currentDoc = replaced.updated;
  }

  const docChanged = currentDoc !== origDoc;
  if (docChanged && !options.dryRun) {
    atomicWriteFileSync(wpAbs, currentDoc, 0o644);
  }
  const wpSha = sha256Hex(Buffer.from(currentDoc, 'utf8'));

  let ledgerManifestPath: string | null = null;
  let ledgerChanged = false;
  let ledgerRootSha256: string | null = null;
  let sealedFileCount = 0;

  if (config.ledger) {
    ledgerManifestPath = normalizeRelPosix(config.ledger.manifestPath);
    const ledgerAbs = resolveConfinedWritePath(workspaceRoot, ledgerManifestPath, 'ledger manifest', 'ledger');
    const overrides =
      options.dryRun && docChanged
        ? new Map<string, Buffer>([[normalizeRelPosix(config.whitepaperPath), Buffer.from(currentDoc, 'utf8')]])
        : undefined;
    const manifest = buildLedgerManifest(workspaceRoot, config.ledger, ctx, overrides);
    ledgerRootSha256 = manifest.deterministic_ledger_root_sha256;
    sealedFileCount = manifest.total_files_sealed;

    const nextJson = JSON.stringify(manifest, null, 2) + '\n';
    const prevJson = fs.existsSync(ledgerAbs) ? readTextFileSafe(ledgerAbs, MAX_RECEIPT_BYTES, workspaceRoot) : null;
    ledgerChanged = prevJson !== nextJson;
    if (ledgerChanged && !options.dryRun) {
      atomicWriteFileSync(ledgerAbs, nextJson, 0o644);
    }
  }

  const claimsEvaluated = evaluateClaims(config, ctx, currentDoc);
  const failedClaims = claimsEvaluated.filter((c) => !c.passed);

  return {
    synced: failedClaims.length === 0,
    changed: docChanged || ledgerChanged,
    whitepaperPath: normalizeRelPosix(config.whitepaperPath),
    whitepaperSha256: wpSha,
    blocksEvaluated,
    blocksChanged,
    ledgerManifestPath,
    ledgerChanged,
    ledgerRootSha256,
    sealedFileCount,
    receiptsLoaded: loadedAliases,
    claimsEvaluated,
    failedClaims
  };
}

export function verifyLivingWhitepaper(
  workspaceRoot: string,
  state: WorkspaceProjection,
  events?: StreamEvent[],
  options: { configPath?: string } = {}
): WhitepaperVerifyResult {
  const config = loadWhitepaperConfig(workspaceRoot, options.configPath);
  const wpAbs = resolveConfinedReadPath(workspaceRoot, config.whitepaperPath, 'whitepaper');
  const currentDoc = readTextFileSafe(wpAbs, MAX_WHITEPAPER_BYTES, workspaceRoot);
  if (currentDoc === null) {
    throw new Error(`Whitepaper "${config.whitepaperPath}" is unreadable or exceeds ${MAX_WHITEPAPER_BYTES} bytes.`);
  }

  const { ctx } = loadEvaluationContext(workspaceRoot, config, state, events);
  const driftedBlocks: string[] = [];
  const missingMarkers: string[] = [];
  const errors: string[] = [];

  for (const block of config.blocks) {
    const prefix = block.markerPrefix ?? config.markerPrefix;
    const body = renderLivingBlock(block, ctx, state, events);
    try {
      const replaced = replaceLivingBlockInDocument(currentDoc, prefix, block.id, body);
      if (replaced.changed) {
        driftedBlocks.push(block.id);
        errors.push(`Block "${block.id}" drifted from live receipts / SoR state.`);
      }
    } catch (err) {
      missingMarkers.push(block.id);
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let ledgerManifestPath: string | null = null;
  let ledgerDrift = false;
  let expectedLedgerRootSha256: string | null = null;
  let actualLedgerRootSha256: string | null = null;
  const tamperedFiles: string[] = [];
  const missingSealedFiles: string[] = [];
  const extraSealedFiles: string[] = [];
  let sealedFileCount = 0;

  if (config.ledger) {
    ledgerManifestPath = normalizeRelPosix(config.ledger.manifestPath);
    const recomputed = buildLedgerManifest(workspaceRoot, config.ledger, ctx);
    expectedLedgerRootSha256 = recomputed.deterministic_ledger_root_sha256;
    sealedFileCount = recomputed.total_files_sealed;

    const ledgerAbs = assertSafeRelativeWorkspacePath(workspaceRoot, ledgerManifestPath, 'ledger manifest');
    if (!fs.existsSync(ledgerAbs) || !isPathConfinedToRoot(workspaceRoot, ledgerAbs)) {
      ledgerDrift = true;
      errors.push(`Ledger manifest "${ledgerManifestPath}" is missing or unconfined.`);
    } else {
      const rawLedger = readTextFileSafe(ledgerAbs, MAX_RECEIPT_BYTES, workspaceRoot);
      if (!rawLedger) {
        ledgerDrift = true;
        errors.push(`Ledger manifest "${ledgerManifestPath}" is unreadable.`);
      } else {
        let onDisk: LedgerManifest | null = null;
        try {
          onDisk = JSON.parse(rawLedger) as LedgerManifest;
        } catch {
          ledgerDrift = true;
          errors.push(`Ledger manifest "${ledgerManifestPath}" contains invalid JSON.`);
        }
        if (onDisk) {
          actualLedgerRootSha256 =
            typeof onDisk.deterministic_ledger_root_sha256 === 'string'
              ? onDisk.deterministic_ledger_root_sha256
              : null;

          const diskMap = new Map<string, SealedFileEntry>();
          let duplicateOrMalformedEntries = false;
          if (!Array.isArray(onDisk.files)) {
            duplicateOrMalformedEntries = true;
          } else {
            for (const entry of onDisk.files) {
              if (
                !entry ||
                typeof entry.path !== 'string' ||
                typeof entry.sha256 !== 'string' ||
                typeof entry.bytes !== 'number' ||
                diskMap.has(entry.path)
              ) {
                duplicateOrMalformedEntries = true;
                continue;
              }
              diskMap.set(entry.path, entry);
            }
          }

          const recomputedMap = new Map<string, SealedFileEntry>();
          for (const entry of recomputed.files) {
            recomputedMap.set(entry.path, entry);
            const diskEntry = diskMap.get(entry.path);
            if (!diskEntry) {
              extraSealedFiles.push(entry.path);
            } else if (diskEntry.sha256 !== entry.sha256 || diskEntry.bytes !== entry.bytes) {
              tamperedFiles.push(entry.path);
            }
          }
          for (const p of diskMap.keys()) {
            if (!recomputedMap.has(p)) {
              missingSealedFiles.push(p);
            }
          }

          const schemaMismatch = onDisk.schema_version !== recomputed.schema_version;
          const countMismatch = onDisk.total_files_sealed !== recomputed.total_files_sealed;
          const orderMismatch =
            Array.isArray(onDisk.files) &&
            onDisk.files.length === recomputed.files.length &&
            onDisk.files.some((entry, idx) => entry?.path !== recomputed.files[idx]?.path);
          const telemetryMismatch =
            canonicalJson(onDisk.audit_telemetry ?? null) !== canonicalJson(recomputed.audit_telemetry ?? null);

          if (
            actualLedgerRootSha256 !== expectedLedgerRootSha256 ||
            tamperedFiles.length > 0 ||
            missingSealedFiles.length > 0 ||
            extraSealedFiles.length > 0 ||
            duplicateOrMalformedEntries ||
            schemaMismatch ||
            countMismatch ||
            orderMismatch ||
            telemetryMismatch
          ) {
            ledgerDrift = true;
            const details: string[] = [];
            if (tamperedFiles.length > 0) details.push(`tampered: ${tamperedFiles.join(', ')}`);
            if (missingSealedFiles.length > 0) details.push(`missing: ${missingSealedFiles.join(', ')}`);
            if (extraSealedFiles.length > 0) details.push(`unsealed: ${extraSealedFiles.join(', ')}`);
            if (duplicateOrMalformedEntries) details.push('duplicate or malformed files entries');
            if (schemaMismatch) details.push(`schema_version mismatch (${String(onDisk.schema_version)} != ${recomputed.schema_version})`);
            if (countMismatch) details.push(`total_files_sealed mismatch (${String(onDisk.total_files_sealed)} != ${recomputed.total_files_sealed})`);
            if (orderMismatch) details.push('non-canonical file order');
            if (telemetryMismatch) details.push('audit_telemetry tampered/drifted');
            errors.push(
              `Ledger drift detected: on-disk root "${actualLedgerRootSha256 ?? 'null'}" != recomputed "${expectedLedgerRootSha256}"` +
                (details.length > 0 ? ` (${details.join('; ')})` : '')
            );
          }
        }
      }
    }
  }

  const claimsEvaluated = evaluateClaims(config, ctx, currentDoc);
  const failedClaims = claimsEvaluated.filter((c) => !c.passed);
  for (const fc of failedClaims) {
    errors.push(`Claim "${fc.id}" failed: got "${fc.actual}", expected "${fc.expected}"`);
  }

  const valid =
    driftedBlocks.length === 0 &&
    missingMarkers.length === 0 &&
    !ledgerDrift &&
    failedClaims.length === 0 &&
    errors.length === 0;

  return {
    valid,
    whitepaperPath: normalizeRelPosix(config.whitepaperPath),
    whitepaperSha256: sha256Hex(Buffer.from(currentDoc, 'utf8')),
    driftedBlocks,
    missingMarkers,
    ledgerManifestPath,
    ledgerDrift,
    expectedLedgerRootSha256,
    actualLedgerRootSha256,
    tamperedFiles,
    missingSealedFiles,
    extraSealedFiles,
    sealedFileCount,
    failedClaims,
    errors
  };
}
