import { createHash, timingSafeEqual } from 'crypto';
import type { McpClass, McpToken } from './mcp-config';

export type AuthResult =
  | { ok: true; id: string; klass: McpClass }
  | { ok: false };

const REJECT: AuthResult = Object.freeze({ ok: false }) as AuthResult;
/** Exactly one scheme, one space, one token made of URL-safe characters. Anything else is rejected without a compare. */
const HEADER_RE = /^Bearer ([A-Za-z0-9_-]{1,512})$/;

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/**
 * Checks a presented `Authorization` header against the configured tokens.
 *
 * Timing: the presented value is reduced to a fixed-length SHA-256 digest and compared with `timingSafeEqual`
 * against the digest of EVERY configured token, with no early exit on a match, so neither the length of the
 * guess nor a matching prefix nor the position of the matching token changes the work done. A malformed header
 * is compared as the digest of a fixed dummy so the rejection path costs the same.
 *
 * Tokens are held as digests only; the object has no enumerable secret and serialises to nothing useful.
 */
export class TokenAuthenticator {
  private entries: { id: string; klass: McpClass; digest: Buffer }[] = [];
  private readonly dummy = digest('lv-s3-mcp-dummy-token');

  /** Test hooks: observe the compare loop without changing it. */
  onCompare?: (id: string) => void;
  onTimingSafe?: () => void;

  constructor(tokens: McpToken[]) {
    this.reload(tokens);
  }

  reload(tokens: McpToken[]): void {
    this.entries = tokens.map((t) => ({
      id: t.id,
      klass: t.klass,
      digest: digest(t.token),
    }));
  }

  check(header: string | string[] | undefined): AuthResult {
    // A duplicated Authorization header arrives as an array in some stacks: never pick one of them.
    const value = typeof header === 'string' ? header : undefined;
    const m = value === undefined ? null : HEADER_RE.exec(value);
    const presented = m ? digest(m[1]!) : this.dummy;
    let hit: { id: string; klass: McpClass } | null = null;
    for (const e of this.entries) {
      this.onCompare?.(e.id);
      this.onTimingSafe?.();
      const same = timingSafeEqual(presented, e.digest);
      if (same && m && hit === null) hit = { id: e.id, klass: e.klass };
    }
    return hit ? { ok: true, id: hit.id, klass: hit.klass } : REJECT;
  }

  /** Metadata only (ids and classes), safe to log. */
  describe(): { id: string; klass: McpClass }[] {
    return this.entries.map((e) => ({ id: e.id, klass: e.klass }));
  }

  toJSON(): { tokens: number } {
    return { tokens: this.entries.length };
  }

  toString(): string {
    return `TokenAuthenticator(${this.entries.length})`;
  }
}
