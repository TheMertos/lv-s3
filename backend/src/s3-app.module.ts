import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from './modules/database/database.module';
import { StorageModule } from './modules/storage/storage.module';
import { MultipartModule } from './modules/multipart/multipart.module';
import { IamModule } from './modules/iam/iam.module';
import { ServiceAccountEntity } from './entities/service-account.entity';
import { AdminUserEntity } from './entities/admin-user.entity';
import { SigV4Middleware } from './modules/s3-api/sigv4.middleware';
import { SseCRefusalMiddleware } from './modules/s3-api/sse-c-refusal.middleware';
import { BrowserRedirectMiddleware } from './modules/s3-api/browser-redirect.middleware';
import { S3Controller } from './modules/s3-api/s3.controller';
import { S3ExceptionFilter } from './modules/s3-api/s3-exception.filter';
import { RateLimitModule } from './modules/rate-limit/rate-limit.module';
import {
  SHARED_COUNTER_STORE,
  type SharedCounterStore,
} from './modules/rate-limit/shared-counter-store';
import { ThrottlerSharedStorage } from './modules/rate-limit/throttler-shared.storage';
import { MalwareModule } from './modules/malware/malware.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { S3HealthMiddleware } from './modules/health/s3-health.middleware';
import { HealthService } from './modules/health/health.service';
import { S3HardeningMiddleware } from './modules/s3-api/s3-hardening.middleware';
import { AccessLogMiddleware } from './modules/s3-api/access-log.middleware';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    RateLimitModule,
    MalwareModule,
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule, RateLimitModule],
      inject: [ConfigService, SHARED_COUNTER_STORE],
      useFactory: (c: ConfigService, store: SharedCounterStore) => ({
        storage: new ThrottlerSharedStorage(store),
        throttlers: [
          {
            name: 's3',
            ttl: parseInt(c.get<string>('S3_THROTTLE_TTL_MS') ?? '60000', 10),
            limit: parseInt(c.get<string>('S3_THROTTLE_LIMIT') ?? '300', 10),
          },
        ] as const,
      }),
    }),
    StorageModule,
    MultipartModule,
    MaintenanceModule,
    IamModule,
    TypeOrmModule.forFeature([ServiceAccountEntity, AdminUserEntity]),
  ],
  controllers: [S3Controller],
  providers: [
    SigV4Middleware,
    SseCRefusalMiddleware,
    BrowserRedirectMiddleware,
    S3HardeningMiddleware,
    S3HealthMiddleware,
    AccessLogMiddleware,
    HealthService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_FILTER, useClass: S3ExceptionFilter },
  ],
})
export class S3AppModule implements NestModule {
  configure(c: MiddlewareConsumer) {
    c.apply(
      AccessLogMiddleware,
      S3HardeningMiddleware,
      S3HealthMiddleware,
      BrowserRedirectMiddleware,
      SigV4Middleware,
      SseCRefusalMiddleware,
    ).forRoutes(S3Controller);
  }
}
