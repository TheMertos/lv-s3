import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger, ExceptionFilter } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cookieParser = require('cookie-parser');
import * as express from 'express';
import * as fs from 'fs';
import { AdminAppModule } from './admin-app.module';
import { S3AppModule } from './s3-app.module';
import { StorageService } from './modules/storage/storage.service';
import { s3CorsOptionsDelegate } from './modules/s3-api/s3-cors';
import { runMigrations } from './migration-runner';
import { ConnectionTracker } from './common/graceful-shutdown';
import { runShutdown } from './common/shutdown-sequence';
import { SpaNotFoundFilter } from './spa-not-found.filter';
import { installFirstByteTimeout } from './common/first-byte-timeout';
import { parseMcpConfig } from './modules/mcp/mcp-config';
import { buildRuntime } from './modules/mcp/runtime';
import { startMcpHttp } from './modules/mcp/http-listener';
import { startTokenReload } from './modules/mcp/token-reload';
import { ApiExceptionFilter } from './common/api-exception.filter';
import {
  isAdminSwaggerEnabled,
  trustProxySetting,
  validateEnv,
} from './config/validate-env';
import { resolveDatabaseOptions } from './config/database-config';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  ExpressAdapter,
  type NestExpressApplication,
} from '@nestjs/platform-express';

const logger = new Logger('Bootstrap');

/**
 * Applies reverse-proxy trust settings to a Nest Express app when configured.
 */
function applyTrustProxy(app: NestExpressApplication): void {
  const setting = trustProxySetting();
  if (setting !== undefined) {
    app.set('trust proxy', setting);
    logger.log(`trust proxy enabled: ${setting}`);
  }
}

/** Positive integer from the environment (milliseconds); `allowZero` for delays that may be disabled. */
function positiveEnv(
  name: string,
  fallback: number,
  allowZero = false,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < (allowZero ? 0 : 1)) return fallback;
  return n;
}

/** A connection that sends nothing for this long is closed (see first-byte-timeout.ts). */
const FIRST_BYTE_TIMEOUT_MS = parseInt(
  process.env.FIRST_BYTE_TIMEOUT_MS ?? '15000',
  10,
);

