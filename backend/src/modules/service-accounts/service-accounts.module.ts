import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ServiceAccountEntity } from '../../entities/service-account.entity';
import { ServiceAccountPolicyEntity } from '../../entities/service-account-policy.entity';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { ClaimsService } from './claims.service';
import { IamModule } from '../iam/iam.module';
import { ServiceAccountsService } from './service-accounts.service';
import { ServiceAccountsController } from './service-accounts.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ServiceAccountEntity,
      ServiceAccountPolicyEntity,
      McpSecretClaimEntity,
    ]),
    IamModule,
  ],
  controllers: [ServiceAccountsController],
  providers: [ServiceAccountsService, ClaimsService],
  exports: [ServiceAccountsService, ClaimsService],
})
export class ServiceAccountsModule {}
