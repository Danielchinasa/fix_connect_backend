import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  BookingStatus,
  DepositStatus,
  KycStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
  ProtectionClaimStatus,
  ProtectionReserveEntryType,
  Role,
  WalletLedgerEntryType,
  WithdrawalStatus,
} from '@prisma/client';
import {
  doesBankAccountMatchIdentity,
  serializeBooking,
  toMoneyNumber,
} from '../common/utils/escrow.util';
import { UpsertPayoutAccountDto } from '../artisans/dto/upsert-payout-account.dto';
import {
  buildPaginatedResponse,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
} from '../common/dto/pagination-query.dto';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ResolvedPrivateFile,
  StorageService,
} from '../storage/storage.service';
import { CreateAdminUserDto } from './dto/create-admin-user.dto';
import {
  type AdminBookingGroup,
  GetAdminBookingsQueryDto,
} from './dto/get-admin-bookings-query.dto';
import { GetAdminPaymentsQueryDto } from './dto/get-admin-payments-query.dto';
import { GetAdminWithdrawalsQueryDto } from './dto/get-admin-withdrawals-query.dto';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { ResolveProtectionClaimDto } from './dto/resolve-protection-claim.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';
import { UpdatePlatformSettingsDto } from './dto/update-platform-settings.dto';
import { UpdateWithdrawalStatusDto } from './dto/update-withdrawal-status.dto';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly storageService?: StorageService,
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
            categories: {
              select: {
                category: {
                  select: { id: true, name: true },
                },
              },
            },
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

  async getKycFile(
    artisanProfileId: string,
    fileType: 'idPhoto' | 'selfiePhoto',
  ): Promise<ResolvedPrivateFile> {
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

    if (this.storageService) {
      return this.storageService.getPrivateKycFile(rawUrl);
    }

    // Fallback if StorageService wasn't injected (e.g. isolated unit tests)
    const filename = path.basename(rawUrl);
    const kycDir = path.resolve(process.cwd(), 'uploads', 'kyc');
    const resolved = path.resolve(kycDir, filename);

    if (!resolved.startsWith(`${kycDir}${path.sep}`) || !fs.existsSync(resolved)) {
      throw new NotFoundException('KYC file not found on disk');
    }

    const buffer = await fs.promises.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const contentType =
      ext === '.png'
        ? 'image/png'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/jpeg';

    return { buffer, contentType };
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

  // ─── Admin Support: Payout Account Management ────────────────────────────────

  async updateArtisanPayoutAccount(
    artisanProfileId: string,
    dto: UpsertPayoutAccountDto,
  ) {
    const profile = await this.prisma.artisanProfile.findUnique({
      where: { id: artisanProfileId },
      include: {
        user: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (!profile) {
      throw new NotFoundException(
        `Artisan profile '${artisanProfileId}' not found`,
      );
    }

    const trimmedAccountNumber = dto.accountNumber.trim();
    const trimmedBankCode = dto.bankCode?.trim() || null;
    const trimmedAccountName = dto.accountName.trim();

    if (this.prisma.fraudBlacklist) {
      const bankKeys = [
        trimmedAccountNumber,
        ...(trimmedBankCode
          ? [`${trimmedBankCode}:${trimmedAccountNumber}`]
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
        throw new BadRequestException(
          'This bank account is permanently blacklisted and cannot be linked.',
        );
      }
    }

    if (
      !doesBankAccountMatchIdentity(
        trimmedAccountName,
        profile.user.firstName,
        profile.user.lastName,
      )
    ) {
      throw new BadRequestException(
        'Account name must match registered name.',
      );
    }

    const recipientCode = trimmedBankCode
      ? `${trimmedBankCode}::${trimmedAccountNumber}`
      : null;

    const saved = await this.prisma.artisanBankAccount.upsert({
      where: { artisanProfileId },
      create: {
        artisanProfileId,
        bankName: dto.bankName.trim(),
        bankCode: trimmedBankCode,
        accountNumber: trimmedAccountNumber,
        accountName: trimmedAccountName,
        paystackRecipientCode: recipientCode,
        isVerified: true,
      },
      update: {
        bankName: dto.bankName.trim(),
        bankCode: trimmedBankCode,
        accountNumber: trimmedAccountNumber,
        accountName: trimmedAccountName,
        paystackRecipientCode: recipientCode,
        isVerified: true,
      },
    });

    await this.prisma.notification
      .create({
        data: {
          userId: profile.user.id,
          type: NotificationType.PROMO,
          title: 'Payout account updated',
          body: 'FixConnect support has updated your payout bank account details.',
        },
      })
      .catch(() => undefined);

    return saved;
  }

  async resetArtisanPayoutAccount(artisanProfileId: string): Promise<void> {
    const existing = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId },
      include: { artisanProfile: { select: { userId: true } } },
    });
    if (!existing) {
      throw new NotFoundException(
        `No payout account found for artisan '${artisanProfileId}'`,
      );
    }

    await this.prisma.artisanBankAccount.delete({
      where: { artisanProfileId },
    });

    await this.prisma.notification
      .create({
        data: {
          userId: existing.artisanProfile.userId,
          type: NotificationType.PROMO,
          title: 'Payout account unlocked',
          body: 'FixConnect support has unlocked your payout account. You can now add your updated bank account details in the app.',
        },
      })
      .catch(() => undefined);
  }

  // ─── Orders & Bookings Monitoring (Paginated) ────────────────────────────────

  async listBookings(query: GetAdminBookingsQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const groupStatuses: Record<AdminBookingGroup, BookingStatus[]> = {
      RUNNING: [
        BookingStatus.CONFIRMED,
        BookingStatus.IN_PROGRESS,
        BookingStatus.PENDING_CONFIRMATION,
      ],
      PENDING_QUOTES: [BookingStatus.PENDING, BookingStatus.QUOTE_SENT],
      DISPUTED: [BookingStatus.DISPUTED],
      CLOSED: [
        BookingStatus.COMPLETED,
        BookingStatus.CANCELLED,
        BookingStatus.DECLINED,
      ],
    };

    const statusFilter: Prisma.BookingWhereInput['status'] = query.status
      ? query.status
      : query.group
        ? { in: groupStatuses[query.group] }
        : undefined;

    const where: Prisma.BookingWhereInput = {
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(query.paymentStatus
        ? { payment: { is: { status: query.paymentStatus } } }
        : {}),
      ...(search
        ? {
            OR: [
              { id: { contains: search, mode: 'insensitive' } },
              { serviceDescription: { contains: search, mode: 'insensitive' } },
              {
                customer: {
                  OR: [
                    { firstName: { contains: search, mode: 'insensitive' } },
                    { lastName: { contains: search, mode: 'insensitive' } },
                    { email: { contains: search, mode: 'insensitive' } },
                  ],
                },
              },
              {
                artisanProfile: {
                  user: {
                    OR: [
                      { firstName: { contains: search, mode: 'insensitive' } },
                      { lastName: { contains: search, mode: 'insensitive' } },
                      { email: { contains: search, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    // Minimize PII in list view: omit full street address & proof images;
    // admins inspect individual orders via GET /bookings/:id when needed.
    const [data, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: {
          id: true,
          serviceDescription: true,
          scheduledDate: true,
          timeSlot: true,
          totalAmount: true,
          laborAmount: true,
          materialsAmount: true,
          depositAmount: true,
          balanceAmount: true,
          depositStatus: true,
          protectionClaimStatus: true,
          status: true,
          statusReason: true,
          createdAt: true,
          updatedAt: true,
          category: {
            select: { id: true, name: true },
          },
          customer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              city: true,
            },
          },
          artisanProfile: {
            select: {
              id: true,
              specialty: true,
              location: true,
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
            },
          },
          payment: {
            select: {
              id: true,
              amount: true,
              currency: true,
              gateway: true,
              status: true,
              paidAt: true,
              releasedAt: true,
              refundedAt: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.booking.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  // ─── Dispute Resolution ──────────────────────────────────────────────────────

  async listDisputedBookings() {
    const bookings = await this.prisma.booking.findMany({
      where: { status: BookingStatus.DISPUTED },
      include: {
        category: {
          select: { id: true, name: true },
        },
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        artisanProfile: {
          select: {
            id: true,
            specialty: true,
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
        payment: true,
        disputeNotes: {
          include: {
            author: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return bookings.map((b) => serializeBooking(b));
  }

  async addDisputeNote(bookingId: string, authorId: string, rawNote: string) {
    const note = rawNote.trim();
    if (!note) {
      throw new BadRequestException('Case note cannot be empty');
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true },
    });
    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found`);
    }

    return this.prisma.bookingDisputeNote.create({
      data: {
        bookingId,
        authorId,
        note,
      },
      include: {
        author: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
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

    // If this disputed booking has an active Deposit Protection Claim, run the full
    // protection claim resolution workflow (reserve payout, clawback, suspension, fraud flag).
    if (booking.protectionClaimStatus === ProtectionClaimStatus.UNDER_REVIEW) {
      return this.resolveProtectionClaim(bookingId, {
        decision:
          dto.resolution === 'REFUND_CUSTOMER' ? 'APPROVE' : 'REJECT',
        reason: dto.reason,
      });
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

        if (typeof this.paymentsService.releaseFinalBalanceInTx === 'function') {
          await this.paymentsService.releaseFinalBalanceInTx(tx, booking);
        }

        return res;
      });

      if (typeof this.paymentsService.releaseFinalBalanceInTx !== 'function') {
        await this.paymentsService.releaseToArtisan(bookingId);
      }

      return serializeBooking(updated);
    }

    // REFUND_CUSTOMER
    await this.paymentsService.refundBooking(bookingId, dto.reason);

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: BookingStatus.CANCELLED,
        ...(booking.depositStatus === DepositStatus.PENDING
          ? { depositStatus: DepositStatus.REFUNDED }
          : {}),
        statusReason:
          dto.reason?.trim() || 'Dispute resolved by admin: refunded to customer',
      },
    });
    return serializeBooking(updated);
  }

  /**
   * Resolve a customer Deposit Protection Claim:
   * - APPROVE: auto-refund balanceAmount from escrow + depositAmount from ProtectionReserveLedger,
   *   debit artisan's wallet ledger (clawback), suspend artisan account, and permanently blacklist
   *   their verified Government ID / NIN + Bank Account (BVN-linked) so they cannot re-register.
   * - REJECT: restore depositStatus to RELEASED, release remaining balanceAmount minus commission
   *   to artisan, and lift artisan withdrawal hold if no other active claims exist.
   */
  async resolveProtectionClaim(
    bookingId: string,
    dto: ResolveProtectionClaimDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: {
          select: {
            id: true,
            userId: true,
            user: {
              select: {
                email: true,
                phone: true,
                firstName: true,
                lastName: true,
              },
            },
            kyc: { select: { idType: true, idPhotoUrl: true } },
            bankAccount: {
              select: { bankCode: true, accountNumber: true, accountName: true },
            },
          },
        },
        payment: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found`);
    }

    if (booking.protectionClaimStatus !== ProtectionClaimStatus.UNDER_REVIEW) {
      throw new BadRequestException(
        `Booking '${bookingId}' does not have an active protection claim under review (status: ${booking.protectionClaimStatus})`,
      );
    }

    const depositAmount = toMoneyNumber(booking.depositAmount);
    const reasonText = dto.reason?.trim();

    if (dto.decision === 'APPROVE') {
      // Trigger gateway refund for the customer's full payment
      // (balanceAmount from escrow + depositAmount backed by ProtectionReserveLedger)
      if (booking.payment && booking.payment.status === PaymentStatus.HELD) {
        await this.paymentsService.executeGatewayRefund(booking.payment);
      }

      const now = new Date();
      const fraudReason =
        reasonText ||
        `Approved deposit protection claim on booking ${bookingId}`;

      const updated = await this.prisma.$transaction(async (tx) => {
        if (booking.payment && booking.payment.status === PaymentStatus.HELD) {
          await tx.payment.update({
            where: { bookingId },
            data: { status: PaymentStatus.REFUNDED, refundedAt: now },
          });
        }

        const res = await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: BookingStatus.CANCELLED,
            depositStatus: DepositStatus.REFUNDED,
            protectionClaimStatus: ProtectionClaimStatus.REFUNDED,
            statusReason:
              reasonText ||
              'Deposit protection claim approved — full refund issued from escrow & Protection Reserve',
          },
        });

        if (depositAmount > 0) {
          await tx.protectionReserveLedger.create({
            data: {
              bookingId,
              type: ProtectionReserveEntryType.CLAIM_PAYOUT,
              amount: -depositAmount,
              idempotencyKey: `claim_payout:${bookingId}`,
              note: `Deposit protection payout refunded to customer (booking ${bookingId})`,
            },
          });

          await tx.artisanWalletLedger.create({
            data: {
              artisanProfileId: booking.artisanProfileId,
              bookingId,
              type: WalletLedgerEntryType.PROTECTION_CLAWBACK,
              amount: -depositAmount,
              idempotencyKey: `clawback:${bookingId}`,
              note: `Clawback for approved deposit protection claim (booking ${bookingId})`,
            },
          });
        }

        // Suspend artisan account & revoke active sessions
        await tx.user.update({
          where: { id: booking.artisanProfile.userId },
          data: { isActive: false },
        });
        await tx.refreshToken.deleteMany({
          where: { userId: booking.artisanProfile.userId },
        });
        await tx.artisanProfile.update({
          where: { id: booking.artisanProfileId },
          data: {
            isOnline: false,
            withdrawalsHeld: true,
            withdrawalsHoldReason:
              'Account suspended due to approved deposit protection claim',
          },
        });

        // Permanently flag KYC ID & blacklist payout bank account (BVN-linked)
        await tx.artisanKyc.updateMany({
          where: { artisanProfileId: booking.artisanProfileId },
          data: {
            isFlaggedForFraud: true,
            fraudFlagReason: fraudReason,
            fraudFlaggedAt: now,
          },
        });

        if (tx.artisanBankAccount) {
          await tx.artisanBankAccount.updateMany({
            where: { artisanProfileId: booking.artisanProfileId },
            data: {
              isBlacklisted: true,
              blacklistedAt: now,
              blacklistReason: fraudReason,
            },
          });
        }

        if (tx.fraudBlacklist) {
          const blacklistEntries: Array<{
            identifierType: string;
            identifierValue: string;
          }> = [];

          const bank = booking.artisanProfile.bankAccount;
          if (bank?.accountNumber) {
            const acct = bank.accountNumber.trim();
            blacklistEntries.push({
              identifierType: 'BANK_ACCOUNT',
              identifierValue: bank.bankCode
                ? `${bank.bankCode.trim()}:${acct}`
                : acct,
            });
          }

          const user = booking.artisanProfile.user;
          if (user?.email) {
            blacklistEntries.push({
              identifierType: 'EMAIL',
              identifierValue: user.email.trim().toLowerCase(),
            });
          }
          if (user?.phone) {
            blacklistEntries.push({
              identifierType: 'PHONE',
              identifierValue: user.phone.trim(),
            });
          }

          const kyc = booking.artisanProfile.kyc;
          if (kyc?.idType) {
            const identityKey = [
              kyc.idType.trim().toUpperCase(),
              user?.firstName?.trim().toUpperCase(),
              user?.lastName?.trim().toUpperCase(),
              kyc.idPhotoUrl,
            ]
              .filter(Boolean)
              .join('|');
            blacklistEntries.push({
              identifierType: 'KYC_IDENTITY',
              identifierValue: identityKey,
            });
          }

          for (const entry of blacklistEntries) {
            await tx.fraudBlacklist.upsert({
              where: {
                identifierType_identifierValue: {
                  identifierType: entry.identifierType,
                  identifierValue: entry.identifierValue,
                },
              },
              create: {
                artisanProfileId: booking.artisanProfileId,
                bookingId,
                identifierType: entry.identifierType,
                identifierValue: entry.identifierValue,
                reason: fraudReason,
              },
              update: {
                reason: fraudReason,
              },
            });
          }
        }

        return res;
      });

      await this.notifyProtectionClaimUpdated(
        bookingId,
        booking.customerId,
        booking.artisanProfile.userId,
        true,
        reasonText,
      );

      return serializeBooking(updated);
    }

    // REJECT
    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.COMPLETED,
          depositStatus: DepositStatus.RELEASED,
          protectionClaimStatus: ProtectionClaimStatus.REJECTED,
          statusReason:
            reasonText ||
            'Deposit protection claim rejected — remaining balance released to artisan',
        },
      });

      await tx.artisanProfile.update({
        where: { id: booking.artisanProfileId },
        data: { completedJobs: { increment: 1 } },
      });

      await this.paymentsService.releaseFinalBalanceInTx(tx, {
        ...booking,
        depositStatus: DepositStatus.RELEASED,
      });

      // Lift withdrawal hold only if artisan has no other UNDER_REVIEW protection claims
      const remainingClaims = await tx.booking.count({
        where: {
          artisanProfileId: booking.artisanProfileId,
          protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
        },
      });
      if (remainingClaims === 0) {
        await tx.artisanProfile.update({
          where: { id: booking.artisanProfileId },
          data: {
            withdrawalsHeld: false,
            withdrawalsHoldReason: null,
          },
        });
      }

      return res;
    });

    await this.notifyProtectionClaimUpdated(
      bookingId,
      booking.customerId,
      booking.artisanProfile.userId,
      false,
      reasonText,
    );

    return serializeBooking(updated);
  }

  private async notifyProtectionClaimUpdated(
    bookingId: string,
    customerId: string,
    artisanUserId: string,
    approved: boolean,
    reason?: string,
  ): Promise<void> {
    const customerTitle = approved
      ? 'Protection claim approved — full refund issued'
      : 'Protection claim update';
    const customerBody = approved
      ? 'Your Deposit Protection Claim was approved. Your remaining escrow balance and materials deposit have been refunded.'
      : `Your Deposit Protection Claim was not approved${reason ? `: ${reason}` : '. Remaining escrow balance has been released to the artisan.'}`;

    const artisanTitle = approved
      ? 'Protection claim approved — account suspended'
      : 'Protection claim rejected — balance released';
    const artisanBody = approved
      ? 'A Deposit Protection Claim against your booking was approved. The materials deposit has been clawed back and your account has been suspended.'
      : 'The Deposit Protection Claim was rejected. Your remaining escrow balance has been released and your withdrawal hold has been lifted.';

    await Promise.all([
      this.prisma.notification.create({
        data: {
          userId: customerId,
          bookingId,
          type: NotificationType.PROTECTION_CLAIM_UPDATED,
          title: customerTitle,
          body: customerBody,
        },
      }),
      this.prisma.notification.create({
        data: {
          userId: artisanUserId,
          bookingId,
          type: NotificationType.PROTECTION_CLAIM_UPDATED,
          title: artisanTitle,
          body: artisanBody,
        },
      }),
    ]).catch((err: Error) =>
      this.logger.warn(
        `Failed to persist PROTECTION_CLAIM_UPDATED notifications: ${err.message}`,
      ),
    );

    this.notificationsService
      ?.sendPushToUser(customerId, {
        title: customerTitle,
        body: customerBody,
        data: { bookingId, type: NotificationType.PROTECTION_CLAIM_UPDATED },
      })
      .catch((err: Error) =>
        this.logger.warn(
          `Customer PROTECTION_CLAIM_UPDATED push failed: ${err.message}`,
        ),
      );

    this.notificationsService
      ?.sendPushToUser(artisanUserId, {
        title: artisanTitle,
        body: artisanBody,
        data: { bookingId, type: NotificationType.PROTECTION_CLAIM_UPDATED },
      })
      .catch((err: Error) =>
        this.logger.warn(
          `Artisan PROTECTION_CLAIM_UPDATED push failed: ${err.message}`,
        ),
      );
  }

  // ─── User Inspection & Moderation ────────────────────────────────────────────

  async getUserDetail(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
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
        _count: {
          select: {
            bookingsAsCustomer: true,
            reviews: true,
          },
        },
        bookingsAsCustomer: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            id: true,
            serviceDescription: true,
            status: true,
            totalAmount: true,
            scheduledDate: true,
            timeSlot: true,
            createdAt: true,
            category: { select: { id: true, name: true } },
            artisanProfile: {
              select: {
                id: true,
                specialty: true,
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                  },
                },
              },
            },
            payment: {
              select: {
                amount: true,
                currency: true,
                status: true,
              },
            },
          },
        },
        artisanProfile: {
          select: {
            id: true,
            bio: true,
            specialty: true,
            startingPrice: true,
            location: true,
            isVerified: true,
            isOnline: true,
            isFeatured: true,
            featuredUntil: true,
            completedJobs: true,
            rating: true,
            responseTime: true,
            createdAt: true,
            updatedAt: true,
            categories: {
              select: {
                category: {
                  select: { id: true, name: true },
                },
              },
            },
            kyc: {
              select: {
                id: true,
                status: true,
                idType: true,
                rejectionReason: true,
                createdAt: true,
                updatedAt: true,
              },
            },
            workSamples: {
              orderBy: { createdAt: 'desc' },
              take: 10,
              select: {
                id: true,
                imageUrl: true,
                caption: true,
                createdAt: true,
              },
            },
            _count: {
              select: {
                bookings: true,
                reviews: true,
              },
            },
            bookings: {
              orderBy: { createdAt: 'desc' },
              take: 10,
              select: {
                id: true,
                serviceDescription: true,
                status: true,
                totalAmount: true,
                scheduledDate: true,
                timeSlot: true,
                createdAt: true,
                category: { select: { id: true, name: true } },
                customer: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                  },
                },
                payment: {
                  select: {
                    amount: true,
                    currency: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`User '${userId}' not found`);
    }

    return user;
  }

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

  // ─── Finance: Summary, Payments Ledger & Withdrawals Queue ──────────────────

  async getFinanceSummary() {
    const settings = await this.getPlatformSettings();
    const agedThreshold = new Date(
      Date.now() - settings.autoReleaseHours * 60 * 60 * 1000,
    );

    const [
      heldAgg,
      releasedAgg,
      refundedAgg,
      pendingWithdrawalsAgg,
      failedWithdrawalsCount,
      agedEscrowCount,
      protectionReserveAgg,
    ] = await Promise.all([
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.HELD },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.RELEASED },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.REFUNDED },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.withdrawal.aggregate({
        where: {
          status: { in: [WithdrawalStatus.PENDING, WithdrawalStatus.PROCESSING] },
        },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.withdrawal.count({
        where: { status: WithdrawalStatus.FAILED },
      }),
      this.prisma.payment.count({
        where: {
          status: PaymentStatus.HELD,
          paidAt: { lt: agedThreshold },
        },
      }),
      this.prisma.protectionReserveLedger
        ? this.prisma.protectionReserveLedger.aggregate({
            _sum: { amount: true },
          })
        : Promise.resolve({ _sum: { amount: 0 } }),
    ]);

    const escrowHeld = heldAgg._sum.amount ?? 0;
    const totalReleased = releasedAgg._sum.amount ?? 0;
    const totalRefunded = refundedAgg._sum.amount ?? 0;
    const totalGmv = escrowHeld + totalReleased;
    const estimatedCommission =
      Math.round(totalReleased * (settings.commissionPercent / 100) * 100) / 100;
    const protectionReserveBalance = toMoneyNumber(
      protectionReserveAgg._sum.amount,
    );

    return {
      currency: 'NGN',
      commissionPercent: settings.commissionPercent,
      autoReleaseHours: settings.autoReleaseHours,
      totalGmv,
      escrowHeld,
      escrowHeldCount: heldAgg._count._all,
      agedEscrowCount,
      totalReleased,
      releasedCount: releasedAgg._count._all,
      totalRefunded,
      refundedCount: refundedAgg._count._all,
      estimatedCommission,
      protectionReserveBalance,
      pendingWithdrawalsAmount: pendingWithdrawalsAgg._sum.amount ?? 0,
      pendingWithdrawalsCount: pendingWithdrawalsAgg._count._all,
      failedWithdrawalsCount,
    };
  }

  async listPayments(query: GetAdminPaymentsQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const createdAtFilter: Prisma.DateTimeFilter = {};
    if (query.from) createdAtFilter.gte = new Date(query.from);
    if (query.to) createdAtFilter.lte = new Date(query.to);

    const where: Prisma.PaymentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.gateway ? { gateway: query.gateway } : {}),
      ...(Object.keys(createdAtFilter).length > 0
        ? { createdAt: createdAtFilter }
        : {}),
      ...(search
        ? {
            OR: [
              { id: { contains: search, mode: 'insensitive' } },
              { bookingId: { contains: search, mode: 'insensitive' } },
              { paystackReference: { contains: search, mode: 'insensitive' } },
              {
                booking: {
                  customer: {
                    OR: [
                      { firstName: { contains: search, mode: 'insensitive' } },
                      { lastName: { contains: search, mode: 'insensitive' } },
                      { email: { contains: search, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        select: {
          id: true,
          bookingId: true,
          amount: true,
          currency: true,
          gateway: true,
          status: true,
          paystackReference: true,
          paidAt: true,
          releasedAt: true,
          refundedAt: true,
          createdAt: true,
          booking: {
            select: {
              id: true,
              serviceDescription: true,
              status: true,
              customer: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
              artisanProfile: {
                select: {
                  id: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                      email: true,
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.payment.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async listWithdrawals(query: GetAdminWithdrawalsQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const where: Prisma.WithdrawalWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(search
        ? {
            OR: [
              { id: { contains: search, mode: 'insensitive' } },
              { reference: { contains: search, mode: 'insensitive' } },
              { bankName: { contains: search, mode: 'insensitive' } },
              { accountName: { contains: search, mode: 'insensitive' } },
              {
                artisanProfile: {
                  user: {
                    OR: [
                      { firstName: { contains: search, mode: 'insensitive' } },
                      { lastName: { contains: search, mode: 'insensitive' } },
                      { email: { contains: search, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.withdrawal.findMany({
        where,
        include: {
          artisanProfile: {
            select: {
              id: true,
              specialty: true,
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.withdrawal.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async updateWithdrawalStatus(
    withdrawalId: string,
    dto: UpdateWithdrawalStatusDto,
  ) {
    const existing = await this.prisma.withdrawal.findUnique({
      where: { id: withdrawalId },
    });
    if (!existing) {
      throw new NotFoundException(`Withdrawal '${withdrawalId}' not found`);
    }
    if (existing.status === WithdrawalStatus.COMPLETED) {
      throw new BadRequestException(
        'Cannot modify a withdrawal that is already COMPLETED',
      );
    }
    if (dto.status === 'FAILED' && !dto.failureReason?.trim()) {
      throw new BadRequestException(
        'failureReason is required when marking a withdrawal as FAILED',
      );
    }

    return this.prisma.withdrawal.update({
      where: { id: withdrawalId },
      data: {
        status: dto.status as WithdrawalStatus,
        failureReason:
          dto.status === 'FAILED' ? dto.failureReason!.trim() : null,
        ...(dto.reference?.trim() ? { reference: dto.reference.trim() } : {}),
      },
    });
  }

  // ─── Admin Team Provisioning ─────────────────────────────────────────────────

  async createAdminUser(dto: CreateAdminUserDto) {
    const email = dto.email.trim().toLowerCase();
    const phone = dto.phone.trim();

    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ email }, { phone }] },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        'A user with that email or phone already exists',
      );
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    return this.prisma.user.create({
      data: {
        email,
        phone,
        firstName: dto.firstName.trim(),
        lastName: dto.lastName.trim(),
        passwordHash,
        role: Role.ADMIN,
        isVerified: true,
        isActive: true,
      },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        role: true,
        isVerified: true,
        isActive: true,
        createdAt: true,
      },
    });
  }

  // ─── Platform Settings ───────────────────────────────────────────────────────

  async getPlatformSettings() {
    return this.prisma.platformSetting.upsert({
      where: { id: 'default' },
      update: {},
      create: {
        id: 'default',
        commissionPercent: Number(process.env.PLATFORM_COMMISSION_PERCENT ?? 5),
        minWithdrawalAmount: 1000,
        autoReleaseHours: 48,
        maintenanceMode: false,
      },
    });
  }

  async updatePlatformSettings(
    dto: UpdatePlatformSettingsDto,
    updatedById: string,
  ) {
    await this.getPlatformSettings();
    return this.prisma.platformSetting.update({
      where: { id: 'default' },
      data: {
        ...(dto.commissionPercent !== undefined
          ? { commissionPercent: dto.commissionPercent }
          : {}),
        ...(dto.minWithdrawalAmount !== undefined
          ? { minWithdrawalAmount: dto.minWithdrawalAmount }
          : {}),
        ...(dto.autoReleaseHours !== undefined
          ? { autoReleaseHours: dto.autoReleaseHours }
          : {}),
        ...(dto.maintenanceMode !== undefined
          ? { maintenanceMode: dto.maintenanceMode }
          : {}),
        updatedById,
      },
    });
  }
}
