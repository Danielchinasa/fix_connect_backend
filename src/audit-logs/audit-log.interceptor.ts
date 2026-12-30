import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { AuditOutcome, Role } from '@prisma/client';
import type { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { AuditLogsService } from './audit-logs.service';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SKIPPED_PATHS = new Set(['/auth/refresh']);

interface AuthenticatedRequest extends Request {
  user?: JwtPayload;
}

interface ResolvedAuditMeta {
  action: string;
  entityType: string;
  entityId: string | null;
}

function normalizePath(rawUrl: string): string {
  const withoutQuery = rawUrl.split('?')[0] ?? rawUrl;
  return withoutQuery.replace(/^\/api\/v\d+/, '') || '/';
}

function resolveSemanticAction(
  method: string,
  normalizedPath: string,
  params: Record<string, string | undefined>,
  actorRole: Role | null,
  responseBody: unknown,
): ResolvedAuditMeta {
  const responseId =
    responseBody &&
    typeof responseBody === 'object' &&
    'id' in responseBody &&
    typeof (responseBody as { id?: unknown }).id === 'string'
      ? (responseBody as { id: string }).id
      : null;

  // Auth lifecycle
  if (normalizedPath === '/auth/login') {
    return { action: 'AUTH.LOGIN', entityType: 'Auth', entityId: null };
  }
  if (normalizedPath === '/auth/google') {
    return { action: 'AUTH.GOOGLE_LOGIN', entityType: 'Auth', entityId: null };
  }
  if (normalizedPath === '/auth/signup') {
    return { action: 'AUTH.SIGNUP', entityType: 'User', entityId: null };
  }
  if (normalizedPath === '/auth/logout') {
    return { action: 'AUTH.LOGOUT', entityType: 'Auth', entityId: null };
  }
  if (normalizedPath === '/auth/reset-password') {
    return { action: 'AUTH.PASSWORD_RESET', entityType: 'Auth', entityId: null };
  }
  if (normalizedPath === '/auth/forgot-password') {
    return { action: 'AUTH.FORGOT_PASSWORD', entityType: 'Auth', entityId: null };
  }
  if (normalizedPath === '/auth/otp/verify-email') {
    return { action: 'AUTH.EMAIL_VERIFIED', entityType: 'User', entityId: null };
  }
  if (normalizedPath === '/users/me' && method === 'DELETE') {
    return {
      action: `${actorRole ?? 'USER'}.ACCOUNT_DELETED`,
      entityType: 'User',
      entityId: null,
    };
  }

  // Admin operations
  if (normalizedPath.startsWith('/admin/users/') && normalizedPath.endsWith('/status')) {
    return {
      action: 'ADMIN.USER_STATUS_UPDATED',
      entityType: 'User',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/admin/kyc/')) {
    return {
      action: 'ADMIN.KYC_REVIEWED',
      entityType: 'ArtisanKyc',
      entityId: params.artisanProfileId ?? null,
    };
  }
  if (
    normalizedPath.startsWith('/admin/artisans/') &&
    normalizedPath.endsWith('/payout-account')
  ) {
    return {
      action:
        method === 'DELETE'
          ? 'ADMIN.PAYOUT_ACCOUNT_RESET'
          : 'ADMIN.PAYOUT_ACCOUNT_UPDATED',
      entityType: 'ArtisanBankAccount',
      entityId: params.artisanProfileId ?? null,
    };
  }
  if (normalizedPath.startsWith('/admin/bookings/') && normalizedPath.endsWith('/resolve')) {
    return {
      action: 'ADMIN.DISPUTE_RESOLVED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/admin/bookings/') && normalizedPath.endsWith('/notes')) {
    return {
      action: 'ADMIN.DISPUTE_NOTE_ADDED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/admin/withdrawals/') && normalizedPath.endsWith('/status')) {
    return {
      action: 'ADMIN.WITHDRAWAL_STATUS_UPDATED',
      entityType: 'Withdrawal',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath === '/admin/team' && method === 'POST') {
    return {
      action: 'ADMIN.TEAM_MEMBER_CREATED',
      entityType: 'User',
      entityId: responseId,
    };
  }
  if (normalizedPath === '/admin/settings') {
    return {
      action: 'ADMIN.PLATFORM_SETTINGS_UPDATED',
      entityType: 'PlatformSetting',
      entityId: 'default',
    };
  }
  if (normalizedPath.startsWith('/artisans/') && normalizedPath.endsWith('/feature')) {
    return {
      action: 'ADMIN.ARTISAN_FEATURED',
      entityType: 'ArtisanProfile',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/service-categories')) {
    const verb =
      method === 'POST'
        ? 'CREATED'
        : method === 'PATCH' || method === 'PUT'
          ? 'UPDATED'
          : 'DELETED';
    return {
      action: `ADMIN.CATEGORY_${verb}`,
      entityType: 'ServiceCategory',
      entityId: params.id ?? responseId,
    };
  }
  if (normalizedPath.startsWith('/locations')) {
    if (normalizedPath.endsWith('/status')) {
      return {
        action: 'ADMIN.LOCATION_STATUS_UPDATED',
        entityType: 'ServiceLocation',
        entityId: params.id ?? null,
      };
    }
    return {
      action: method === 'POST' ? 'ADMIN.LOCATION_CREATED' : 'ADMIN.LOCATION_UPDATED',
      entityType: 'ServiceLocation',
      entityId: params.id ?? responseId,
    };
  }

  // Bookings (Customer / Artisan / Admin)
  if (normalizedPath === '/bookings' && method === 'POST') {
    return {
      action: 'CUSTOMER.BOOKING_CREATED',
      entityType: 'Booking',
      entityId: responseId,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/quote')) {
    return {
      action: 'ARTISAN.BOOKING_QUOTE_SUBMITTED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/accept-quote')) {
    return {
      action: 'CUSTOMER.BOOKING_QUOTE_ACCEPTED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/material-proof')) {
    return {
      action: 'ARTISAN.BOOKING_MATERIAL_PROOF_UPLOADED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/protection-claim')) {
    return {
      action: 'CUSTOMER.BOOKING_PROTECTION_CLAIM_OPENED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/admin/bookings/') && normalizedPath.endsWith('/protection-claim')) {
    return {
      action: 'ADMIN.PROTECTION_CLAIM_RESOLVED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/complete')) {
    return {
      action: 'ARTISAN.BOOKING_COMPLETED',
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }
  if (normalizedPath.startsWith('/bookings/') && normalizedPath.endsWith('/status')) {
    return {
      action: `${actorRole ?? 'USER'}.BOOKING_STATUS_UPDATED`,
      entityType: 'Booking',
      entityId: params.id ?? null,
    };
  }

  // Artisan operations
  if (normalizedPath === '/artisans/kyc' && method === 'POST') {
    return {
      action: 'ARTISAN.KYC_SUBMITTED',
      entityType: 'ArtisanKyc',
      entityId: responseId,
    };
  }
  if (normalizedPath === '/artisans/withdrawals' && method === 'POST') {
    return {
      action: 'ARTISAN.WITHDRAWAL_REQUESTED',
      entityType: 'Withdrawal',
      entityId: responseId,
    };
  }
  if (normalizedPath === '/artisans/payout-account') {
    return {
      action: 'ARTISAN.PAYOUT_ACCOUNT_UPDATED',
      entityType: 'ArtisanBankAccount',
      entityId: responseId,
    };
  }

  // Payments & Reviews
  if (normalizedPath.startsWith('/payments/initiate/')) {
    return {
      action: 'CUSTOMER.PAYMENT_INITIATED',
      entityType: 'Payment',
      entityId: params.bookingId ?? responseId,
    };
  }
  if (normalizedPath === '/payments/webhook' || normalizedPath.startsWith('/payments/webhook/')) {
    return {
      action: 'SYSTEM.PAYMENT_WEBHOOK',
      entityType: 'Payment',
      entityId: null,
    };
  }
  if (normalizedPath === '/reviews' && method === 'POST') {
    return {
      action: 'CUSTOMER.REVIEW_CREATED',
      entityType: 'Review',
      entityId: responseId,
    };
  }

  // Generic fallback for any other mutating endpoint
  const firstSegment =
    normalizedPath.split('/').filter(Boolean)[0]?.toUpperCase().replace(/-/g, '_') ??
    'RESOURCE';
  const rolePrefix = actorRole ?? 'SYSTEM';
  const paramId =
    params.id ??
    params.bookingId ??
    params.artisanProfileId ??
    params.sampleId ??
    responseId;

  return {
    action: `${rolePrefix}.${firstSegment}_${method}`,
    entityType: firstSegment,
    entityId: paramId,
  };
}

function extractActorFromResponse(
  responseBody: unknown,
): { id?: string; email?: string; role?: Role } | null {
  if (!responseBody || typeof responseBody !== 'object') return null;
  const user = (responseBody as { user?: unknown }).user;
  if (!user || typeof user !== 'object') return null;
  const candidate = user as { id?: unknown; email?: unknown; role?: unknown };
  return {
    id: typeof candidate.id === 'string' ? candidate.id : undefined,
    email: typeof candidate.email === 'string' ? candidate.email : undefined,
    role:
      candidate.role === Role.ADMIN ||
      candidate.role === Role.CUSTOMER ||
      candidate.role === Role.ARTISAN
        ? candidate.role
        : undefined,
  };
}

@Injectable()
export class AuditLogInterceptor implements NestInterceptor {
  constructor(private readonly auditLogsService: AuditLogsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<AuthenticatedRequest>();
    const res = http.getResponse<Response>();

    const method = req.method.toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      return next.handle();
    }

    const normalizedPath = normalizePath(req.originalUrl || req.url);
    if (SKIPPED_PATHS.has(normalizedPath)) {
      return next.handle();
    }

    const params = (req.params ?? {}) as Record<string, string | undefined>;
    const bodyObject =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : undefined;
    const ipAddress = req.ip ?? req.socket?.remoteAddress ?? null;
    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent']
        : null;

    return next.handle().pipe(
      tap({
        next: (responseBody) => {
          const responseActor = !req.user
            ? extractActorFromResponse(responseBody)
            : null;
          const actorId = req.user?.sub ?? responseActor?.id ?? null;
          const actorEmail =
            req.user?.email ??
            responseActor?.email ??
            (typeof bodyObject?.email === 'string' ? bodyObject.email : null);
          const actorRole = req.user?.role ?? responseActor?.role ?? null;

          const resolved = resolveSemanticAction(
            method,
            normalizedPath,
            params,
            actorRole,
            responseBody,
          );

          void this.auditLogsService.record({
            actorId,
            actorEmail,
            actorRole,
            action: resolved.action,
            entityType: resolved.entityType,
            entityId: resolved.entityId ?? responseActor?.id ?? null,
            method,
            path: normalizedPath,
            statusCode: res.statusCode,
            outcome: AuditOutcome.SUCCESS,
            ipAddress,
            userAgent,
            metadata: bodyObject ? { payload: bodyObject } : undefined,
          });
        },
        error: (err: unknown) => {
          const statusCode =
            err instanceof HttpException ? err.getStatus() : 500;
          const errorMessage =
            err instanceof Error ? err.message : 'Unhandled error';

          const actorId = req.user?.sub ?? null;
          const actorEmail =
            req.user?.email ??
            (typeof bodyObject?.email === 'string' ? bodyObject.email : null);
          const actorRole = req.user?.role ?? null;

          const resolved = resolveSemanticAction(
            method,
            normalizedPath,
            params,
            actorRole,
            null,
          );

          void this.auditLogsService.record({
            actorId,
            actorEmail,
            actorRole,
            action: resolved.action,
            entityType: resolved.entityType,
            entityId: resolved.entityId,
            method,
            path: normalizedPath,
            statusCode,
            outcome: AuditOutcome.FAILURE,
            ipAddress,
            userAgent,
            metadata: {
              ...(bodyObject ? { payload: bodyObject } : {}),
              error: errorMessage,
            },
          });
        },
      }),
    );
  }
}
