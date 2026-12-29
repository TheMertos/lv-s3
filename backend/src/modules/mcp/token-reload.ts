import * as fs from 'fs';
import { loadTokens, McpConfigError } from './mcp-config';
import type { TokenAuthenticator } from './token-auth';

/**
 * Rotation and revocation without a restart. With `MCP_TOKENS_FILE` the file is re-read on SIGHUP and on a timer (a
 * mounted Secret changes on disk when it is updated, but a pod cannot be signalled by the kubelet).
 *  - a valid file replaces the whole token set: a token that is no longer in it stops working on the next request;
 *  - an emptied file revokes every token (fail closed);
 *  - an invalid file changes nothing and logs a fixed message, never the content (a typo must not lock everyone out).
 * Returns a function that stops the timer and removes the SIGHUP handler.
 */
export function startTokenReload(
  auth: TokenAuthenticator,
  env: Record<string, string | undefined>,
  opts: { intervalMs?: number; log?: (message: string) => void } = {},
): () => void {
  const file = env.MCP_TOKENS_FILE?.trim();
  if (!file) return () => undefined;
  const log = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  let last = '';
  try {
    last = fs.readFileSync(file, 'utf8');
  } catch {
    /* the first read happened at start-up; a later failure is handled in tick */
  }
  const tick = (force: boolean): void => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      if (force)
        log(
          'mcp token reload rejected: file cannot be read, keeping the current tokens',
        );
      return;
    }
    if (!force && text === last) return;
    last = text;
    try {
      const tokens = loadTokens(env);
      auth.reload(tokens);
      log(`mcp tokens reloaded: ${tokens.length} token(s) active`);
    } catch (e) {
      const why = e instanceof McpConfigError ? e.message : 'unexpected error';
      log(`mcp token reload rejected: ${why}; keeping the current tokens`);
    }
  };
  const timer = setInterval(() => tick(false), opts.intervalMs ?? 15_000);
  timer.unref();
  const onHup = (): void => tick(true);
  process.on('SIGHUP', onHup);
  return () => {
    clearInterval(timer);
    process.off('SIGHUP', onHup);
  };
}
