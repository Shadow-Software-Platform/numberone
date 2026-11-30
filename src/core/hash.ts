import { createHash } from 'node:crypto';

const MAX_CANONICAL_DEPTH = 64;
const MAX_CANONICAL_NODES = 100_000;

interface CanonicalBudget {
  visited: number;
}

function serializeCanonical(
  value: unknown,
  depth: number,
  inArray: boolean,
  key: string,
  budget: CanonicalBudget
): string | undefined {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error(`canonicalJson: maximum nesting depth (${MAX_CANONICAL_DEPTH}) exceeded`);
  }
  budget.visited += 1;
  if (budget.visited > MAX_CANONICAL_NODES) {
    throw new Error(`canonicalJson: maximum node budget (${MAX_CANONICAL_NODES}) exceeded`);
  }

  if (value !== null && typeof value === 'object') {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      return serializeCanonical(maybeToJson.call(value, key), depth + 1, inArray, key, budget);
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean) {
      value = value.valueOf();
    }
  }

  if (value === null) return 'null';

  const t = typeof value;
  if (t === 'bigint') {
    throw new TypeError('canonicalJson: BigInt values are not JSON-serializable');
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    return inArray ? 'null' : undefined;
  }
  if (t === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (t === 'boolean' || t === 'string') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    // Use indexed loop (not .map) so sparse array holes serialize as `null`, matching JSON.stringify
    const items: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      items[i] = serializeCanonical(value[i], depth + 1, true, String(i), budget) ?? 'null';
    }
    return '[' + items.join(',') + ']';
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const serialized = serializeCanonical(obj[k], depth + 1, false, k, budget);
    if (serialized !== undefined) {
      pairs.push(`${JSON.stringify(k)}:${serialized}`);
    }
  }
  return '{' + pairs.join(',') + '}';
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys.
 * Strictly matches JSON.stringify semantics so in-memory hashes always equal on-disk reload hashes.
 */
export function canonicalJson(value: unknown): string {
  const out = serializeCanonical(value, 0, false, '', { visited: 0 });
  if (out === undefined) {
    throw new TypeError('canonicalJson: top-level value is not JSON-serializable');
  }
  return out;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashObject(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export const GENESIS_HASH = '0'.repeat(64);
