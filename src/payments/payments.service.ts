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
import {
  BookingStatus,
  DepositStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
  ProtectionReserveEntryType,
  WalletLedgerEntryType,
  WithdrawalStatus,
} from '@prisma/client';
import {
  computeMaterialProofDeadline,
  toMoneyNumber,
} from '../common/utils/escrow.util';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { FLUTTERWAVE_GATEWAY } from './gateways/payment-gateway.interface';
import type { PaymentGatewayInterface } from './gateways/payment-gateway.interface';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';

const PROTECTION_RESERVE_FEE_SHARE = 0.02; // 2% of platform fee allocated to Deposit Protection Reserve

export interface EscrowReleaseResult {
  released: boolean;
  balanceToRelease: number;
  platformCommission: number;
  netPayout: number;
  reserveShare: number;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly commissionPercent: number;

  constructor(
    private readonly prisma: PrismaService,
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

    if (booking.status !== BookingStatus.CONFIRMED) {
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

    // ── 4. Select Flutterwave (NGN) ──────────────────────────────────────────
    const currency = dto.currency;
    if (currency !== 'NGN') {
      throw new BadRequestException('Only NGN currency is currently supported');
    }
    const gateway = this.flutterwaveGateway;
    const gatewayName = 'FLUTTERWAVE';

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
        amount: booking.totalAmount,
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
      const result = await this.flutterwaveGateway.verifyTransaction(
        payment.paystackReference,
      );
      if (result?.paid) {
        await this.markPaymentHeld(payment.paystackReference);
        // Return the freshly updated record
        return this.prisma.payment.findUnique({ where: { bookingId } });
      }
    }

    return payment;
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

    const { event, reference } =
      this.flutterwaveGateway.parseWebhookEvent(payload);
    this.logger.log(`[Flutterwave Webhook] event=${event} | ref=${reference}`);

    // Flutterwave fires "charge.completed" (including for NGN banktransfer)
    // with status "successful" (or "completed" on some bank transfer events).
    if (event === 'charge.completed') {
      const body = JSON.parse(payload) as Record<string, any>;
      const status = ((body.data?.status as string) ?? '').toLowerCase();
      if (status === 'successful' || status === 'completed') {
        await this.markPaymentHeld(reference);
      }
    } else if (event === 'transfer.completed') {
      const body = JSON.parse(payload) as Record<string, any>;
      const status = ((body.data?.status as string) ?? '').toUpperCase();
      if (status === 'SUCCESSFUL') {
        await this.prisma.withdrawal.updateMany({
          where: { reference },
          data: { status: WithdrawalStatus.COMPLETED },
        });
      } else if (status === 'FAILED') {
        await this.prisma.withdrawal.updateMany({
          where: { reference },
          data: {
            status: WithdrawalStatus.FAILED,
            failureReason: 'Flutterwave transfer failed',
          },
        });
      }
    } else if (event === 'charge.disputed') {
      const payment = await this.prisma.payment.findFirst({
        where: { paystackReference: reference },
        select: { bookingId: true },
      });
      if (payment) {
        await this.prisma.booking.update({
          where: { id: payment.bookingId },
          data: {
            status: BookingStatus.DISPUTED,
            statusReason: 'Flutterwave charge dispute opened',
          },
        });
      }
    }
  }

  /**
   * Resolve a Nigerian bank account number against a bank code via Flutterwave.
   */
  async resolveAccount(
    bankCode: string,
    accountNumber: string,
  ): Promise<{ accountName: string }> {
    if (!bankCode || !accountNumber) {
      throw new BadRequestException(
        'bankCode and accountNumber query parameters are required',
      );
    }

    return this.flutterwaveGateway.verifyBankAccount({
      bankCode,
      accountNumber,
    });
  }

