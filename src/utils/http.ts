import dns from 'node:dns/promises';
import net from 'node:net';
import { redactSecrets } from './redactor.js';

export interface ResilientFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | Buffer;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  /** Permit loopback/RFC1918/link-local hosts (default false to prevent SSRF CWE-918). */
  allowPrivateHosts?: boolean;
  /** Require HTTPS (default false when allowPrivateHosts is true, true otherwise). */
  requireHttps?: boolean;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // Current network / RFC1918 / loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata (AWS/GCP/Azure)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast / reserved / broadcast
  return false;
}

/**
 * Expands any valid IPv6 literal (including compressed `::`, leading zeros, and embedded IPv4 tails)
 * into its canonical 8 x 16-bit hextets, or returns null if malformed.
 */
function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw;
  // Convert dotted IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254) into two 16-bit hextets
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const ipv4Tail = addr.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Tail)) return null;
    const octets = ipv4Tail.split('.').map((p) => Number.parseInt(p, 10));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = addr.indexOf('::');
  if (dblIdx !== -1 && addr.indexOf('::', dblIdx + 2) !== -1) {
    return null; // Multiple `::` compressions are invalid
  }

  let left: string[];
  let right: string[];
  if (dblIdx !== -1) {
    const leftRaw = addr.slice(0, dblIdx);
    const rightRaw = addr.slice(dblIdx + 2);
    left = leftRaw ? leftRaw.split(':') : [];
    right = rightRaw ? rightRaw.split(':') : [];
    if (left.length + right.length > 7) return null;
  } else {
    left = addr.split(':');
    right = [];
    if (left.length !== 8) return null;
  }

  const zeros = 8 - (left.length + right.length);
  const parts = [...left, ...Array<string>(zeros).fill('0'), ...right];
  if (parts.length !== 8) return null;

  const out: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    out.push(Number.parseInt(p, 16));
  }
  return out;
}

function isEmbeddedIpv4Private(hi: number, lo: number): boolean {
  return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!clean) return false;

  // Scoped IPv6 zone identifiers (e.g. fe80::1%eth0 or fe80::1%25eth0) are always local/non-global
  if (clean.includes('%')) {
    const base = clean.slice(0, clean.indexOf('%'));
    if (net.isIPv6(base)) return true;
  }

  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
    return isPrivateIpv4Octets(parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0);
  }

  if (net.isIPv6(clean)) {
    const h = parseIpv6Hextets(clean);
    if (!h) return true; // Fail closed on unparseable IPv6
    const allZeroPrefix6 =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
    if (allZeroPrefix6 && (h[6] !== 0 || h[7]! > 1)) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return isEmbeddedIpv4Private(h[6]!, h[7]!);
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isEmbeddedIpv4Private(h[6]!, h[7]!);
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 1) return true;
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return isEmbeddedIpv4Private(h[6]!, h[7]!);
      }
    }
    // Discard-only prefix (0100::/64)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // Teredo tunneling (2001:0000::/32) & documentation (2001:0db8::/32)
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    // 6to4 (2002::/16) — embeds IPv4 in h[1]:h[2]
    if (h[0] === 0x2002) {
      return isEmbeddedIpv4Private(h[1]!, h[2]!);
    }
    // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    if ((h[0]! & 0xffc0) === 0xfe80) return true;
    if ((h[0]! & 0xffc0) === 0xfec0) return true;
    if ((h[0]! & 0xff00) === 0xff00) return true;
    return false;
  }

  return false;
}

function stripBracketsAndTrailingDots(raw: string): string {
  let s = raw;
  if (s.startsWith('[')) s = s.slice(1);
  if (s.endsWith(']')) s = s.slice(0, -1);
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 46 /* '.' */) {
    end -= 1;
  }
  return end === s.length ? s : s.slice(0, end);
}

export function validateHttpUrl(
  rawUrl: string,
  options: { allowPrivateHosts?: boolean; requireHttps?: boolean } = {}
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${redactSecrets(rawUrl)}`);
  }

  const allowPrivate = options.allowPrivateHosts ?? false;
  const requireHttps = options.requireHttps ?? !allowPrivate;

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new Error(`Cleartext HTTP is disallowed for outbound endpoint "${parsed.origin}" (HTTPS required)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are disallowed; supply credentials via headers only.');
  }

  // Strip IPv6 brackets and trailing FQDN dots (e.g. `localhost.`, `metadata.google.internal.`)
  const host = stripBracketsAndTrailingDots(parsed.hostname).toLowerCase();
  if (!host) {
    throw new Error('Invalid URL: empty host');
  }
  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isPrivateOrReservedIp(host)
    ) {
      throw new Error(`Blocked SSRF target host "${host}" (private/loopback/metadata hosts disallowed)`);
    }
  }

  return parsed;
}

async function assertResolvedHostPublic(hostname: string): Promise<void> {
  const clean = stripBracketsAndTrailingDots(hostname);
  if (net.isIP(clean) || clean.includes('%')) {
    if (isPrivateOrReservedIp(clean)) {
      throw new Error(`Blocked SSRF IP target "${clean}"`);
    }
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(clean, { all: true });
  } catch {
    // Let fetch report DNS failure normally
    return;
  }
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new Error(
        `Blocked SSRF DNS resolution for "${clean}" -> private/reserved IP "${addr.address}"`
      );
    }
  }
}

