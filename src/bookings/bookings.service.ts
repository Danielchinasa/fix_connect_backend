import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BookingStatus, NotificationType, Role } from '@prisma/client';
import { EmailService } from '../email/email.service';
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

@Injectable()
export class BookingsService {
  // Logger lets us record notification failures without crashing the request
  private readonly logger = new Logger(BookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly paymentsService: PaymentsService,
  ) {}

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
      orderBy: { scheduledDate: 'asc' },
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

        // When the artisan marks the job PENDING_CONFIRMATION, increment their
        // completed-jobs counter optimistically. If the customer later disputes,
        // an admin can manually adjust.
        if (dto.status === BookingStatus.PENDING_CONFIRMATION) {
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
    await this.prisma.notification.create({
      data: {
        userId: customerId,
        bookingId,
        type: NotificationType.BOOKING_PENDING_CONFIRMATION,
        title: 'Job marked as complete — please confirm',
        body: 'Your artisan says the job is done. Confirm to release payment, or raise a dispute if you are not satisfied. If you take no action within 24 hours, the payment will be automatically released to the artisan.',
      },
    });
  }

  // ─── Private: notify artisan that customer confirmed the job ────────────────
  private async sendJobConfirmedNotification(
    bookingId: string,
    artisanUserId: string,
  ): Promise<void> {
    await this.prisma.notification.create({
      data: {
        userId: artisanUserId,
        bookingId,
        type: NotificationType.BOOKING_COMPLETED,
        title: 'Job confirmed — payment released!',
        body: 'The customer has confirmed your work. Your payment has been released to your account.',
      },
    });
  }

  // ─── Private: notify customer that artisan has quoted ─────────────────────
  private async sendQuoteNotification(
    bookingId: string,
    customerId: string,
    quotedAmount: number,
  ): Promise<void> {
    await this.prisma.notification.create({
      data: {
        userId: customerId,
        bookingId,
        type: NotificationType.BOOKING_QUOTE_SENT,
        title: 'Artisan has quoted a price',
        body: `Your artisan has submitted a quote of ₦${quotedAmount.toLocaleString()}. Open the app to accept or decline.`,
      },
    });
  }

  // ─── Private: notify artisan that customer accepted the quote ───────────────
  private async sendQuoteAcceptedNotification(
    bookingId: string,
    artisanUserId: string,
  ): Promise<void> {
    await this.prisma.notification.create({
      data: {
        userId: artisanUserId,
        bookingId,
        type: NotificationType.BOOKING_QUOTE_ACCEPTED,
        title: 'Quote accepted!',
        body: 'The customer has accepted your quote. They will proceed to payment shortly.',
      },
    });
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
    await this.prisma.notification.create({
      data: {
        userId: artisan.userId,
        bookingId: booking.id,
        type: NotificationType.BOOKING_REQUESTED,
        title: 'New booking request',
        body: `You have a new booking request for "${booking.serviceDescription}" on ${formattedDate}. Review and submit your quote.`,
      },
    });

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
