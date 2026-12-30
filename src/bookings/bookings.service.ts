import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  BookingStatus,
  DepositStatus,
  KycStatus,
  NotificationType,
  PaymentStatus,
  ProtectionClaimStatus,
  Role,
} from '@prisma/client';
import {
  doesBankAccountMatchIdentity,
  serializeBooking,
  toMoneyNumber,
} from '../common/utils/escrow.util';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { PaymentsService } from '../payments/payments.service';
import { AcceptQuoteDto } from './dto/accept-quote.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CreateProtectionClaimDto } from './dto/create-protection-claim.dto';
import { SubmitQuoteDto } from './dto/submit-quote.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';

// ─── Booking include shape ────────────────────────────────────────────────────
const BOOKING_INCLUDE = {
  customer: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      avatarUrl: true,
      phone: true,
    },
  },
  artisanProfile: {
    include: {
      user: {
        select: {
          firstName: true,
          lastName: true,
          avatarUrl: true,
          phone: true,
        },
      },
      categories: {
        include: {
          category: { select: { id: true, name: true, iconSvg: true } },
        },
      },
    },
  },
  category: { select: { id: true, name: true, iconSvg: true } },
} as const;

// ─── Status transition rules ──────────────────────────────────────────────────
const ALLOWED_TRANSITIONS: Record<Role, BookingStatus[]> = {
  [Role.CUSTOMER]: [
    BookingStatus.CANCELLED,
    BookingStatus.COMPLETED, // Customer confirms job was done well → releases remaining balance
    BookingStatus.DISPUTED, // Customer disputes the job → admin reviews
  ],
  [Role.ARTISAN]: [
    BookingStatus.DECLINED,
    BookingStatus.IN_PROGRESS,
    BookingStatus.PENDING_CONFIRMATION, // Artisan marks job as done → customer must confirm
    BookingStatus.CANCELLED,
  ],
  [Role.ADMIN]: [BookingStatus.DISPUTED],
};

// ─── Statuses that are already terminal (no further changes allowed) ──────────
const TERMINAL_STATUSES = new Set<BookingStatus>([
  BookingStatus.COMPLETED,
  BookingStatus.CANCELLED,
  BookingStatus.DECLINED,
  BookingStatus.DISPUTED,
]);

// ─── Layer 2 Velocity Guard Constant ──────────────────────────────────────────
// Limit concurrent unreceipted active Materials Advances per artisan to prevent
// multi-order hit-and-run abuse (no artificial percentage/Naira tier caps).
const MAX_OPEN_UNRECEIPTED_ADVANCES = 2;

