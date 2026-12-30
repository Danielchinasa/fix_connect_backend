import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import { Prisma, Role } from '@prisma/client';
import {
  GOOGLE_PHONE_PREFIX,
  hasUsablePassword,
  maskPlaceholderPhone,
  OAUTH_ONLY_PASSWORD_HASH,
} from '../common/utils/auth.util';
import { PrismaService } from '../prisma/prisma.service';
import { GoogleAuthDto } from './dto/google-auth.dto';
import { LoginDto } from './dto/login.dto';
import { SignupDto } from './dto/signup.dto';
import { JwtPayload } from './types/jwt-payload.type';
import { OtpService } from './otp.service';
import { OTP_PURPOSE } from './types/otp-purpose.type';
import { EmailService } from '../email/email.service';

const ARTISAN_PROFILE_SELECT = {
  id: true,
  specialty: true,
  startingPrice: true,
  location: true,
  isVerified: true,
  isOnline: true,
  completedJobs: true,
  rating: true,
  responseTime: true,
  weeklySchedule: true,
  createdAt: true,
  updatedAt: true,
  categories: {
    include: {
      category: {
        select: { id: true, name: true, iconSvg: true },
      },
    },
  },
} as const;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly googleClient = new OAuth2Client();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly otpService: OtpService,
    private readonly emailService: EmailService,
  ) {}

  async signup(dto: SignupDto) {
    // Layer 4: block permanently blacklisted fraudsters from re-registering
    if (this.prisma.fraudBlacklist) {
      const blacklisted = await this.prisma.fraudBlacklist.findFirst({
        where: {
          OR: [
            {
              identifierType: 'EMAIL',
              identifierValue: dto.email.trim().toLowerCase(),
            },
            { identifierType: 'PHONE', identifierValue: dto.phone.trim() },
          ],
        },
        select: { id: true },
      });
      if (blacklisted) {
        throw new ForbiddenException(
          'This account cannot be registered due to a prior fraud violation.',
        );
      }
    }

    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [{ email: dto.email }, { phone: dto.phone }],
      },
    });

    if (existingUser) {
      throw new BadRequestException('User with email or phone already exists');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        phone: dto.phone,
        firstName: dto.firstName,
        lastName: dto.lastName,
        role: dto.role as Role,
        ...(dto.city?.trim() ? { city: dto.city.trim() } : {}),
        passwordHash,
      },
    });

    const code = await this.otpService.generateAndStore(
      user.id,
      OTP_PURPOSE.VERIFY_EMAIL,
    );
    await this.emailService.sendOtp(
      user.email,
      code,
      OTP_PURPOSE.VERIFY_EMAIL,
    );

    return {
      user: this.toSafeUser(user),
      message:
        'Account created. Please verify your email with the code sent to your inbox.',
    };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (!user || !user.isActive || !hasUsablePassword(user.passwordHash)) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordMatches = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );
    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Block unverified users from obtaining tokens.
    // Automatically re-send an OTP so the mobile app can redirect
    // straight to the verification screen without an extra tap.
    if (!user.isVerified) {
      const code = await this.otpService.generateAndStore(
        user.id,
        OTP_PURPOSE.VERIFY_EMAIL,
      );
      await this.emailService.sendOtp(
        user.email,
        code,
        OTP_PURPOSE.VERIFY_EMAIL,
      );

      throw new UnauthorizedException(
        'Email not verified. A new code has been sent to your email address.',
      );
    }

    const tokens = await this.generateTokens(user.id, user.email, user.role);
    await this.replaceRefreshToken(user.id, tokens.refreshToken);

    return {
      user: this.toSafeUser(user),
      ...tokens,
    };
  }

  async googleAuth(dto: GoogleAuthDto) {
    const rawClientIds =
      this.configService.get<string>('GOOGLE_CLIENT_IDS') ?? '';
    const clientIds = rawClientIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);

    if (clientIds.length === 0) {
      this.logger.error('GOOGLE_CLIENT_IDS is not configured');
      throw new InternalServerErrorException(
        'Google Sign-In is not configured on the server',
      );
    }

    const payload = await this.verifyGoogleIdToken(dto.idToken, clientIds);
    if (!payload?.sub || !payload.email) {
      throw new UnauthorizedException('Invalid Google ID token');
    }

    if (!payload.email_verified) {
      throw new UnauthorizedException(
        'Google account email address is not verified',
      );
    }

    const email = payload.email.trim().toLowerCase();

    // Block permanently blacklisted fraudsters from signing in or re-registering
    if (this.prisma.fraudBlacklist) {
      const blacklisted = await this.prisma.fraudBlacklist.findFirst({
        where: {
          identifierType: 'EMAIL',
          identifierValue: email,
        },
        select: { id: true },
      });
      if (blacklisted) {
        throw new ForbiddenException(
          'This account cannot be accessed due to a prior fraud violation.',
        );
      }
    }

    const requestedRole = (dto.role as Role | undefined) ?? undefined;

    let user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      include: { artisanProfile: { select: ARTISAN_PROFILE_SELECT } },
    });

    let isNewUser = false;

    if (user) {
      if (!user.isActive) {
        throw new UnauthorizedException('This account has been deactivated');
      }

      if (user.role === Role.ADMIN) {
        throw new ForbiddenException(
          'Admin accounts cannot sign in with Google on this app',
        );
      }

      if (requestedRole && user.role !== requestedRole) {
        const registeredAs =
          user.role === Role.ARTISAN ? 'an artisan' : 'a customer';
        throw new ForbiddenException(
          `This email is already registered as ${registeredAs} account. Please sign in on the matching app or use a different email.`,
        );
      }

      // Google has cryptographically verified the email; mark verified and backfill avatar if empty
      const needsVerify = !user.isVerified;
      const needsAvatar = !user.avatarUrl && Boolean(payload.picture);
      if (needsVerify || needsAvatar) {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            ...(needsVerify ? { isVerified: true } : {}),
            ...(needsAvatar ? { avatarUrl: payload.picture } : {}),
          },
          include: { artisanProfile: { select: ARTISAN_PROFILE_SELECT } },
        });
      }
    } else {
      const { firstName, lastName } = this.extractGoogleNames(payload, email);
      const role = requestedRole ?? Role.CUSTOMER;

      try {
        user = await this.prisma.user.create({
          data: {
            email,
            // Unique sentinel satisfies User.phone @unique without blocking re-use or requiring a schema migration.
            // Masked as '' in API responses via toSafeUser().
            phone: `${GOOGLE_PHONE_PREFIX}${payload.sub}`,
            passwordHash: OAUTH_ONLY_PASSWORD_HASH,
            firstName,
            lastName,
            avatarUrl: payload.picture ?? null,
            role,
            isVerified: true,
            isActive: true,
          },
          include: { artisanProfile: { select: ARTISAN_PROFILE_SELECT } },
        });
        isNewUser = true;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          // Concurrent double-tap: load the freshly created account
          const existing = await this.prisma.user.findFirst({
            where: { email: { equals: email, mode: 'insensitive' } },
            include: { artisanProfile: { select: ARTISAN_PROFILE_SELECT } },
          });
          if (!existing || !existing.isActive) {
            throw new UnauthorizedException('Unable to complete Google Sign-In');
          }
          user = existing;
          isNewUser = false;
        } else {
          throw err;
        }
      }
    }

    const tokens = await this.generateTokens(user.id, user.email, user.role);
    await this.replaceRefreshToken(user.id, tokens.refreshToken);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      isNewUser,
      user: this.toSafeUser(user),
    };
  }

  private async verifyGoogleIdToken(
    idToken: string,
    audiences: string[],
  ): Promise<TokenPayload | undefined> {
    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: audiences,
      });
      return ticket.getPayload();
    } catch (err) {
      this.logger.warn(
        `Google ID token verification failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      throw new UnauthorizedException('Invalid or expired Google ID token');
    }
  }

  private extractGoogleNames(
    payload: TokenPayload,
    email: string,
  ): { firstName: string; lastName: string } {
    const given = payload.given_name?.trim();
    const family = payload.family_name?.trim();

    if (given && family) {
      return { firstName: given, lastName: family };
    }

    const fullName = payload.name?.trim();
    if (fullName) {
      const parts = fullName.split(/\s+/).filter(Boolean);
      const firstName = given || parts[0] || email.split('@')[0] || 'User';
      const lastName = family || parts.slice(1).join(' ') || 'User';
      return { firstName, lastName };
    }

    return {
      firstName: given || email.split('@')[0] || 'User',
      lastName: family || 'User',
    };
  }

  async refresh(refreshToken: string) {
    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    if (!refreshSecret) {
      throw new Error('JWT_REFRESH_SECRET is not configured');
    }

    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(refreshToken, {
        secret: refreshSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const savedToken = await this.prisma.refreshToken.findFirst({
      where: { userId: payload.sub },
      include: { user: { select: { isActive: true } } },
      orderBy: { createdAt: 'desc' },
    });

    if (!savedToken || savedToken.user?.isActive === false) {
      throw new UnauthorizedException('Refresh token not found');
    }

    const matches = await bcrypt.compare(refreshToken, savedToken.token);
    if (!matches || savedToken.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token expired or invalid');
    }

    const tokens = await this.generateTokens(
      payload.sub,
      payload.email,
      payload.role,
    );
    await this.replaceRefreshToken(payload.sub, tokens.refreshToken);

    return tokens;
  }

  async logout(refreshToken: string) {
    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    if (!refreshSecret) {
      throw new Error('JWT_REFRESH_SECRET is not configured');
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(
        refreshToken,
        {
          secret: refreshSecret,
        },
      );

      await this.prisma.refreshToken.deleteMany({
        where: { userId: payload.sub },
      });
    } catch {
      // Keep logout idempotent and avoid leaking token validation details.
    }

    return { message: 'Logged out successfully' };
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        artisanProfile: {
          select: ARTISAN_PROFILE_SELECT,
        },
      },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found');
    }

    return this.toSafeUser(user);
  }

  // ─── OTP: send a verification or forgot-password code ──────────────────────
  async sendOtp(
    email: string,
    purpose: (typeof OTP_PURPOSE)[keyof typeof OTP_PURPOSE],
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (purpose === OTP_PURPOSE.VERIFY_EMAIL) {
      if (!user) {
        throw new BadRequestException('No account found with this email');
      }
      if (user.isVerified) {
        throw new BadRequestException('This email is already verified');
      }
    }

    // For FORGOT_PASSWORD: return a generic response even when the email
    // is not registered to prevent user-enumeration attacks.
    if (!user) {
      return { message: 'If that email is registered, a code has been sent.' };
    }

    const code = await this.otpService.generateAndStore(user.id, purpose);
    await this.emailService.sendOtp(email, code, purpose);

    return { message: 'Verification code sent to your email address.' };
  }

  // ─── OTP: verify email address ─────────────────────────────────────────────
  async verifyEmail(email: string, code: string) {
    const user = await this.otpService.requireUser(email);
    await this.otpService.verifyEmailOtp(user.id, code);

    const tokens = await this.generateTokens(user.id, user.email, user.role);
    await this.replaceRefreshToken(user.id, tokens.refreshToken);

    return {
      message: 'Email verified successfully.',
      user: this.toSafeUser({ ...user, isVerified: true }),
      ...tokens,
    };
  }

  // ─── OTP: reset password ───────────────────────────────────────────────────
  async resetPassword(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    const user = await this.otpService.requireUser(email);
    const newPasswordHash = await bcrypt.hash(newPassword, 10);
    await this.otpService.verifyAndResetPassword(
      user.id,
      code,
      newPasswordHash,
    );
    return { message: 'Password reset successfully. Please log in again.' };
  }

  private async generateTokens(userId: string, email: string, role: Role) {
    const accessSecret = this.configService.get<string>('JWT_ACCESS_SECRET');
    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    const accessExpiresIn =
      this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m';
    const refreshExpiresIn =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '7d';

    if (!accessSecret || !refreshSecret) {
      throw new Error('JWT secrets are not configured');
    }

    const payload: JwtPayload = {
      sub: userId,
      email,
      role,
    };

    const accessExpiresInSeconds = Math.floor(
      this.durationToMs(accessExpiresIn) / 1000,
    );
    const refreshExpiresInSeconds = Math.floor(
      this.durationToMs(refreshExpiresIn) / 1000,
    );

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: accessSecret,
        expiresIn: accessExpiresInSeconds,
      }),
      this.jwtService.signAsync(payload, {
        secret: refreshSecret,
        expiresIn: refreshExpiresInSeconds,
      }),
    ]);

    return {
      accessToken,
      refreshToken,
    };
  }

  private async replaceRefreshToken(userId: string, refreshToken: string) {
    const refreshTokenHash = await bcrypt.hash(refreshToken, 10);
    const refreshTtl =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '7d';

    const expiresAt = new Date(Date.now() + this.durationToMs(refreshTtl));

    await this.prisma.refreshToken.deleteMany({
      where: { userId },
    });

    await this.prisma.refreshToken.create({
      data: {
        userId,
        token: refreshTokenHash,
        expiresAt,
      },
    });
  }

  private durationToMs(duration: string): number {
    const match = duration.match(/^(\d+)([mhd])$/);
    if (!match) {
      return 7 * 24 * 60 * 60 * 1000;
    }

    const value = Number(match[1]);
    const unit = match[2];

    if (unit === 'm') {
      return value * 60 * 1000;
    }
    if (unit === 'h') {
      return value * 60 * 60 * 1000;
    }

    return value * 24 * 60 * 60 * 1000;
  }

  private toSafeUser(user: {
    id: string;
    email: string;
    phone: string;
    passwordHash?: string | null;
    firstName: string;
    lastName: string;
    avatarUrl?: string | null;
    role: Role;
    isVerified: boolean;
    isActive: boolean;
    bio?: string | null;
    dateOfBirth?: Date | null;
    gender?: string | null;
    city?: string | null;
    createdAt: Date;
    updatedAt: Date;
    artisanProfile?: {
      id: string;
      specialty: string;
      startingPrice: number | null;
      location: string;
      isVerified: boolean;
      isOnline: boolean;
      completedJobs: number;
      rating: number;
      responseTime: string | null;
      weeklySchedule: unknown;
      createdAt: Date;
      updatedAt: Date;
      categories?: Array<{
        artisanProfileId: string;
        categoryId: string;
        category: {
          id: string;
          name: string;
          iconSvg: string | null;
        };
      }>;
    } | null;
  }) {
    return {
      id: user.id,
      email: user.email,
      phone: maskPlaceholderPhone(user.phone),
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl ?? null,
      role: user.role,
      isVerified: user.isVerified,
      isActive: user.isActive,
      hasPassword: hasUsablePassword(user.passwordHash),
      bio: user.bio ?? null,
      dateOfBirth: user.dateOfBirth ?? null,
      gender: user.gender ?? null,
      city: user.city ?? null,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      artisanProfile: user.artisanProfile ?? null,
    };
  }
}