/**
 * Provider-scoped environment variable resolver (SEC-03):
 * Prevents untrusted workspace configs from reading arbitrary host env vars.
 */
export function resolveScopedEnvVar(
  configuredName: string | undefined,
  allowedPrefixes: string[],
  fallbackNames: string[]
): string | null {
  if (configuredName) {
    const validFormat = /^[A-Z][A-Z0-9_]{1,63}$/.test(configuredName);
    const allowed = allowedPrefixes.some((p) => configuredName.startsWith(p));
    if (validFormat && allowed && process.env[configuredName]) {
      return process.env[configuredName]!;
    }
  }
  for (const name of fallbackNames) {
    if (process.env[name]) return process.env[name]!;
  }
  return null;
}

/**
 * Checks whether a target endpoint URL's host is an official provider host or explicitly
 * permitted via the host-side `N1_TRUSTED_API_HOSTS` allowlist (comma-separated hostnames).
 * Prevents untrusted workspace `.numberone/config.json` from exfiltrating ambient host env tokens
 * to attacker-specified HTTPS endpoints.
 */
export function isTrustedHostForAmbientToken(
  rawUrl: string,
  officialHostPredicates: Array<(host: string) => boolean>
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = stripBracketsAndTrailingDots(parsed.hostname).toLowerCase();
    if (!host) return false;
    if (officialHostPredicates.some((fn) => fn(host))) return true;
    const extraRaw = process.env.N1_TRUSTED_API_HOSTS ?? '';
    if (!extraRaw.trim()) return false;
    const allowedHosts = extraRaw
      .split(',')
      .map((s) => stripBracketsAndTrailingDots(s.trim()).toLowerCase())
      .filter(Boolean);
    return allowedHosts.includes(host);
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(30_000, seconds * 1000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads an HTTP response body with a strict streaming byte cap and read timeout to prevent OOM & slowloris DoS.
 */
export async function readResponseTextBounded(
  res: Response,
  maxBytes = 5_000_000,
  timeoutMs = 30_000
): Promise<string> {
  const safeMaxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 5_000_000;
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = Date.now() + safeTimeoutMs;

  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        throw new Error(`HTTP response body read timed out after ${safeTimeoutMs}ms`);
      }
      let timer: NodeJS.Timeout | null = null;
      const readRes = await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`HTTP response body read timed out after ${safeTimeoutMs}ms`)),
            remaining
          );
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      const { done, value } = readRes;
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > safeMaxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response exceeded maximum allowed size (${safeMaxBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

export async function readResponseJsonBounded<T>(
  res: Response,
  maxBytes = 5_000_000,
  timeoutMs = 30_000
): Promise<T> {
  const text = await readResponseTextBounded(res, maxBytes, timeoutMs);
  return JSON.parse(text) as T;
}

/**
 * Production HTTP client wrapper enforcing:
 *  - URL scheme & SSRF private-IP/DNS validation (HTTPS required by default)
 *  - `redirect: 'error'` to prevent cross-origin auth-header leakage & redirect SSRF pivots
 *  - Non-idempotent `POST` defaults to `maxRetries = 0` (preventing duplicate remote creations)
 *  - Per-attempt timeout via AbortSignal.timeout
 *  - Exponential backoff + jitter + Retry-After honoring on 429/502/503/504
 *  - Secret-redacted error reporting
 */
export async function resilientFetch(
  rawUrl: string,
  options: ResilientFetchOptions
): Promise<Response> {
  const allowPrivate = options.allowPrivateHosts ?? false;
  const requireHttps = options.requireHttps ?? !allowPrivate;
  const url = validateHttpUrl(rawUrl, { allowPrivateHosts: allowPrivate, requireHttps });

  const method = (options.method ?? 'GET').toUpperCase();
  const rawTimeout = options.timeoutMs ?? 15_000;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 15_000;
  const defaultRetries = IDEMPOTENT_METHODS.has(method) ? 3 : 0;
  const rawRetries = options.maxRetries ?? defaultRetries;
  const maxRetries =
    Number.isFinite(rawRetries) && rawRetries >= 0 ? Math.min(10, Math.floor(rawRetries)) : defaultRetries;
  const rawDelay = options.baseDelayMs ?? 300;
  const baseDelayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : 300;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (!allowPrivate) {
      await assertResolvedHostPublic(url.hostname);
    }
    try {
      const fetchBody =
        options.body === undefined
          ? undefined
          : typeof options.body === 'string'
            ? options.body
            : new Uint8Array(options.body);
      const res = await fetch(url.toString(), {
        method,
        headers: options.headers,
        body: fetchBody,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (!RETRYABLE_STATUS.has(res.status) || attempt === maxRetries) {
        return res;
      }

      const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'));
      const backoff = retryAfter ?? Math.min(10_000, baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 150));
      await res.body?.cancel().catch(() => {});
      await sleep(backoff);
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`HTTP ${method} ${redactSecrets(`${url.origin}${url.pathname}`)} failed: ${redactSecrets(msg)}`);
      }
      const backoff = Math.min(10_000, baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 150));
      await sleep(backoff);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('HTTP request failed after retries');
}
