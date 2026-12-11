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
import { KycStatus, PaymentStatus, WithdrawalStatus } from '@prisma/client';
import { PAYSTACK_GATEWAY } from '../payments/gateways/payment-gateway.interface';
import type { PaymentGatewayInterface } from '../payments/gateways/payment-gateway.interface';
import { PrismaService } from '../prisma/prisma.service';
import { CreateArtisanProfileDto } from './dto/create-artisan-profile.dto';
import { CreateWithdrawalDto } from './dto/create-withdrawal.dto';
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
    @Inject(PAYSTACK_GATEWAY)
    private readonly paystackGateway?: PaymentGatewayInterface,
  ) {}

  // ─── Public: list all artisans ───────────────────────────────────────────────
  // Optional ?categoryId query param narrows results to artisans offering
  // that service category (the "Plumbing" tile → show plumbers pattern).
  findAll(categoryId?: string) {
    return this.prisma.artisanProfile.findMany({
      where: {
        isVerified: true,
        kyc: { status: KycStatus.VERIFIED },
        user: { isActive: true, isVerified: true },
        ...(categoryId ? { categories: { some: { categoryId } } } : {}),
      },
      include: LIST_INCLUDE,
      orderBy: { rating: 'desc' },
    });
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
  async create(userId: string, dto: CreateArtisanProfileDto) {
    const existing = await this.prisma.artisanProfile.findUnique({
      where: { userId },
    });

    if (existing) {
      throw new ConflictException('You already have an artisan profile');
    }

    return this.prisma.artisanProfile.create({
      data: { ...dto, userId },
      include: DETAIL_INCLUDE,
    });
  }

  // ─── Artisan: update own profile ─────────────────────────────────────────────
  async update(userId: string, dto: UpdateArtisanProfileDto) {
    await this.findMyProfile(userId); // throws 404 if no profile yet

    return this.prisma.artisanProfile.update({
      where: { userId },
      data: dto,
      include: DETAIL_INCLUDE,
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

    // Best-effort: delete the file from disk after removing the DB record.
    // imageUrl is e.g. /uploads/work-samples/sample-xxx.jpg — we resolve it
    // relative to the project root (process.cwd()).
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

  async setCategories(userId: string, dto: SetCategoriesDto): Promise<void> {
    const profile = await this.findMyProfile(userId);

    const validCategories = await this.prisma.serviceCategory.findMany({
      where: { id: { in: dto.categoryIds }, isActive: true },
      select: { id: true },
    });

    if (validCategories.length !== dto.categoryIds.length) {
      throw new BadRequestException(
        'One or more category IDs are invalid or inactive',
      );
    }

    // $transaction ensures deleteMany + createMany are atomic:
    // if createMany fails, deleteMany is rolled back — no data loss.
    await this.prisma.$transaction(async (tx) => {
      await tx.artisanCategory.deleteMany({
        where: { artisanProfileId: profile.id },
      });
      await tx.artisanCategory.createMany({
        data: dto.categoryIds.map((categoryId) => ({
          artisanProfileId: profile.id,
          categoryId,
        })),
      });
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
      };
    }

    return account;
  }

  async upsertPayoutAccount(userId: string, dto: UpsertPayoutAccountDto) {
    const profile = await this.findMyProfile(userId);

    let verifiedAccountName = dto.accountName;
    let recipientCode: string | null = null;
    let isVerified = false;

    if (dto.bankCode && this.paystackGateway) {
      const resolved = await this.paystackGateway.verifyBankAccount({
        accountNumber: dto.accountNumber,
        bankCode: dto.bankCode,
      });
      verifiedAccountName = resolved.accountName;

      const recipient = await this.paystackGateway.createRecipient({
        name: verifiedAccountName,
        accountNumber: dto.accountNumber,
        bankCode: dto.bankCode,
        currency: 'NGN',
      });
      recipientCode = recipient.recipientCode;
      isVerified = true;
    }

    return this.prisma.artisanBankAccount.upsert({
      where: { artisanProfileId: profile.id },
      create: {
        artisanProfileId: profile.id,
        bankName: dto.bankName,
        bankCode: dto.bankCode ?? null,
        accountNumber: dto.accountNumber,
        accountName: verifiedAccountName,
        paystackRecipientCode: recipientCode,
        isVerified,
      },
      update: {
        bankName: dto.bankName,
        bankCode: dto.bankCode ?? null,
        accountNumber: dto.accountNumber,
        accountName: verifiedAccountName,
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
  }

  // ─── Artisan: earnings & withdrawals ─────────────────────────────────────────
  private async computeEarningsForProfile(
    artisanProfileId: string,
    tx: Pick<PrismaService, 'payment' | 'withdrawal'> = this.prisma,
  ) {
    const commissionPercent =
      this.configService?.get<number>('PLATFORM_COMMISSION_PERCENT', 5) ?? 5;
    const netFactor = (100 - commissionPercent) / 100;

    const [heldAgg, releasedAgg, withdrawnAgg] = await Promise.all([
      tx.payment.aggregate({
        where: {
          booking: { artisanProfileId },
          status: PaymentStatus.HELD,
        },
        _sum: { amount: true },
      }),
      tx.payment.aggregate({
        where: {
          booking: { artisanProfileId },
          status: PaymentStatus.RELEASED,
        },
        _sum: { amount: true },
      }),
      tx.withdrawal.aggregate({
        where: {
          artisanProfileId,
          status: { not: WithdrawalStatus.FAILED },
        },
        _sum: { amount: true },
      }),
    ]);

    const pendingEscrow = Number(
      ((heldAgg._sum.amount ?? 0) * netFactor).toFixed(2),
    );
    const totalEarned = Number(
      ((releasedAgg._sum.amount ?? 0) * netFactor).toFixed(2),
    );
    const withdrawnTotal = withdrawnAgg._sum.amount ?? 0;
    const availableBalance = Math.max(
      0,
      Number((totalEarned - withdrawnTotal).toFixed(2)),
    );

    return { availableBalance, totalEarned, pendingEscrow };
  }

  async getEarnings(userId: string) {
    const profile = await this.findMyProfile(userId);
    return this.computeEarningsForProfile(profile.id);
  }

  async requestWithdrawal(userId: string, dto: CreateWithdrawalDto) {
    const profile = await this.findMyProfile(userId);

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

    if (!this.paystackGateway) {
      return withdrawal;
    }

    try {
      const result = await this.paystackGateway.disburseToArtisan({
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
