import { createHash } from 'crypto';

/** Canonical JSON: object keys sorted at every level, `undefined` members dropped, arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** SHA-256 (hex) of the canonical payload an approval is bound to. */
export function payloadHash(payload: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(payload), 'utf8')
    .digest('hex');
}
