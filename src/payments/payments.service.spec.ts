// ─── Payments Service Spec ────────────────────────────────────────────────────

import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  DepositStatus,
  NotificationType,
  PaymentStatus,
  ProtectionReserveEntryType,
  WalletLedgerEntryType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { FLUTTERWAVE_GATEWAY } from './gateways/payment-gateway.interface';
import { PaymentsService } from './payments.service';

// ─── Shared Fixtures ──────────────────────────────────────────────────────────

const makePayment = (overrides = {}) => ({
  id: 'pay-1',
  bookingId: 'booking-1',
  amount: 5000,
  currency: 'NGN',
  gateway: 'FLUTTERWAVE',
  status: PaymentStatus.PENDING,
  paystackReference: 'ref-1',
  paystackAccessCode: null,
  paymentUrl: 'https://checkout.flutterwave.com/stub',
  ussdCode: null,
  bankTransferBankName: null,
  bankTransferAccount: null,
  paidAt: null,
  releasedAt: null,
  refundedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const makeBooking = (overrides = {}) => ({
  id: 'booking-1',
  customerId: 'user-1',
  artisanProfileId: 'profile-1',
  totalAmount: 5000,
  laborAmount: 5000,
  materialsAmount: 0,
  depositAmount: 0,
  balanceAmount: 5000,
  depositStatus: DepositStatus.NONE,
  status: BookingStatus.CONFIRMED,
  customer: { email: 'customer@test.com' },
  artisanProfile: { userId: 'artisan-user-1', bankAccount: null },
  ...overrides,
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: any;
  let flutterwaveGateway: any;
  let configService: any;
  let notificationsService: any;
  let emailService: any;

  const fakeInitiateResult = {
    paymentUrl: 'https://checkout.flutterwave.com/stub',
    gatewayReference: 'ref-1',
  };

  beforeEach(() => {
    prisma = {
      booking: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      payment: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      platformSetting: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      artisanWalletLedger: {
        create: jest.fn().mockResolvedValue({}),
      },
      protectionReserveLedger: {
        create: jest.fn().mockResolvedValue({}),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn().mockImplementation((arg) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      ),
    };

    flutterwaveGateway = {
      initiatePayment: jest.fn().mockResolvedValue(fakeInitiateResult),
      verifyWebhookSignature: jest.fn().mockReturnValue(true),
      parseWebhookEvent: jest.fn().mockReturnValue({
        event: 'charge.completed',
        reference: 'ref-1',
        amount: 5000000,
      }),
      disburseToArtisan: jest.fn().mockResolvedValue({ success: true }),
      verifyBankAccount: jest.fn().mockResolvedValue({ accountName: 'JOHN DOE' }),
      verifyTransaction: jest.fn().mockResolvedValue({ paid: false }),
      refundPayment: jest.fn().mockResolvedValue({ success: true, message: 'ok' }),
    };

    configService = { get: jest.fn().mockReturnValue(5) };
    notificationsService = {
      sendPushToUser: jest.fn().mockResolvedValue(undefined),
    };
    emailService = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
    };

    service = new PaymentsService(
      prisma as unknown as PrismaService,
      flutterwaveGateway,
      configService,
      notificationsService,
      emailService,
    );
    void FLUTTERWAVE_GATEWAY;
  });

  // ─── initiate ────────────────────────────────────────────────────────────────
  describe('initiate', () => {
    it('creates a Flutterwave payment for a confirmed NGN booking using authoritative totalAmount', async () => {
      prisma.booking.findUnique.mockResolvedValue(makeBooking({ totalAmount: 25000 }));
      prisma.payment.findUnique.mockResolvedValue(null);
      prisma.payment.upsert.mockResolvedValue(makePayment({ amount: 25000 }));

      const dto = { currency: 'NGN' };
      const result = await service.initiate('user-1', 'booking-1', dto);

      expect(flutterwaveGateway.initiatePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          currency: 'NGN',
          bookingId: 'booking-1',
          amount: 2500000,
        }),
      );
      expect(prisma.payment.upsert).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ gateway: 'FLUTTERWAVE' }));
    });

    it('throws BadRequestException for unsupported currencies', async () => {
      prisma.booking.findUnique.mockResolvedValue(makeBooking());
      prisma.payment.findUnique.mockResolvedValue(null);

      await expect(
        service.initiate('user-1', 'booking-1', { currency: 'USD' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws NotFoundException when booking does not exist', async () => {
      prisma.booking.findUnique.mockResolvedValue(null);
      await expect(
        service.initiate('user-1', 'bad-id', { currency: 'NGN' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when user does not own booking', async () => {
      prisma.booking.findUnique.mockResolvedValue(
        makeBooking({ customerId: 'other-user' }),
      );
      await expect(
        service.initiate('user-1', 'booking-1', { currency: 'NGN' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws BadRequestException when booking is PENDING or already IN_PROGRESS', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ status: BookingStatus.PENDING }),
      );
      await expect(
        service.initiate('user-1', 'booking-1', { currency: 'NGN' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ status: BookingStatus.IN_PROGRESS }),
      );
      await expect(
        service.initiate('user-1', 'booking-1', { currency: 'NGN' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when booking is already paid (HELD)', async () => {
      prisma.booking.findUnique.mockResolvedValue(makeBooking());
      prisma.payment.findUnique.mockResolvedValue(
        makePayment({ status: PaymentStatus.HELD }),
      );
      await expect(
        service.initiate('user-1', 'booking-1', { currency: 'NGN' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── getStatus ───────────────────────────────────────────────────────────────
  describe('getStatus', () => {
    it('returns payment for the booking customer', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        customerId: 'user-1',
        artisanProfile: { userId: 'artisan-user-1' },
      });
      const payment = makePayment();
      prisma.payment.findUnique.mockResolvedValue(payment);

      await expect(service.getStatus('user-1', 'booking-1')).resolves.toBe(
        payment,
      );
    });

    it('returns payment for the artisan', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        customerId: 'other-user',
        artisanProfile: { userId: 'user-1' },
      });
      prisma.payment.findUnique.mockResolvedValue(makePayment());

      await expect(
        service.getStatus('user-1', 'booking-1'),
      ).resolves.toBeDefined();
    });

    it('throws ForbiddenException for unrelated users', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        customerId: 'other',
        artisanProfile: { userId: 'also-other' },
      });
      await expect(
        service.getStatus('user-1', 'booking-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws NotFoundException when no payment exists', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        customerId: 'user-1',
        artisanProfile: { userId: 'artisan' },
      });
      prisma.payment.findUnique.mockResolvedValue(null);
      await expect(
        service.getStatus('user-1', 'booking-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── Flutterwave Webhook: Instant Protected Materials Deposit Release ───────
  describe('handleFlutterwaveWebhook', () => {
    it('marks payment HELD, transitions CONFIRMED -> IN_PROGRESS, releases materials deposit immediately with materialProofDeadline, credits wallet ledger, and pushes DEPOSIT_RELEASED to both parties', async () => {
      const payment = makePayment({
        status: PaymentStatus.PENDING,
        amount: 50000,
      });
      prisma.payment.findFirst.mockResolvedValue(payment);
      prisma.booking.findUnique.mockResolvedValue({
        id: 'booking-1',
        customerId: 'user-1',
        artisanProfileId: 'profile-1',
        status: BookingStatus.CONFIRMED,
        scheduledDate: new Date(Date.now() + 2 * 60 * 60 * 1000),
        timeSlot: '15:00 - 17:00',
        depositAmount: 15000,
        balanceAmount: 35000,
        depositStatus: DepositStatus.PENDING,
        customer: {
          email: 'jane@example.com',
          firstName: 'Jane',
          lastName: 'Doe',
        },
        artisanProfile: {
          userId: 'artisan-user-1',
          user: { email: 'artisan@example.com', firstName: 'Musa' },
        },
      });

      await service.handleFlutterwaveWebhook(
        '{"event":"charge.completed","data":{"tx_ref":"ref-1","amount":50000,"status":"successful"}}',
        'flw-sig',
      );

      expect(prisma.booking.update).toHaveBeenCalledWith({
        where: { id: 'booking-1' },
        data: expect.objectContaining({
          status: BookingStatus.IN_PROGRESS,
          depositStatus: DepositStatus.RELEASED,
          depositReleasedAt: expect.any(Date),
          materialProofDeadline: expect.any(Date),
        }),
      });

      expect(prisma.artisanWalletLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          artisanProfileId: 'profile-1',
          bookingId: 'booking-1',
          type: WalletLedgerEntryType.DEPOSIT_RELEASE,
          amount: 15000,
          idempotencyKey: 'deposit:booking-1',
        }),
      });

      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          data: {
            bookingId: 'booking-1',
            type: NotificationType.DEPOSIT_RELEASED,
          },
        }),
      );
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'artisan-user-1',
        expect.objectContaining({
          data: {
            bookingId: 'booking-1',
            type: NotificationType.DEPOSIT_RELEASED,
          },
        }),
      );
    });

    it('transitions CONFIRMED -> IN_PROGRESS without deposit credit when depositAmount is 0', async () => {
      const payment = makePayment({
        status: PaymentStatus.PENDING,
        amount: 20000,
      });
      prisma.payment.findFirst.mockResolvedValue(payment);
      prisma.booking.findUnique.mockResolvedValue({
        id: 'booking-1',
        customerId: 'user-1',
        artisanProfileId: 'profile-1',
        status: BookingStatus.CONFIRMED,
        scheduledDate: new Date(),
        timeSlot: '09:00 - 11:00',
        depositAmount: 0,
        balanceAmount: 20000,
        depositStatus: DepositStatus.NONE,
        customer: { email: 'jane@example.com', firstName: 'Jane', lastName: 'Doe' },
        artisanProfile: {
          userId: 'artisan-user-1',
          user: { email: 'artisan@example.com', firstName: 'Musa' },
        },
      });

      await service.handleFlutterwaveWebhook(
        '{"event":"charge.completed","data":{"tx_ref":"ref-1","amount":20000,"status":"successful"}}',
        'flw-sig',
      );

      expect(prisma.booking.update).toHaveBeenCalledWith({
        where: { id: 'booking-1' },
        data: { status: BookingStatus.IN_PROGRESS },
      });
      expect(prisma.artisanWalletLedger.create).not.toHaveBeenCalled();
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          data: {
            bookingId: 'booking-1',
            type: NotificationType.PAYMENT_SUCCESS,
          },
        }),
      );
    });

    it('throws ForbiddenException when signature is invalid', async () => {
      flutterwaveGateway.verifyWebhookSignature.mockReturnValue(false);
      await expect(
        service.handleFlutterwaveWebhook('{}', 'bad-sig'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── releaseFinalBalanceInTx / releaseToArtisan ─────────────────────────────
  describe('releaseToArtisan & two-stage balance release', () => {
    it('skips when payment does not exist', async () => {
      prisma.booking.findUnique.mockResolvedValue(makeBooking());
      prisma.payment.findUnique.mockResolvedValue(null);
      const res = await service.releaseToArtisan('booking-1');
      expect(res.released).toBe(false);
      expect(prisma.artisanWalletLedger.create).not.toHaveBeenCalled();
    });

    it('skips when payment status is not HELD', async () => {
      prisma.booking.findUnique.mockResolvedValue(makeBooking());
      prisma.payment.findUnique.mockResolvedValue(
        makePayment({ status: PaymentStatus.PENDING }),
      );
      const res = await service.releaseToArtisan('booking-1');
      expect(res.released).toBe(false);
      expect(prisma.artisanWalletLedger.create).not.toHaveBeenCalled();
    });

    it('releases ONLY balanceAmount (NOT totalAmount) when depositStatus is RELEASED and allocates 2% of platform fee to ProtectionReserveLedger', async () => {
      prisma.booking.findUnique.mockResolvedValue(
        makeBooking({
          totalAmount: 100000,
          depositAmount: 30000,
          balanceAmount: 70000,
          depositStatus: DepositStatus.RELEASED,
        }),
      );
      prisma.payment.findUnique.mockResolvedValue(
        makePayment({
          status: PaymentStatus.HELD,
          amount: 100000,
          currency: 'NGN',
        }),
      );

      const res = await service.releaseToArtisan('booking-1');

      expect(res).toEqual({
        released: true,
        balanceToRelease: 70000,
        platformCommission: 3500,
        netPayout: 66500,
        reserveShare: 70,
      });

      expect(prisma.artisanWalletLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          artisanProfileId: 'profile-1',
          bookingId: 'booking-1',
          type: WalletLedgerEntryType.COMPLETION_RELEASE,
          amount: 66500,
          idempotencyKey: 'completion:booking-1',
        }),
      });

      expect(prisma.protectionReserveLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          bookingId: 'booking-1',
          type: ProtectionReserveEntryType.FEE_ALLOCATION,
          amount: 70,
          idempotencyKey: 'reserve:booking-1',
        }),
      });
    });
  });
});
