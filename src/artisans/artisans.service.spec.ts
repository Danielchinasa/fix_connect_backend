import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  BookingStatus,
  KycStatus,
  ProtectionClaimStatus,
} from '@prisma/client';
import { ArtisansService } from './artisans.service';
import { CreateArtisanProfileDto } from './dto/create-artisan-profile.dto';
import { SetCategoriesDto } from './dto/set-categories.dto';
import { UpdateArtisanProfileDto } from './dto/update-artisan-profile.dto';
import { PrismaService } from '../prisma/prisma.service';

const makeProfile = (overrides = {}) => ({
  id: 'profile-1',
  userId: 'user-1',
  bio: 'Experienced plumber',
  specialty: 'Plumbing',
  startingPrice: 5000,
  location: 'Lagos',
  isVerified: false,
  isOnline: false,
  completedJobs: 0,
  rating: 0,
  responseTime: null,
  weeklySchedule: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  user: { firstName: 'John', lastName: 'Doe', avatarUrl: null },
  categories: [],
  workSamples: [],
  ...overrides,
});

describe('ArtisansService', () => {
  let service: ArtisansService;
  let prisma: {
    artisanProfile: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    booking: {
      findMany: jest.Mock;
      aggregate: jest.Mock;
      count: jest.Mock;
    };
    artisanWalletLedger: {
      aggregate: jest.Mock;
    };
    payment: {
      aggregate: jest.Mock;
    };
    withdrawal: {
      aggregate: jest.Mock;
    };
    artisanBankAccount: {
      findUnique: jest.Mock;
      create: jest.Mock;
    };
    fraudBlacklist: {
      findFirst: jest.Mock;
    };
    serviceCategory: { findMany: jest.Mock };
    artisanCategory: { deleteMany: jest.Mock; createMany: jest.Mock };
    workSample: {
      count: jest.Mock;
      create: jest.Mock;
      findUnique: jest.Mock;
      delete: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      artisanProfile: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      booking: {
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { depositAmount: 0 } }),
        count: jest.fn().mockResolvedValue(0),
      },
      artisanWalletLedger: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      payment: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      withdrawal: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      artisanBankAccount: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      fraudBlacklist: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      serviceCategory: { findMany: jest.fn() },
      artisanCategory: { deleteMany: jest.fn(), createMany: jest.fn() },
      workSample: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        findUnique: jest.fn(),
        delete: jest.fn().mockResolvedValue({}),
      },
      // Simulate $transaction by executing the callback with the prisma mock
      $transaction: jest.fn().mockImplementation((cb) => cb(prisma)),
    };

    service = new ArtisansService(prisma as unknown as PrismaService);
  });

  // ─── findAll ────────────────────────────────────────────────────────────────
  describe('findAll', () => {
    it('returns paginated profiles ordered by featured/rating and filters to verified artisans', async () => {
      const profiles = [makeProfile({ isVerified: true, kyc: { status: KycStatus.VERIFIED } })];
      prisma.artisanProfile.findMany.mockResolvedValueOnce(profiles);
      prisma.artisanProfile.count.mockResolvedValueOnce(1);

      const result = await service.findAll();

      expect(result).toEqual({
        data: profiles,
        meta: {
          total: 1,
          page: 1,
          limit: 20,
          totalPages: 1,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      });
      expect(prisma.artisanProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isVerified: true,
            kyc: { status: KycStatus.VERIFIED },
            user: { isActive: true, isVerified: true },
          }),
          include: expect.objectContaining({
            user: { select: { firstName: true, lastName: true, avatarUrl: true } },
          }),
          skip: 0,
          take: 20,
        }),
      );
      const selectKeys = Object.keys(
        prisma.artisanProfile.findMany.mock.calls[0][0].include.user.select,
      );
      expect(selectKeys).not.toContain('phone');
    });

    it('passes categoryId and pagination options when provided', async () => {
      prisma.artisanProfile.findMany.mockResolvedValueOnce([]);
      prisma.artisanProfile.count.mockResolvedValueOnce(45);

      const result = await service.findAll({ categoryId: 'cat-1', page: 2, limit: 15 });

      expect(result.meta).toEqual({
        total: 45,
        page: 2,
        limit: 15,
        totalPages: 3,
        hasNextPage: true,
        hasPreviousPage: true,
      });
      expect(prisma.artisanProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            categories: { some: { categoryId: 'cat-1' } },
          }),
          skip: 15,
          take: 15,
        }),
      );
    });

    it('matches search queries against artisan service category names', async () => {
      prisma.artisanProfile.findMany.mockResolvedValueOnce([]);
      prisma.artisanProfile.count.mockResolvedValueOnce(0);

      await service.findAll({ search: 'Nail Tech' });

      expect(prisma.artisanProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              {
                categories: {
                  some: {
                    category: {
                      name: { contains: 'Nail Tech', mode: 'insensitive' },
                    },
                  },
                },
              },
            ]),
          }),
        }),
      );
    });
  });

  // ─── findOne ────────────────────────────────────────────────────────────────
  describe('findOne', () => {
    it('returns profile when found and KYC verified without exposing user.phone', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({ isVerified: true, kyc: { status: KycStatus.VERIFIED } }),
      );
      await expect(service.findOne('profile-1')).resolves.toMatchObject({
        id: 'profile-1',
      });
      const selectKeys = Object.keys(
        prisma.artisanProfile.findUnique.mock.calls[0][0].include.user.select,
      );
      expect(selectKeys).not.toContain('phone');
    });

    it('throws NotFoundException when artisan is not verified', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({ isVerified: false, kyc: { status: KycStatus.PENDING } }),
      );
      await expect(service.findOne('profile-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('throws NotFoundException when profile does not exist', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      await expect(service.findOne('missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  // ─── findMyProfile ──────────────────────────────────────────────────────────
  describe('findMyProfile', () => {
    it('returns own profile by userId', async () => {
      const profile = makeProfile();
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(profile);
      await expect(service.findMyProfile('user-1')).resolves.toBe(profile);
    });

    it('throws NotFoundException when user has no profile', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      await expect(service.findMyProfile('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  // ─── create ─────────────────────────────────────────────────────────────────
  describe('create', () => {
    it('creates and returns the profile', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      const created = makeProfile();
      prisma.artisanProfile.create.mockResolvedValueOnce(created);

      await expect(
        service.create('user-1', {
          specialty: 'Plumbing',
          startingPrice: 5000,
          location: 'Lagos',
        }),
      ).resolves.toBe(created);
    });

    it('throws ConflictException when profile already exists', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());

      await expect(
        service.create('user-1', {
          specialty: 'Plumbing',
          startingPrice: 5000,
          location: 'Lagos',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('creates a profile with multiple services (up to 3) and derives specialty when omitted', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-nails', name: 'Nail Tech' },
        { id: 'cat-hair', name: 'Hair Stylist' },
      ]);
      const created = makeProfile({ specialty: 'Hair Stylist, Nail Tech' });
      prisma.artisanProfile.create.mockResolvedValueOnce(created);

      await expect(
        service.create('user-1', {
          categoryIds: ['cat-hair', 'cat-nails'],
          location: 'Lagos',
        }),
      ).resolves.toBe(created);

      expect(prisma.artisanProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-1',
            specialty: 'Hair Stylist, Nail Tech',
            location: 'Lagos',
            categories: {
              create: [{ categoryId: 'cat-hair' }, { categoryId: 'cat-nails' }],
            },
          }),
        }),
      );
    });

    it('preserves explicit specialty when both specialty and categoryIds are provided', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-hair', name: 'Hair' },
        { id: 'cat-nails', name: 'Nails' },
      ]);
      const created = makeProfile({ specialty: 'Hair Stylist & Nail Tech' });
      prisma.artisanProfile.create.mockResolvedValueOnce(created);

      await service.create('user-1', {
        specialty: 'Hair Stylist & Nail Tech',
        categoryIds: ['cat-hair', 'cat-nails'],
        location: 'Lagos',
      });

      expect(prisma.artisanProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            specialty: 'Hair Stylist & Nail Tech',
          }),
        }),
      );
    });

    it('rejects create when more than 3 categories are provided', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.create('user-1', {
          categoryIds: ['cat-1', 'cat-2', 'cat-3', 'cat-4'],
          location: 'Lagos',
        }),
      ).rejects.toThrow('at most 3 services');
    });

    it('rejects create when neither specialty nor categoryIds is provided', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.create('user-1', {
          location: 'Lagos',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── update ─────────────────────────────────────────────────────────────────
  describe('update', () => {
    it('updates and returns the profile', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      const updated = makeProfile({ location: 'Abuja' });
      prisma.artisanProfile.update.mockResolvedValueOnce(updated);

      await expect(
        service.update('user-1', { location: 'Abuja' }),
      ).resolves.toBe(updated);
    });

    it('updates profile and replaces up to 3 categories atomically', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-1', name: 'Hair Stylist' },
        { id: 'cat-2', name: 'Nail Tech' },
        { id: 'cat-3', name: 'Makeup' },
      ]);
      prisma.artisanCategory.deleteMany.mockResolvedValueOnce({});
      prisma.artisanCategory.createMany.mockResolvedValueOnce({ count: 3 });
      const updated = makeProfile({
        specialty: 'Hair Stylist, Nail Tech, Makeup',
      });
      prisma.artisanProfile.update.mockResolvedValueOnce(updated);

      await expect(
        service.update('user-1', {
          categoryIds: ['cat-1', 'cat-2', 'cat-3'],
        }),
      ).resolves.toBe(updated);

      expect(prisma.artisanCategory.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'profile-1' },
      });
      expect(prisma.artisanCategory.createMany).toHaveBeenCalledWith({
        data: [
          { artisanProfileId: 'profile-1', categoryId: 'cat-1' },
          { artisanProfileId: 'profile-1', categoryId: 'cat-2' },
          { artisanProfileId: 'profile-1', categoryId: 'cat-3' },
        ],
      });
      expect(prisma.artisanProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
          data: { specialty: 'Hair Stylist, Nail Tech, Makeup' },
        }),
      );
    });

    it('rejects update when more than 3 categories are provided', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());

      await expect(
        service.update('user-1', {
          categoryIds: ['cat-1', 'cat-2', 'cat-3', 'cat-4'],
        }),
      ).rejects.toThrow('at most 3 services');
    });

    it('throws NotFoundException when user has no profile', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.update('user-1', { location: 'Abuja' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── setCategories ──────────────────────────────────────────────────────────
  describe('setCategories', () => {
    it('replaces categories atomically and syncs specialty', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-2', name: 'Nail Tech' },
        { id: 'cat-1', name: 'Hair Stylist' },
      ]);
      prisma.artisanCategory.deleteMany.mockResolvedValueOnce({});
      prisma.artisanCategory.createMany.mockResolvedValueOnce({ count: 2 });
      prisma.artisanProfile.update.mockResolvedValueOnce(makeProfile());

      await expect(
        service.setCategories('user-1', { categoryIds: ['cat-1', 'cat-2'] }),
      ).resolves.toBeUndefined();

      expect(prisma.artisanCategory.deleteMany).toHaveBeenCalledWith({
        where: { artisanProfileId: 'profile-1' },
      });
      expect(prisma.artisanCategory.createMany).toHaveBeenCalledWith({
        data: [
          { artisanProfileId: 'profile-1', categoryId: 'cat-1' },
          { artisanProfileId: 'profile-1', categoryId: 'cat-2' },
        ],
      });
      expect(prisma.artisanProfile.update).toHaveBeenCalledWith({
        where: { id: 'profile-1' },
        data: { specialty: 'Hair Stylist, Nail Tech' },
      });
    });

    it('allows selecting up to 3 categories', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-1', name: 'Hair Stylist' },
        { id: 'cat-2', name: 'Nail Tech' },
        { id: 'cat-3', name: 'Makeup' },
      ]);
      prisma.artisanCategory.deleteMany.mockResolvedValueOnce({});
      prisma.artisanCategory.createMany.mockResolvedValueOnce({ count: 3 });
      prisma.artisanProfile.update.mockResolvedValueOnce(makeProfile());

      await expect(
        service.setCategories('user-1', {
          categoryIds: ['cat-1', 'cat-2', 'cat-3'],
        }),
      ).resolves.toBeUndefined();
    });

    it('throws BadRequestException when more than 3 categories are selected', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());

      await expect(
        service.setCategories('user-1', {
          categoryIds: ['cat-1', 'cat-2', 'cat-3', 'cat-4'],
        }),
      ).rejects.toThrow('at most 3 services');
      expect(prisma.serviceCategory.findMany).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when duplicate category IDs are provided', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());

      await expect(
        service.setCategories('user-1', {
          categoryIds: ['cat-1', 'cat-1'],
        }),
      ).rejects.toThrow('Duplicate service category IDs are not allowed');
      expect(prisma.serviceCategory.findMany).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when categoryIds is empty', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());

      await expect(
        service.setCategories('user-1', { categoryIds: [] }),
      ).rejects.toThrow('at least 1 service');
    });

    it('throws BadRequestException when a category ID is invalid', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      // Only 1 of 2 IDs found — one is invalid
      prisma.serviceCategory.findMany.mockResolvedValueOnce([
        { id: 'cat-1', name: 'Hair Stylist' },
      ]);

      await expect(
        service.setCategories('user-1', {
          categoryIds: ['cat-1', 'invalid-id'],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── DTO validation (max 3 services) ────────────────────────────────────────
  describe('category DTO validation', () => {
    it('validates SetCategoriesDto allows 1 to 3 unique categories and rejects 0, 4, or duplicates', async () => {
      const validTwo = plainToInstance(SetCategoriesDto, {
        categoryIds: ['cat-hair', 'cat-nails'],
      });
      expect(await validate(validTwo)).toHaveLength(0);

      const validThree = plainToInstance(SetCategoriesDto, {
        categoryIds: ['cat-1', 'cat-2', 'cat-3'],
      });
      expect(await validate(validThree)).toHaveLength(0);

      const tooFew = plainToInstance(SetCategoriesDto, { categoryIds: [] });
      expect((await validate(tooFew)).length).toBeGreaterThan(0);

      const tooMany = plainToInstance(SetCategoriesDto, {
        categoryIds: ['cat-1', 'cat-2', 'cat-3', 'cat-4'],
      });
      expect((await validate(tooMany)).length).toBeGreaterThan(0);

      const duplicates = plainToInstance(SetCategoriesDto, {
        categoryIds: ['cat-1', 'cat-1'],
      });
      expect((await validate(duplicates)).length).toBeGreaterThan(0);
    });

    it('validates CreateArtisanProfileDto accepts categoryIds without specialty and enforces max 3', async () => {
      const withCategoriesOnly = plainToInstance(CreateArtisanProfileDto, {
        categoryIds: ['cat-hair', 'cat-nails'],
        location: 'Lagos',
      });
      expect(await validate(withCategoriesOnly)).toHaveLength(0);

      const withSpecialtyOnly = plainToInstance(CreateArtisanProfileDto, {
        specialty: 'Plumbing',
        location: 'Lagos',
      });
      expect(await validate(withSpecialtyOnly)).toHaveLength(0);

      const withNeither = plainToInstance(CreateArtisanProfileDto, {
        location: 'Lagos',
      });
      expect((await validate(withNeither)).length).toBeGreaterThan(0);

      const withFourCategories = plainToInstance(CreateArtisanProfileDto, {
        categoryIds: ['c1', 'c2', 'c3', 'c4'],
        location: 'Lagos',
      });
      expect((await validate(withFourCategories)).length).toBeGreaterThan(0);
    });

    it('validates UpdateArtisanProfileDto allows up to 3 categories and rejects 4', async () => {
      const valid = plainToInstance(UpdateArtisanProfileDto, {
        categoryIds: ['cat-hair', 'cat-nails', 'cat-makeup'],
      });
      expect(await validate(valid)).toHaveLength(0);

      const invalid = plainToInstance(UpdateArtisanProfileDto, {
        categoryIds: ['c1', 'c2', 'c3', 'c4'],
      });
      expect((await validate(invalid)).length).toBeGreaterThan(0);
    });
  });

  // ─── addWorkSample ──────────────────────────────────────────────────────────
  describe('addWorkSample', () => {
    it('creates and returns a work sample', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      const sample = {
        id: 'ws-1',
        artisanProfileId: 'profile-1',
        imageUrl: '/uploads/work-samples/sample-1.jpg',
        caption: 'Tiled bathroom',
      };
      prisma.workSample.create.mockResolvedValueOnce(sample);

      const result = await service.addWorkSample(
        'user-1',
        '/uploads/work-samples/sample-1.jpg',
        'Tiled bathroom',
      );

      expect(prisma.workSample.create).toHaveBeenCalledWith({
        data: {
          artisanProfileId: 'profile-1',
          imageUrl: '/uploads/work-samples/sample-1.jpg',
          caption: 'Tiled bathroom',
        },
      });
      expect(result).toBe(sample);
    });

    it('throws BadRequestException when 10 samples already exist', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.workSample.count.mockResolvedValueOnce(10);

      await expect(
        service.addWorkSample('user-1', '/uploads/work-samples/sample-x.jpg'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws NotFoundException when artisan has no profile', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.addWorkSample('user-1', '/uploads/work-samples/sample-x.jpg'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── removeWorkSample ───────────────────────────────────────────────────────
  describe('removeWorkSample', () => {
    it('deletes the work sample for the owner', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.workSample.findUnique.mockResolvedValueOnce({
        id: 'ws-1',
        artisanProfileId: 'profile-1',
        imageUrl: '/uploads/work-samples/sample-1.jpg',
      });

      await expect(
        service.removeWorkSample('user-1', 'ws-1'),
      ).resolves.toBeUndefined();
      expect(prisma.workSample.delete).toHaveBeenCalledWith({
        where: { id: 'ws-1' },
      });
    });

    it('throws NotFoundException when sample does not exist', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.workSample.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.removeWorkSample('user-1', 'bad-id'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when sample belongs to a different artisan', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      prisma.workSample.findUnique.mockResolvedValueOnce({
        id: 'ws-1',
        artisanProfileId: 'other-profile', // different profile
        imageUrl: '/uploads/work-samples/sample-1.jpg',
      });

      await expect(
        service.removeWorkSample('user-1', 'ws-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── getEarnings & requestWithdrawal (instant deposit escrow) ───────────────
  describe('getEarnings', () => {
    it('computes availableBalance, totalEarned, pendingEscrow (IN_PROGRESS + PENDING_CONFIRMATION balanceAmount), and releasedDeposits accurately', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(makeProfile());
      // Booking 1: IN_PROGRESS with 15k released deposit + 35k balance -> 35k pendingEscrow
      // Booking 2: PENDING_CONFIRMATION with 20k released deposit + 50k balance -> 50k pendingEscrow
      prisma.booking.findMany.mockResolvedValueOnce([
        {
          totalAmount: 50000,
          depositAmount: 15000,
          balanceAmount: 35000,
          status: BookingStatus.IN_PROGRESS,
        },
        {
          totalAmount: 70000,
          depositAmount: 20000,
          balanceAmount: 50000,
          status: BookingStatus.PENDING_CONFIRMATION,
        },
      ]);
      // Wallet ledger: +35k deposit releases, +47.5k completion release, 0 clawback, 0 adj
      prisma.artisanWalletLedger.aggregate
        .mockResolvedValueOnce({ _sum: { amount: 35000 } }) // DEPOSIT_RELEASE
        .mockResolvedValueOnce({ _sum: { amount: 47500 } }) // COMPLETION_RELEASE
        .mockResolvedValueOnce({ _sum: { amount: 0 } }) // PROTECTION_CLAWBACK
        .mockResolvedValueOnce({ _sum: { amount: 0 } }); // ADMIN_ADJUSTMENT
      prisma.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: 0 } }); // legacy
      prisma.booking.aggregate.mockResolvedValueOnce({
        _sum: { depositAmount: 5000 }, // frozen under review
      });
      prisma.withdrawal.aggregate.mockResolvedValueOnce({
        _sum: { amount: 10000 }, // withdrawn
      });

      const earnings = await service.getEarnings('user-1');

      expect(earnings).toEqual({
        pendingEscrow: 85000, // 35,000 + 50,000
        releasedDeposits: 35000,
        totalEarned: 82500, // 35,000 + 47,500
        availableBalance: 67500, // 82,500 - 10,000 withdrawn - 5,000 frozen hold
      });
    });
  });

  describe('requestWithdrawal hold enforcement', () => {
    it('blocks withdrawals with 403 Forbidden when withdrawalsHeld is true', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({
          withdrawalsHeld: true,
          withdrawalsHoldReason: 'Pending deposit protection claim',
        }),
      );

      await expect(
        service.requestWithdrawal('user-1', { amount: 5000 }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('blocks withdrawals with 403 Forbidden when an UNDER_REVIEW protection claim exists', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({ withdrawalsHeld: false }),
      );
      prisma.booking.count.mockResolvedValueOnce(1);

      await expect(
        service.requestWithdrawal('user-1', { amount: 5000 }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.booking.count).toHaveBeenCalledWith({
        where: {
          artisanProfileId: 'profile-1',
          protectionClaimStatus: ProtectionClaimStatus.UNDER_REVIEW,
        },
      });
    });
  });

  // ─── upsertPayoutAccount (single locked account + registered name match) ────
  describe('upsertPayoutAccount', () => {
    it('saves payout account on first setup when accountName matches registered first & last name', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({
          user: { firstName: 'Test', lastName: 'Bot', avatarUrl: null },
        }),
      );
      prisma.artisanBankAccount.findUnique.mockResolvedValueOnce(null);
      prisma.artisanBankAccount.create.mockImplementationOnce(({ data }) =>
        Promise.resolve({ id: 'ba-1', ...data }),
      );

      const res = await service.upsertPayoutAccount('user-1', {
        bankName: 'OPay',
        bankCode: '999992',
        accountNumber: '1234768578',
        accountName: 'Test Bot',
      });

      expect(res.bankName).toBe('OPay');
      expect(res.accountName).toBe('Test Bot');
      expect(res.isVerified).toBe(true);
      expect(res.isLocked).toBe(true);
      expect(prisma.artisanBankAccount.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            artisanProfileId: 'profile-1',
            paystackRecipientCode: '999992::1234768578',
            isVerified: true,
          }),
        }),
      );
    });

    it('blocks artisan from changing an already saved payout account themselves (403)', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({
          user: { firstName: 'Test', lastName: 'Bot', avatarUrl: null },
        }),
      );
      prisma.artisanBankAccount.findUnique.mockResolvedValueOnce({
        id: 'existing-ba-1',
      });

      await expect(
        service.upsertPayoutAccount('user-1', {
          bankName: 'GTBank',
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'Test Bot',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.artisanBankAccount.create).not.toHaveBeenCalled();
    });

    it('rejects payout account with 400 when accountName does not match registered name', async () => {
      prisma.artisanProfile.findUnique.mockResolvedValueOnce(
        makeProfile({
          user: { firstName: 'John', lastName: 'Doe', avatarUrl: null },
        }),
      );
      prisma.artisanBankAccount.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.upsertPayoutAccount('user-1', {
          bankName: 'OPay',
          bankCode: '999992',
          accountNumber: '1234768578',
          accountName: 'Someone Else',
        }),
      ).rejects.toThrow('Account name must match registered name.');
      expect(prisma.artisanBankAccount.create).not.toHaveBeenCalled();
    });
  });
});