const QUOTE_RESPONSE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
const AUTO_RELEASE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours after completion proof
const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingsService.name);
  private expiryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly paymentsService: PaymentsService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  onModuleInit() {
    this.expiryTimer = setInterval(() => {
      this.expireStaleBookings().catch((err: unknown) =>
        this.logger.error(
          'Failed to sweep stale bookings',
          err instanceof Error ? err.message : err,
        ),
      );
      this.autoReleasePendingConfirmations().catch((err: unknown) =>
        this.logger.error(
          'Failed to auto-release pending confirmations',
          err instanceof Error ? err.message : err,
        ),
      );
      this.checkOverdueMaterialProofs().catch((err: unknown) =>
        this.logger.error(
          'Failed to run material receipt watchdog',
          err instanceof Error ? err.message : err,
        ),
      );
    }, SWEEP_INTERVAL_MS);
    this.expiryTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  // ─── Customer: create a booking ───────────────────────────────────────────────
  async create(
    customerId: string,
    dto: CreateBookingDto,
    imageUrls: string[] = [],
  ) {
    const artisan = await this.prisma.artisanProfile.findUnique({
      where: { id: dto.artisanProfileId },
      include: {
        user: { select: { id: true, email: true, firstName: true } },
        categories: { select: { categoryId: true } },
      },
    });
    if (!artisan) {
      throw new NotFoundException(
        `Artisan profile '${dto.artisanProfileId}' not found`,
      );
    }

    if (
      Array.isArray(artisan.categories) &&
      artisan.categories.length > 0 &&
      !artisan.categories.some((c) => c.categoryId === dto.categoryId)
    ) {
      throw new BadRequestException(
        'This artisan does not provide the selected service category',
      );
    }

    const activeBooking = await this.prisma.booking.findFirst({
      where: {
        customerId,
        artisanProfileId: dto.artisanProfileId,
        status: {
          notIn: [
            BookingStatus.COMPLETED,
            BookingStatus.CANCELLED,
            BookingStatus.DECLINED,
            BookingStatus.DISPUTED,
          ],
        },
      },
      select: { status: true },
    });
    if (activeBooking) {
      throw new BadRequestException(
        `You already have an active booking with this artisan (status: ${activeBooking.status}). ` +
          `Complete or cancel it before making a new request.`,
      );
    }

    const conflictingSlot = await this.prisma.booking.findFirst({
      where: {
        artisanProfileId: dto.artisanProfileId,
        scheduledDate: new Date(dto.scheduledDate),
        timeSlot: dto.timeSlot,
        status: {
          in: [
            BookingStatus.CONFIRMED,
            BookingStatus.IN_PROGRESS,
            BookingStatus.PENDING_CONFIRMATION,
          ],
        },
      },
      select: { id: true },
    });
    if (conflictingSlot) {
      throw new BadRequestException(
        'This artisan is already booked for the selected date and time slot.',
      );
    }

    const booking = await this.prisma.booking.create({
      data: {
        customerId,
        artisanProfileId: dto.artisanProfileId,
        categoryId: dto.categoryId,
        serviceDescription: dto.serviceDescription,
        scheduledDate: new Date(dto.scheduledDate),
        timeSlot: dto.timeSlot,
        address: dto.address,
        notes: dto.notes,
        imageUrls,
      },
      include: BOOKING_INCLUDE,
    });

    this.sendBookingNotifications(booking, artisan).catch((err: unknown) =>
      this.logger.error(
        'Failed to send booking notifications',
        err instanceof Error ? err.message : err,
      ),
    );

    return serializeBooking(booking);
  }

  // ─── Artisan: submit a quote (Layers 1, 2 & 3 Silent Security) ───────────────
  async submitQuote(
    bookingId: string,
    dto: SubmitQuoteDto,
    caller: JwtPayload,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: {
          select: {
            id: true,
            userId: true,
            isVerified: true,
            completedJobs: true,
            rating: true,
            withdrawalsHeld: true,
            user: { select: { firstName: true, lastName: true } },
            kyc: { select: { status: true, isFlaggedForFraud: true } },
            bankAccount: {
              select: {
                isVerified: true,
                accountName: true,
                isBlacklisted: true,
              },
            },
          },
        },
        customer: { select: { id: true } },
      },
    });
    if (!booking)
      throw new NotFoundException(`Booking '${bookingId}' not found`);

    this.assertAccess(booking, caller);

    if (caller.role !== Role.ARTISAN) {
      throw new ForbiddenException('Only the artisan can submit a quote');
    }

    if (booking.status !== BookingStatus.PENDING) {
      throw new BadRequestException(
        `Cannot quote a booking with status ${booking.status}. The booking must be PENDING.`,
      );
    }

    if (
      booking.createdAt &&
      Date.now() - booking.createdAt.getTime() > QUOTE_RESPONSE_TIMEOUT_MS
    ) {
      await this.cancelExpiredBooking(
        booking.id,
        booking.customer.id,
        'Automatically cancelled: artisan did not submit a quote within 24 hours.',
      );
      throw new BadRequestException(
        'This booking expired because no quote was submitted within 24 hours.',
      );
    }

    // Backwards-compatible when only `quotedAmount` is sent
    const isLegacyQuoteOnly =
      dto.laborAmount === undefined && dto.quotedAmount !== undefined;
    const laborAmount = Number(
      (isLegacyQuoteOnly ? dto.quotedAmount! : (dto.laborAmount ?? 0)).toFixed(
        2,
      ),
    );
    const materialsAmount = Number(
      (isLegacyQuoteOnly ? 0 : (dto.materialsAmount ?? 0)).toFixed(2),
    );

    if (laborAmount <= 0) {
      throw new BadRequestException('laborAmount must be greater than 0');
    }
    if (materialsAmount < 0) {
      throw new BadRequestException('materialsAmount cannot be negative');
    }

    const requiresMaterialDeposit = Boolean(dto.requiresMaterialDeposit);
    const profile = booking.artisanProfile;
    const artisanIsVerified = Boolean(profile.isVerified);

    if (requiresMaterialDeposit && materialsAmount > 0) {
      // ── Layer 1: Mandatory KYC + Verified Payout Bank Name Match Gate ────
      if (
        !artisanIsVerified ||
        profile.kyc?.status !== KycStatus.VERIFIED ||
        profile.kyc?.isFlaggedForFraud
      ) {
        throw new ForbiddenException(
          'Verified KYC identity (Government ID & Selfie) is required before requesting a Materials Advance.',
        );
      }

      if (profile.withdrawalsHeld) {
        throw new ForbiddenException(
          'Materials Advances are temporarily disabled while a protection claim is under review.',
        );
      }

      if (
        !profile.bankAccount ||
        !profile.bankAccount.isVerified ||
        profile.bankAccount.isBlacklisted
      ) {
        throw new ForbiddenException(
          'A verified payout bank account is required before requesting a Materials Advance.',
        );
      }

      const nameMatches = doesBankAccountMatchIdentity(
        profile.bankAccount.accountName,
        profile.user?.firstName,
        profile.user?.lastName,
      );
      if (!nameMatches) {
        throw new ForbiddenException(
          'Your verified payout bank account name must match your verified KYC identity to request a Materials Advance.',
        );
      }

      // ── Layer 3: Overdue Missing Receipt Gate ────────────────────────────
      const now = new Date();
      const overdueReceiptCount = await this.prisma.booking.count({
        where: {
          artisanProfileId: booking.artisanProfileId,
          id: { not: bookingId },
          status: {
            in: [BookingStatus.IN_PROGRESS, BookingStatus.PENDING_CONFIRMATION],
          },
          depositStatus: DepositStatus.RELEASED,
          depositAmount: { gt: 0 },
          materialProofDeadline: { lt: now },
          materialProofUrls: { isEmpty: true },
        },
      });
      if (overdueReceiptCount > 0) {
        throw new ForbiddenException(
          'You have an overdue material receipt photo on an active job. Upload the receipt or finish that job before requesting a new Materials Advance.',
        );
      }

      // ── Layer 2: Open-Advance Velocity Guard (max 2 unreceipted at once) ─
      const openUnreceiptedAdvances = await this.prisma.booking.count({
        where: {
          artisanProfileId: booking.artisanProfileId,
          id: { not: bookingId },
          status: {
            in: [
              BookingStatus.QUOTE_SENT,
              BookingStatus.CONFIRMED,
              BookingStatus.IN_PROGRESS,
              BookingStatus.PENDING_CONFIRMATION,
            ],
          },
          depositStatus: {
            in: [DepositStatus.PENDING, DepositStatus.RELEASED],
          },
          depositAmount: { gt: 0 },
          materialProofUrls: { isEmpty: true },
        },
      });
      if (openUnreceiptedAdvances >= MAX_OPEN_UNRECEIPTED_ADVANCES) {
        throw new ForbiddenException(
          `You can have at most ${MAX_OPEN_UNRECEIPTED_ADVANCES} open bookings with unreceipted Materials Advances at a time. Upload receipt photos or complete an active job first.`,
        );
      }
    } else if (requiresMaterialDeposit && !artisanIsVerified) {
      throw new ForbiddenException(
        'Verified KYC identity (Government ID & Selfie) is required before requesting a Materials Advance.',
      );
    }

    // Server-side authoritative calculation (no artificial percentage/Naira tier caps;
    // Service Fee / laborAmount NEVER leaves escrow upfront).
    const effectiveMaterialsAmount =
      requiresMaterialDeposit && materialsAmount > 0 ? materialsAmount : 0;
    const depositAmount = effectiveMaterialsAmount;
    const balanceAmount = laborAmount;
    const totalAmount = Number(
      (laborAmount + effectiveMaterialsAmount).toFixed(2),
    );
    const depositPercent =
      totalAmount > 0 ? Math.round((depositAmount / totalAmount) * 100) : 0;
    const depositStatus =
      depositAmount > 0 ? DepositStatus.PENDING : DepositStatus.NONE;

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        totalAmount,
        laborAmount,
        materialsAmount: effectiveMaterialsAmount,
        depositAmount,
        balanceAmount,
        depositPercent,
        materialsDescription: dto.materialsDescription?.trim() || null,
        allowCustomerMaterials: dto.allowCustomerMaterials ?? true,
        customerProvidesMaterials: false,
        depositStatus,
        status: BookingStatus.QUOTE_SENT,
      },
      include: BOOKING_INCLUDE,
    });

    this.sendQuoteNotification(
      bookingId,
      booking.customer.id,
      totalAmount,
      depositAmount,
    ).catch((err: unknown) =>
      this.logger.error(
        'Failed to send quote notification',
        err instanceof Error ? err.message : err,
      ),
    );

    return serializeBooking(updated);
  }

  // ─── Customer: accept an artisan's quote ─────────────────────────────────────
  async acceptQuote(
    bookingId: string,
    caller: JwtPayload,
    dto: AcceptQuoteDto = {},
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: {
          select: { userId: true },
        },
      },
    });
    if (!booking)
      throw new NotFoundException(`Booking '${bookingId}' not found`);

    if (booking.customerId !== caller.sub) {
      throw new ForbiddenException('Only the customer can accept a quote');
    }

    if (booking.status !== BookingStatus.QUOTE_SENT) {
      throw new BadRequestException(
        `Cannot accept a quote for a booking with status ${booking.status}. The booking must be QUOTE_SENT.`,
      );
    }

    if (
      booking.updatedAt &&
      Date.now() - booking.updatedAt.getTime() > QUOTE_RESPONSE_TIMEOUT_MS
    ) {
      await this.cancelExpiredBooking(
        booking.id,
        booking.artisanProfile.userId,
        'Automatically cancelled: customer did not respond to the quote within 24 hours.',
      );
      throw new BadRequestException(
        'This quote expired because it was not accepted within 24 hours.',
      );
    }

    const customerProvidesMaterials = Boolean(dto?.customerProvidesMaterials);
    if (customerProvidesMaterials && booking.allowCustomerMaterials === false) {
      throw new BadRequestException(
        'This artisan does not allow customer-supplied materials for this quote.',
      );
    }

    const updateData: Record<string, unknown> = {
      status: BookingStatus.CONFIRMED,
    };

    if (customerProvidesMaterials && booking.allowCustomerMaterials !== false) {
      const labor =
        toMoneyNumber(booking.laborAmount) > 0
          ? toMoneyNumber(booking.laborAmount)
          : (booking.totalAmount ?? 0);
      updateData.totalAmount = labor;
      updateData.depositAmount = 0;
      updateData.depositPercent = 0;
      updateData.balanceAmount = labor;
      updateData.depositStatus = DepositStatus.NONE;
      updateData.customerProvidesMaterials = true;
    }

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: updateData,
      include: BOOKING_INCLUDE,
    });

    this.sendQuoteAcceptedNotification(
      bookingId,
      booking.artisanProfile.userId,
    ).catch((err: unknown) =>
      this.logger.error(
        'Failed to send quote-accepted notification',
        err instanceof Error ? err.message : err,
      ),
    );

    return serializeBooking(updated);
  }

  // ─── Artisan: upload 1–3 material proof / receipt images (Layer 3) ──────────
  async uploadMaterialProof(
    bookingId: string,
    imageUrls: string[],
    note: string | undefined,
    caller: JwtPayload,
  ) {
    if (imageUrls.length < 1 || imageUrls.length > 3) {
      throw new BadRequestException(
        'Please upload between 1 and 3 material proof images',
      );
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: {
          select: {
            userId: true,
            user: { select: { firstName: true } },
          },
        },
      },
    });
    if (!booking)
      throw new NotFoundException(`Booking '${bookingId}' not found`);

    this.assertAccess(booking, caller);
    if (caller.role !== Role.ARTISAN) {
      throw new ForbiddenException(
        'Only the assigned artisan can upload material proof',
      );
    }

    if (
      booking.status !== BookingStatus.IN_PROGRESS &&
      booking.status !== BookingStatus.PENDING_CONFIRMATION
    ) {
      throw new BadRequestException(
        `Cannot upload material proof when booking status is ${booking.status}. Booking must be IN_PROGRESS or PENDING_CONFIRMATION.`,
      );
    }

    const existingUrls = Array.isArray(booking.materialProofUrls)
      ? booking.materialProofUrls
      : [];
    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        materialProofUrls: [...existingUrls, ...imageUrls],
        ...(note !== undefined
          ? { materialProofNote: note.trim() || null }
          : {}),
      },
      include: BOOKING_INCLUDE,
    });

    const artisanFirstName =
      booking.artisanProfile.user?.firstName?.trim() || 'Your artisan';
    this.sendMaterialProofNotification(
      bookingId,
      booking.customerId,
      artisanFirstName,
    ).catch((err: Error) =>
      this.logger.warn(
        `Failed to send MATERIAL_PROOF_UPLOADED notification for booking ${bookingId}: ${err.message}`,
      ),
    );

    return serializeBooking(updated);
  }

  // ─── Customer: file a Deposit Protection Claim (Layer 4) ────────────────────
  async createProtectionClaim(
    bookingId: string,
    dto: CreateProtectionClaimDto,
    caller: JwtPayload,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: { select: { id: true, userId: true } },
      },
    });
    if (!booking)
      throw new NotFoundException(`Booking '${bookingId}' not found`);

    if (booking.customerId !== caller.sub) {
      throw new ForbiddenException(
        'Only the booking customer can file a protection claim',
      );
    }

    if (
      booking.status !== BookingStatus.IN_PROGRESS &&
      booking.status !== BookingStatus.PENDING_CONFIRMATION
    ) {
      throw new BadRequestException(
        `Protection claims can only be filed while a booking is IN_PROGRESS or PENDING_CONFIRMATION (current: ${booking.status})`,
      );
    }

    if (booking.depositStatus !== DepositStatus.RELEASED) {
      throw new BadRequestException(
        'A protection claim requires a released materials deposit.',
      );
    }

    const reason = dto.reason.trim();

    const updated = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "bookings" WHERE id = ${bookingId} FOR UPDATE`;
      }

      if (typeof tx.booking.updateMany === 'function') {
        const res = await tx.booking.updateMany({
          where: {
            id: bookingId,
            status: {
              in: [
                BookingStatus.IN_PROGRESS,
                BookingStatus.PENDING_CONFIRMATION,
              ],
            },
            depositStatus: DepositStatus.RELEASED,
          },
          data: {
            status: BookingStatus.DISPUTED,
            depositStatus: DepositStatus.PROTECTION_CLAIMED,
            protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
            protectionClaimReason: reason,
            statusReason: reason,
          },
        });
        if (res.count === 0) {
          throw new BadRequestException(
            'Unable to open protection claim — booking status or deposit state changed.',
          );
        }
      }

      // Freeze artisan pending withdrawals while claim is under review
      await tx.artisanProfile.update({
        where: { id: booking.artisanProfileId },
        data: {
          withdrawalsHeld: true,
          withdrawalsHoldReason: `Pending deposit protection claim on booking ${bookingId}`,
        },
      });

      const refreshed =
        typeof tx.booking.updateMany === 'function'
          ? await tx.booking.findUnique({
              where: { id: bookingId },
              include: BOOKING_INCLUDE,
            })
          : await tx.booking.update({
              where: { id: bookingId },
              data: {
                status: BookingStatus.DISPUTED,
                depositStatus: DepositStatus.PROTECTION_CLAIMED,
                protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
                protectionClaimReason: reason,
                statusReason: reason,
              },
              include: BOOKING_INCLUDE,
            });

      return refreshed!;
    });

    this.logger.warn(
      `[PROTECTION_CLAIM] Booking ${bookingId} claim opened by customer ${booking.customerId}; artisan ${booking.artisanProfileId} withdrawals held`,
    );

    this.sendProtectionClaimOpenedNotifications(
      bookingId,
      booking.customerId,
      booking.artisanProfile.userId,
      reason,
    ).catch((err: Error) =>
      this.logger.warn(
        `Failed to send PROTECTION_CLAIM_OPENED notifications: ${err.message}`,
      ),
    );

    return serializeBooking(updated);
  }

  // ─── Customer: list own bookings ──────────────────────────────────────────────
  async findAllForCustomer(customerId: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { customerId },
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return bookings.map((b) => serializeBooking(b));
  }

  // ─── Artisan: list bookings by artisanProfileId ───────────────────────────────
  async findAllForArtisan(artisanProfileId: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { artisanProfileId },
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return bookings.map((b) => serializeBooking(b));
  }

  // ─── Artisan: list bookings by userId (for controller use) ───────────────────
  async findAllForArtisanByUserId(userId: string) {
    const profile = await this.prisma.artisanProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile)
      throw new NotFoundException('You do not have an artisan profile');
    return this.findAllForArtisan(profile.id);
  }

  // ─── Shared: get a single booking ────────────────────────────────────────────
  async findOne(id: string, caller: JwtPayload) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: BOOKING_INCLUDE,
    });

    if (!booking) throw new NotFoundException(`Booking '${id}' not found`);

    this.assertAccess(booking, caller);
    return serializeBooking(booking);
  }

  // ─── Shared: update booking status ───────────────────────────────────────────
  async updateStatus(
    id: string,
    dto: UpdateBookingStatusDto,
    caller: JwtPayload,
    proofImageUrls: string[] = [],
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: { artisanProfile: { select: { userId: true } } },
    });
    if (!booking) throw new NotFoundException(`Booking '${id}' not found`);

    this.assertAccess(booking, caller);

    // Block changes to already-finished bookings
    if (TERMINAL_STATUSES.has(booking.status)) {
      throw new ForbiddenException(
        `Booking is already ${booking.status} and cannot be changed`,
      );
    }

    // Enforce role-based transition rules
    const allowed = ALLOWED_TRANSITIONS[caller.role];
    if (!allowed.includes(dto.status)) {
      throw new ForbiddenException(
        `Your role cannot set a booking to ${dto.status}`,
      );
    }

    // State-specific transition guards for CUSTOMER
    if (caller.role === Role.CUSTOMER) {
      if (dto.status === BookingStatus.CANCELLED) {
        // Mutual Artisan Protection: allowed ONLY while PENDING, QUOTE_SENT, CONFIRMED.
        // Reject with 400 once IN_PROGRESS (deposit already released / job active).
        if (
          booking.status === BookingStatus.IN_PROGRESS ||
          booking.status === BookingStatus.PENDING_CONFIRMATION ||
          booking.depositStatus === DepositStatus.RELEASED
        ) {
          throw new BadRequestException(
            'Cannot cancel once payment has been completed and the job is in progress. Please use dispute resolution or open a Deposit Protection Claim.',
          );
        }

        const cancellableStatuses = new Set<BookingStatus>([
          BookingStatus.PENDING,
          BookingStatus.QUOTE_SENT,
          BookingStatus.CONFIRMED,
        ]);
        if (!cancellableStatuses.has(booking.status)) {
          throw new BadRequestException(
            `Cannot cancel a booking with status ${booking.status}`,
          );
        }
      }

      if (
        dto.status === BookingStatus.COMPLETED &&
        booking.status !== BookingStatus.PENDING_CONFIRMATION
      ) {
        throw new BadRequestException(
          `Booking must be PENDING_CONFIRMATION before it can be marked COMPLETED (current: ${booking.status})`,
        );
      }

      if (
        dto.status === BookingStatus.DISPUTED &&
        booking.status !== BookingStatus.IN_PROGRESS &&
        booking.status !== BookingStatus.PENDING_CONFIRMATION
      ) {
        throw new ForbiddenException(
          `Can only dispute a booking that is IN_PROGRESS or PENDING_CONFIRMATION`,
        );
      }
    }

    // ─── COMPLETED path: single atomic transaction with row lock + balance release ──
    if (dto.status === BookingStatus.COMPLETED) {
      const updated = await this.completeBookingAtomically(
        id,
        BookingStatus.PENDING_CONFIRMATION,
        dto.reason,
      );

      this.sendJobConfirmedNotification(
        id,
        booking.artisanProfile.userId,
      ).catch((err: Error) =>
        this.logger.error(
          `Failed to send job-confirmed notification for booking ${id}: ${err.message}`,
        ),
      );

      return serializeBooking(updated);
    }

    const updateData: Record<string, unknown> = {
      status: dto.status,
    };

    if (dto.reason) {
      updateData.statusReason = dto.reason;
    }

    if (dto.status === BookingStatus.PENDING_CONFIRMATION) {
      if (dto.note ?? dto.reason) {
        updateData.completionNote = dto.note ?? dto.reason;
      }
      if (proofImageUrls.length > 0) {
        updateData.proofImageUrls = proofImageUrls;
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      return tx.booking.update({
        where: { id },
        data: updateData,
        include: BOOKING_INCLUDE,
      });
    });

    if (dto.status === BookingStatus.PENDING_CONFIRMATION) {
      this.sendPendingConfirmationNotification(id, booking.customerId).catch(
        (err: Error) =>
          this.logger.error(
            `Failed to send pending-confirmation notification for booking ${id}: ${err.message}`,
          ),
      );
    }

    if (dto.status === BookingStatus.DISPUTED) {
      this.logger.warn(
        `[DISPUTE] Booking ${id} disputed by customer ${booking.customerId}`,
      );
    }

    return serializeBooking(updated);
  }

  // ─── Atomic helper: PENDING_CONFIRMATION -> COMPLETED + balanceAmount release ─
  private async completeBookingAtomically(
    bookingId: string,
    expectedStatus: BookingStatus,
    reason?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "bookings" WHERE id = ${bookingId} FOR UPDATE`;
      }

      const current = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          customerId: true,
          artisanProfileId: true,
          status: true,
          depositAmount: true,
          balanceAmount: true,
          depositStatus: true,
          totalAmount: true,
          artisanProfile: { select: { userId: true } },
        },
      });

      if (!current || current.status !== expectedStatus) {
        throw new BadRequestException(
          `Booking cannot be completed from status ${current?.status ?? 'UNKNOWN'}`,
        );
      }

      const updateData = {
        status: BookingStatus.COMPLETED,
        ...(reason ? { statusReason: reason } : {}),
      };

      if (typeof tx.booking.updateMany === 'function') {
        const lockRes = await tx.booking.updateMany({
          where: { id: bookingId, status: expectedStatus },
          data: updateData,
        });
        if (lockRes.count === 0) {
          throw new BadRequestException('Booking has already been completed');
        }
      }

      await tx.artisanProfile.update({
        where: { id: current.artisanProfileId },
        data: { completedJobs: { increment: 1 } },
      });

      if (typeof this.paymentsService.releaseFinalBalanceInTx === 'function') {
        await this.paymentsService.releaseFinalBalanceInTx(tx, current);
      } else if (typeof this.paymentsService.releaseToArtisan === 'function') {
        await this.paymentsService.releaseToArtisan(bookingId);
      }

      const updated =
        typeof tx.booking.updateMany === 'function'
          ? await tx.booking.findUnique({
              where: { id: bookingId },
              include: BOOKING_INCLUDE,
            })
          : await tx.booking.update({
              where: { id: bookingId },
              data: updateData,
              include: BOOKING_INCLUDE,
            });

      return updated!;
    });
  }

  // ─── 24h Auto-Release Cron for PENDING_CONFIRMATION bookings ─────────────────
  async autoReleasePendingConfirmations(): Promise<void> {
    const cutoff = new Date(Date.now() - AUTO_RELEASE_TIMEOUT_MS);

    const eligible = await this.prisma.booking.findMany({
      where: {
        status: BookingStatus.PENDING_CONFIRMATION,
        updatedAt: { lt: cutoff },
      },
      select: {
        id: true,
        customerId: true,
        artisanProfile: { select: { userId: true } },
      },
    });

    for (const b of eligible) {
      try {
        await this.completeBookingAtomically(
          b.id,
          BookingStatus.PENDING_CONFIRMATION,
          'Automatically completed after 24 hours with no dispute.',
        );
        await this.sendJobConfirmedNotification(b.id, b.artisanProfile.userId);
        this.logger.log(
          `[AutoRelease] Booking ${b.id} auto-completed and remaining escrow balance released`,
        );
      } catch (err: unknown) {
        this.logger.error(
          `[AutoRelease] Failed to auto-release booking ${b.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ─── Layer 3 Auto-Watchdog: Overdue Material Proof Receipt Alerts ───────────
  async checkOverdueMaterialProofs(): Promise<void> {
    const now = new Date();

    const overdue = await this.prisma.booking.findMany({
      where: {
        status: {
          in: [BookingStatus.IN_PROGRESS, BookingStatus.PENDING_CONFIRMATION],
        },
        depositStatus: DepositStatus.RELEASED,
        depositAmount: { gt: 0 },
        materialProofDeadline: { lt: now },
        materialProofUrls: { isEmpty: true },
        materialProofReminderSentAt: null,
      },
      select: {
        id: true,
        customerId: true,
        artisanProfile: {
          select: {
            userId: true,
            user: { select: { firstName: true } },
          },
        },
      },
    });

    for (const b of overdue) {
      try {
        // Atomic mark so concurrent instances never double-alert
        if (typeof this.prisma.booking.updateMany === 'function') {
          const marked = await this.prisma.booking.updateMany({
            where: { id: b.id, materialProofReminderSentAt: null },
            data: { materialProofReminderSentAt: now },
          });
          if (marked.count === 0) continue;
        }

        const artisanName =
          b.artisanProfile.user?.firstName?.trim() || 'Your artisan';
        const customerTitle = 'Material receipt not uploaded yet';
        const customerBody = `${artisanName} hasn't uploaded material purchase receipt photos yet. Tap to check in or open a 1-tap Deposit Protection Claim.`;

        const artisanTitle = 'Action required: Upload material receipt photo';
        const artisanBody =
          'Your material receipt deadline has passed. Upload receipt photos now so your customer is reassured and your materials deposit eligibility stays active.';

        await Promise.all([
          this.prisma.notification.create({
            data: {
              userId: b.customerId,
              bookingId: b.id,
              type: NotificationType.MATERIAL_PROOF_OVERDUE,
              title: customerTitle,
              body: customerBody,
            },
          }),
          this.prisma.notification.create({
            data: {
              userId: b.artisanProfile.userId,
              bookingId: b.id,
              type: NotificationType.MATERIAL_PROOF_OVERDUE,
              title: artisanTitle,
              body: artisanBody,
            },
          }),
        ]);

        this.notificationsService
          ?.sendPushToUser(b.customerId, {
            title: customerTitle,
            body: customerBody,
            data: {
              bookingId: b.id,
              type: NotificationType.MATERIAL_PROOF_OVERDUE,
            },
          })
          .catch((err: Error) =>
            this.logger.warn(
              `Customer MATERIAL_PROOF_OVERDUE push failed: ${err.message}`,
            ),
          );

        this.notificationsService
          ?.sendPushToUser(b.artisanProfile.userId, {
            title: artisanTitle,
            body: artisanBody,
            data: {
              bookingId: b.id,
              type: NotificationType.MATERIAL_PROOF_OVERDUE,
            },
          })
          .catch((err: Error) =>
            this.logger.warn(
              `Artisan MATERIAL_PROOF_OVERDUE push failed: ${err.message}`,
            ),
          );

        this.logger.warn(
          `[MaterialWatchdog] Overdue material receipt alert sent for booking ${b.id}`,
        );
      } catch (err: unknown) {
        this.logger.error(
          `[MaterialWatchdog] Failed processing booking ${b.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ─── Private: notification helpers ───────────────────────────────────────────

  private async sendMaterialProofNotification(
    bookingId: string,
    customerId: string,
    artisanFirstName: string,
  ): Promise<void> {
    const title = 'Material receipt uploaded';
    const body = `${artisanFirstName} bought your materials — tap to view receipt`;
    await this.prisma.notification.create({
      data: {
        userId: customerId,
        bookingId,
        type: NotificationType.MATERIAL_PROOF_UPLOADED,
        title,
        body,
      },
    });
    this.notificationsService
      ?.sendPushToUser(customerId, {
        title,
        body,
        data: { bookingId, type: NotificationType.MATERIAL_PROOF_UPLOADED },
      })
      .catch((err: Error) =>
        this.logger.warn(`MATERIAL_PROOF_UPLOADED push failed: ${err.message}`),
      );
  }

  private async sendProtectionClaimOpenedNotifications(
    bookingId: string,
    customerId: string,
    artisanUserId: string,
    reason: string,
  ): Promise<void> {
    const customerTitle = 'Protection claim submitted';
    const customerBody =
      'Your Deposit Protection Claim is under review. The remaining escrow balance is frozen and artisan withdrawals are paused until resolved.';
    const artisanTitle = 'Deposit protection claim opened';
    const artisanBody = `The customer filed a Deposit Protection Claim on booking ${bookingId}. Remaining escrow and withdrawals are temporarily held pending admin review.`;
    const adminTitle = 'New Deposit Protection Claim';
    const adminBody = `Protection claim opened on booking ${bookingId}: ${reason}`;

    const admins = this.prisma.user?.findMany
      ? await this.prisma.user.findMany({
          where: { role: Role.ADMIN, isActive: true },
          select: { id: true },
        })
      : [];

    const notifications = [
      {
        userId: customerId,
        title: customerTitle,
        body: customerBody,
      },
      {
        userId: artisanUserId,
        title: artisanTitle,
        body: artisanBody,
      },
      ...admins.map((a) => ({
        userId: a.id,
        title: adminTitle,
        body: adminBody,
      })),
    ];

    await Promise.all(
      notifications.map((n) =>
        this.prisma.notification.create({
          data: {
            userId: n.userId,
            bookingId,
            type: NotificationType.PROTECTION_CLAIM_OPENED,
            title: n.title,
            body: n.body,
          },
        }),
      ),
    );

    for (const n of notifications) {
      this.notificationsService
        ?.sendPushToUser(n.userId, {
          title: n.title,
          body: n.body,
          data: { bookingId, type: NotificationType.PROTECTION_CLAIM_OPENED },
        })
        .catch((err: Error) =>
          this.logger.warn(
            `PROTECTION_CLAIM_OPENED push failed for user ${n.userId}: ${err.message}`,
          ),
        );
    }
  }

  private async sendPendingConfirmationNotification(
    bookingId: string,
    customerId: string,
  ): Promise<void> {
    const title = 'Job marked as complete — please confirm';
    const body =
      'Your artisan says the job is done. Confirm to release payment, or raise a dispute if you are not satisfied. If you take no action within 24 hours, the payment will be automatically released to the artisan.';
    await this.prisma.notification.create({
      data: {
        userId: customerId,
        bookingId,
        type: NotificationType.BOOKING_PENDING_CONFIRMATION,
        title,
        body,
      },
    });
    this.notificationsService
      ?.sendPushToUser(customerId, {
        title,
        body,
        data: {
          bookingId,
          type: NotificationType.BOOKING_PENDING_CONFIRMATION,
        },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );

    const customer = await this.prisma.user?.findUnique({
      where: { id: customerId },
      select: { email: true, firstName: true },
    });
    if (customer?.email) {
      const greeting = customer.firstName
        ? `Hi ${customer.firstName},`
        : 'Hello,';
      await this.emailService
        .sendEmail({
          to: customer.email,
          subject: 'FixConnect – Job Marked as Complete',
          text: [
            greeting,
            '',
            body,
            '',
            'Open the FixConnect app to confirm or raise a dispute.',
          ].join('\n'),
        })
        .catch((err: Error) =>
          this.logger.warn(`Pending-confirmation email failed: ${err.message}`),
        );
    }
  }

  private async sendJobConfirmedNotification(
    bookingId: string,
    artisanUserId: string,
  ): Promise<void> {
    const title = 'Job confirmed — payment released!';
    const body =
      'The customer has confirmed your work. Your remaining escrow balance has been released to your account.';
    await this.prisma.notification.create({
      data: {
        userId: artisanUserId,
        bookingId,
        type: NotificationType.BOOKING_COMPLETED,
        title,
        body,
      },
    });
    this.notificationsService
      ?.sendPushToUser(artisanUserId, {
        title,
        body,
        data: { bookingId, type: NotificationType.BOOKING_COMPLETED },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );

    const artisan = await this.prisma.user?.findUnique({
      where: { id: artisanUserId },
      select: { email: true, firstName: true },
    });
    if (artisan?.email) {
      const greeting = artisan.firstName
        ? `Hi ${artisan.firstName},`
        : 'Hello,';
      await this.emailService
        .sendEmail({
          to: artisan.email,
          subject: 'FixConnect – Job Confirmed & Payment Released',
          text: [
            greeting,
            '',
            body,
            '',
            'Thank you for delivering great service on FixConnect.',
          ].join('\n'),
        })
        .catch((err: Error) =>
          this.logger.warn(`Job-confirmed email failed: ${err.message}`),
        );
    }
  }

  private async sendQuoteNotification(
    bookingId: string,
    customerId: string,
    totalAmount: number,
    depositAmount = 0,
  ): Promise<void> {
    const title = 'Artisan has quoted a price';
    const depositNote =
      depositAmount > 0
        ? ` (includes ₦${depositAmount.toLocaleString()} protected materials deposit)`
        : '';
    const body = `Your artisan has submitted a quote of ₦${totalAmount.toLocaleString()}${depositNote}. Open the app to review and accept or decline.`;
    await this.prisma.notification.create({
      data: {
        userId: customerId,
        bookingId,
        type: NotificationType.BOOKING_QUOTE_SENT,
        title,
        body,
      },
    });
    this.notificationsService
      ?.sendPushToUser(customerId, {
        title,
        body,
        data: { bookingId, type: NotificationType.BOOKING_QUOTE_SENT },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );
  }

  private async sendQuoteAcceptedNotification(
    bookingId: string,
    artisanUserId: string,
  ): Promise<void> {
    const title = 'Quote accepted!';
    const body =
      'The customer has accepted your quote. They will proceed to payment shortly.';
    await this.prisma.notification.create({
      data: {
        userId: artisanUserId,
        bookingId,
        type: NotificationType.BOOKING_QUOTE_ACCEPTED,
        title,
        body,
      },
    });
    this.notificationsService
      ?.sendPushToUser(artisanUserId, {
        title,
        body,
        data: { bookingId, type: NotificationType.BOOKING_QUOTE_ACCEPTED },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );
  }

  private async sendBookingNotifications(
    booking: {
      id: string;
      serviceDescription: string;
      scheduledDate: Date;
      timeSlot: string;
      address: string;
    },
    artisan: { userId: string; user: { email: string; firstName: string } },
  ): Promise<void> {
    const formattedDate = booking.scheduledDate.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    const pushTitle = 'New booking request';
    const pushBody = `You have a new booking request for "${booking.serviceDescription}" on ${formattedDate}. Review and submit your quote.`;
    await this.prisma.notification.create({
      data: {
        userId: artisan.userId,
        bookingId: booking.id,
        type: NotificationType.BOOKING_REQUESTED,
        title: pushTitle,
        body: pushBody,
      },
    });
    this.notificationsService
      ?.sendPushToUser(artisan.userId, {
        title: pushTitle,
        body: pushBody,
        data: {
          bookingId: booking.id,
          type: NotificationType.BOOKING_REQUESTED,
        },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );

    await this.emailService.sendEmail({
      to: artisan.user.email,
      subject: 'FixConnect – New Booking Request',
      text: [
        `Hi ${artisan.user.firstName},`,
        '',
        'You have a new booking request on FixConnect.',
        '',
        `Service   : ${booking.serviceDescription}`,
        `Date      : ${formattedDate}`,
        `Time slot : ${booking.timeSlot}`,
        `Address   : ${booking.address}`,
        '',
        'Open the FixConnect app to confirm or decline.',
      ].join('\n'),
    });
  }

  // ─── Auto-cancel expired PENDING / QUOTE_SENT / unpaid CONFIRMED bookings ────
  async expireStaleBookings(): Promise<void> {
    const cutoff = new Date(Date.now() - QUOTE_RESPONSE_TIMEOUT_MS);

    const [expiredPending, expiredQuoted, expiredUnpaidConfirmed] =
      await Promise.all([
        this.prisma.booking.findMany({
          where: {
            status: BookingStatus.PENDING,
            createdAt: { lt: cutoff },
          },
          select: { id: true, customerId: true },
        }),
        this.prisma.booking.findMany({
          where: {
            status: BookingStatus.QUOTE_SENT,
            updatedAt: { lt: cutoff },
          },
          select: {
            id: true,
            artisanProfile: { select: { userId: true } },
          },
        }),
        this.prisma.booking.findMany({
          where: {
            status: BookingStatus.CONFIRMED,
            updatedAt: { lt: cutoff },
            NOT: {
              payment: {
                status: { in: [PaymentStatus.HELD, PaymentStatus.RELEASED] },
              },
            },
          },
          select: { id: true, customerId: true },
        }),
      ]);

    for (const b of expiredPending) {
      await this.cancelExpiredBooking(
        b.id,
        b.customerId,
        'Automatically cancelled: artisan did not submit a quote within 24 hours.',
      );
    }

    for (const b of expiredQuoted) {
      await this.cancelExpiredBooking(
        b.id,
        b.artisanProfile.userId,
        'Automatically cancelled: customer did not respond to the quote within 24 hours.',
      );
    }

    for (const b of expiredUnpaidConfirmed) {
      await this.cancelExpiredBooking(
        b.id,
        b.customerId,
        'Automatically cancelled: payment was not completed within 24 hours.',
      );
    }
  }

  private async cancelExpiredBooking(
    bookingId: string,
    notifyUserId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: BookingStatus.CANCELLED,
        statusReason: reason,
      },
    });

    const title = 'Booking automatically cancelled';
    await this.prisma.notification.create({
      data: {
        userId: notifyUserId,
        bookingId,
        type: NotificationType.BOOKING_CANCELLED,
        title,
        body: reason,
      },
    });

    this.notificationsService
      ?.sendPushToUser(notifyUserId, {
        title,
        body: reason,
        data: { bookingId, type: NotificationType.BOOKING_CANCELLED },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );
  }

  // ─── Private: ownership check ────────────────────────────────────────────────
  private assertAccess(
    booking: { customerId: string; artisanProfile: { userId: string } },
    caller: JwtPayload,
  ) {
    if (caller.role === Role.ADMIN) return;

    const isCustomer = booking.customerId === caller.sub;
    const isArtisan = booking.artisanProfile.userId === caller.sub;

    if (!isCustomer && !isArtisan) {
      throw new ForbiddenException('You do not have access to this booking');
    }
  }
}
