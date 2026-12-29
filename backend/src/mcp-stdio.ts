import 'reflect-metadata';
import { Writable } from 'stream';
import { NestFactory } from '@nestjs/core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AdminAppModule } from './admin-app.module';
import { runMigrations } from './migration-runner';
import { validateEnv } from './config/validate-env';
import { buildRuntime } from './modules/mcp/runtime';
import { buildMcpServer } from './modules/mcp/mcp-server';

/**
 * Local MCP entry over stdio: `node dist/mcp-stdio.js`. It opens NO listening port and has no token (the process
 * boundary is the access control: whoever can start it can already read the database and the storage root); the class
 * of the caller is `MCP_STDIO_CLASS` (default write).
 *
 * stdout carries the protocol and nothing else. Anything that would write to stdout (console.log, a library) is
 * redirected to stderr, and the protocol gets its own stream bound to the real stdout.
 */
export function isolateStdout(): Writable {
  const realWrite = process.stdout.write.bind(process.stdout) as (
    chunk: unknown,
    cb?: (err?: Error | null) => void,
  ) => boolean;
  const protocolOut = new Writable({
    write(chunk, _enc, cb) {
      realWrite(chunk, cb);
    },
  });
  const toStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    (toStderr as (...a: unknown[]) => boolean)(
      chunk,
      ...rest,
    )) as typeof process.stdout.write;
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  return protocolOut;
}

async function main(): Promise<void> {
  const protocolOut = isolateStdout();
  // The main server runs the lifecycle runner; a second process must not.
  process.env.LIFECYCLE_RUNNER_ENABLED = 'false';
  validateEnv();
  await runMigrations();
  const app = await NestFactory.createApplicationContext(AdminAppModule, {
    logger: ['error'],
  });
  const rt = buildRuntime(app);
  const server = buildMcpServer(
    rt.registry,
    { id: 'stdio', klass: rt.cfg.stdioClass },
    rt.version,
  );
  const transport = new StdioServerTransport(process.stdin, protocolOut);
  const shutdown = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on('end', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  await server.connect(transport);
  process.stderr.write(
    `lv-s3 mcp (stdio) ready: class=${rt.cfg.stdioClass} readOnly=${rt.cfg.readOnly} tools=${rt.registry.names().length}\n`,
  );
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(
      `mcp-stdio failed: ${e instanceof Error ? e.name : 'error'}\n`,
    );
    process.exit(1);
  });
}
