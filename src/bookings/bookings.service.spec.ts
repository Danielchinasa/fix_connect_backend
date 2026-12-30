import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  DepositStatus,
  KycStatus,
  NotificationType,
  ProtectionClaimStatus,
  Role,
} from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { BookingsService } from './bookings.service';

const customer: import('../auth/types/jwt-payload.type').JwtPayload = {
  sub: 'user-customer',
  email: 'customer@test.com',
  role: Role.CUSTOMER,
};

const artisanUser: import('../auth/types/jwt-payload.type').JwtPayload = {
  sub: 'user-artisan',
  email: 'artisan@test.com',
  role: Role.ARTISAN,
};

const admin: import('../auth/types/jwt-payload.type').JwtPayload = {
  sub: 'user-admin',
  email: 'admin@test.com',
  role: Role.ADMIN,
};

const makeVerifiedArtisanProfile = (overrides = {}) => ({
  id: 'profile-1',
  userId: 'user-artisan',
  isVerified: true,
  completedJobs: 0,
  rating: 0,
  withdrawalsHeld: false,
  user: { firstName: 'Musa', lastName: 'Ibrahim', avatarUrl: null },
  kyc: { status: KycStatus.VERIFIED, isFlaggedForFraud: false },
  bankAccount: {
    isVerified: true,
    accountName: 'IBRAHIM MUSA A.',
    isBlacklisted: false,
  },
  ...overrides,
});

const makeBooking = (overrides = {}) => ({
  id: 'booking-1',
  customerId: 'user-customer',
  artisanProfileId: 'profile-1',
  categoryId: 'cat-1',
  serviceDescription: 'Fix burst pipe',
  scheduledDate: new Date('2026-06-15'),
  timeSlot: '09:00 - 11:00',
  address: '5 Lagos Street',
  notes: null,
  totalAmount: null,
  laborAmount: 0,
  materialsAmount: 0,
  depositAmount: 0,
  balanceAmount: 0,
  depositPercent: 0,
  materialsDescription: null,
  allowCustomerMaterials: true,
  customerProvidesMaterials: false,
  depositStatus: DepositStatus.NONE,
  depositReleasedAt: null,
  materialProofDeadline: null,
  materialProofReminderSentAt: null,
  materialProofUrls: [],
  materialProofNote: null,
  escrowProtected: true,
  protectionClaimStatus: ProtectionClaimStatus.NONE,
  protectionClaimReason: null,
  status: BookingStatus.PENDING,
  createdAt: new Date(),
  updatedAt: new Date(),
  artisanProfile: makeVerifiedArtisanProfile(),
  category: { id: 'cat-1', name: 'Plumbing', iconSvg: null },
  ...overrides,
});

