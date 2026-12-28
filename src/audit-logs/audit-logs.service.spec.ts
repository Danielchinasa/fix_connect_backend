import { AuditOutcome, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { sanitizeAuditMetadata } from './audit-sanitizer';
import { AuditLogsService } from './audit-logs.service';

describe('sanitizeAuditMetadata', () => {
  it('redacts sensitive keys recursively while keeping safe fields', () => {
    const result = sanitizeAuditMetadata({
      email: 'admin@fixconnect.app',
      password: 'SuperSecretPassword!',
      nested: {
        refreshToken: 'jwt-refresh',
        otpCode: '123456',
        reason: 'Policy violation',
      },
    }) as Record<string, unknown>;

    expect(result.email).toBe('admin@fixconnect.app');
    expect(result.password).toBe('[REDACTED]');
    expect(result.nested).toEqual({
      refreshToken: '[REDACTED]',
      otpCode: '[REDACTED]',
      reason: 'Policy violation',
    });
  });
});

describe('AuditLogsService', () => {
  let service: AuditLogsService;
  let prisma: {
    auditLog: {
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
  };

  beforeEach(() => {
    prisma = {
      auditLog: {
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    service = new AuditLogsService(prisma as unknown as PrismaService);
  });

  it('records sanitized audit logs and never throws if DB write fails', async () => {
    prisma.auditLog.create.mockRejectedValueOnce(new Error('db unavailable'));

    await expect(
      service.record({
        actorId: 'admin-1',
        actorRole: Role.ADMIN,
        action: 'ADMIN.USER_STATUS_UPDATED',
        entityType: 'User',
        entityId: 'user-2',
        outcome: AuditOutcome.SUCCESS,
        metadata: { password: 'leak', isActive: false },
      }),
    ).resolves.toBeUndefined();

    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'ADMIN.USER_STATUS_UPDATED',
          metadata: { password: '[REDACTED]', isActive: false },
        }),
      }),
    );
  });

  it('returns paginated audit logs filtered by actorRole and outcome', async () => {
    const rows = [{ id: 'log-1', action: 'CUSTOMER.BOOKING_CREATED' }];
    prisma.auditLog.findMany.mockResolvedValueOnce(rows);
    prisma.auditLog.count.mockResolvedValueOnce(12);

    const res = await service.findAll({
      page: 2,
      limit: 5,
      actorRole: Role.CUSTOMER,
      outcome: AuditOutcome.SUCCESS,
    });

    expect(res).toEqual({
      data: rows,
      meta: {
        total: 12,
        page: 2,
        limit: 5,
        totalPages: 3,
        hasNextPage: true,
        hasPreviousPage: true,
      },
    });
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          actorRole: Role.CUSTOMER,
          outcome: AuditOutcome.SUCCESS,
        }),
        skip: 5,
        take: 5,
      }),
    );
  });
});
