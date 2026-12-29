import { isIP } from 'net';
import { Request } from 'express';
import { trustProxySetting } from '../config/validate-env';

/**
 * Resolves the client IP for rate limiting, lockout and audit.
 *
 * Behind a reverse proxy the client controls the LEFT of `X-Forwarded-For`; only the entries appended by proxies
 * you run (the RIGHT side) can be trusted. Express already implements that: with `trust proxy` set to N hops,
 * `req.ip` is the address N hops from the right. This function therefore never parses the header itself, so
 * the throttler (which uses `req.ip`) and the lockout agree on who the client is, and a forged header cannot
 * mint a fresh identity per request.
 *
 * Without TRUST_PROXY the forwarded headers are ignored and the socket address is used.
 */
export function resolveClientIp(req: Request, fallbackIp?: string): string {
  const socket = fallbackIp || req.socket?.remoteAddress || '0.0.0.0';
  if (!trustProxySetting()) return socket;
  const viaExpress = req.ip;
  if (viaExpress && isIP(stripV4Mapped(viaExpress)) !== 0) return viaExpress;
  return socket;
}

/** `::ffff:1.2.3.4` is how Node reports an IPv4 peer on a dual-stack socket. */
function stripV4Mapped(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