describe('BookingsService', () => {
  let service: BookingsService;
  let prisma: any;
  let emailService: { sendEmail: jest.Mock };
  let paymentsService: {
    releaseToArtisan: jest.Mock;
    releaseFinalBalanceInTx: jest.Mock;
    refundBooking: jest.Mock;
  };
  let notificationsService: { sendPushToUser: jest.Mock };

  beforeEach(() => {
    prisma = {
      booking: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      artisanProfile: { findUnique: jest.fn(), update: jest.fn() },
      notification: { create: jest.fn().mockResolvedValue({}) },
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{ id: 'user-admin' }]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest
        .fn()
        .mockImplementation((cb) => Promise.resolve(cb(prisma))),
    };
    emailService = { sendEmail: jest.fn().mockResolvedValue(undefined) };
    paymentsService = {
      releaseToArtisan: jest.fn().mockResolvedValue({ released: true }),
      releaseFinalBalanceInTx: jest.fn().mockResolvedValue({ released: true }),
      refundBooking: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      sendPushToUser: jest.fn().mockResolvedValue(undefined),
    };
    service = new BookingsService(
      prisma as unknown as PrismaService,
      emailService as unknown as EmailService,
      paymentsService as unknown as PaymentsService,
      notificationsService as unknown as NotificationsService,
    );
  });

  // ─── create ─────────────────────────────────────────────────────────────────
  describe('create', () => {
    const dto = {
      artisanProfileId: 'profile-1',
      categoryId: 'cat-1',
      serviceDescription: 'Fix burst pipe under the sink',
      scheduledDate: '2026-06-15',
      timeSlot: '09:00 - 11:00',
      address: '5 Lagos Street, Lekki',
    };

    it('creates and returns booking', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce({
        id: 'profile-1',
        userId: 'user-artisan',
        user: {
          id: 'user-artisan',
          email: 'artisan@test.com',
          firstName: 'Musa',
        },
      });
      prisma.booking.create.mockResolvedValueOnce(makeBooking());

      await expect(service.create('user-customer', dto)).resolves.toMatchObject({
        id: 'booking-1',
        customerId: 'user-customer',
      });
    });

    it('throws BadRequestException when an active booking already exists', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce({
        id: 'profile-1',
        userId: 'user-artisan',
        user: { id: 'user-artisan', email: 'a@test.com', firstName: 'Musa' },
      });
      prisma.booking.findFirst.mockResolvedValueOnce(
        makeBooking({ status: BookingStatus.PENDING }),
      );

      await expect(service.create('user-customer', dto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('throws NotFoundException when artisan does not exist', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      await expect(service.create('user-customer', dto)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('allows booking any of the artisan multiple offered services', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce({
        id: 'profile-1',
        userId: 'user-artisan',
        user: {
          id: 'user-artisan',
          email: 'artisan@test.com',
          firstName: 'Ada',
        },
        categories: [{ categoryId: 'cat-hair' }, { categoryId: 'cat-nails' }],
      });
      prisma.booking.create.mockResolvedValueOnce(
        makeBooking({ categoryId: 'cat-nails' }),
      );

      await expect(
        service.create('user-customer', { ...dto, categoryId: 'cat-nails' }),
      ).resolves.toMatchObject({ id: 'booking-1', categoryId: 'cat-nails' });
    });

    it('throws BadRequestException when artisan does not offer the selected service category', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce({
        id: 'profile-1',
        userId: 'user-artisan',
        user: {
          id: 'user-artisan',
          email: 'artisan@test.com',
          firstName: 'Ada',
        },
        categories: [{ categoryId: 'cat-hair' }, { categoryId: 'cat-nails' }],
      });

      await expect(
        service.create('user-customer', { ...dto, categoryId: 'cat-plumbing' }),
      ).rejects.toThrow('does not provide the selected service category');
    });
  });

  // ─── findOne ────────────────────────────────────────────────────────────────
  describe('findOne', () => {
    it('returns full booking JSON to customer, artisan, and admin', async () => {
      prisma.booking.findUnique.mockResolvedValue(
        makeBooking({
          laborAmount: '30000.00',
          materialsAmount: '10000.00',
          depositAmount: '10000.00',
          balanceAmount: '30000.00',
          depositStatus: DepositStatus.RELEASED,
        }),
      );

      const resCustomer = await service.findOne('booking-1', customer);
      expect(resCustomer.laborAmount).toBe(30000);
      expect(resCustomer.depositAmount).toBe(10000);
      expect(resCustomer.depositStatus).toBe(DepositStatus.RELEASED);

      await expect(
        service.findOne('booking-1', artisanUser),
      ).resolves.toMatchObject({ id: 'booking-1' });
      await expect(service.findOne('booking-1', admin)).resolves.toMatchObject({
        id: 'booking-1',
      });
      expect(
        prisma.booking.findUnique.mock.calls[0][0].include.artisanProfile.include
          .user.select,
      ).toMatchObject({ phone: true });
      expect(
        prisma.booking.findUnique.mock.calls[0][0].include.customer.select,
      ).toMatchObject({ phone: true });
    });

    it('throws ForbiddenException for unrelated user', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(makeBooking());
      await expect(
        service.findOne('booking-1', {
          sub: 'stranger',
          email: 's@test.com',
          role: Role.CUSTOMER,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── submitQuote (Layer 1, 2, 3 Silent Security) ───────────────────────────
  describe('submitQuote', () => {
    it('is backwards-compatible when only quotedAmount is sent', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ customer: { id: 'user-customer' } }),
      );
      prisma.booking.update.mockImplementationOnce(({ data }) =>
        Promise.resolve(makeBooking(data)),
      );

      const res = await service.submitQuote(
        'booking-1',
        { quotedAmount: 8000 },
        artisanUser,
      );

      expect(res.totalAmount).toBe(8000);
      expect(res.laborAmount).toBe(8000);
      expect(res.depositAmount).toBe(0);
      expect(res.balanceAmount).toBe(8000);
      expect(res.depositStatus).toBe(DepositStatus.NONE);
      expect(res.status).toBe(BookingStatus.QUOTE_SENT);
    });

    it('rejects laborAmount <= 0', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ customer: { id: 'user-customer' } }),
      );
      await expect(
        service.submitQuote(
          'booking-1',
          { laborAmount: 0, materialsAmount: 10000 },
          artisanUser,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('Layer 1: rejects unverified KYC artisan requesting materials deposit (403)', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          customer: { id: 'user-customer' },
          artisanProfile: makeVerifiedArtisanProfile({
            isVerified: false,
            kyc: { status: KycStatus.PENDING, isFlaggedForFraud: false },
          }),
        }),
      );

      await expect(
        service.submitQuote(
          'booking-1',
          {
            laborAmount: 20000,
            materialsAmount: 10000,
            requiresMaterialDeposit: true,
          },
          artisanUser,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('Layer 1: rejects artisan whose verified payout bank account name does NOT match KYC identity (403)', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          customer: { id: 'user-customer' },
          artisanProfile: makeVerifiedArtisanProfile({
            user: { firstName: 'Musa', lastName: 'Ibrahim', avatarUrl: null },
            bankAccount: {
              isVerified: true,
              accountName: 'CHINEDU OKAFOR',
              isBlacklisted: false,
            },
          }),
        }),
      );

      await expect(
        service.submitQuote(
          'booking-1',
          {
            laborAmount: 20000,
            materialsAmount: 5000,
            requiresMaterialDeposit: true,
          },
          artisanUser,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('Layer 3: blocks artisan with an overdue missing material receipt from requesting a new materials deposit', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ customer: { id: 'user-customer' } }),
      );
      prisma.booking.count.mockResolvedValueOnce(1); // 1 overdue missing receipt

      await expect(
        service.submitQuote(
          'booking-1',
          {
            laborAmount: 30000,
            materialsAmount: 10000,
            requiresMaterialDeposit: true,
          },
          artisanUser,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('Layer 2: blocks artisan when 2 open unreceipted Materials Advances already exist', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ customer: { id: 'user-customer' } }),
      );
      prisma.booking.count
        .mockResolvedValueOnce(0) // overdue receipts
        .mockResolvedValueOnce(2); // open unreceipted advances >= 2

      await expect(
        service.submitQuote(
          'booking-1',
          {
            laborAmount: 30000,
            materialsAmount: 10000,
            requiresMaterialDeposit: true,
          },
          artisanUser,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('Layer 1 & 2: sets full itemized depositAmount=materialsAmount, balanceAmount=laborAmount with NO percentage or Naira tier caps', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          customer: { id: 'user-customer' },
          artisanProfile: makeVerifiedArtisanProfile({
            completedJobs: 0, // new verified artisan — still no artificial 30% / ₦50k cap
            rating: 0,
          }),
        }),
      );
      prisma.booking.count
        .mockResolvedValueOnce(0) // overdue
        .mockResolvedValueOnce(1); // 1 open unreceipted (< 2 allowed)
      prisma.booking.update.mockImplementationOnce(({ data }) =>
        Promise.resolve(makeBooking(data)),
      );

      // Materials (₦250,000) > labor (₦100,000) and > ₦200,000 — full actual materials cost allowed
      const res = await service.submitQuote(
        'booking-1',
        {
          quotedAmount: 1, // ignored; server computes authoritative total
          laborAmount: 100000,
          materialsAmount: 250000,
          requiresMaterialDeposit: true,
          materialsDescription: 'Inverter battery & heavy-duty cables',
        },
        artisanUser,
      );

      expect(res.totalAmount).toBe(350000);
      expect(res.laborAmount).toBe(100000);
      expect(res.materialsAmount).toBe(250000);
      expect(res.depositAmount).toBe(250000);
      expect(res.balanceAmount).toBe(100000);
      expect(res.depositPercent).toBe(71);
      expect(res.depositStatus).toBe(DepositStatus.PENDING);
    });

    it('sets depositAmount=0 and totalAmount=laborAmount when requiresMaterialDeposit is false', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ customer: { id: 'user-customer' } }),
      );
      prisma.booking.update.mockImplementationOnce(({ data }) =>
        Promise.resolve(makeBooking(data)),
      );

      const res = await service.submitQuote(
        'booking-1',
        {
          laborAmount: 40000,
          materialsAmount: 15000,
          requiresMaterialDeposit: false,
        },
        artisanUser,
      );

      expect(res.totalAmount).toBe(40000);
      expect(res.depositAmount).toBe(0);
      expect(res.balanceAmount).toBe(40000);
      expect(res.depositPercent).toBe(0);
      expect(res.depositStatus).toBe(DepositStatus.NONE);
    });
  });

  // ─── acceptQuote ───────────────────────────────────────────────────────────
  describe('acceptQuote', () => {
    it('sets totalAmount=laborAmount and zeros deposit when customerProvidesMaterials=true and allowed', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          status: BookingStatus.QUOTE_SENT,
          totalAmount: 45000,
          laborAmount: 30000,
          materialsAmount: 15000,
          depositAmount: 13500,
          balanceAmount: 31500,
          depositPercent: 30,
          depositStatus: DepositStatus.PENDING,
          allowCustomerMaterials: true,
        }),
      );
      prisma.booking.update.mockImplementationOnce(({ data }) =>
        Promise.resolve(makeBooking({ ...data, laborAmount: 30000 })),
      );

      const res = await service.acceptQuote('booking-1', customer, {
        customerProvidesMaterials: true,
      });

      expect(res.status).toBe(BookingStatus.CONFIRMED);
      expect(res.totalAmount).toBe(30000);
      expect(res.depositAmount).toBe(0);
      expect(res.balanceAmount).toBe(30000);
      expect(res.depositStatus).toBe(DepositStatus.NONE);
      expect(res.customerProvidesMaterials).toBe(true);
    });
  });

  // ─── uploadMaterialProof & Layer 3 Watchdog ─────────────────────────────────
  describe('uploadMaterialProof & checkOverdueMaterialProofs', () => {
    it('appends uploaded images and sends personalized push to customer', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          status: BookingStatus.IN_PROGRESS,
          materialProofUrls: [],
        }),
      );
      prisma.booking.update.mockImplementationOnce(({ data }) =>
        Promise.resolve(makeBooking({ status: BookingStatus.IN_PROGRESS, ...data })),
      );

      const res = await service.uploadMaterialProof(
        'booking-1',
        ['/uploads/bookings/materials/receipt-1.jpg'],
        'PVC pipes and glue',
        artisanUser,
      );

      expect(res.materialProofUrls).toEqual([
        '/uploads/bookings/materials/receipt-1.jpg',
      ]);

      await new Promise((r) => setImmediate(r));
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-customer',
        expect.objectContaining({
          body: 'Musa bought your materials — tap to view receipt',
          data: {
            bookingId: 'booking-1',
            type: NotificationType.MATERIAL_PROOF_UPLOADED,
          },
        }),
      );
    });

    it('cron watchdog alerts customer and artisan once when materialProofDeadline passes without receipt upload', async () => {
      prisma.booking.findMany.mockResolvedValueOnce([
        {
          id: 'booking-overdue-1',
          customerId: 'user-customer',
          artisanProfile: {
            userId: 'user-artisan',
            user: { firstName: 'Musa' },
          },
        },
      ]);

      await service.checkOverdueMaterialProofs();

      expect(prisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: 'booking-overdue-1', materialProofReminderSentAt: null },
        data: { materialProofReminderSentAt: expect.any(Date) },
      });
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-customer',
        expect.objectContaining({
          data: {
            bookingId: 'booking-overdue-1',
            type: NotificationType.MATERIAL_PROOF_OVERDUE,
          },
        }),
      );
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-artisan',
        expect.objectContaining({
          data: {
            bookingId: 'booking-overdue-1',
            type: NotificationType.MATERIAL_PROOF_OVERDUE,
          },
        }),
      );
    });
  });

  // ─── createProtectionClaim ──────────────────────────────────────────────────
  describe('createProtectionClaim', () => {
    it('atomically disputes booking, sets PROTECTION_CLAIMED + UNDER_REVIEW, holds artisan withdrawals, and alerts admin + artisan', async () => {
      const activeBooking = makeBooking({
        status: BookingStatus.IN_PROGRESS,
        depositAmount: 20000,
        balanceAmount: 40000,
        depositStatus: DepositStatus.RELEASED,
      });
      prisma.booking.findUnique
        .mockResolvedValueOnce(activeBooking)
        .mockResolvedValueOnce(
          makeBooking({
            ...activeBooking,
            status: BookingStatus.DISPUTED,
            depositStatus: DepositStatus.PROTECTION_CLAIMED,
            protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
          }),
        );

      const res = await service.createProtectionClaim(
        'booking-1',
        { reason: 'Artisan ghosted after receiving deposit' },
        customer,
      );

      expect(res.status).toBe(BookingStatus.DISPUTED);
      expect(res.depositStatus).toBe(DepositStatus.PROTECTION_CLAIMED);
      expect(res.protectionClaimStatus).toBe(ProtectionClaimStatus.UNDER_REVIEW);
      expect(prisma.artisanProfile.update).toHaveBeenCalledWith({
        where: { id: 'profile-1' },
        data: expect.objectContaining({ withdrawalsHeld: true }),
      });

      await new Promise((r) => setImmediate(r));
      expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
        'user-admin',
        expect.objectContaining({
          data: {
            bookingId: 'booking-1',
            type: NotificationType.PROTECTION_CLAIM_OPENED,
          },
        }),
      );
    });
  });

  // ─── updateStatus (Mutual Protection + Atomic Completion + 24h Cron) ────────
  describe('updateStatus & autoReleasePendingConfirmations', () => {
    it('allows customer to cancel PENDING, QUOTE_SENT, or CONFIRMED booking', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({ status: BookingStatus.CONFIRMED }),
      );
      prisma.booking.update.mockResolvedValueOnce(
        makeBooking({ status: BookingStatus.CANCELLED }),
      );

      const res = await service.updateStatus(
        'booking-1',
        { status: BookingStatus.CANCELLED },
        customer,
      );
      expect(res.status).toBe(BookingStatus.CANCELLED);
    });

    it('rejects customer cancellation with 400 BadRequestException once IN_PROGRESS', async () => {
      prisma.booking.findUnique.mockResolvedValueOnce(
        makeBooking({
          status: BookingStatus.IN_PROGRESS,
          depositStatus: DepositStatus.RELEASED,
        }),
      );

      await expect(
        service.updateStatus(
          'booking-1',
          { status: BookingStatus.CANCELLED },
          customer,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('atomically completes PENDING_CONFIRMATION booking and releases balanceAmount in-tx', async () => {
      const pendingConfirm = makeBooking({
        status: BookingStatus.PENDING_CONFIRMATION,
        depositAmount: 15000,
        balanceAmount: 35000,
        depositStatus: DepositStatus.RELEASED,
      });
      prisma.booking.findUnique
        .mockResolvedValueOnce(pendingConfirm)
        .mockResolvedValueOnce(pendingConfirm)
        .mockResolvedValueOnce(
          makeBooking({ ...pendingConfirm, status: BookingStatus.COMPLETED }),
        );

      const res = await service.updateStatus(
        'booking-1',
        { status: BookingStatus.COMPLETED },
        customer,
      );

      expect(res.status).toBe(BookingStatus.COMPLETED);
      expect(paymentsService.releaseFinalBalanceInTx).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          id: 'booking-1',
          balanceAmount: 35000,
          depositStatus: DepositStatus.RELEASED,
        }),
      );
    });

    it('24h auto-release cron completes stale PENDING_CONFIRMATION bookings using the same atomic balance release', async () => {
      const stale = makeBooking({
        status: BookingStatus.PENDING_CONFIRMATION,
        depositAmount: 10000,
        balanceAmount: 30000,
        depositStatus: DepositStatus.RELEASED,
      });
      prisma.booking.findMany.mockResolvedValueOnce([
        {
          id: 'booking-1',
          customerId: 'user-customer',
          artisanProfile: { userId: 'user-artisan' },
        },
      ]);
      prisma.booking.findUnique
        .mockResolvedValueOnce(stale)
        .mockResolvedValueOnce(
          makeBooking({ ...stale, status: BookingStatus.COMPLETED }),
        );

      await service.autoReleasePendingConfirmations();

      expect(paymentsService.releaseFinalBalanceInTx).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          id: 'booking-1',
          balanceAmount: 30000,
          depositStatus: DepositStatus.RELEASED,
        }),
      );
    });
  });
});
