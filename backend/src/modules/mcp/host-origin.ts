/**
 * DNS-rebinding defence of the HTTP transport. A web page can make a browser send requests to an address the page does
 * not own by re-pointing a name at it; such a request carries the attacker's `Host` and, for cross-origin calls, an
 * `Origin`. Both must be on the operator's allow-list. Exact comparison, no wildcards, no suffix match.
 */
export function checkHostOrigin(
  headers: Record<string, string | string[] | undefined>,
  cfg: { allowedHosts: string[]; allowedOrigins: string[] },
): boolean {
  const host = headers.host;
  if (typeof host !== 'string' || host === '') return false;
  const allowedHosts = new Set(cfg.allowedHosts.map((h) => h.toLowerCase()));
  if (!allowedHosts.has(host.toLowerCase())) return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string') return false;
  return cfg.allowedOrigins
    .map((o) => o.toLowerCase())
    .includes(origin.toLowerCase());
}
