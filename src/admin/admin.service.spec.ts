import { BadRequestException } from '@nestjs/common';
import {
  BookingStatus,
  DepositStatus,
  NotificationType,
  PaymentStatus,
  ProtectionClaimStatus,
  ProtectionReserveEntryType,
  WalletLedgerEntryType,
  WithdrawalStatus,
} from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { AdminService } from './admin.service';

describe('AdminService', () => {
  let service: AdminService;
  let prisma: any;
  let paymentsService: {
    executeGatewayRefund: jest.Mock;
    releaseFinalBalanceInTx: jest.Mock;
    releaseToArtisan: jest.Mock;
    refundBooking: jest.Mock;
  };
  let notificationsService: { sendPushToUser: jest.Mock };

  beforeEach(() => {
    prisma = {
      booking: {
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      bookingDisputeNote: {
        create: jest.fn(),
      },
      withdrawal: {
        findUnique: jest.fn(),
        update: jest.fn(),
        aggregate: jest.fn(),
        count: jest.fn(),
      },
      payment: {
        aggregate: jest.fn(),
        count: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      platformSetting: {
        upsert: jest.fn(),
        update: jest.fn(),
      },
      protectionReserveLedger: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 1500 } }),
        create: jest.fn().mockResolvedValue({}),
      },
      artisanWalletLedger: {
        create: jest.fn().mockResolvedValue({}),
      },
      artisanProfile: {
        update: jest.fn().mockResolvedValue({}),
      },
      artisanKyc: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      artisanBankAccount: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      fraudBlacklist: {
        upsert: jest.fn().mockResolvedValue({}),
      },
      user: {
        update: jest.fn().mockResolvedValue({}),
      },
      refreshToken: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: {
        create: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(prisma)),
    };
    paymentsService = {
      executeGatewayRefund: jest.fn().mockResolvedValue(undefined),
      releaseFinalBalanceInTx: jest.fn().mockResolvedValue({ released: true }),
      releaseToArtisan: jest.fn().mockResolvedValue({ released: true }),
      refundBooking: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      sendPushToUser: jest.fn().mockResolvedValue(undefined),
    };
    service = new AdminService(
      prisma as unknown as PrismaService,
      paymentsService as unknown as PaymentsService,
      notificationsService as unknown as NotificationsService,
    );
  });

  it('filters RUNNING orders and returns paginated metadata', async () => {
    const rows = [{ id: 'bk-1', status: BookingStatus.IN_PROGRESS }];
    prisma.booking.findMany.mockResolvedValueOnce(rows);
    prisma.booking.count.mockResolvedValueOnce(22);

    const result = await service.listBookings({
      group: 'RUNNING',
      paymentStatus: PaymentStatus.HELD,
      page: 2,
      limit: 10,
    });

    expect(result).toEqual({
      data: rows,
      meta: {
        total: 22,
        page: 2,
        limit: 10,
        totalPages: 3,
        hasNextPage: true,
        hasPreviousPage: true,
      },
    });

    expect(prisma.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: {
            in: [
              BookingStatus.CONFIRMED,
              BookingStatus.IN_PROGRESS,
              BookingStatus.PENDING_CONFIRMATION,
            ],
          },
          payment: { is: { status: PaymentStatus.HELD } },
        }),
        skip: 10,
        take: 10,
      }),
    );
  });

  it('computes finance summary metrics with commission', async () => {
    prisma.platformSetting.upsert.mockResolvedValueOnce({
      id: 'default',
      commissionPercent: 5,
      minWithdrawalAmount: 1000,
      autoReleaseHours: 48,
      maintenanceMode: false,
    });
    prisma.payment.aggregate
      .mockResolvedValueOnce({ _sum: { amount: 10000 }, _count: { _all: 2 } }) // HELD
      .mockResolvedValueOnce({ _sum: { amount: 40000 }, _count: { _all: 4 } }) // RELEASED
      .mockResolvedValueOnce({ _sum: { amount: 5000 }, _count: { _all: 1 } }); // REFUNDED
    prisma.withdrawal.aggregate.mockResolvedValueOnce({
      _sum: { amount: 12000 },
      _count: { _all: 1 },
    });
    prisma.withdrawal.count.mockResolvedValueOnce(1);
    prisma.payment.count.mockResolvedValueOnce(1);

    const summary = await service.getFinanceSummary();

    expect(summary.totalGmv).toBe(50000);
    expect(summary.escrowHeld).toBe(10000);
    expect(summary.totalReleased).toBe(40000);
    expect(summary.estimatedCommission).toBe(2000);
    expect(summary.agedEscrowCount).toBe(1);
    expect(summary.failedWithdrawalsCount).toBe(1);
  });

  it('rejects modifying an already COMPLETED withdrawal', async () => {
    prisma.withdrawal.findUnique.mockResolvedValueOnce({
      id: 'wd-1',
      status: WithdrawalStatus.COMPLETED,
    });

    await expect(
      service.updateWithdrawalStatus('wd-1', {
        status: 'FAILED',
        failureReason: 'Test',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('adds an internal dispute investigation note to an existing booking', async () => {
    prisma.booking.findUnique.mockResolvedValueOnce({ id: 'bk-1' });
    prisma.bookingDisputeNote.create.mockResolvedValueOnce({
      id: 'note-1',
      bookingId: 'bk-1',
      note: 'Called customer to verify leak',
    });

    const created = await service.addDisputeNote(
      'bk-1',
      'admin-1',
      '  Called customer to verify leak  ',
    );

    expect(created.id).toBe('note-1');
    expect(prisma.bookingDisputeNote.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          bookingId: 'bk-1',
          authorId: 'admin-1',
          note: 'Called customer to verify leak',
        },
      }),
    );
  });

  it('approves protection claim: refunds customer, debits reserve & artisan clawback, suspends artisan, flags KYC & permanently blacklists bank account + identity', async () => {
    prisma.booking.findUnique.mockResolvedValueOnce({
      id: 'bk-claim-1',
      customerId: 'cust-1',
      artisanProfileId: 'art-prof-1',
      status: BookingStatus.DISPUTED,
      depositAmount: 25000,
      balanceAmount: 55000,
      depositStatus: DepositStatus.PROTECTION_CLAIMED,
      protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
      artisanProfile: {
        id: 'art-prof-1',
        userId: 'art-user-1',
        user: {
          email: 'scammer@test.com',
          phone: '08011112222',
          firstName: 'Bad',
          lastName: 'Actor',
        },
        kyc: { idType: 'NIN', idPhotoUrl: '/uploads/kyc/nin.jpg' },
        bankAccount: {
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'BAD ACTOR',
        },
      },
      payment: {
        id: 'pay-1',
        bookingId: 'bk-claim-1',
        amount: 80000,
        currency: 'NGN',
        gateway: 'FLUTTERWAVE',
        paystackReference: 'ref-claim-1',
        status: PaymentStatus.HELD,
      },
    });
    prisma.booking.update.mockResolvedValueOnce({
      id: 'bk-claim-1',
      status: BookingStatus.CANCELLED,
      depositStatus: DepositStatus.REFUNDED,
      protectionClaimStatus: ProtectionClaimStatus.REFUNDED,
    });

    const result = await service.resolveProtectionClaim('bk-claim-1', {
      decision: 'APPROVE',
      reason: 'Confirmed artisan absconded with materials deposit',
    });

    expect(result.protectionClaimStatus).toBe(ProtectionClaimStatus.REFUNDED);
    expect(paymentsService.executeGatewayRefund).toHaveBeenCalled();
    expect(prisma.protectionReserveLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: 'bk-claim-1',
        type: ProtectionReserveEntryType.CLAIM_PAYOUT,
        amount: -25000,
        idempotencyKey: 'claim_payout:bk-claim-1',
      }),
    });
    expect(prisma.artisanWalletLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        artisanProfileId: 'art-prof-1',
        bookingId: 'bk-claim-1',
        type: WalletLedgerEntryType.PROTECTION_CLAWBACK,
        amount: -25000,
        idempotencyKey: 'clawback:bk-claim-1',
      }),
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'art-user-1' },
      data: { isActive: false },
    });
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'art-user-1' },
    });
    expect(prisma.artisanKyc.updateMany).toHaveBeenCalledWith({
      where: { artisanProfileId: 'art-prof-1' },
      data: expect.objectContaining({ isFlaggedForFraud: true }),
    });
    expect(prisma.artisanBankAccount.updateMany).toHaveBeenCalledWith({
      where: { artisanProfileId: 'art-prof-1' },
      data: expect.objectContaining({ isBlacklisted: true }),
    });
    expect(prisma.fraudBlacklist.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          identifierType_identifierValue: {
            identifierType: 'BANK_ACCOUNT',
            identifierValue: '058:0123456789',
          },
        },
      }),
    );
    expect(prisma.fraudBlacklist.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          identifierType_identifierValue: {
            identifierType: 'EMAIL',
            identifierValue: 'scammer@test.com',
          },
        },
      }),
    );
    expect(notificationsService.sendPushToUser).toHaveBeenCalledWith(
      'cust-1',
      expect.objectContaining({
        data: {
          bookingId: 'bk-claim-1',
          type: NotificationType.PROTECTION_CLAIM_UPDATED,
        },
      }),
    );
  });

  it('rejects protection claim: completes booking, releases balanceAmount, lifts artisan withdrawal hold', async () => {
    prisma.booking.findUnique.mockResolvedValueOnce({
      id: 'bk-claim-2',
      customerId: 'cust-1',
      artisanProfileId: 'art-prof-1',
      status: BookingStatus.DISPUTED,
      depositAmount: 20000,
      balanceAmount: 40000,
      depositStatus: DepositStatus.PROTECTION_CLAIMED,
      protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
      artisanProfile: { id: 'art-prof-1', userId: 'art-user-1' },
      payment: { status: PaymentStatus.HELD, amount: 60000 },
    });
    prisma.booking.update.mockResolvedValueOnce({
      id: 'bk-claim-2',
      status: BookingStatus.COMPLETED,
      depositStatus: DepositStatus.RELEASED,
      protectionClaimStatus: ProtectionClaimStatus.REJECTED,
    });
    prisma.booking.count.mockResolvedValueOnce(0);

    const result = await service.resolveProtectionClaim('bk-claim-2', {
      decision: 'REJECT',
      reason: 'Receipts verified and job completed',
    });

    expect(result.protectionClaimStatus).toBe(ProtectionClaimStatus.REJECTED);
    expect(paymentsService.releaseFinalBalanceInTx).toHaveBeenCalled();
    expect(prisma.artisanProfile.update).toHaveBeenCalledWith({
      where: { id: 'art-prof-1' },
      data: { withdrawalsHeld: false, withdrawalsHoldReason: null },
    });
  });
});
