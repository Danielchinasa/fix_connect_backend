import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingStatus,
  KycStatus,
  PaymentStatus,
  Prisma,
  ProtectionClaimStatus,
  WalletLedgerEntryType,
  WithdrawalStatus,
} from '@prisma/client';
import {
  doesBankAccountMatchIdentity,
  toMoneyNumber,
} from '../common/utils/escrow.util';
import {
  buildPaginatedResponse,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
} from '../common/dto/pagination-query.dto';
import { FLUTTERWAVE_GATEWAY } from '../payments/gateways/payment-gateway.interface';
import type { PaymentGatewayInterface } from '../payments/gateways/payment-gateway.interface';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  MAX_ARTISAN_CATEGORIES,
  MIN_ARTISAN_CATEGORIES,
} from './artisans.constants';
import { CreateArtisanProfileDto } from './dto/create-artisan-profile.dto';
import { CreateWithdrawalDto } from './dto/create-withdrawal.dto';
import { GetArtisansQueryDto } from './dto/get-artisans-query.dto';
import { SetCategoriesDto } from './dto/set-categories.dto';
import { UpdateArtisanProfileDto } from './dto/update-artisan-profile.dto';
import { UpsertPayoutAccountDto } from './dto/upsert-payout-account.dto';

// ─── Shared include shapes ────────────────────────────────────────────────────
// Defining these once avoids repeating the same nested object in every query.

const LIST_INCLUDE = {
  user: { select: { firstName: true, lastName: true, avatarUrl: true } },
  categories: {
    include: {
      category: { select: { id: true, name: true, iconSvg: true } },
    },
  },
} as const;

const DETAIL_INCLUDE = {
  user: { select: { firstName: true, lastName: true, avatarUrl: true } },
  categories: { include: { category: true } },
  workSamples: true,
  kyc: {
    select: {
      status: true,
      idType: true,
      rejectionReason: true,
    },
  },
} as const;

// Maximum work samples an artisan can upload
const MAX_WORK_SAMPLES = 10;

@Injectable()
export class ArtisansService {
  private readonly logger = new Logger(ArtisansService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
    @Optional()
    @Inject(FLUTTERWAVE_GATEWAY)
    private readonly flutterwaveGateway?: PaymentGatewayInterface,
    @Optional() private readonly storageService?: StorageService,
  ) {}