  /**
   * Atomically releases the remaining escrow balance (balanceAmount, NOT totalAmount
   * when depositAmount was already released) minus platform commission into the
   * artisan's wallet ledger, and allocates 2% of FixConnect's platform fee into
   * ProtectionReserveLedger — all within the caller's Prisma transaction.
   */
  async releaseFinalBalanceInTx(
    tx: Prisma.TransactionClient,
    booking: {
      id: string;
      artisanProfileId: string;
      depositAmount?: unknown;
      balanceAmount?: unknown;
      depositStatus?: DepositStatus;
      totalAmount?: number | null;
    },
  ): Promise<EscrowReleaseResult> {
    const payment = await tx.payment.findUnique({
      where: { bookingId: booking.id },
    });

    if (!payment) {
      this.logger.warn(
        `[Release] No payment record for booking ${booking.id} — nothing to release`,
      );
      return {
        released: false,
        balanceToRelease: 0,
        platformCommission: 0,
        netPayout: 0,
        reserveShare: 0,
      };
    }

    if (payment.status !== PaymentStatus.HELD) {
      this.logger.warn(
        `[Release] Payment for booking ${booking.id} is not HELD (status: ${payment.status}) — skipping`,
      );
      return {
        released: false,
        balanceToRelease: 0,
        platformCommission: 0,
        netPayout: 0,
        reserveShare: 0,
      };
    }

    const depositAmt = toMoneyNumber(booking.depositAmount);
    const balanceAmt = toMoneyNumber(booking.balanceAmount);

    let balanceToRelease: number;
    if (booking.depositStatus === DepositStatus.RELEASED) {
      balanceToRelease =
        balanceAmt > 0
          ? balanceAmt
          : Math.max(0, Number((payment.amount - depositAmt).toFixed(2)));
    } else if (balanceAmt > 0 && depositAmt === 0) {
      balanceToRelease = balanceAmt;
    } else {
      balanceToRelease = payment.amount;
    }

    const settings = await (tx.platformSetting
      ? tx.platformSetting.findUnique({ where: { id: 'default' } })
      : Promise.resolve(null));
    const commissionRate =
      settings?.commissionPercent ?? this.commissionPercent;

    const platformCommission = Number(
      ((balanceToRelease * commissionRate) / 100).toFixed(2),
    );
    const netPayout = Number(
      Math.max(0, balanceToRelease - platformCommission).toFixed(2),
    );
    const reserveShare = Number(
      (platformCommission * PROTECTION_RESERVE_FEE_SHARE).toFixed(2),
    );

    // Conditional update prevents double-release in concurrent transactions
    const updateRes = tx.payment.updateMany
      ? await tx.payment.updateMany({
          where: { bookingId: booking.id, status: PaymentStatus.HELD },
          data: { status: PaymentStatus.RELEASED, releasedAt: new Date() },
        })
      : await tx.payment
          .update({
            where: { bookingId: booking.id },
            data: { status: PaymentStatus.RELEASED, releasedAt: new Date() },
          })
          .then(() => ({ count: 1 }));

    if (updateRes.count === 0) {
      return {
        released: false,
        balanceToRelease: 0,
        platformCommission: 0,
        netPayout: 0,
        reserveShare: 0,
      };
    }

    if (tx.artisanWalletLedger) {
      await tx.artisanWalletLedger.create({
        data: {
          artisanProfileId: booking.artisanProfileId,
          bookingId: booking.id,
          type: WalletLedgerEntryType.COMPLETION_RELEASE,
          amount: netPayout,
          idempotencyKey: `completion:${booking.id}`,
          note: `Final escrow balance released (balance: ₦${balanceToRelease}, commission: ${commissionRate}% = ₦${platformCommission})`,
        },
      });
    }

    if (reserveShare > 0 && tx.protectionReserveLedger) {
      await tx.protectionReserveLedger.create({
        data: {
          bookingId: booking.id,
          type: ProtectionReserveEntryType.FEE_ALLOCATION,
          amount: reserveShare,
          idempotencyKey: `reserve:${booking.id}`,
          note: `2% of ₦${platformCommission} platform fee allocated to Deposit Protection Reserve`,
        },
      });
    }

    this.logger.log(
      `[Release] Escrow balance released to artisan wallet | booking=${booking.id} | ` +
        `balance=₦${balanceToRelease} | commission=${commissionRate}% (₦${platformCommission.toFixed(2)}) | ` +
        `net=₦${netPayout.toFixed(2)} | reserve=₦${reserveShare.toFixed(2)}`,
    );

    return {
      released: true,
      balanceToRelease,
      platformCommission,
      netPayout,
      reserveShare,
    };
  }

