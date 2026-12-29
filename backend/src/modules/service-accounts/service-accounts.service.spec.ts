import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ServiceAccountEntity } from '../../entities/service-account.entity';
import { ServiceAccountPolicyEntity } from '../../entities/service-account-policy.entity';
import { ServiceAccountsService } from './service-accounts.service';

describe('ServiceAccountsService', () => {
  let service: ServiceAccountsService;

  const repoDelete = jest.fn();
  const repoExist = jest.fn();
  const repoUpdate = jest.fn();
  const joinDelete = jest.fn();

  beforeEach(async () => {
    jest.clearAllMocks();
    repoDelete.mockResolvedValue({ affected: 1 });
    repoExist.mockResolvedValue(true);
    repoUpdate.mockResolvedValue({ affected: 1 });
    joinDelete.mockResolvedValue({ affected: 2 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ServiceAccountsService,
        {
          provide: getRepositoryToken(ServiceAccountEntity),
          useValue: {
            delete: repoDelete,
            exist: repoExist,
            update: repoUpdate,
          },
        },
        {
          provide: getRepositoryToken(ServiceAccountPolicyEntity),
          useValue: { delete: joinDelete },
        },
        {
          provide: ConfigService,
          useValue: { getOrThrow: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(ServiceAccountsService);
  });

  describe('delete', () => {
    /**
     * Ensures SA delete removes service_account_policies join rows first
     * (mirrors IamPolicyService policy-delete cleanup).
     */
    it('removes join rows before deleting the service account', async () => {
      await service.delete(42);

      expect(joinDelete).toHaveBeenCalledWith({ serviceAccountId: 42 });
      expect(repoDelete).toHaveBeenCalledWith({ id: 42 });
    });

    it('is NotFound for an unknown id and deletes nothing', async () => {
      repoExist.mockResolvedValue(false);
      await expect(service.delete(999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(joinDelete).not.toHaveBeenCalled();
      expect(repoDelete).not.toHaveBeenCalled();
    });
  });

  describe('disable', () => {
    it('disables an existing account', async () => {
      await service.disable(42);
      expect(repoUpdate).toHaveBeenCalledWith({ id: 42 }, { disabled: true });
    });

    it('is NotFound for an unknown id', async () => {
      repoUpdate.mockResolvedValue({ affected: 0 });
      await expect(service.disable(999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
  describe('updateAllowedBuckets', () => {
    it('stores the normalised allow-list as JSON and returns it', async () => {
      const out = await service.updateAllowedBuckets(7, [' a ', 'b', 'a', '']);
      expect(out).toEqual(['a', 'b']);
      expect(repoUpdate).toHaveBeenCalledWith(
        { id: 7 },
        { allowedBuckets: JSON.stringify(['a', 'b']) },
      );
    });

    it('is NotFound for an unknown id', async () => {
      repoUpdate.mockResolvedValue({ affected: 0 });
      await expect(
        service.updateAllowedBuckets(999, ['a']),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses to widen to "all buckets" (null): that is a different, explicit decision', async () => {
      await expect(
        service.updateAllowedBuckets(7, null as unknown as string[]),
      ).rejects.toThrow();
      expect(repoUpdate).not.toHaveBeenCalled();
    });
  });
});