  // ─── Public: list all artisans (paginated) ──────────────────────────────────
  // Supports ?page, ?limit, ?categoryId, ?featured, and ?search query params.
  async findAll(query: GetArtisansQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const where: Prisma.ArtisanProfileWhereInput = {
      isVerified: true,
      kyc: { status: KycStatus.VERIFIED },
      user: { isActive: true, isVerified: true },
      ...(query.categoryId
        ? { categories: { some: { categoryId: query.categoryId } } }
        : {}),
      ...(query.featured !== undefined ? { isFeatured: query.featured } : {}),
      ...(search
        ? {
            OR: [
              { specialty: { contains: search, mode: 'insensitive' } },
              { location: { contains: search, mode: 'insensitive' } },
              {
                categories: {
                  some: {
                    category: {
                      name: { contains: search, mode: 'insensitive' },
                    },
                  },
                },
              },
              {
                user: {
                  OR: [
                    { firstName: { contains: search, mode: 'insensitive' } },
                    { lastName: { contains: search, mode: 'insensitive' } },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.artisanProfile.findMany({
        where,
        include: LIST_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.artisanProfile.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  // ─── Public: single artisan detail ──────────────────────────────────────────
  async findOne(id: string) {
    const profile = await this.prisma.artisanProfile.findUnique({
      where: { id },
      include: DETAIL_INCLUDE,
    });

    if (
      !profile ||
      !profile.user ||
      !profile.isVerified ||
      profile.kyc?.status !== KycStatus.VERIFIED
    ) {
      throw new NotFoundException(`Artisan profile '${id}' not found`);
    }

    return profile;
  }

  // ─── Artisan: get own profile ────────────────────────────────────────────────
  async findMyProfile(userId: string) {
    const profile = await this.prisma.artisanProfile.findUnique({
      where: { userId },
      include: DETAIL_INCLUDE,
    });

    if (!profile) {
      throw new NotFoundException('You do not have an artisan profile yet');
    }

    return profile;
  }

  // ─── Artisan: create profile ─────────────────────────────────────────────────
  // userId comes from the verified JWT — the artisan cannot create a profile
  // for someone else. userId is @unique on ArtisanProfile, so a second POST
  // returns 409 rather than a raw DB crash.
  // Supports optional `categoryIds` (1 to 3 services); if `specialty` is omitted,
  // it is auto-derived from the selected service names in order.
  async create(userId: string, dto: CreateArtisanProfileDto) {
    const existing = await this.prisma.artisanProfile.findUnique({
      where: { userId },
    });

    if (existing) {
      throw new ConflictException('You already have an artisan profile');
    }

    const { categoryIds, specialty, ...rest } = dto;
    let resolvedCategories: {
      categoryIds: string[];
      derivedSpecialty: string;
    } | null = null;

    if (categoryIds !== undefined) {
      resolvedCategories = await this.validateAndResolveCategories(categoryIds);
    }

    const trimmedSpecialty = specialty?.trim();
    const finalSpecialty =
      trimmedSpecialty || resolvedCategories?.derivedSpecialty;

    if (!finalSpecialty) {
      throw new BadRequestException(
        `Either specialty or categoryIds (${MIN_ARTISAN_CATEGORIES} to ${MAX_ARTISAN_CATEGORIES} services) must be provided`,
      );
    }

    return this.prisma.artisanProfile.create({
      data: {
        ...rest,
        specialty: finalSpecialty,
        userId,
        ...(resolvedCategories
          ? {
              categories: {
                create: resolvedCategories.categoryIds.map((categoryId) => ({
                  categoryId,
                })),
              },
            }
          : {}),
      },
      include: DETAIL_INCLUDE,
    });
  }

  // ─── Artisan: update own profile ─────────────────────────────────────────────
  async update(userId: string, dto: UpdateArtisanProfileDto) {
    const profile = await this.findMyProfile(userId); // throws 404 if no profile yet

    const { categoryIds, ...profileData } = dto;

    if (categoryIds === undefined) {
      return this.prisma.artisanProfile.update({
        where: { userId },
        data: profileData,
        include: DETAIL_INCLUDE,
      });
    }

    const resolved = await this.validateAndResolveCategories(categoryIds);
    const updateData: Prisma.ArtisanProfileUpdateInput = {
      ...profileData,
      ...(profileData.specialty === undefined && resolved.derivedSpecialty
        ? { specialty: resolved.derivedSpecialty }
        : {}),
    };

    return this.prisma.$transaction(async (tx) => {
      await tx.artisanCategory.deleteMany({
        where: { artisanProfileId: profile.id },
      });
      await tx.artisanCategory.createMany({
        data: resolved.categoryIds.map((categoryId) => ({
          artisanProfileId: profile.id,
          categoryId,
        })),
      });

      return tx.artisanProfile.update({
        where: { userId },
        data: updateData,
        include: DETAIL_INCLUDE,
      });
    });
  }

  // ─── Artisan: add a work sample ─────────────────────────────────────────────
  // imageUrl is the path built by the controller after multer saves the file.
  // caption is optional free text shown under the image in the portfolio.
  // Capped at MAX_WORK_SAMPLES to prevent runaway uploads.
  async addWorkSample(userId: string, imageUrl: string, caption?: string) {
    const profile = await this.findMyProfile(userId);

    const count = await this.prisma.workSample.count({
      where: { artisanProfileId: profile.id },
    });

    if (count >= MAX_WORK_SAMPLES) {
      throw new BadRequestException(
        `You can have at most ${MAX_WORK_SAMPLES} work samples. Delete one before adding more.`,
      );
    }

    return this.prisma.workSample.create({
      data: { artisanProfileId: profile.id, imageUrl, caption },
    });
  }

  // ─── Artisan: delete a work sample ───────────────────────────────────────────
  // Verifies the sample belongs to the requesting artisan before deleting.
  // Also removes the uploaded file from disk so orphaned files don't accumulate.
  async removeWorkSample(userId: string, workSampleId: string): Promise<void> {
    const profile = await this.findMyProfile(userId);

    const sample = await this.prisma.workSample.findUnique({
      where: { id: workSampleId },
    });

    if (!sample) {
      throw new NotFoundException(`Work sample '${workSampleId}' not found`);
    }

    if (sample.artisanProfileId !== profile.id) {
      throw new ForbiddenException('You do not own this work sample');
    }

    await this.prisma.workSample.delete({ where: { id: workSampleId } });

    // Best-effort: remove the stored asset (Cloudinary or local disk).
    if (this.storageService) {
      await this.storageService.deleteFileBestEffort(sample.imageUrl);
      return;
    }

    try {
      const filePath = path.join(process.cwd(), sample.imageUrl);
      await fs.promises.unlink(filePath);
    } catch (err: unknown) {
      // Not a fatal error — DB record is already gone; log and move on
      this.logger.warn(
        `Could not delete work sample file '${sample.imageUrl}': ${(err as Error).message}`,
      );
    }
  }

  // ─── Artisan: replace service categories ─────────────────────────────────────
  // This is a full replacement, not an append. Sending [A, B] when you had
  // [A, C] results in [A, B]. This is simpler for the mobile app — it just
  // sends the complete desired list from the multi-select screen.
  //
  // We validate the IDs first so the artisan gets a clear 400 error instead
  // of a cryptic foreign-key constraint failure from the database.
  // ─── Public: featured artisans (home screen spotlight) ─────────────────────
  // Returns up to `limit` artisans ordered by: active featured slots first,
  // then top-rated to fill any remaining spots.
  // "Active featured" means isFeatured=true AND (featuredUntil IS NULL OR featuredUntil > now).
  // To monetise: when an artisan pays, set isFeatured=true + featuredUntil=now+30d
  // via PATCH /artisans/:id/feature — no code changes needed.
  async findFeatured(limit = 10) {
    const now = new Date();

    const featured = await this.prisma.artisanProfile.findMany({
      where: {
        isVerified: true,
        kyc: { status: KycStatus.VERIFIED },
        user: { isActive: true, isVerified: true },
        isFeatured: true,
        OR: [{ featuredUntil: null }, { featuredUntil: { gt: now } }],
      },
      include: LIST_INCLUDE,
      orderBy: { rating: 'desc' },
      take: limit,
    });

    // Pad with top-rated non-featured artisans when featured slots are empty or few
    const remaining = limit - featured.length;
    if (remaining > 0) {
      const featuredIds = featured.map((a) => a.id);
      const topRated = await this.prisma.artisanProfile.findMany({
        where: {
          isVerified: true,
          kyc: { status: KycStatus.VERIFIED },
          user: { isActive: true, isVerified: true },
          id: { notIn: featuredIds },
        },
        include: LIST_INCLUDE,
        orderBy: { rating: 'desc' },
        take: remaining,
      });
      return [...featured, ...topRated];
    }

    return featured;
  }

  // ─── Admin: feature / unfeature an artisan ───────────────────────────────────
  // days=0 removes the featured status. days>0 sets it for that many days.
  // days=null sets it permanently (no expiry) — use for manual/admin grants.
  async featureArtisan(
    artisanProfileId: string,
    days: number | null,
  ) {
    const profile = await this.prisma.artisanProfile.findUnique({
      where: { id: artisanProfileId },
    });

    if (!profile) {
      throw new NotFoundException(`Artisan profile '${artisanProfileId}' not found`);
    }

    if (days === 0) {
      return this.prisma.artisanProfile.update({
        where: { id: artisanProfileId },
        data: { isFeatured: false, featuredUntil: null },
      });
    }

    const featuredUntil =
      days === null ? null : new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    return this.prisma.artisanProfile.update({
      where: { id: artisanProfileId },
      data: { isFeatured: true, featuredUntil },
    });
  }

  // Validates that categoryIds has 1..3 unique, active ServiceCategory IDs
  // and returns them in the artisan's chosen order along with a derived specialty label.
  private async validateAndResolveCategories(categoryIds: string[]) {
    if (!Array.isArray(categoryIds)) {
      throw new BadRequestException('categoryIds must be an array of IDs');
    }

    const trimmedIds = categoryIds.map((id) =>
      typeof id === 'string' ? id.trim() : '',
    );

    if (trimmedIds.some((id) => !id)) {
      throw new BadRequestException(
        'Service category IDs must be non-empty strings',
      );
    }

    const uniqueIds = Array.from(new Set(trimmedIds));

    if (uniqueIds.length !== trimmedIds.length) {
      throw new BadRequestException(
        'Duplicate service category IDs are not allowed',
      );
    }

    if (uniqueIds.length < MIN_ARTISAN_CATEGORIES) {
      throw new BadRequestException(
        `An artisan must provide at least ${MIN_ARTISAN_CATEGORIES} service`,
      );
    }

    if (uniqueIds.length > MAX_ARTISAN_CATEGORIES) {
      throw new BadRequestException(
        `An artisan can provide at most ${MAX_ARTISAN_CATEGORIES} services`,
      );
    }

    const validCategories = await this.prisma.serviceCategory.findMany({
      where: { id: { in: uniqueIds }, isActive: true },
      select: { id: true, name: true },
    });

    if (validCategories.length !== uniqueIds.length) {
      throw new BadRequestException(
        'One or more category IDs are invalid or inactive',
      );
    }

    const categoryById = new Map(validCategories.map((c) => [c.id, c]));
    const orderedCategories = uniqueIds.map((id) => categoryById.get(id)!);
    const derivedSpecialty = orderedCategories
      .map((c) => c.name?.trim())
      .filter((name): name is string => Boolean(name))
      .join(', ');

    return {
      categoryIds: uniqueIds,
      orderedCategories,
      derivedSpecialty,
    };
  }

  async setCategories(userId: string, dto: SetCategoriesDto): Promise<void> {
    const profile = await this.findMyProfile(userId);
    const { categoryIds, derivedSpecialty } =
      await this.validateAndResolveCategories(dto.categoryIds);

    // $transaction ensures deleteMany + createMany (+ specialty sync) are atomic:
    // if any step fails, everything is rolled back — no data loss.
    await this.prisma.$transaction(async (tx) => {
      await tx.artisanCategory.deleteMany({
        where: { artisanProfileId: profile.id },
      });
      await tx.artisanCategory.createMany({
        data: categoryIds.map((categoryId) => ({
          artisanProfileId: profile.id,
          categoryId,
        })),
      });
      if (derivedSpecialty) {
        await tx.artisanProfile.update({
          where: { id: profile.id },
          data: { specialty: derivedSpecialty },
        });
      }
    });
  }

  // ─── Artisan: payout bank account ────────────────────────────────────────────
  async getPayoutAccount(userId: string) {
    const profile = await this.findMyProfile(userId);
    const account = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId: profile.id },
      select: {
        id: true,
        bankName: true,
        bankCode: true,
        accountNumber: true,
        accountName: true,
        isVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!account) {
      return {
        bankName: null,
        bankCode: null,
        accountNumber: null,
        accountName: null,
        isVerified: false,
        isLocked: false,
      };
    }

    return {
      ...account,
      isLocked: true,
    };
  }

  async upsertPayoutAccount(userId: string, dto: UpsertPayoutAccountDto) {
    const profile = await this.findMyProfile(userId);

    // Lock payout account once saved — artisans cannot overwrite it themselves
    const existing = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId: profile.id },
      select: { id: true },
    });
    if (existing) {
      throw new ForbiddenException(
        'Payout account details are locked once saved. Please contact FixConnect support to change your bank account.',
      );
    }

    // Layer 4: block permanently blacklisted bank accounts
    if (this.prisma.fraudBlacklist) {
      const bankKeys = [
        dto.accountNumber.trim(),
        ...(dto.bankCode
          ? [`${dto.bankCode.trim()}:${dto.accountNumber.trim()}`]
          : []),
      ];
      const blacklisted = await this.prisma.fraudBlacklist.findFirst({
        where: {
          identifierType: 'BANK_ACCOUNT',
          identifierValue: { in: bankKeys },
        },
        select: { id: true },
      });
      if (blacklisted) {
        throw new ForbiddenException(
          'This bank account has been permanently blacklisted and cannot be linked.',
        );
      }
    }

    let accountNameToSave = dto.accountName.trim();
    const trimmedAccountNumber = dto.accountNumber.trim();
    const trimmedBankCode = dto.bankCode?.trim() || null;
    const flwKey = this.configService?.get<string>('FLW_SECRET_KEY') ?? '';
    const isFlutterwaveTestKey = !flwKey || flwKey.startsWith('FLWSECK_TEST');

    // Verify account holder name via Flutterwave when using a live key & bankCode.
    // In sandbox/test mode, Flutterwave /accounts/resolve only resolves a single mock account,
    // so we validate the submitted accountName directly against the artisan's registered name.
    if (trimmedBankCode && this.flutterwaveGateway && !isFlutterwaveTestKey) {
      const resolved = await this.flutterwaveGateway.verifyBankAccount({
        accountNumber: trimmedAccountNumber,
        bankCode: trimmedBankCode,
      });
      accountNameToSave = resolved.accountName.trim();
    }

    // Account name MUST match the artisan's registered first name and last name
    const registeredFirstName = profile.user?.firstName?.trim() ?? '';
    const registeredLastName = profile.user?.lastName?.trim() ?? '';
    if (
      !doesBankAccountMatchIdentity(
        accountNameToSave,
        registeredFirstName,
        registeredLastName,
      )
    ) {
      throw new BadRequestException(
        'Account name must match registered name.',
      );
    }

    // Flutterwave transfer recipient format: "bankCode::accountNumber"
    const recipientCode = trimmedBankCode
      ? `${trimmedBankCode}::${trimmedAccountNumber}`
      : null;
    const isVerified = true;

    const created = await this.prisma.artisanBankAccount.create({
      data: {
        artisanProfileId: profile.id,
        bankName: dto.bankName.trim(),
        bankCode: trimmedBankCode,
        accountNumber: trimmedAccountNumber,
        accountName: accountNameToSave,
        paystackRecipientCode: recipientCode,
        isVerified,
      },
      select: {
        id: true,
        bankName: true,
        bankCode: true,
        accountNumber: true,
        accountName: true,
        isVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return {
      ...created,
      isLocked: true,
    };
  }

  // ─── Artisan: earnings & withdrawals ─────────────────────────────────────────
  private async computeEarningsForProfile(
    artisanProfileId: string,
    tx: Pick<
      PrismaService,
      'booking' | 'payment' | 'withdrawal' | 'artisanWalletLedger'
    > = this.prisma,
  ) {
    const commissionPercent =
      this.configService?.get<number>('PLATFORM_COMMISSION_PERCENT', 5) ?? 5;
    const netFactor = (100 - commissionPercent) / 100;

    const [
      activeEscrowBookings,
      depositReleaseAgg,
      completionReleaseAgg,
      clawbackAgg,
      adjustmentAgg,
      legacyReleasedAgg,
      underReviewClaimsAgg,
      withdrawnAgg,
    ] = await Promise.all([
      tx.booking.findMany({
        where: {
          artisanProfileId,
          status: {
            in: [
              BookingStatus.IN_PROGRESS,
              BookingStatus.PENDING_CONFIRMATION,
            ],
          },
        },
        select: {
          totalAmount: true,
          depositAmount: true,
          balanceAmount: true,
        },
      }),
      tx.artisanWalletLedger.aggregate({
        where: {
          artisanProfileId,
          type: WalletLedgerEntryType.DEPOSIT_RELEASE,
        },
        _sum: { amount: true },
      }),
      tx.artisanWalletLedger.aggregate({
        where: {
          artisanProfileId,
          type: WalletLedgerEntryType.COMPLETION_RELEASE,
        },
        _sum: { amount: true },
      }),
      tx.artisanWalletLedger.aggregate({
        where: {
          artisanProfileId,
          type: WalletLedgerEntryType.PROTECTION_CLAWBACK,
        },
        _sum: { amount: true },
      }),
      tx.artisanWalletLedger.aggregate({
        where: {
          artisanProfileId,
          type: WalletLedgerEntryType.ADMIN_ADJUSTMENT,
        },
        _sum: { amount: true },
      }),
      // Backwards-compatibility for pre-ledger historical RELEASED payments
      tx.payment.aggregate({
        where: {
          booking: {
            artisanProfileId,
            walletLedgerEntries: {
              none: { type: WalletLedgerEntryType.COMPLETION_RELEASE },
            },
          },
          status: PaymentStatus.RELEASED,
        },
        _sum: { amount: true },
      }),
      // Deposits currently frozen under active protection claim disputes
      tx.booking.aggregate({
        where: {
          artisanProfileId,
          protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
        },
        _sum: { depositAmount: true },
      }),
      tx.withdrawal.aggregate({
        where: {
          artisanProfileId,
          status: { not: WithdrawalStatus.FAILED },
        },
        _sum: { amount: true },
      }),
    ]);

    let pendingEscrowRaw = 0;
    for (const b of activeEscrowBookings) {
      const dep = toMoneyNumber(b.depositAmount);
      const bal =
        toMoneyNumber(b.balanceAmount) > 0
          ? toMoneyNumber(b.balanceAmount)
          : Math.max(0, (b.totalAmount ?? 0) - dep);
      pendingEscrowRaw += bal;
    }

    const depositReleaseCredits = toMoneyNumber(depositReleaseAgg._sum.amount);
    const completionReleaseCredits = toMoneyNumber(
      completionReleaseAgg._sum.amount,
    );
    const clawbacks = toMoneyNumber(clawbackAgg._sum.amount); // negative values
    const adjustments = toMoneyNumber(adjustmentAgg._sum.amount);
    const legacyReleasedNet = Number(
      ((legacyReleasedAgg._sum.amount ?? 0) * netFactor).toFixed(2),
    );
    const frozenDisputeHolds = toMoneyNumber(
      underReviewClaimsAgg._sum.depositAmount,
    );
    const withdrawnTotal = withdrawnAgg._sum.amount ?? 0;

    const releasedDeposits = Math.max(
      0,
      Number((depositReleaseCredits + clawbacks).toFixed(2)),
    );
    const totalEarned = Math.max(
      0,
      Number(
        (
          depositReleaseCredits +
          completionReleaseCredits +
          legacyReleasedNet +
          clawbacks +
          adjustments
        ).toFixed(2),
      ),
    );
    const availableBalance = Math.max(
      0,
      Number((totalEarned - withdrawnTotal - frozenDisputeHolds).toFixed(2)),
    );
    const pendingEscrow = Number(pendingEscrowRaw.toFixed(2));

    return {
      availableBalance,
      totalEarned,
      pendingEscrow,
      releasedDeposits,
    };
  }

  async getEarnings(userId: string) {
    const profile = await this.findMyProfile(userId);
    return this.computeEarningsForProfile(profile.id);
  }

  async requestWithdrawal(userId: string, dto: CreateWithdrawalDto) {
    const profile = await this.findMyProfile(userId);

    // Block withdrawals if artisan has a hold or an active protection claim under review
    if (profile.withdrawalsHeld) {
      throw new ForbiddenException(
        profile.withdrawalsHoldReason ||
          'Withdrawals are temporarily on hold while a protection claim is under review.',
      );
    }

    const activeClaimCount = await this.prisma.booking.count({
      where: {
        artisanProfileId: profile.id,
        protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
      },
    });
    if (activeClaimCount > 0) {
      throw new ForbiddenException(
        'Withdrawals are temporarily on hold while a deposit protection claim is under review.',
      );
    }

    const bankAccount = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId: profile.id },
    });
    if (!bankAccount) {
      throw new BadRequestException(
        'Please save a payout bank account before requesting a withdrawal',
      );
    }

    if (!bankAccount.paystackRecipientCode) {
      throw new BadRequestException(
        'Your payout bank account is not verified for transfers. Please re-save it with a valid bank code.',
      );
    }

    const reference = `wd_${profile.id.slice(-6)}_${Date.now()}`;

    const withdrawal = await this.prisma.$transaction(async (tx) => {
      const { availableBalance } = await this.computeEarningsForProfile(
        profile.id,
        tx,
      );

      if (dto.amount > availableBalance) {
        throw new BadRequestException(
          `Insufficient available balance (available: ${availableBalance})`,
        );
      }

      return tx.withdrawal.create({
        data: {
          artisanProfileId: profile.id,
          amount: dto.amount,
          bankName: bankAccount.bankName,
          bankCode: bankAccount.bankCode,
          accountNumber: bankAccount.accountNumber,
          accountName: bankAccount.accountName,
          status: WithdrawalStatus.PROCESSING,
          reference,
        },
        select: {
          id: true,
          amount: true,
          bankName: true,
          accountNumber: true,
          accountName: true,
          status: true,
          createdAt: true,
        },
      });
    });

    if (!this.flutterwaveGateway) {
      return withdrawal;
    }

    try {
      const result = await this.flutterwaveGateway.disburseToArtisan({
        amount: Math.round(dto.amount * 100), // kobo
        currency: 'NGN',
        recipientCode: bankAccount.paystackRecipientCode,
        reference,
        bookingId: withdrawal.id,
      });

      if (!result.success) {
        await this.prisma.withdrawal.update({
          where: { id: withdrawal.id },
          data: {
            status: WithdrawalStatus.FAILED,
            failureReason: result.message,
          },
        });
        throw new BadRequestException(
          `Withdrawal transfer failed: ${result.message}`,
        );
      }

      return this.prisma.withdrawal.update({
        where: { id: withdrawal.id },
        data: { status: WithdrawalStatus.COMPLETED },
        select: {
          id: true,
          amount: true,
          bankName: true,
          accountNumber: true,
          accountName: true,
          status: true,
          createdAt: true,
        },
      });
    } catch (err) {
      if (err instanceof BadRequestException) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Transfer failed';
      await this.prisma.withdrawal.update({
        where: { id: withdrawal.id },
        data: {
          status: WithdrawalStatus.FAILED,
          failureReason: message,
        },
      });
      throw new BadRequestException(`Withdrawal transfer failed: ${message}`);
    }
  }

  async getWithdrawals(userId: string) {
    const profile = await this.findMyProfile(userId);

    return this.prisma.withdrawal.findMany({
      where: { artisanProfileId: profile.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        amount: true,
        bankName: true,
        accountNumber: true,
        status: true,
        createdAt: true,
      },
    });
  }

  // ─── Artisan: KYC verification ───────────────────────────────────────────────
  async submitKyc(
    userId: string,
    idType: string,
    idPhotoUrl: string,
    selfiePhotoUrl: string,
  ) {
    const profile = await this.findMyProfile(userId);

    return this.prisma.artisanKyc.upsert({
      where: { artisanProfileId: profile.id },
      create: {
        artisanProfileId: profile.id,
        idType,
        idPhotoUrl,
        selfiePhotoUrl,
        status: KycStatus.PENDING,
      },
      update: {
        idType,
        idPhotoUrl,
        selfiePhotoUrl,
        status: KycStatus.PENDING,
        rejectionReason: null,
      },
      select: {
        status: true,
        idType: true,
        rejectionReason: true,
        idPhotoUrl: true,
        selfiePhotoUrl: true,
      },
    });
  }

  async getKyc(userId: string) {
    const profile = await this.findMyProfile(userId);
    const kyc = await this.prisma.artisanKyc.findUnique({
      where: { artisanProfileId: profile.id },
      select: {
        status: true,
        idType: true,
        rejectionReason: true,
      },
    });

    if (!kyc) {
      return {
        status: KycStatus.NOT_SUBMITTED,
        idType: null,
        rejectionReason: null,
      };
    }

    return kyc;
  }
}
