import {
  PositiveIntPipe,
  parsePositiveInt,
} from '../../common/positive-int.pipe';
import {
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  Delete,
  Param,
  Patch,
  Req,
  Res,
  HttpCode,
  NotFoundException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { IamPolicyDto } from '../iam/dto/iam-policy.dto';
import { toIamPolicyDto } from '../iam/iam-policy.mapper';
import { IamPolicyService } from '../iam/iam-policy.service';
import { ServiceAccountsService } from './service-accounts.service';
import { CreateServiceAccountDto } from './dto/create-service-account.dto';
import { ServiceAccountCreatedDto } from './dto/service-account-created.dto';
import { ServiceAccountListItemDto } from './dto/service-account-list-item.dto';
import { AuditService } from '../audit/audit.service';
import { ClaimsService } from './claims.service';
import { ApiStandardErrors } from '../../common/swagger/api-error.decorator';
import { resolveClientIp } from '../../common/client-ip';

type AuthedRequest = Request & { user: { userId: number; username?: string } };

@ApiTags('service-accounts')
@ApiBearerAuth()
@ApiStandardErrors()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('service-accounts')
export class ServiceAccountsController {
  constructor(
    private readonly svc: ServiceAccountsService,
    private readonly audit: AuditService,
    private readonly iam: IamPolicyService,
    private readonly claims: ClaimsService,
  ) {}

  @Post()
  @ApiCreatedResponse({ type: ServiceAccountCreatedDto })
  async create(
    @Req() req: AuthedRequest,
    @Body() dto: CreateServiceAccountDto,
  ): Promise<ServiceAccountCreatedDto> {
    const created = await this.svc.create(dto.label, dto.allowedBuckets);
    await this.audit.record({
      action: 'SERVICE_ACCOUNT_CREATE',
      actorId: req.user.userId,
      actorName: req.user.username ?? null,
      resourceType: 'service_account',
      resourceId: created.accessKey,
      metadata: { label: created.label },
      ip: resolveClientIp(req, req.ip),
    });
    return created;
  }

  /**
   * Redeems a one-time claim created by the MCP server for a new service account. Needs an admin login: the secret
   * never travels through MCP. The first redemption returns the access key and secret, every later one is a 404.
   */
  @Post('claims/:id/redeem')
  @HttpCode(200)
  @ApiOkResponse({
    description:
      'Access key and secret key (shown once). 404 when unknown, used or expired.',
  })
  async redeemClaim(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ accessKey: string; secretKey: string }> {
    res.setHeader('Cache-Control', 'no-store');
    const out = await this.claims.redeem(id);
    if (!out) throw new NotFoundException('Claim not found');
    await this.audit.record({
      action: 'SERVICE_ACCOUNT_CLAIM_REDEEM',
      actorId: req.user.userId,
      actorName: req.user.username ?? null,
      resourceType: 'service_account',
      resourceId: out.accessKey,
      ip: resolveClientIp(req, req.ip),
    });
    return out;
  }

  @Get()
  @ApiOkResponse({ type: [ServiceAccountListItemDto] })
  async list(): Promise<ServiceAccountListItemDto[]> {
    return this.svc.list();
  }

  /**
   * Lists IAM policies attached to a service account.
   * @param id - Service account id string from path
   * @returns Attached policy DTOs
   */
  @Get(':id/policies')
  @ApiOkResponse({ type: [IamPolicyDto] })
  async listPolicies(
    @Param('id', PositiveIntPipe) idParam: string,
  ): Promise<IamPolicyDto[]> {
    const rows = await this.iam.listForServiceAccount(
      parsePositiveInt(idParam),
    );
    return rows.map(toIamPolicyDto);
  }

  @Patch(':id/disable')
  @ApiOkResponse()
  async disable(
    @Req() req: AuthedRequest,
    @Param('id', PositiveIntPipe) idParam: string,
  ): Promise<void> {
    const accountId = parsePositiveInt(idParam);
    await this.svc.disable(accountId);
    await this.audit.record({
      action: 'SERVICE_ACCOUNT_DISABLE',
      actorId: req.user.userId,
      actorName: req.user.username ?? null,
      resourceType: 'service_account',
      resourceId: String(parsePositiveInt(idParam)),
      ip: resolveClientIp(req, req.ip),
    });
  }

  @Delete(':id')
  @ApiOkResponse()
  async remove(
    @Req() req: AuthedRequest,
    @Param('id', PositiveIntPipe) idParam: string,
  ): Promise<void> {
    await this.svc.delete(parsePositiveInt(idParam));
    await this.audit.record({
      action: 'SERVICE_ACCOUNT_DELETE',
      actorId: req.user.userId,
      actorName: req.user.username ?? null,
      resourceType: 'service_account',
      resourceId: String(parsePositiveInt(idParam)),
      ip: resolveClientIp(req, req.ip),
    });
  }
}
