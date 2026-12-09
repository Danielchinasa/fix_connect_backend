// ─── Payments Service ─────────────────────────────────────────────────────────
// Handles the full escrow payment lifecycle:
//
//  1. Customer calls initiate() → gateway creates a checkout session
//  2. Customer pays on the gateway's checkout page
//  3. Gateway fires a webhook → handlePaystackWebhook / handleStripeWebhook
//  4. We mark the payment as HELD (funds sit in escrow)
//  5. When the booking is marked COMPLETED, BookingsService calls releaseToArtisan()
//  6. We disburse (booking amount − platform commission) to the artisan's bank
//
// Commission rate is controlled by the PLATFORM_COMMISSION_PERCENT env variable.
// Default: 5% (artisan receives 95% of the booking amount).

import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, NotificationType, PaymentStatus } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  FLUTTERWAVE_GATEWAY,
  PAYSTACK_GATEWAY,
  STRIPE_GATEWAY,
} from './gateways/payment-gateway.interface';
import type { PaymentGatewayInterface } from './gateways/payment-gateway.interface';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly commissionPercent: number;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYSTACK_GATEWAY)
    private readonly paystackGateway: PaymentGatewayInterface,
    @Inject(STRIPE_GATEWAY)
    private readonly stripeGateway: PaymentGatewayInterface,
    @Inject(FLUTTERWAVE_GATEWAY)
    private readonly flutterwaveGateway: PaymentGatewayInterface,
    private readonly configService: ConfigService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly emailService?: EmailService,
  ) {
    // Read commission from env; defaults to 5 if not set
    this.commissionPercent = this.configService.get<number>(
      'PLATFORM_COMMISSION_PERCENT',
      5,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public Methods
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Initiate a payment session for a booking.
   * Only the customer who owns the booking can call this.
   * Returns payment URLs / codes the Flutter app displays to the user.
   */
  async initiate(userId: string, bookingId: string, dto: InitiatePaymentDto) {
    // ── 1. Load booking and verify ownership ────────────────────────────────
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { customer: { select: { email: true } } },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found`);
    }

    if (booking.customerId !== userId) {
      throw new ForbiddenException('You do not own this booking');
    }

    // ── 2. Booking must be confirmed before payment ──────────────────────────
    if (booking.status === BookingStatus.PENDING) {
      throw new BadRequestException(
        'The artisan has not submitted a quote yet. Wait for QUOTE_SENT, then accept it before paying.',
      );
    }
    if (booking.status === BookingStatus.QUOTE_SENT) {
      throw new BadRequestException(
        "You must accept the artisan's quote before initiating payment.",
      );
    }

    if (
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.DISPUTED
    ) {
      throw new BadRequestException(
        `Cannot pay for a booking with status '${booking.status}'`,
      );
    }

    // ── 3. Prevent double-payment ────────────────────────────────────────────
    const existing = await this.prisma.payment.findUnique({
      where: { bookingId },
    });
    if (
      existing &&
      existing.status !== PaymentStatus.PENDING &&
      existing.status !== PaymentStatus.FAILED
    ) {
      throw new BadRequestException(
        `Payment already processed (status: ${existing.status})`,
      );
    }

    // ── 4. Select gateway by currency ────────────────────────────────────────
    const currency = dto.currency;
    const gateway = this.selectGateway(currency, dto.gateway);
    const gatewayName =
      currency === 'NGN'
        ? dto.gateway === 'FLUTTERWAVE'
          ? 'FLUTTERWAVE'
          : 'PAYSTACK'
        : 'STRIPE';

    // Unique reference we generate (used to reconcile the webhook event)
    const reference = `fc_${bookingId.slice(-8)}_${Date.now()}`;

    // Gateways expect the amount in their smallest unit (kobo / cents)
    // totalAmount is guaranteed non-null here because acceptQuote() sets it
    // before moving the booking to CONFIRMED, and we reject anything not CONFIRMED above.
    if (booking.totalAmount === null) {
      throw new BadRequestException(
        'Booking has no quoted amount. The artisan must submit a quote first.',
      );
    }
    const amountInSmallestUnit = Math.round(booking.totalAmount * 100);

    // ── 5. Call the gateway ──────────────────────────────────────────────────
    const gatewayResult = await gateway.initiatePayment({
      amount: amountInSmallestUnit,
      currency,
      reference,
      customerEmail: booking.customer.email,
      bookingId,
      callbackUrl: dto.callbackUrl,
    });

    // ── 6. Persist / update the Payment record ───────────────────────────────
    const payment = await this.prisma.payment.upsert({
      where: { bookingId },
      create: {
        bookingId,
        amount: booking.totalAmount,
        currency,
        gateway: gatewayName,
        paystackReference: gatewayResult.gatewayReference,
        paystackAccessCode: gatewayResult.accessCode ?? null,
        paymentUrl: gatewayResult.paymentUrl,
        ussdCode: gatewayResult.ussdCode ?? null,
        bankTransferBankName: gatewayResult.bankTransferBankName ?? null,
        bankTransferAccount: gatewayResult.bankTransferAccount ?? null,
        status: PaymentStatus.PENDING,
      },
      update: {
        // Allow re-initiating a PENDING / FAILED payment (e.g. user reopens flow)
        gateway: gatewayName,
        paystackReference: gatewayResult.gatewayReference,
        paystackAccessCode: gatewayResult.accessCode ?? null,
        paymentUrl: gatewayResult.paymentUrl,
        ussdCode: gatewayResult.ussdCode ?? null,
        bankTransferBankName: gatewayResult.bankTransferBankName ?? null,
        bankTransferAccount: gatewayResult.bankTransferAccount ?? null,
        status: PaymentStatus.PENDING,
      },
    });

    this.logger.log(
      `Payment initiated | booking=${bookingId} | gateway=${gatewayName} | ` +
        `amount=₦${booking.totalAmount} | ref=${reference}`,
    );

    return payment;
  }

  /**
   * Get the current payment record for a booking.
   * Both the customer and the artisan on the booking can view this.
   */
  async getStatus(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        customerId: true,
        artisanProfile: { select: { userId: true } },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found`);
    }

    const isCustomer = booking.customerId === userId;
    const isArtisan = booking.artisanProfile?.userId === userId;

    if (!isCustomer && !isArtisan) {
      throw new ForbiddenException('You do not have access to this payment');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });
    if (!payment) {
      throw new NotFoundException('No payment record found for this booking');
    }

    // ── On-demand verification ────────────────────────────────────────────────
    // If the payment is still PENDING, check directly with the gateway.
    // This handles: local dev (no webhook), slow webhooks, or missed events.
    // If the gateway confirms payment, we process it exactly as the webhook would.
    if (payment.status === PaymentStatus.PENDING && payment.paystackReference) {
      const gateway = this.selectGateway(payment.currency, payment.gateway);
      const result = await gateway.verifyTransaction(payment.paystackReference);
      if (result?.paid) {
        await this.markPaymentHeld(
          payment.paystackReference,
          result.amount,
          'paystackReference',
        );
        // Return the freshly updated record
        return this.prisma.payment.findUnique({ where: { bookingId } });
      }
    }

    return payment;
  }

  /**
   * Process an incoming Paystack webhook.
   * The controller passes the raw body string and the x-paystack-signature header.
   * We verify the signature then update the payment status.
   */
  async handlePaystackWebhook(
    payload: string,
    signature: string,
  ): Promise<void> {
    if (!this.paystackGateway.verifyWebhookSignature(payload, signature)) {
      throw new ForbiddenException('Invalid Paystack webhook signature');
    }

    const { event, reference, amount } =
      this.paystackGateway.parseWebhookEvent(payload);
    this.logger.log(`[Paystack Webhook] event=${event} | ref=${reference}`);

    if (event === 'charge.success') {
      await this.markPaymentHeld(reference, amount, 'paystackReference');
    }

    // Future events to handle:
    // 'charge.dispute.create'  → flag booking as DISPUTED
    // 'refund.processed'       → mark as REFUNDED
  }

  /**
   * Process an incoming Stripe webhook.
   * The controller passes the raw body string and the stripe-signature header.
   * NOTE: For production, Stripe requires the raw Buffer, not a JSON string.
   * See main.ts for how to enable rawBody: true in NestFactory.
   */
  async handleStripeWebhook(payload: string, signature: string): Promise<void> {
    if (!this.stripeGateway.verifyWebhookSignature(payload, signature)) {
      throw new ForbiddenException('Invalid Stripe webhook signature');
    }

    const { event, reference, amount } =
      this.stripeGateway.parseWebhookEvent(payload);
    this.logger.log(`[Stripe Webhook] event=${event} | ref=${reference}`);

    if (event === 'payment_intent.succeeded') {
      // Stripe uses PaymentIntent IDs (pi_...) as the reference stored in paystackReference
      await this.markPaymentHeld(reference, amount, 'paystackReference');
    }
  }

  /**
   * Process an incoming Flutterwave webhook.
   * The controller passes the raw body and the verif-hash header.
   * Docs: https://developer.flutterwave.com/docs/integration-guides/webhooks
   */
  async handleFlutterwaveWebhook(
    payload: string,
    signature: string,
  ): Promise<void> {
    if (!this.flutterwaveGateway.verifyWebhookSignature(payload, signature)) {
      throw new ForbiddenException('Invalid Flutterwave webhook signature');
    }

    const { event, reference, amount } =
      this.flutterwaveGateway.parseWebhookEvent(payload);
    this.logger.log(`[Flutterwave Webhook] event=${event} | ref=${reference}`);

    // Flutterwave fires "charge.completed" (including for NGN banktransfer)
    // with status "successful" (or "completed" on some bank transfer events).
    if (event === 'charge.completed') {
      const body = JSON.parse(payload) as Record<string, any>;
      const status = ((body.data?.status as string) ?? '').toLowerCase();
      if (status === 'successful' || status === 'completed') {
        await this.markPaymentHeld(reference, amount, 'paystackReference');
      }
    }

    // Future events:
    // 'transfer.completed'  → confirm payout reached artisan
    // 'charge.disputed'     → flag booking as DISPUTED
  }

  /**
   * Resolve a Nigerian bank account number against a bank code to get the account holder name.
   */
  async resolveAccount(
    bankCode: string,
    accountNumber: string,
    gateway?: 'FLUTTERWAVE' | 'PAYSTACK',
  ): Promise<{ accountName: string }> {
    if (!bankCode || !accountNumber) {
      throw new BadRequestException(
        'bankCode and accountNumber query parameters are required',
      );
    }

    const selected =
      gateway === 'PAYSTACK' ? this.paystackGateway : this.flutterwaveGateway;
    return selected.verifyBankAccount({ bankCode, accountNumber });
  }

  /**
   * Disburse the booking amount (minus platform commission) to the artisan.
   * Called automatically by BookingsService when a booking is marked COMPLETED.
   * Uses fire-and-forget in BookingsService so a gateway error never blocks the status update.
   */
  async releaseToArtisan(bookingId: string): Promise<void> {
    // ── 1. Verify payment is in HELD state ───────────────────────────────────
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });

    if (!payment) {
      this.logger.warn(
        `[Release] No payment record for booking ${bookingId} — nothing to release`,
      );
      return;
    }

    if (payment.status !== PaymentStatus.HELD) {
      this.logger.warn(
        `[Release] Payment for booking ${bookingId} is not HELD (status: ${payment.status}) — skipping`,
      );
      return;
    }

    // ── 2. Load artisan bank account ─────────────────────────────────────────
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        artisanProfile: {
          include: { bankAccount: true },
        },
      },
    });

    if (!booking?.artisanProfile?.bankAccount?.paystackRecipientCode) {
      this.logger.warn(
        `[Release] Artisan has no verified bank account for booking ${bookingId}. ` +
          'Funds remain HELD until the artisan registers a bank account.',
      );
      // In production you'd notify the artisan here to register their account
      return;
    }

    // ── 3. Calculate payout after platform commission ────────────────────────
    const commission = (this.commissionPercent / 100) * payment.amount;
    const payout = payment.amount - commission;

    this.logger.log(
      `[Release] booking=${bookingId} | total=₦${payment.amount} | ` +
        `commission=${this.commissionPercent}% (₦${commission.toFixed(2)}) | payout=₦${payout.toFixed(2)}`,
    );

    // ── 4. Call the gateway to transfer funds ────────────────────────────────
    // Use the same gateway that collected the payment
    const gateway = this.selectGateway(payment.currency, payment.gateway);
    const reference = `release_${bookingId.slice(-8)}_${Date.now()}`;

    const result = await gateway.disburseToArtisan({
      amount: Math.round(payout * 100), // smallest unit
      currency: payment.currency,
      recipientCode: booking.artisanProfile.bankAccount.paystackRecipientCode,
      reference,
      bookingId,
    });

    // ── 5. Update payment status ─────────────────────────────────────────────
    if (result.success) {
      await this.prisma.payment.update({
        where: { bookingId },
        data: { status: PaymentStatus.RELEASED, releasedAt: new Date() },
      });
      this.logger.log(
        `[Release] Funds released for booking ${bookingId} | transferCode=${result.transferCode}`,
      );
    } else {
      this.logger.error(
        `[Release] Disbursement FAILED for booking ${bookingId}: ${result.message}`,
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Private Helpers
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Choose a gateway based on currency and optional gateway preference.
   * NGN + FLUTTERWAVE → Flutterwave, NGN default → Paystack, other → Stripe.
   */
  private selectGateway(
    currency: string,
    gateway?: string,
  ): PaymentGatewayInterface {
    if (currency === 'NGN' && gateway === 'FLUTTERWAVE')
      return this.flutterwaveGateway;
    if (currency === 'NGN') return this.paystackGateway;
    return this.stripeGateway;
  }

  /**
   * Find the payment by gateway reference, mark it as HELD (escrow received),
   * and create an in-app notification for the customer.
   *
   * @param reference   The gateway reference stored during initiation
   * @param _amount     Amount in smallest unit (currently unused — we trust our stored amount)
   * @param refField    Which Prisma field to search ('paystackReference')
   */
  private async markPaymentHeld(
    reference: string,
    _amount: number,
    _refField: 'paystackReference',
  ): Promise<void> {
    const payment = await this.prisma.payment.findFirst({
      where: { paystackReference: reference },
    });

    if (!payment) {
      this.logger.warn(
        `[Webhook] No payment found for reference '${reference}'`,
      );
      return;
    }

    if (payment.status === PaymentStatus.HELD || payment.status === PaymentStatus.RELEASED) {
      this.logger.log(
        `[Webhook] Payment for reference '${reference}' is already ${payment.status}; skipping`,
      );
      return;
    }

    // Find the customer and artisan to create notifications
    const booking = await this.prisma.booking.findUnique({
      where: { id: payment.bookingId },
      select: {
        customerId: true,
        status: true,
        customer: { select: { email: true, firstName: true, lastName: true } },
        artisanProfile: {
          select: {
            userId: true,
            user: { select: { email: true, firstName: true } },
          },
        },
      },
    });

    if (!booking) return;

    const formattedAmount = `${payment.currency} ${payment.amount.toLocaleString('en-NG')}`;
    const customerBody =
      `Your payment of ${formattedAmount} ` +
      'has been received and held securely. The artisan will begin work shortly.';

    const artisanUserId = booking.artisanProfile?.userId;
    const customerName = [
      booking.customer?.firstName,
      booking.customer?.lastName,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    const artisanBody =
      `${customerName || 'The customer'} has paid ${formattedAmount} for your booking. ` +
      'Funds are held securely in escrow — you can begin work now.';

    // Update payment and move CONFIRMED booking -> IN_PROGRESS in a transaction
    await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.HELD, paidAt: new Date() },
      }),
      ...(booking.status === BookingStatus.CONFIRMED
        ? [
            this.prisma.booking.update({
              where: { id: payment.bookingId },
              data: { status: BookingStatus.IN_PROGRESS },
            }),
          ]
        : []),
      this.prisma.notification.create({
        data: {
          userId: booking.customerId,
          bookingId: payment.bookingId,
          type: NotificationType.PAYMENT_SUCCESS,
          title: 'Payment received',
          body: customerBody,
        },
      }),
      ...(artisanUserId
        ? [
            this.prisma.notification.create({
              data: {
                userId: artisanUserId,
                bookingId: payment.bookingId,
                type: NotificationType.PAYMENT_SUCCESS,
                title: 'Customer payment received',
                body: artisanBody,
              },
            }),
          ]
        : []),
    ]);

    this.notificationsService
      ?.sendPushToUser(booking.customerId, {
        title: 'Payment received',
        body: customerBody,
        data: {
          bookingId: payment.bookingId,
          type: NotificationType.PAYMENT_SUCCESS,
        },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );

    if (artisanUserId) {
      this.notificationsService
        ?.sendPushToUser(artisanUserId, {
          title: 'Customer payment received',
          body: artisanBody,
          data: {
            bookingId: payment.bookingId,
            type: NotificationType.PAYMENT_SUCCESS,
          },
        })
        .catch((err: Error) =>
          this.logger.warn(
            `Artisan push notification failed: ${err.message}`,
          ),
        );
    }

    if (booking.customer?.email) {
      const greeting = booking.customer.firstName
        ? `Hi ${booking.customer.firstName},`
        : 'Hello,';
      this.emailService
        ?.sendEmail({
          to: booking.customer.email,
          subject: 'FixConnect – Payment Received',
          text: [
            greeting,
            '',
            customerBody,
            '',
            'Thank you for using FixConnect.',
          ].join('\n'),
        })
        .catch((err: Error) =>
          this.logger.warn(`Customer payment email failed: ${err.message}`),
        );
    }

    const artisanEmail = booking.artisanProfile?.user?.email;
    if (artisanEmail) {
      const artisanFirstName = booking.artisanProfile?.user?.firstName;
      const greeting = artisanFirstName ? `Hi ${artisanFirstName},` : 'Hello,';
      this.emailService
        ?.sendEmail({
          to: artisanEmail,
          subject: 'FixConnect – Customer Payment Received',
          text: [
            greeting,
            '',
            artisanBody,
            '',
            'Open the FixConnect app to view the booking details.',
          ].join('\n'),
        })
        .catch((err: Error) =>
          this.logger.warn(`Artisan payment email failed: ${err.message}`),
        );
    }

    this.logger.log(
      `[Payment] Booking ${payment.bookingId} marked HELD | amount=${payment.currency} ${payment.amount}`,
    );
  }
}
