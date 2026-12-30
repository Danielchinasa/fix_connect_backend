import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BookingStatus, Prisma, Role } from '@prisma/client';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';

const makeUser = (overrides = {}) => ({
  id: 'user-1',
  email: 'test@test.com',
  phone: '+2348000000001',
  firstName: 'Jane',
  lastName: 'Doe',
  role: Role.CUSTOMER,
  isVerified: true,
  isActive: true,
  avatarUrl: null,
  artisanProfile: null,
  ...overrides,
});

describe('UsersService', () => {
  let service: UsersService;
  let configService: { get: jest.Mock };
  let prisma: {
    user: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
    };
    booking: {
      count: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
    };
    withdrawal: { findFirst: jest.Mock };
    review: { count: jest.Mock };
    savedAddress: { deleteMany: jest.Mock };
    notification: { deleteMany: jest.Mock };
    deviceToken: { deleteMany: jest.Mock };
    refreshToken: { deleteMany: jest.Mock };
    otp: { deleteMany: jest.Mock };
    paymentMethod: { deleteMany: jest.Mock };
    artisanCategory: { deleteMany: jest.Mock };
    workSample: { deleteMany: jest.Mock };
    artisanKyc: { deleteMany: jest.Mock };
    artisanBankAccount: { deleteMany: jest.Mock };
    artisanProfile: { findUnique: jest.Mock; update: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      user: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      booking: {
        count: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      withdrawal: { findFirst: jest.fn().mockResolvedValue(null) },
      review: { count: jest.fn() },
      savedAddress: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      notification: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      deviceToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      refreshToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      otp: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      paymentMethod: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      artisanCategory: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      workSample: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      artisanKyc: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      artisanBankAccount: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      artisanProfile: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(prisma)),
    };
    configService = {
      get: jest.fn((key: string) =>
        key === 'GOOGLE_CLIENT_IDS'
          ? 'client-1.apps.googleusercontent.com'
          : undefined,
      ),
    };
    service = new UsersService(
      prisma as unknown as PrismaService,
      configService as unknown as ConfigService,
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── getUsers ───────────────────────────────────────────────────────────────
  describe('getUsers', () => {
    it('returns paginated user list with meta', async () => {
      const users = [makeUser()];
      prisma.user.findMany.mockResolvedValueOnce(users);
      prisma.user.count.mockResolvedValueOnce(25);

      const result = await service.getUsers({ page: 2, limit: 10, role: Role.CUSTOMER });

      expect(result).toEqual({
        data: users,
        meta: {
          total: 25,
          page: 2,
          limit: 10,
          totalPages: 3,
          hasNextPage: true,
          hasPreviousPage: true,
        },
      });
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { role: Role.CUSTOMER },
          skip: 10,
          take: 10,
        }),
      );
    });
  });

  // ─── updateMe ───────────────────────────────────────────────────────────────
  describe('updateMe', () => {
    it('updates and returns the user without passwordHash', async () => {
      const updated = makeUser({ firstName: 'Updated' });
      prisma.user.update.mockResolvedValueOnce(updated);

      await expect(
        service.updateMe('user-1', { firstName: 'Updated' }),
      ).resolves.toEqual(updated);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'user-1' } }),
      );
    });

    it('converts dateOfBirth string to Date object', async () => {
      prisma.user.update.mockResolvedValueOnce(makeUser());
      await service.updateMe('user-1', { dateOfBirth: '1995-04-15' });

      const callArg = prisma.user.update.mock.calls[0][0];
      expect(callArg.data.dateOfBirth).toBeInstanceOf(Date);
    });
  });

  // ─── updateAvatar ────────────────────────────────────────────────────────────
  describe('updateAvatar', () => {
    it('updates avatarUrl and returns user', async () => {
      const updated = makeUser({ avatarUrl: '/uploads/avatars/test.jpg' });
      prisma.user.update.mockResolvedValueOnce(updated);

      await expect(
        service.updateAvatar('user-1', '/uploads/avatars/test.jpg'),
      ).resolves.toEqual(updated);
    });
  });

  // ─── getMyStats ──────────────────────────────────────────────────────────────
  describe('getMyStats', () => {
    it('returns customer stats with null avgRating', async () => {
      prisma.booking.count.mockResolvedValueOnce(5);
      prisma.review.count.mockResolvedValueOnce(3);

      const result = await service.getMyStats('user-1', Role.CUSTOMER);

      expect(result).toEqual({
        totalBookings: 5,
        totalReviews: 3,
        avgRating: null,
        completedJobs: null,
      });
      // Artisan profile should NOT be queried for a customer
      expect(prisma.artisanProfile.findUnique).not.toHaveBeenCalled();
    });

    it('returns artisan stats including avgRating and completedJobs', async () => {
      prisma.booking.count.mockResolvedValueOnce(12);
      prisma.review.count.mockResolvedValueOnce(7);
      prisma.artisanProfile.findUnique.mockResolvedValueOnce({
        rating: 4.8,
        completedJobs: 32,
      });

      const result = await service.getMyStats('user-1', Role.ARTISAN);

      expect(result).toEqual({
        totalBookings: 12,
        totalReviews: 7,
        avgRating: 4.8,
        completedJobs: 32,
      });
    });
  });

  // ─── deleteAccount ───────────────────────────────────────────────────────────
  describe('deleteAccount', () => {
    let validHash: string;

    beforeAll(async () => {
      validHash = await bcrypt.hash('CorrectPass123!', 4);
    });

    it('throws NotFoundException when user does not exist or is already deleted', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.deleteAccount('missing', { password: 'CorrectPass123!' }),
      ).rejects.toBeInstanceOf(NotFoundException);

      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ isActive: false, passwordHash: validHash }),
      );
      await expect(
        service.deleteAccount('user-1', { password: 'CorrectPass123!' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when an ADMIN tries to self-delete', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ role: Role.ADMIN, passwordHash: validHash }),
      );

      await expect(
        service.deleteAccount('admin-1', { password: 'CorrectPass123!' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws BadRequestException (400) when password does not match', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ passwordHash: validHash }),
      );

      await expect(
        service.deleteAccount('user-1', { password: 'WrongPassword!' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('blocks deletion when user has an active escrow booking or open dispute', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ passwordHash: validHash }),
      );
      prisma.booking.findFirst.mockResolvedValueOnce({ id: 'booking-active' });

      await expect(
        service.deleteAccount('user-1', { password: 'CorrectPass123!' }),
      ).rejects.toThrow('active booking or open dispute');
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('blocks deletion when artisan has a withdrawal hold or fraud-flagged KYC', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          role: Role.ARTISAN,
          passwordHash: validHash,
          artisanProfile: {
            id: 'art-1',
            withdrawalsHeld: true,
            workSamples: [],
            kyc: null,
            bankAccount: null,
          },
        }),
      );

      await expect(
        service.deleteAccount('user-1', { password: 'CorrectPass123!' }),
      ).rejects.toThrow('compliance or withdrawal hold');
    });

    it('blocks deletion when artisan has a pending or processing withdrawal', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          role: Role.ARTISAN,
          passwordHash: validHash,
          artisanProfile: {
            id: 'art-1',
            withdrawalsHeld: false,
            workSamples: [],
            kyc: null,
            bankAccount: null,
          },
        }),
      );
      prisma.withdrawal.findFirst.mockResolvedValueOnce({ id: 'wd-1' });

      await expect(
        service.deleteAccount('user-1', { password: 'CorrectPass123!' }),
      ).rejects.toThrow('pending withdrawal');
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('cancels pre-escrow requests, wipes PII/sessions, and uniquely anonymizes a customer account', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ passwordHash: validHash }),
      );

      const res = await service.deleteAccount('user-1', {
        password: 'CorrectPass123!',
        reason: 'Switching apps',
      });

      expect(res).toEqual({ message: 'Account deleted successfully.' });
      expect(prisma.booking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: [BookingStatus.PENDING, BookingStatus.QUOTE_SENT] },
          }),
          data: {
            status: BookingStatus.CANCELLED,
            statusReason: 'Account deleted by user',
          },
        }),
      );
      expect(prisma.savedAddress.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(prisma.deviceToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(prisma.otp.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(prisma.paymentMethod.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });

      const updateCall = prisma.user.update.mock.calls[0][0];
      expect(updateCall.where).toEqual({ id: 'user-1' });
      expect(updateCall.data).toMatchObject({
        firstName: 'Deleted',
        lastName: 'User',
        avatarUrl: null,
        bio: null,
        dateOfBirth: null,
        gender: null,
        city: null,
        isVerified: false,
        isActive: false,
        passwordHash: '!ACCOUNT_DELETED!',
      });
      expect(updateCall.data.email).toMatch(
        /^deleted_user-1_\d+@deleted\.fixconnect\.local$/,
      );
      // Unique non-empty anonymized phone so @unique constraint never collides across deletions
      expect(updateCall.data.phone).toMatch(/^deleted_user-1_\d+$/);
    });

    it('cleans up artisan profile, categories, work samples, KYC, and non-blacklisted bank account', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          role: Role.ARTISAN,
          passwordHash: validHash,
          artisanProfile: {
            id: 'art-1',
            withdrawalsHeld: false,
            workSamples: [{ imageUrl: '/uploads/work-samples/missing.jpg' }],
            kyc: {
              id: 'kyc-1',
              idPhotoUrl: '/uploads/kyc/missing-id.jpg',
              selfiePhotoUrl: '/uploads/kyc/missing-selfie.jpg',
              isFlaggedForFraud: false,
            },
            bankAccount: {
              id: 'bank-1',
              isBlacklisted: false,
            },
          },
        }),
      );

      await service.deleteAccount('user-1', { password: 'CorrectPass123!' });

      expect(prisma.artisanCategory.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'art-1' },
      });
      expect(prisma.workSample.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'art-1' },
      });
      expect(prisma.artisanKyc.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'art-1' },
      });
      expect(prisma.artisanBankAccount.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'art-1' },
      });
      expect(prisma.artisanProfile.update).toHaveBeenCalledWith({
        where: { id: 'art-1' },
        data: {
          bio: null,
          specialty: 'Deleted Account',
          startingPrice: null,
          location: '',
          responseTime: null,
          weeklySchedule: Prisma.DbNull,
          isOnline: false,
          isVerified: false,
          isFeatured: false,
          featuredUntil: null,
        },
      });
    });

    it('validates DeleteAccountDto accepts password, googleIdToken, or confirmation', async () => {
      expect(
        await validate(
          plainToInstance(DeleteAccountDto, {
            password: 'MyPassword123',
            reason: 'Done',
          }),
        ),
      ).toHaveLength(0);

      expect(
        await validate(
          plainToInstance(DeleteAccountDto, {
            googleIdToken: 'fresh-google-jwt',
          }),
        ),
      ).toHaveLength(0);

      expect(
        await validate(
          plainToInstance(DeleteAccountDto, {
            confirmation: 'DELETE',
          }),
        ),
      ).toHaveLength(0);
    });

    it('rejects password user trying to bypass password check with confirmation="DELETE"', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ passwordHash: validHash }),
      );

      await expect(
        service.deleteAccount('user-1', { confirmation: 'DELETE' }),
      ).rejects.toThrow('Please enter your current password to confirm.');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('allows Google-only user to delete via Option A (fresh googleIdToken)', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          email: 'ada@gmail.com',
          phone: 'google_sub-999',
          passwordHash: '!OAUTH_ONLY!',
        }),
      );
      jest
        .spyOn((service as any).googleClient, 'verifyIdToken')
        .mockResolvedValueOnce({
          getPayload: () => ({
            sub: 'sub-999',
            email: 'ada@gmail.com',
            email_verified: true,
          }),
        });

      const res = await service.deleteAccount('user-1', {
        googleIdToken: 'fresh-google-jwt',
      });

      expect(res).toEqual({ message: 'Account deleted successfully.' });
      expect(prisma.user.update).toHaveBeenCalled();
    });

    it('rejects Google-only user deletion when googleIdToken belongs to a different account', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          email: 'ada@gmail.com',
          phone: 'google_sub-999',
          passwordHash: '!OAUTH_ONLY!',
        }),
      );
      jest
        .spyOn((service as any).googleClient, 'verifyIdToken')
        .mockResolvedValueOnce({
          getPayload: () => ({
            sub: 'other-sub',
            email: 'other@gmail.com',
            email_verified: true,
          }),
        });

      await expect(
        service.deleteAccount('user-1', { googleIdToken: 'wrong-user-jwt' }),
      ).rejects.toThrow('does not match your signed-in account');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('allows Google-only user to delete via Option B (confirmation="DELETE")', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          email: 'ada@gmail.com',
          phone: 'google_sub-999',
          passwordHash: '!OAUTH_ONLY!',
        }),
      );

      const res = await service.deleteAccount('user-1', {
        confirmation: 'DELETE',
      });

      expect(res).toEqual({ message: 'Account deleted successfully.' });
      expect(prisma.user.update).toHaveBeenCalled();
    });

    it('rejects Google-only user deletion when neither googleIdToken nor DELETE confirmation is provided', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(
        makeUser({
          email: 'ada@gmail.com',
          phone: 'google_sub-999',
          passwordHash: '!OAUTH_ONLY!',
        }),
      );

      await expect(
        service.deleteAccount('user-1', { confirmation: 'wrong' }),
      ).rejects.toThrow('verify with Google or type DELETE');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });
});