  /**
   * Release escrow funds for a completed booking into the artisan's available
   * earnings balance (wallet). Runs atomically inside a Prisma transaction.
   */
  async releaseToArtisan(bookingId: string): Promise<EscrowReleaseResult> {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          artisanProfileId: true,
          depositAmount: true,
          balanceAmount: true,
          depositStatus: true,
          totalAmount: true,
        },
      });

      if (!booking) {
        const payment = await tx.payment.findUnique({ where: { bookingId } });
        if (!payment || payment.status !== PaymentStatus.HELD) {
          return {
            released: false,
            balanceToRelease: 0,
            platformCommission: 0,
            netPayout: 0,
            reserveShare: 0,
          };
        }
        return this.releaseFinalBalanceInTx(tx, {
          id: bookingId,
          artisanProfileId: '',
          totalAmount: payment.amount,
          balanceAmount: payment.amount,
          depositAmount: 0,
          depositStatus: DepositStatus.NONE,
        });
      }

      return this.releaseFinalBalanceInTx(tx, booking);
    });
  }

  /**
   * Executes only the payment gateway refund call for a HELD payment.
   * Used when the caller wants to commit payment + booking + ledger updates in one DB transaction.
   */
  async executeGatewayRefund(
    payment: {
      currency: string;
      gateway: string;
      paystackReference: string | null;
      amount: number;
    },
    amountOverride?: number,
  ): Promise<void> {
    if (!payment.paystackReference) return;
    const refundAmount = amountOverride ?? payment.amount;
    if (refundAmount <= 0) return;

    if (this.flutterwaveGateway.refundPayment) {
      const res = await this.flutterwaveGateway.refundPayment(
        payment.paystackReference,
        Math.round(refundAmount * 100),
      );
      if (!res.success) {
        throw new BadRequestException(`Gateway refund failed: ${res.message}`);
      }
    }
  }

  /**
   * Refund a HELD payment back to the customer (used when a dispute or
   * protection claim is resolved in the customer's favor).
   */
  async refundBooking(
    bookingId: string,
    reason?: string,
    amountOverride?: number,
  ): Promise<void> {
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });

    if (!payment || payment.status !== PaymentStatus.HELD) {
      return;
    }

    await this.executeGatewayRefund(payment, amountOverride);

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { customerId: true },
    });

    await this.prisma.payment.update({
      where: { bookingId },
      data: { status: PaymentStatus.REFUNDED, refundedAt: new Date() },
    });

    if (booking) {
      const refundedAmount = amountOverride ?? payment.amount;
      const body =
        reason?.trim() ||
        `Your payment of ${payment.currency} ${refundedAmount.toLocaleString('en-NG')} has been refunded.`;
      await this.prisma.notification.create({
        data: {
          userId: booking.customerId,
          bookingId,
          type: NotificationType.PAYMENT_REFUNDED,
          title: 'Payment refunded',
          body,
        },
      });
      this.notificationsService
        ?.sendPushToUser(booking.customerId, {
          title: 'Payment refunded',
          body,
          data: { bookingId, type: NotificationType.PAYMENT_REFUNDED },
        })
        .catch((err: Error) =>
          this.logger.warn(`Refund push notification failed: ${err.message}`),
        );
    }

    this.logger.log(`[Refund] Booking ${bookingId} marked REFUNDED`);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Private Helpers
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Find the payment by gateway reference, mark it as HELD (escrow received),
   * transition CONFIRMED -> IN_PROGRESS, and immediately release any materials deposit.
   */
  private async markPaymentHeld(reference: string): Promise<void> {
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

    // Find the customer and artisan to create notifications & release deposit if applicable
    const booking = await this.prisma.booking.findUnique({
      where: { id: payment.bookingId },
      select: {
        id: true,
        customerId: true,
        artisanProfileId: true,
        status: true,
        scheduledDate: true,
        timeSlot: true,
        depositAmount: true,
        balanceAmount: true,
        depositStatus: true,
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

    const now = new Date();
    const depositAmount = toMoneyNumber(booking.depositAmount);
    const hasDeposit = depositAmount > 0;
    const materialProofDeadline = hasDeposit
      ? computeMaterialProofDeadline(booking.scheduledDate, booking.timeSlot, now)
      : null;

    const formattedAmount = `${payment.currency} ${payment.amount.toLocaleString('en-NG')}`;
    const formattedDeposit = `₦${depositAmount.toLocaleString('en-NG')}`;
    const balanceAmount =
      toMoneyNumber(booking.balanceAmount) > 0
        ? toMoneyNumber(booking.balanceAmount)
        : Math.max(0, Number((payment.amount - depositAmount).toFixed(2)));
    const formattedBalance = `₦${balanceAmount.toLocaleString('en-NG')}`;

    const artisanUserId = booking.artisanProfile?.userId;
    const customerName = [
      booking.customer?.firstName,
      booking.customer?.lastName,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();

    const notificationType = hasDeposit
      ? NotificationType.DEPOSIT_RELEASED
      : NotificationType.PAYMENT_SUCCESS;

    const customerTitle = hasDeposit
      ? 'Payment secured — materials deposit released'
      : 'Payment received';
    const customerBody = hasDeposit
      ? `Your payment of ${formattedAmount} is confirmed. The ${formattedDeposit} materials deposit has been released so your artisan can buy materials, while your ${formattedBalance} workmanship balance stays safely in FixConnect Escrow.`
      : `Your payment of ${formattedAmount} has been received and held securely in escrow. Your artisan can begin work now.`;

    const artisanTitle = hasDeposit
      ? 'Payment secured — materials deposit released!'
      : 'Customer payment received';
    const artisanBody = hasDeposit
      ? `${customerName || 'The customer'} has paid ${formattedAmount}. Your ${formattedDeposit} materials deposit is now in your available balance — buy the materials and upload receipt photos, while ${formattedBalance} remains safely locked in escrow until completion.`
      : `${customerName || 'The customer'} has paid ${formattedAmount} for your booking. Funds are held securely in escrow — you can begin work now.`;

    // Atomically mark payment HELD, transition CONFIRMED -> IN_PROGRESS,
    // immediately release any materials deposit to ArtisanWalletLedger, and record notifications.
    const transitioned = await this.prisma.$transaction(async (tx) => {
      if (tx.payment.updateMany) {
        const payRes = await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: { notIn: [PaymentStatus.HELD, PaymentStatus.RELEASED] },
          },
          data: { status: PaymentStatus.HELD, paidAt: now },
        });
        if (payRes.count === 0) {
          return false;
        }
      } else {
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: PaymentStatus.HELD, paidAt: now },
        });
      }

      if (booking.status === BookingStatus.CONFIRMED) {
        await tx.booking.update({
          where: { id: payment.bookingId },
          data: {
            status: BookingStatus.IN_PROGRESS,
            ...(hasDeposit
              ? {
                  depositStatus: DepositStatus.RELEASED,
                  depositReleasedAt: now,
                  materialProofDeadline,
                }
              : {}),
          },
        });
      }

      if (hasDeposit && tx.artisanWalletLedger && booking.artisanProfileId) {
        await tx.artisanWalletLedger.create({
          data: {
            artisanProfileId: booking.artisanProfileId,
            bookingId: payment.bookingId,
            type: WalletLedgerEntryType.DEPOSIT_RELEASE,
            amount: depositAmount,
            idempotencyKey: `deposit:${payment.bookingId}`,
            note: 'Instant materials deposit released upon customer escrow payment',
          },
        });
      }

      await tx.notification.create({
        data: {
          userId: booking.customerId,
          bookingId: payment.bookingId,
          type: notificationType,
          title: customerTitle,
          body: customerBody,
        },
      });

      if (artisanUserId) {
        await tx.notification.create({
          data: {
            userId: artisanUserId,
            bookingId: payment.bookingId,
            type: notificationType,
            title: artisanTitle,
            body: artisanBody,
          },
        });
      }

      return true;
    });

    if (!transitioned) {
      this.logger.log(
        `[Webhook] Concurrent webhook already processed payment for reference '${reference}'; skipping`,
      );
      return;
    }

    this.notificationsService
      ?.sendPushToUser(booking.customerId, {
        title: customerTitle,
        body: customerBody,
        data: {
          bookingId: payment.bookingId,
          type: notificationType,
        },
      })
      .catch((err: Error) =>
        this.logger.warn(`Push notification failed: ${err.message}`),
      );

    if (artisanUserId) {
      this.notificationsService
        ?.sendPushToUser(artisanUserId, {
          title: artisanTitle,
          body: artisanBody,
          data: {
            bookingId: payment.bookingId,
            type: notificationType,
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
          subject: hasDeposit
            ? 'FixConnect – Payment Secured & Materials Deposit Released'
            : 'FixConnect – Payment Received',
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
          subject: hasDeposit
            ? 'FixConnect – Payment Secured & Materials Deposit Released'
            : 'FixConnect – Customer Payment Received',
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
      `[Payment] Booking ${payment.bookingId} marked IN_PROGRESS (HELD) | amount=${payment.currency} ${payment.amount}` +
        (hasDeposit ? ` | instantDepositReleased=₦${depositAmount}` : ''),
    );
  }
}