async function bootstrap() {
  validateEnv();
  // Fail fast: an MCP listener without a valid token must never start (this throws before anything is opened).
  const mcpConfig = parseMcpConfig();

  const database = resolveDatabaseOptions();
  const isProd = process.env.NODE_ENV === 'production';

  if (database.type === 'sqlite') {
    await fsp.mkdir(path.dirname(database.database), { recursive: true });
  }
  await runMigrations();
  logger.log('Migrations applied');
  const storageRoot = process.env.STORAGE_ROOT ?? './data/storage';
  await fsp.mkdir(storageRoot, { recursive: true });

  const adminPort = parseInt(process.env.ADMIN_PORT ?? '9001', 10);
  const s3Port = parseInt(process.env.S3_PORT ?? '9000', 10);

  const publicDir = path.join(__dirname, 'public');
  const expressApp = express();
  if (fs.existsSync(publicDir)) {
    expressApp.use(express.static(publicDir));
    logger.log(`Static first: ${publicDir}`);
  }

  const admin = await NestFactory.create<NestExpressApplication>(
    AdminAppModule,
    new ExpressAdapter(expressApp),
  );
  applyTrustProxy(admin);
  admin.use(cookieParser());
  admin.use(
    helmet({
      contentSecurityPolicy: isProd ? undefined : false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  admin.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  const globalFilters: ExceptionFilter[] = [new ApiExceptionFilter()];
  if (fs.existsSync(publicDir)) {
    globalFilters.push(new SpaNotFoundFilter(publicDir));
  }
  admin.useGlobalFilters(...globalFilters);
  const origin =
    process.env.CORS_ADMIN_ORIGIN ??
    (isProd ? `http://localhost:${adminPort}` : 'http://localhost:5173');
  admin.enableCors({
    origin: origin.split(',').map((o) => o.trim()),
    credentials: true,
  });
  if (isAdminSwaggerEnabled()) {
    const swagger = new DocumentBuilder()
      .setTitle('LV S3 Admin API')
      .setDescription('Admin console API for bucket and identity management')
      .setVersion('1.0.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup(
      'docs',
      admin,
      SwaggerModule.createDocument(admin, swagger),
    );
  }

  await admin.init();
  const adminServer = admin.getHttpServer() as import('http').Server;
  // installed before the first request so in-flight requests are counted during a shutdown
  installFirstByteTimeout(adminServer, FIRST_BYTE_TIMEOUT_MS);
  const adminTracker = new ConnectionTracker(adminServer);
  await admin.listen(adminPort, '0.0.0.0');

  const s3 = await NestFactory.create<NestExpressApplication>(S3AppModule, {
    bodyParser: false,
  });
  applyTrustProxy(s3);
  s3.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  const s3Origin = process.env.CORS_S3_ORIGIN ?? origin;
  s3.enableCors(
    s3CorsOptionsDelegate(
      s3.get(StorageService),
      s3Origin.split(',').map((o) => o.trim()),
    ),
  );
  await s3.init();
  const s3Server = s3.getHttpServer() as import('http').Server;
  installFirstByteTimeout(s3Server, FIRST_BYTE_TIMEOUT_MS);
  const s3Tracker = new ConnectionTracker(s3Server);
  await s3.listen(s3Port, '0.0.0.0');

  // The MCP Streamable HTTP listener: its own port, off unless MCP_HTTP_PORT is set, never routed by the public ingress.
  let mcpTracker: ConnectionTracker | null = null;
  let stopTokenReload: () => void = () => undefined;
  if (mcpConfig.http) {
    const rt = buildRuntime(admin);
    stopTokenReload = startTokenReload(rt.auth, process.env);
    await startMcpHttp(
      {
        cfg: rt.cfg,
        auth: rt.auth,
        registry: rt.registry,
        lockout: rt.lockout,
        metrics: rt.metrics,
        audit: rt.audit,
        trustProxy: rt.trustProxy,
        version: rt.version,
      },
      (srv) => {
        installFirstByteTimeout(srv, FIRST_BYTE_TIMEOUT_MS);
        mcpTracker = new ConnectionTracker(srv);
      },
    );
    logger.log(
      `MCP HTTP ${mcpConfig.http.host}:${mcpConfig.http.port} (${rt.registry.names().length} tools, readOnly=${rt.cfg.readOnly})`,
    );
  }

  // SIGTERM (rolling restart) and SIGINT: fail readiness first, let running downloads/uploads finish, then close.
  // Kubernetes sends SIGTERM and waits terminationGracePeriodSeconds before SIGKILL; keep SHUTDOWN_GRACE_MS below it.
  const graceMs = positiveEnv('SHUTDOWN_GRACE_MS', 25_000);
  const noticeMs = positiveEnv('SHUTDOWN_NOTICE_MS', 3_000, true);
  const onSignal = (signal: string) => {
    logger.log(`${signal} received`);
    void runShutdown({
      servers: [
        { name: 's3', tracker: s3Tracker },
        { name: 'admin', tracker: adminTracker },
        ...(mcpTracker ? [{ name: 'mcp', tracker: mcpTracker }] : []),
      ],
      noticeDelayMs: noticeMs,
      graceMs,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      closeApps: async () => {
        stopTokenReload();
        await s3.close();
        await admin.close();
      },
      log: (m) => logger.log(m),
    }).then(
      () => process.exit(0),
      (e) => {
        logger.error(String(e));
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  logger.log(`Admin + UI 0.0.0.0:${adminPort}`);
  logger.log(`S3 API 0.0.0.0:${s3Port}`);
}

bootstrap().catch((e) => {
  console.error(e);
  process.exit(1);
});
