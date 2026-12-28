import { CallHandler, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { AuditOutcome, Role } from '@prisma/client';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditLogInterceptor } from './audit-log.interceptor';
import { AuditLogsService } from './audit-logs.service';

function createHttpContext(reqOverrides: Record<string, unknown>, statusCode = 200): ExecutionContext {
  const req = {
    method: 'POST',
    originalUrl: '/api/v1/bookings',
    url: '/api/v1/bookings',
    params: {},
    body: {},
    headers: { 'user-agent': 'jest-test' },
    ip: '127.0.0.1',
    ...reqOverrides,
  };
  const res = { statusCode };

  return {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
}

describe('AuditLogInterceptor', () => {
  let interceptor: AuditLogInterceptor;
  let auditLogsService: { record: jest.Mock };

  beforeEach(() => {
    auditLogsService = { record: jest.fn().mockResolvedValue(undefined) };
    interceptor = new AuditLogInterceptor(
      auditLogsService as unknown as AuditLogsService,
    );
  });

  it('skips GET requests', async () => {
    const ctx = createHttpContext({ method: 'GET', originalUrl: '/api/v1/users' });
    const next: CallHandler = { handle: () => of({ data: [] }) };

    await lastValueFrom(interceptor.intercept(ctx, next));
    expect(auditLogsService.record).not.toHaveBeenCalled();
  });

  it('records successful customer booking creation', async () => {
    const ctx = createHttpContext(
      {
        method: 'POST',
        originalUrl: '/api/v1/bookings',
        user: { sub: 'cust-1', email: 'c@example.com', role: Role.CUSTOMER },
        body: { serviceDescription: 'Fix pipe' },
      },
      201,
    );
    const next: CallHandler = { handle: () => of({ id: 'booking-1' }) };

    await lastValueFrom(interceptor.intercept(ctx, next));

    expect(auditLogsService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'cust-1',
        actorRole: Role.CUSTOMER,
        action: 'CUSTOMER.BOOKING_CREATED',
        entityType: 'Booking',
        entityId: 'booking-1',
        outcome: AuditOutcome.SUCCESS,
        statusCode: 201,
      }),
    );
  });

  it('records failed login attempts with FAILURE outcome', async () => {
    const ctx = createHttpContext({
      method: 'POST',
      originalUrl: '/api/v1/auth/login',
      body: { email: 'admin@fixconnect.app', password: 'wrong' },
    });
    const next: CallHandler = {
      handle: () => throwError(() => new UnauthorizedException('Invalid credentials')),
    };

    await expect(lastValueFrom(interceptor.intercept(ctx, next))).rejects.toThrow(
      UnauthorizedException,
    );

    expect(auditLogsService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorEmail: 'admin@fixconnect.app',
        action: 'AUTH.LOGIN',
        outcome: AuditOutcome.FAILURE,
        statusCode: 401,
      }),
    );
  });
});
