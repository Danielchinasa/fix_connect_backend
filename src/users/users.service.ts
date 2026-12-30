import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { OAuth2Client } from 'google-auth-library';
import {
  BookingStatus,
  Prisma,
  ProtectionClaimStatus,
  Role,
  WithdrawalStatus,
} from '@prisma/client';
import {
  DELETED_ACCOUNT_PASSWORD_HASH,
  GOOGLE_PHONE_PREFIX,
  hasUsablePassword,
  maskPlaceholderPhone,
} from '../common/utils/auth.util';
import {
  buildPaginatedResponse,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
} from '../common/dto/pagination-query.dto';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { GetUsersQueryDto } from './dto/get-users-query.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';

// ─── Safe user select ─────────────────────────────────────────────────────────
// We NEVER return passwordHash to the client. Prisma's `select` whitelist is
// safer than deleting the field after the fact — if a new sensitive field is
// added to the model, it won't leak until we explicitly add it here.
const USER_SELECT = {
  id: true,
  email: true,
  phone: true,
  firstName: true,
  lastName: true,
  avatarUrl: true,
  role: true,
  isVerified: true,
  isActive: true,
  bio: true,
  dateOfBirth: true,
  gender: true,
  city: true,
  createdAt: true,
  updatedAt: true,
} as const;

const BLOCKING_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.CONFIRMED,
  BookingStatus.IN_PROGRESS,
  BookingStatus.PENDING_CONFIRMATION,
  BookingStatus.DISPUTED,
];

const CANCELLABLE_PRE_ESCROW_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.QUOTE_SENT,
];

