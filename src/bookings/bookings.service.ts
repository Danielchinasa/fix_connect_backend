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
  NotificationType,
  PaymentStatus,
  Role,
} from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { PaymentsService } from '../payments/payments.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { SubmitQuoteDto } from './dto/submit-quote.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';

// ─── Booking include shape ────────────────────────────────────────────────────
// Used consistently across all queries so every booking response
// carries the same related data.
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
      user: { select: { firstName: true, lastName: true, avatarUrl: true } },
    },
  },
  category: { select: { id: true, name: true, iconSvg: true } },
} as const;

// ─── Status transition rules ──────────────────────────────────────────────────
// Defines which statuses each role can set via the generic PATCH .../status
// endpoint. QUOTE_SENT and CONFIRMED are NOT here because they are set by
// dedicated endpoints (submitQuote / acceptQuote) with stricter validation.
const ALLOWED_TRANSITIONS: Record<Role, BookingStatus[]> = {
  [Role.CUSTOMER]: [
    BookingStatus.CANCELLED,
    BookingStatus.COMPLETED, // Customer confirms job was done well → releases escrow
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

const QUOTE_RESPONSE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
const EXPIRY_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  // Logger lets us record notification failures without crashing the request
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
    }, EXPIRY_SWEEP_INTERVAL_MS);
    this.expiryTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  // ─── Customer: create a booking ───────────────────────────────────────────────
  // The customer ID comes from the JWT — customers cannot book on behalf of others.
  // artisanProfileId and categoryId are validated by FK constraints in the DB.
  async create(
    customerId: string,
    dto: CreateBookingDto,
    imageUrls: string[] = [],
  ) {
    // Fetch the artisan and include their user account so we have their
    // email and name ready for notifications — one query instead of two.
    const artisan = await this.prisma.artisanProfile.findUnique({
      where: { id: dto.artisanProfileId },
      include: {
        user: { select: { id: true, email: true, firstName: true } },
      },
    });
    if (!artisan) {
      throw new NotFoundException(
        `Artisan profile '${dto.artisanProfileId}' not found`,
      );
    }

    // Block duplicate requests: customer already has an active booking with
    // this artisan if one exists outside the terminal statuses.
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

    // Prevent double-booking the artisan for the same date and time slot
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
        // totalAmount is null until the artisan submits a quote
      },
      include: BOOKING_INCLUDE,
    });

    // ─── Fire notifications (best-effort) ──────────────────────────────────
    // We do NOT await this — the booking is already saved and the customer
    // gets their response immediately. If the notification or email fails
    // (e.g. email provider is down), we log the error but do not throw.
    // In a production system you would use a job queue (e.g. Bull) here
    // for guaranteed delivery and automatic retries.
    this.sendBookingNotifications(booking, artisan).catch((err: unknown) =>
      this.logger.error(
        'Failed to send booking notifications',
        err instanceof Error ? err.message : err,
      ),
    );

    return booking;
  }

  // ─── Artisan: submit a price quote ───────────────────────────────────────────
  // Moves the booking from PENDING → QUOTE_SENT and sets totalAmount.
  // Only the artisan assigned to the booking can call this.
  async submitQuote(
    bookingId: string,
    dto: SubmitQuoteDto,
    caller: JwtPayload,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: { select: { userId: true } },
        // We need the customer to send them a notification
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

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: { totalAmount: dto.quotedAmount, status: BookingStatus.QUOTE_SENT },
      include: BOOKING_INCLUDE,
    });

    // Notify the customer (fire-and-forget)
    this.sendQuoteNotification(
      bookingId,
      booking.customer.id,
      dto.quotedAmount,
    ).catch((err: unknown) =>
      this.logger.error(
        'Failed to send quote notification',
        err instanceof Error ? err.message : err,
      ),
    );

    return updated;
  }

  // ─── Customer: accept an artisan's quote ─────────────────────────────────────
  // Moves the booking from QUOTE_SENT → CONFIRMED.
  // After this the customer can initiate payment.
  async acceptQuote(bookingId: string, caller: JwtPayload) {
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

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: { status: BookingStatus.CONFIRMED },
      include: BOOKING_INCLUDE,
    });

    // Notify the artisan (fire-and-forget)
    this.sendQuoteAcceptedNotification(
      bookingId,
      booking.artisanProfile.userId,
    ).catch((err: unknown) =>
      this.logger.error(
        'Failed to send quote-accepted notification',
        err instanceof Error ? err.message : err,
      ),
    );

    return updated;
  }

  // ─── Customer: list own bookings ──────────────────────────────────────────────
  findAllForCustomer(customerId: string) {
    return this.prisma.booking.findMany({
      where: { customerId },
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  // ─── Artisan: list bookings by artisanProfileId ───────────────────────────────
  findAllForArtisan(artisanProfileId: string) {
    return this.prisma.booking.findMany({
      where: { artisanProfileId },
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  // ─── Artisan: list bookings by userId (for controller use) ───────────────────
  // The JWT carries userId, not artisanProfileId. This resolves the profile
  // first so the controller stays unaware of that mapping.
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
  // After fetching, we verify the caller is actually a party to this booking.
  async findOne(id: string, caller: JwtPayload) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: BOOKING_INCLUDE,
    });

    if (!booking) throw new NotFoundException(`Booking '${id}' not found`);

    this.assertAccess(booking, caller);
    return booking;
  }

  // ─── Shared: update booking status ───────────────────────────────────────────
  async updateStatus(
    id: string,
    dto: UpdateBookingStatusDto,
    caller: JwtPayload,
    proofImageUrls: string[] = [],
  ) {
    // Include artisanProfile so assertAccess can check artisan ownership.
    // We only select userId here — we don't need the full profile for a
    // permission check (BOOKING_INCLUDE is reserved for the final response).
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
      if (
        dto.status === BookingStatus.CANCELLED &&
        booking.status !== BookingStatus.PENDING &&
        booking.status !== BookingStatus.QUOTE_SENT &&
        booking.status !== BookingStatus.CONFIRMED
      ) {
        throw new ForbiddenException(
          `Cannot cancel a booking with status ${booking.status}`,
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

    const updateData: {
      status: BookingStatus;
      statusReason?: string;
      completionNote?: string;
      proofImageUrls?: string[];
    } = {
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

    // ─── Atomic status update ────────────────────────────────────────────────
    // We use $transaction so the booking update and the artisan counter increment
    // either both succeed or both fail. Without a transaction, a server crash
    // between the two writes would leave the data inconsistent.
    return this.prisma
      .$transaction(async (tx) => {
        const updated = await tx.booking.update({
          where: { id },
          data: updateData,
          include: BOOKING_INCLUDE,
        });

        // Increment completedJobs only when the customer confirms COMPLETED
        if (dto.status === BookingStatus.COMPLETED) {
          await tx.artisanProfile.update({
            where: { id: booking.artisanProfileId },
            data: { completedJobs: { increment: 1 } },
          });
        }

        return updated;
      })
      .then((updated) => {
        // Artisan marked job done → notify customer to confirm or dispute
        if (dto.status === BookingStatus.PENDING_CONFIRMATION) {
          this.sendPendingConfirmationNotification(
            id,
            booking.customerId,
          ).catch((err: Error) =>
            this.logger.error(
              `Failed to send pending-confirmation notification for booking ${id}: ${err.message}`,
            ),
          );
        }

        // Customer confirmed job is done → release escrow + notify artisan
        if (dto.status === BookingStatus.COMPLETED) {
          this.paymentsService
            .releaseToArtisan(id)
            .catch((err: Error) =>
              this.logger.error(
                `Failed to release payment for booking ${id}: ${err.message}`,
              ),
            );

          this.sendJobConfirmedNotification(
            id,
            booking.artisanProfile!.userId,
          ).catch((err: Error) =>
            this.logger.error(
              `Failed to send job-confirmed notification for booking ${id}: ${err.message}`,
            ),
          );
        }

        // Customer raised a dispute → notify admin (via log for now)
        if (dto.status === BookingStatus.DISPUTED) {
          this.logger.warn(
            `[DISPUTE] Booking ${id} disputed by customer ${booking.customerId}`,
          );
        }

        return updated;
      });
  }

  // ─── Private: notify customer that artisan has marked job done ─────────────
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
        data: { bookingId, type: NotificationType.BOOKING_PENDING_CONFIRMATION },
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
          this.logger.warn(
            `Pending-confirmation email failed: ${err.message}`,
          ),
        );
    }
  }

  // ─── Private: notify artisan that customer confirmed the job ────────────────
  private async sendJobConfirmedNotification(
    bookingId: string,
    artisanUserId: string,
  ): Promise<void> {
    const title = 'Job confirmed — payment released!';
    const body =
      'The customer has confirmed your work. Your payment has been released to your account.';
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

  // ─── Private: notify customer that artisan has quoted ─────────────────────
  private async sendQuoteNotification(
    bookingId: string,
    customerId: string,
    quotedAmount: number,
  ): Promise<void> {
    const title = 'Artisan has quoted a price';
    const body = `Your artisan has submitted a quote of ₦${quotedAmount.toLocaleString()}. Open the app to accept or decline.`;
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

  // ─── Private: notify artisan that customer accepted the quote ───────────────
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

  // ─── Private: send booking notifications ───────────────────────────────────
  // Creates an in-app notification record AND sends an email to the artisan.
  // Runs after the booking is persisted — called fire-and-forget from create().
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

    // 1. In-app notification — stored in DB, visible in the app's notification list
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

    // 2. Email — sends to the artisan's registered email address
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

  // ─── Auto-cancel expired PENDING / QUOTE_SENT bookings ───────────────────────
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
  // Admins can access any booking. Customers and artisans can only access
  // bookings they are a party to.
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
