import { Injectable, Logger } from '@nestjs/common';
import { AuditOutcome, Prisma, Role } from '@prisma/client';
import {
  buildPaginatedResponse,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
} from '../common/dto/pagination-query.dto';
import { PrismaService } from '../prisma/prisma.service';
import { sanitizeAuditMetadata } from './audit-sanitizer';
import { GetAuditLogsQueryDto } from './dto/get-audit-logs-query.dto';

export interface RecordAuditLogInput {
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: Role | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  method?: string | null;
  path?: string | null;
  statusCode?: number | null;
  outcome?: AuditOutcome;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Append-only audit log service.
 * Intentionally exposes ONLY record() and findAll() — never update or delete —
 * to preserve audit trail integrity.
 */
@Injectable()
export class AuditLogsService {
  private readonly logger = new Logger(AuditLogsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: RecordAuditLogInput): Promise<void> {
    try {
      const sanitizedMetadata = sanitizeAuditMetadata(input.metadata);
      await this.prisma.auditLog.create({
        data: {
          actorId: input.actorId ?? null,
          actorEmail: input.actorEmail ?? null,
          actorRole: input.actorRole ?? null,
          action: input.action,
          entityType: input.entityType,
          entityId: input.entityId ?? null,
          method: input.method ?? null,
          path: input.path ?? null,
          statusCode: input.statusCode ?? null,
          outcome: input.outcome ?? AuditOutcome.SUCCESS,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ? input.userAgent.slice(0, 512) : null,
          metadata: sanitizedMetadata,
        },
      });
    } catch (err) {
      // Never allow an audit logging failure to disrupt primary business operations.
      this.logger.error(
        `Failed to persist audit log (${input.action}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async findAll(query: GetAuditLogsQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const createdAtFilter: Prisma.DateTimeFilter = {};
    if (query.from) {
      createdAtFilter.gte = new Date(query.from);
    }
    if (query.to) {
      createdAtFilter.lte = new Date(query.to);
    }

    const where: Prisma.AuditLogWhereInput = {
      ...(query.actorRole ? { actorRole: query.actorRole } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.entityType
        ? { entityType: { equals: query.entityType, mode: 'insensitive' } }
        : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(Object.keys(createdAtFilter).length > 0
        ? { createdAt: createdAtFilter }
        : {}),
      ...(search
        ? {
            OR: [
              { action: { contains: search, mode: 'insensitive' } },
              { actorEmail: { contains: search, mode: 'insensitive' } },
              { entityType: { contains: search, mode: 'insensitive' } },
              { entityId: { contains: search, mode: 'insensitive' } },
              { path: { contains: search, mode: 'insensitive' } },
              { ipAddress: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: {
          actor: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }
}
