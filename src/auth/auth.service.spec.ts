import {
  ForbiddenException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from './auth.service';
import { GoogleAuthDto, GoogleAuthRole } from './dto/google-auth.dto';
import { OtpService } from './otp.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    user: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    refreshToken: {
      findFirst: jest.Mock;
      deleteMany: jest.Mock;
      create: jest.Mock;
    };
    fraudBlacklist: {
      findFirst: jest.Mock;
    };
  };
  let jwtService: { signAsync: jest.Mock; verifyAsync: jest.Mock };
  let configService: { get: jest.Mock };
  let otpService: {
    generateAndStore: jest.Mock;
    verify: jest.Mock;
    verifyEmailOtp: jest.Mock;
    verifyAndResetPassword: jest.Mock;
    requireUser: jest.Mock;
  };
  let emailService: { sendOtp: jest.Mock };

  beforeEach(async () => {
    prisma = {
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      refreshToken: {
        findFirst: jest.fn(),
        deleteMany: jest.fn(),
        create: jest.fn(),
      },
      fraudBlacklist: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    jwtService = {
      signAsync: jest.fn().mockResolvedValue('token'),
      verifyAsync: jest.fn(),
    };
    configService = {
      get: jest.fn().mockReturnValue('secret'),
    };
    otpService = {
      generateAndStore: jest.fn().mockResolvedValue('123456'),
      verify: jest.fn(),
      verifyEmailOtp: jest.fn().mockResolvedValue(undefined),
      verifyAndResetPassword: jest.fn(),
      requireUser: jest.fn(),
    };
    emailService = {
      sendOtp: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: configService },
        { provide: OtpService, useValue: otpService },
        { provide: EmailService, useValue: emailService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('creates an unverified user and sends OTP on signup without issuing tokens', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue({
      id: 'user-1',
      email: 'new@example.com',
      phone: '+2348000000000',
      firstName: 'Ada',
      lastName: 'Obi',
      role: 'CUSTOMER',
      isVerified: false,
      isActive: true,
      avatarUrl: null,
      createdAt: new Date(),
    });

    const result = await service.signup({
      email: 'new@example.com',
      phone: '+2348000000000',
      firstName: 'Ada',
      lastName: 'Obi',
      password: 'Password123!',
      role: 'CUSTOMER',
    } as any);

    expect(otpService.generateAndStore).toHaveBeenCalledWith(
      'user-1',
      'VERIFY_EMAIL',
    );
    expect(emailService.sendOtp).toHaveBeenCalledWith(
      'new@example.com',
      '123456',
      'VERIFY_EMAIL',
    );
    expect(jwtService.signAsync).not.toHaveBeenCalled();
    expect(result.user.isVerified).toBe(false);
    expect((result as Record<string, unknown>).accessToken).toBeUndefined();
  });

  it('verifies OTP and issues tokens on verifyEmail', async () => {
    otpService.requireUser.mockResolvedValue({
      id: 'user-1',
      email: 'new@example.com',
      phone: '+2348000000000',
      firstName: 'Ada',
      lastName: 'Obi',
      role: 'CUSTOMER',
      isVerified: false,
      isActive: true,
      avatarUrl: null,
      createdAt: new Date(),
    });
    prisma.refreshToken.deleteMany.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});

    const result = await service.verifyEmail('new@example.com', '123456');

    expect(otpService.verifyEmailOtp).toHaveBeenCalledWith('user-1', '123456');
    expect(result.user.isVerified).toBe(true);
    expect(result.accessToken).toBe('token');
    expect(result.refreshToken).toBe('token');
  });

  it('returns user and tokens on login for a verified active user', async () => {
    const passwordHash = await bcrypt.hash('Password123!', 10);
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'verified@example.com',
      phone: '+2348000000000',
      firstName: 'Ada',
      lastName: 'Obi',
      role: 'CUSTOMER',
      passwordHash,
      isVerified: true,
      isActive: true,
      avatarUrl: null,
      createdAt: new Date(),
    });
    prisma.refreshToken.deleteMany.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});

    const result = await service.login({
      email: 'verified@example.com',
      password: 'Password123!',
    });

    expect(result.user.email).toBe('verified@example.com');
    expect(result.user.hasPassword).toBe(true);
    expect(result.accessToken).toBe('token');
    expect(result.refreshToken).toBe('token');
  });

  it('returns generic Invalid credentials on password login for Google-only accounts', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-google',
      email: 'google@example.com',
      phone: 'google_sub123',
      firstName: 'Ada',
      lastName: 'Obi',
      role: 'CUSTOMER',
      passwordHash: '!OAUTH_ONLY!',
      isVerified: true,
      isActive: true,
      avatarUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await expect(
      service.login({
        email: 'google@example.com',
        password: 'SomePassword123!',
      }),
    ).rejects.toThrow('Invalid credentials');
  });

  it('returns hasPassword=false on getProfile (/auth/me) for Google-only accounts', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-google',
      email: 'google@example.com',
      phone: 'google_sub123',
      firstName: 'Ada',
      lastName: 'Obi',
      role: 'CUSTOMER',
      passwordHash: '!OAUTH_ONLY!',
      isVerified: true,
      isActive: true,
      avatarUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      artisanProfile: null,
    });

    const profile = await service.getProfile('user-google');
    expect(profile.hasPassword).toBe(false);
    expect(profile.phone).toBe('');
  });

  // ─── googleAuth ─────────────────────────────────────────────────────────────
  describe('googleAuth', () => {
    const clientIds =
      'client-1.apps.googleusercontent.com,client-2.apps.googleusercontent.com';

    const mockGooglePayload = (overrides: Record<string, unknown> = {}) => {
      const verifySpy = jest
        .spyOn((service as any).googleClient, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () => ({
            sub: 'google-sub-123',
            email: 'Ada.Obi@Gmail.com',
            email_verified: true,
            given_name: 'Ada',
            family_name: 'Obi',
            picture: 'https://lh3.googleusercontent.com/avatar.jpg',
            ...overrides,
          }),
        });
      return verifySpy;
    };

    beforeEach(() => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GOOGLE_CLIENT_IDS') return clientIds;
        if (key === 'JWT_ACCESS_EXPIRES_IN') return '15m';
        if (key === 'JWT_REFRESH_EXPIRES_IN') return '7d';
        return 'secret';
      });
    });

    it('creates a new verified user and returns isNewUser=true with tokens', async () => {
      const verifySpy = mockGooglePayload();
      prisma.user.findFirst.mockResolvedValueOnce(null);
      prisma.user.create.mockResolvedValueOnce({
        id: 'user-google-1',
        email: 'ada.obi@gmail.com',
        phone: 'google_google-sub-123',
        passwordHash: '!OAUTH_ONLY!',
        firstName: 'Ada',
        lastName: 'Obi',
        avatarUrl: 'https://lh3.googleusercontent.com/avatar.jpg',
        role: 'ARTISAN',
        isVerified: true,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        artisanProfile: null,
      });
      prisma.refreshToken.deleteMany.mockResolvedValue({});
      prisma.refreshToken.create.mockResolvedValue({});

      const result = await service.googleAuth({
        idToken: 'valid-google-jwt',
        role: GoogleAuthRole.ARTISAN,
      });

      expect(verifySpy).toHaveBeenCalledWith({
        idToken: 'valid-google-jwt',
        audience: [
          'client-1.apps.googleusercontent.com',
          'client-2.apps.googleusercontent.com',
        ],
      });
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'ada.obi@gmail.com',
            phone: 'google_google-sub-123',
            passwordHash: '!OAUTH_ONLY!',
            firstName: 'Ada',
            lastName: 'Obi',
            role: 'ARTISAN',
            isVerified: true,
            isActive: true,
          }),
        }),
      );
      expect(result.isNewUser).toBe(true);
      expect(result.accessToken).toBe('token');
      expect(result.refreshToken).toBe('token');
      expect(result.user.phone).toBe('');
      expect(result.user.hasPassword).toBe(false);
      expect(result.user.role).toBe('ARTISAN');
    });

    it('signs in an existing active user and returns isNewUser=false', async () => {
      mockGooglePayload();
      prisma.user.findFirst.mockResolvedValueOnce({
        id: 'user-1',
        email: 'ada.obi@gmail.com',
        phone: '+2348012345678',
        passwordHash: '$2b$10$existinghash',
        firstName: 'Ada',
        lastName: 'Obi',
        avatarUrl: 'https://existing.avatar/img.jpg',
        role: 'CUSTOMER',
        isVerified: true,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        artisanProfile: null,
      });
      prisma.refreshToken.deleteMany.mockResolvedValue({});
      prisma.refreshToken.create.mockResolvedValue({});

      const result = await service.googleAuth({
        idToken: 'valid-google-jwt',
        role: GoogleAuthRole.CUSTOMER,
      });

      expect(result.isNewUser).toBe(false);
      expect(result.user.phone).toBe('+2348012345678');
      expect(result.user.hasPassword).toBe(true);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('rejects cross-app role mismatch with ForbiddenException', async () => {
      mockGooglePayload();
      prisma.user.findFirst.mockResolvedValueOnce({
        id: 'user-1',
        email: 'ada.obi@gmail.com',
        phone: '+2348012345678',
        firstName: 'Ada',
        lastName: 'Obi',
        role: 'CUSTOMER',
        isVerified: true,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await expect(
        service.googleAuth({
          idToken: 'valid-google-jwt',
          role: GoogleAuthRole.ARTISAN,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects unverified Google email with UnauthorizedException', async () => {
      mockGooglePayload({ email_verified: false });

      await expect(
        service.googleAuth({
          idToken: 'unverified-jwt',
          role: GoogleAuthRole.CUSTOMER,
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects invalid Google ID token with UnauthorizedException', async () => {
      jest
        .spyOn((service as any).googleClient, 'verifyIdToken')
        .mockRejectedValueOnce(new Error('Wrong recipient'));

      await expect(
        service.googleAuth({
          idToken: 'bad-jwt',
          role: GoogleAuthRole.CUSTOMER,
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('throws InternalServerErrorException if GOOGLE_CLIENT_IDS is empty', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'GOOGLE_CLIENT_IDS' ? '' : 'secret',
      );

      await expect(
        service.googleAuth({
          idToken: 'any-jwt',
          role: GoogleAuthRole.CUSTOMER,
        }),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    it('rejects blacklisted email with ForbiddenException', async () => {
      mockGooglePayload();
      prisma.fraudBlacklist.findFirst.mockResolvedValueOnce({ id: 'bl-1' });

      await expect(
        service.googleAuth({
          idToken: 'valid-google-jwt',
          role: GoogleAuthRole.CUSTOMER,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('validates GoogleAuthDto allows CUSTOMER/ARTISAN and rejects ADMIN or empty idToken', async () => {
      expect(
        await validate(
          plainToInstance(GoogleAuthDto, {
            idToken: 'jwt-token',
            role: 'CUSTOMER',
          }),
        ),
      ).toHaveLength(0);

      expect(
        await validate(
          plainToInstance(GoogleAuthDto, {
            idToken: 'jwt-token',
            role: 'ARTISAN',
          }),
        ),
      ).toHaveLength(0);

      expect(
        (
          await validate(
            plainToInstance(GoogleAuthDto, {
              idToken: 'jwt-token',
              role: 'ADMIN',
            }),
          )
        ).length,
      ).toBeGreaterThan(0);

      expect(
        (
          await validate(
            plainToInstance(GoogleAuthDto, {
              idToken: '',
              role: 'CUSTOMER',
            }),
          )
        ).length,
      ).toBeGreaterThan(0);
    });
  });
});
