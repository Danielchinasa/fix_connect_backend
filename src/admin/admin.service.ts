import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { BookingStatus, KycStatus, NotificationType } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly emailService?: EmailService,
  ) {}

  // ─── KYC Management ──────────────────────────────────────────────────────────

  listKyc(status?: KycStatus) {
    return this.prisma.artisanKyc.findMany({
      where: status ? { status } : undefined,
      include: {
        artisanProfile: {
          select: {
            id: true,
            specialty: true,
            location: true,
            isVerified: true,
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getKycFilePath(
    artisanProfileId: string,
    fileType: 'idPhoto' | 'selfiePhoto',
  ): Promise<string> {
    const kyc = await this.prisma.artisanKyc.findUnique({
      where: { artisanProfileId },
      select: { idPhotoUrl: true, selfiePhotoUrl: true },
    });
    if (!kyc) {
      throw new NotFoundException(
        `KYC submission for artisan '${artisanProfileId}' not found`,
      );
    }

    const rawUrl =
      fileType === 'idPhoto' ? kyc.idPhotoUrl : kyc.selfiePhotoUrl;
    const filename = path.basename(rawUrl);
    const kycDir = path.resolve(process.cwd(), 'uploads', 'kyc');
    const resolved = path.resolve(kycDir, filename);

    if (!resolved.startsWith(`${kycDir}${path.sep}`) || !fs.existsSync(resolved)) {
      throw new NotFoundException('KYC file not found on disk');
    }

    return resolved;
  }

  async reviewKyc(artisanProfileId: string, dto: ReviewKycDto) {
    if (dto.status === 'REJECTED' && !dto.rejectionReason?.trim()) {
      throw new BadRequestException(
        'rejectionReason is required when rejecting KYC',
      );
    }

    const existing = await this.prisma.artisanKyc.findUnique({
      where: { artisanProfileId },
      include: {
        artisanProfile: {
          select: {
            userId: true,
            user: { select: { email: true, firstName: true } },
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException(
        `KYC submission for artisan '${artisanProfileId}' not found`,
      );
    }

    const isVerified = dto.status === 'VERIFIED';

    const updated = await this.prisma.$transaction(async (tx) => {
      const kyc = await tx.artisanKyc.update({
        where: { artisanProfileId },
        data: {
          status: isVerified ? KycStatus.VERIFIED : KycStatus.REJECTED,
          rejectionReason: isVerified ? null : dto.rejectionReason!.trim(),
        },
      });

      await tx.artisanProfile.update({
        where: { id: artisanProfileId },
        data: { isVerified },
      });

      return kyc;
    });

    const userId = existing.artisanProfile.userId;
    const title = isVerified ? 'KYC approved' : 'KYC rejected';
    const body = isVerified
      ? 'Your identity verification was approved. Your artisan profile is now verified.'
      : `Your KYC submission was rejected: ${dto.rejectionReason!.trim()}`;

    await this.prisma.notification.create({
      data: {
        userId,
        type: NotificationType.PROMO,
        title,
        body,
      },
    });

    this.notificationsService
      ?.sendPushToUser(userId, { title, body })
      .catch((err: Error) =>
        this.logger.warn(`KYC push notification failed: ${err.message}`),
      );

    if (existing.artisanProfile.user?.email) {
      this.emailService
        ?.sendEmail({
          to: existing.artisanProfile.user.email,
          subject: `FixConnect – ${title}`,
          text: body,
        })
        .catch((err: Error) =>
          this.logger.warn(`KYC email failed: ${err.message}`),
        );
    }

    return updated;
  }

  // ─── Dispute Resolution ──────────────────────────────────────────────────────

  listDisputedBookings() {
    return this.prisma.booking.findMany({
      where: { status: BookingStatus.DISPUTED },
      include: {
        customer: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        artisanProfile: {
          select: {
            id: true,
            user: {
              select: { id: true, firstName: true, lastName: true, email: true },
            },
          },
        },
        payment: true,
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async resolveDispute(bookingId: string, dto: ResolveDisputeDto) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: { select: { id: true, userId: true } },
        payment: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found`);
    }

    if (booking.status !== BookingStatus.DISPUTED) {
      throw new BadRequestException(
        `Booking '${bookingId}' is not DISPUTED (current status: ${booking.status})`,
      );
    }

    if (dto.resolution === 'RELEASE_TO_ARTISAN') {
      const updated = await this.prisma.$transaction(async (tx) => {
        const res = await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: BookingStatus.COMPLETED,
            statusReason:
              dto.reason?.trim() || 'Dispute resolved by admin in favor of artisan',
          },
        });

        await tx.artisanProfile.update({
          where: { id: booking.artisanProfileId },
          data: { completedJobs: { increment: 1 } },
        });

        return res;
      });

      await this.paymentsService.releaseToArtisan(bookingId);
      return updated;
    }

    // REFUND_CUSTOMER
    await this.paymentsService.refundBooking(bookingId, dto.reason);

    return this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: BookingStatus.CANCELLED,
        statusReason:
          dto.reason?.trim() || 'Dispute resolved by admin: refunded to customer',
      },
    });
  }

  // ─── User Moderation ─────────────────────────────────────────────────────────

  async updateUserStatus(userId: string, isActive: boolean) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException(`User '${userId}' not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { isActive },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          role: true,
          isActive: true,
        },
      });

      if (!isActive) {
        await tx.refreshToken.deleteMany({ where: { userId } });
      }

      return updated;
    });
  }
}
