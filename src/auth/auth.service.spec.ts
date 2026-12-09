import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    user: { findFirst: jest.Mock; findUnique: jest.Mock; create: jest.Mock };
    refreshToken: {
      findFirst: jest.Mock;
      deleteMany: jest.Mock;
      create: jest.Mock;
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
      },
      refreshToken: {
        findFirst: jest.fn(),
        deleteMany: jest.fn(),
        create: jest.fn(),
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
    expect(result.accessToken).toBe('token');
    expect(result.refreshToken).toBe('token');
  });
});