const BLOCKING_WITHDRAWAL_STATUSES: WithdrawalStatus[] = [
  WithdrawalStatus.PENDING,
  WithdrawalStatus.PROCESSING,
];

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);
  private readonly googleClient = new OAuth2Client();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly storageService?: StorageService,
  ) {}

  // ─── Admin: list all users (paginated) ──────────────────────────────────────
  async getUsers(query: GetUsersQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const where: Prisma.UserWhereInput = {
      ...(query.role ? { role: query.role } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(search
        ? {
            OR: [
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phone: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: USER_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  // ─── Self: update own profile ─────────────────────────────────────────────────
  // userId is taken from the verified JWT — the user can only update themselves.
  // `dateOfBirth` arrives as an ISO string from the DTO; we convert to Date here
  // so Prisma stores it as a proper timestamp, not a raw string.
  async updateMe(userId: string, dto: UpdateProfileDto) {
    // Destructure dateOfBirth so it doesn't appear twice in the data object.
    // Spreading dto first would give Prisma `dateOfBirth: string`, then our
    // explicit key would try to assign `Date` — TypeScript rejects the conflict.
    const { dateOfBirth, ...rest } = dto;
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...rest,
        dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : undefined,
      },
      select: USER_SELECT,
    });
    return {
      ...updated,
      phone: maskPlaceholderPhone(updated.phone),
    };
  }

  // ─── Self: update avatar URL ──────────────────────────────────────────────────
  // Called after the file has been saved to disk by the controller.
  // Separated from updateMe so the upload logic stays in the controller layer.
  async updateAvatar(userId: string, avatarUrl: string) {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { avatarUrl },
      select: USER_SELECT,
    });
    return {
      ...updated,
      phone: maskPlaceholderPhone(updated.phone),
    };
  }

  // ─── Self: get profile stats ──────────────────────────────────────────────────
  // The mobile profile page shows: total bookings, total reviews written,
  // and (for artisans) their average rating and completed job count.
  //
  // We run all three DB queries in PARALLEL with Promise.all — running them
  // sequentially would take 3× as long. This is a key performance pattern.
  async getMyStats(userId: string, role: Role) {
    const [totalBookings, totalReviews, artisanProfile] = await Promise.all([
      // Count bookings where this user is the customer
      this.prisma.booking.count({ where: { customerId: userId } }),

      // Count reviews this user has written
      this.prisma.review.count({ where: { customerId: userId } }),

      // For artisans: fetch their cached rating and completed job count
      role === Role.ARTISAN
        ? this.prisma.artisanProfile.findUnique({
            where: { userId },
            select: { rating: true, completedJobs: true },
          })
        : Promise.resolve(null),
    ]);

    return {
      totalBookings,
      totalReviews,
      // null for customers (they haven't received ratings)
      avgRating: artisanProfile?.rating ?? null,
      completedJobs: artisanProfile?.completedJobs ?? null,
    };
  }

  // ─── Self: permanently delete account ───────────────────────────────────────
  // Required by Apple App Store Guideline 5.1.1(v) and Google Play Account Deletion.
  //
  // Security & data-integrity guarantees:
  //   1. Re-authenticates current password (returns 400 so mobile shows an inline
  //      error instead of triggering a 401 refresh/logout loop).
  //   2. Prevents admin self-deletion via the consumer endpoint.
  //   3. Inside an atomic transaction, guards against active escrow bookings,
  //      open disputes, active protection claims, fraud/withdrawal holds, and
  //      in-flight withdrawals.
  //   4. Cancels unconfirmed pre-escrow requests (PENDING / QUOTE_SENT).
  //   5. Permanently deletes user-owned PII, sessions, push tokens, OTPs, saved
  //      addresses, payment methods, and non-blacklisted artisan KYC/bank records.
  //   6. Anonymizes the User (and ArtisanProfile) row with unique tombstone
  //      email/phone values so historical financial/booking FKs stay valid while
  //      freeing the user's real email & phone and revoking all login access.
  //   7. Best-effort removes uploaded avatar, work sample, and KYC files from disk.
  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        artisanProfile: {
          include: {
            workSamples: { select: { imageUrl: true } },
            kyc: {
              select: {
                id: true,
                idPhotoUrl: true,
                selfiePhotoUrl: true,
                isFlaggedForFraud: true,
              },
            },
            bankAccount: {
              select: {
                id: true,
                isBlacklisted: true,
              },
            },
          },
        },
      },
    });

    if (!user || !user.isActive) {
      throw new NotFoundException('Account not found.');
    }

    if (user.role === Role.ADMIN) {
      throw new ForbiddenException(
        'Admin accounts cannot be self-deleted. Please contact a super administrator.',
      );
    }

    // 1. Re-authenticate BEFORE opening a DB transaction so bcrypt / JWKS work
    //    never holds a PostgreSQL connection open.
    //    Return 400 (not 401) on confirmation failure so mobile apps display an
    //    inline error instead of triggering a token-refresh / logout loop.
    if (hasUsablePassword(user.passwordHash)) {
      if (!dto.password || !dto.password.trim()) {
        throw new BadRequestException(
          'Please enter your current password to confirm.',
        );
      }
      const passwordValid = await bcrypt.compare(
        dto.password,
        user.passwordHash,
      );
      if (!passwordValid) {
        throw new BadRequestException('Incorrect password. Please try again.');
      }
    } else {
      // Google-only (passwordless) account: accept either Option A (fresh Google
      // ID token matching this user) or Option B (explicit "DELETE" confirmation).
      await this.verifyPasswordlessDeletion(user, dto);
    }

    const artisanProfile = user.artisanProfile;

    // 2. Block deletion if an artisan account is under an active compliance/fraud hold.
    if (
      artisanProfile &&
      (artisanProfile.withdrawalsHeld || artisanProfile.kyc?.isFlaggedForFraud)
    ) {
      throw new BadRequestException(
        'Your account currently has a compliance or withdrawal hold under review. Please contact FixConnect support before deleting your account.',
      );
    }

    const participantScope: Prisma.BookingWhereInput[] = [
      { customerId: userId },
      ...(artisanProfile ? [{ artisanProfileId: artisanProfile.id }] : []),
    ];

    const timestamp = Date.now();
    const anonymizedEmail = `deleted_${userId}_${timestamp}@deleted.fixconnect.local`;
    const anonymizedPhone = `deleted_${userId}_${timestamp}`;

    // 3. Run all financial guards, cancellations, PII deletions, and anonymization
    //    atomically to eliminate TOCTOU race conditions.
    await this.prisma.$transaction(async (tx) => {
      // Guard against active escrow bookings, open disputes, or active protection claims
      const blockingBooking = await tx.booking.findFirst({
        where: {
          OR: participantScope,
          AND: [
            {
              OR: [
                { status: { in: BLOCKING_BOOKING_STATUSES } },
                { protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW },
              ],
            },
          ],
        },
        select: { id: true },
      });

      if (blockingBooking) {
        throw new BadRequestException(
          'You have an active booking or open dispute. Please complete or resolve it before deleting your account.',
        );
      }

      // Guard against pending/processing artisan withdrawals
      if (artisanProfile) {
        const pendingWithdrawal = await tx.withdrawal.findFirst({
          where: {
            artisanProfileId: artisanProfile.id,
            status: { in: BLOCKING_WITHDRAWAL_STATUSES },
          },
          select: { id: true },
        });

        if (pendingWithdrawal) {
          throw new BadRequestException(
            'You have a pending withdrawal. Please wait until it completes before deleting your account.',
          );
        }
      }

      // Cancel unconfirmed pre-escrow requests so counterparties aren't left hanging
      await tx.booking.updateMany({
        where: {
          status: { in: CANCELLABLE_PRE_ESCROW_STATUSES },
          OR: participantScope,
        },
        data: {
          status: BookingStatus.CANCELLED,
          statusReason: 'Account deleted by user',
        },
      });

      // Delete all user-owned PII, saved payment methods, push tokens, OTPs, and sessions
      await tx.savedAddress.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.deviceToken.deleteMany({ where: { userId } });
      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.otp.deleteMany({ where: { userId } });
      await tx.paymentMethod.deleteMany({ where: { userId } });

      // Clean up artisan profile & artisan-specific PII
      if (artisanProfile) {
        await tx.artisanCategory.deleteMany({
          where: { artisanProfileId: artisanProfile.id },
        });
        await tx.workSample.deleteMany({
          where: { artisanProfileId: artisanProfile.id },
        });
        await tx.artisanKyc.deleteMany({
          where: { artisanProfileId: artisanProfile.id },
        });
        if (!artisanProfile.bankAccount?.isBlacklisted) {
          await tx.artisanBankAccount.deleteMany({
            where: { artisanProfileId: artisanProfile.id },
          });
        }
        await tx.artisanProfile.update({
          where: { id: artisanProfile.id },
          data: {
            bio: null,
            specialty: 'Deleted Account',
            startingPrice: null,
            location: '',
            responseTime: null,
            weeklySchedule: Prisma.DbNull,
            isOnline: false,
            isVerified: false,
            isFeatured: false,
            featuredUntil: null,
          },
        });
      }

      // Anonymize user PII & permanently disable account login
      await tx.user.update({
        where: { id: userId },
        data: {
          email: anonymizedEmail,
          phone: anonymizedPhone,
          passwordHash: DELETED_ACCOUNT_PASSWORD_HASH,
          firstName: 'Deleted',
          lastName: 'User',
          avatarUrl: null,
          bio: null,
          dateOfBirth: null,
          gender: null,
          city: null,
          isVerified: false,
          isActive: false,
        },
      });
    });

    // 4. Post-commit best-effort cleanup of uploaded PII files (avatar, work samples, KYC docs)
    const filesToRemove = [
      user.avatarUrl,
      ...(artisanProfile?.workSamples?.map((ws) => ws.imageUrl) ?? []),
      artisanProfile?.kyc?.idPhotoUrl,
      artisanProfile?.kyc?.selfiePhotoUrl,
    ].filter((url): url is string => typeof url === 'string' && url.length > 0);

    await this.removeUploadedFilesBestEffort(filesToRemove);

    return { message: 'Account deleted successfully.' };
  }

  private async verifyPasswordlessDeletion(
    user: { email: string; phone: string },
    dto: DeleteAccountDto,
  ): Promise<void> {
    if (dto.googleIdToken?.trim()) {
      const rawClientIds =
        this.configService?.get<string>('GOOGLE_CLIENT_IDS') ?? '';
      const clientIds = rawClientIds
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);

      if (clientIds.length === 0) {
        this.logger.error('GOOGLE_CLIENT_IDS is not configured');
        throw new InternalServerErrorException(
          'Google verification is not configured on the server.',
        );
      }

      let payload:
        | { sub?: string; email?: string; email_verified?: boolean }
        | undefined;
      try {
        const ticket = await this.googleClient.verifyIdToken({
          idToken: dto.googleIdToken.trim(),
          audience: clientIds,
        });
        payload = ticket.getPayload();
      } catch (err) {
        this.logger.warn(
          `Google re-verification failed during account deletion: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
        throw new BadRequestException(
          'Google verification failed. Please sign in with the same Google account and try again.',
        );
      }

      const tokenEmail = payload?.email?.trim().toLowerCase();
      const expectedEmail = user.email.trim().toLowerCase();
      const expectedSub = user.phone.startsWith(GOOGLE_PHONE_PREFIX)
        ? user.phone.slice(GOOGLE_PHONE_PREFIX.length)
        : null;

      if (
        !payload?.email_verified ||
        !tokenEmail ||
        tokenEmail !== expectedEmail ||
        (expectedSub && payload.sub !== expectedSub)
      ) {
        throw new BadRequestException(
          'Google account does not match your signed-in account.',
        );
      }

      return;
    }

    if (dto.confirmation?.trim().toUpperCase() === 'DELETE') {
      return;
    }

    throw new BadRequestException(
      'Please verify with Google or type DELETE to confirm account deletion.',
    );
  }

  private async removeUploadedFilesBestEffort(
    relativeUrls: string[],
  ): Promise<void> {
    if (this.storageService) {
      await Promise.all(
        relativeUrls.map((url) =>
          this.storageService!.deleteFileBestEffort(url),
        ),
      );
      return;
    }

    const uploadsRoot = path.resolve(process.cwd(), 'uploads');

    await Promise.all(
      relativeUrls.map(async (rawUrl) => {
        const cleaned = rawUrl.replace(/^\/+/, '');
        if (!cleaned.startsWith('uploads/')) return;

        const resolvedPath = path.resolve(process.cwd(), cleaned);
        if (!resolvedPath.startsWith(`${uploadsRoot}${path.sep}`)) {
          return;
        }

        try {
          await fs.promises.unlink(resolvedPath);
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            this.logger.warn(
              `Could not delete uploaded file '${rawUrl}' during account deletion: ${(err as Error).message}`,
            );
          }
        }
      }),
    );
  }
}
