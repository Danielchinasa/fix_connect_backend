// ─── Bank Accounts Service ────────────────────────────────────────────────────
// Manages the single payout bank account for an artisan (Flutterwave).
//
// Each artisan is limited to ONE bank account (enforced by the @unique
// constraint on artisanProfileId in the schema), and the account holder name
// must match the artisan's registered first name and last name.

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { doesBankAccountMatchIdentity } from '../common/utils/escrow.util';
import { PrismaService } from '../prisma/prisma.service';
import { FLUTTERWAVE_GATEWAY } from '../payments/gateways/payment-gateway.interface';
import type { PaymentGatewayInterface } from '../payments/gateways/payment-gateway.interface';
import { CreateBankAccountDto } from './dto/create-bank-account.dto';

@Injectable()
export class BankAccountsService {
  private readonly logger = new Logger(BankAccountsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLUTTERWAVE_GATEWAY)
    private readonly flutterwaveGateway: PaymentGatewayInterface,
  ) {}

  /**
   * Register the artisan's single payout bank account via Flutterwave.
   * Verifies the account holder name matches the artisan's registered first & last name.
   * Throws ConflictException if the artisan already has an account registered.
   */
  async create(userId: string, dto: CreateBankAccountDto) {
    // ── 1. Confirm user is an ARTISAN ────────────────────────────────────────
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, firstName: true, lastName: true },
    });

    if (!user || user.role !== Role.ARTISAN) {
      throw new ForbiddenException('Only artisans can register bank accounts');
    }

    // ── 2. Find the artisan profile ──────────────────────────────────────────
    const artisanProfile = await this.prisma.artisanProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!artisanProfile) {
      throw new NotFoundException(
        'Artisan profile not found. Please create your profile first.',
      );
    }

    // ── 3. Check for existing account ────────────────────────────────────────
    const existing = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId: artisanProfile.id },
    });

    if (existing) {
      throw new ConflictException(
        'Payout account details are locked once saved. Please contact FixConnect support to change your bank account.',
      );
    }

    // ── 3b. Block permanently blacklisted bank accounts (Layer 4) ────────────
    if (this.prisma.fraudBlacklist) {
      const bankKeys = [
        dto.accountNumber.trim(),
        `${dto.bankCode.trim()}:${dto.accountNumber.trim()}`,
      ];
      const blacklisted = await this.prisma.fraudBlacklist.findFirst({
        where: {
          identifierType: 'BANK_ACCOUNT',
          identifierValue: { in: bankKeys },
        },
        select: { id: true },
      });
      if (blacklisted) {
        throw new ForbiddenException(
          'This bank account has been permanently blacklisted and cannot be registered.',
        );
      }
    }

    // ── 4. Verify the account number via Flutterwave ─────────────────────────
    this.logger.log(
      `Verifying bank account ${dto.accountNumber} for bank ${dto.bankCode}`,
    );
    const { accountName } = await this.flutterwaveGateway.verifyBankAccount({
      accountNumber: dto.accountNumber,
      bankCode: dto.bankCode,
    });

    if (
      user.firstName &&
      user.lastName &&
      !doesBankAccountMatchIdentity(accountName, user.firstName, user.lastName)
    ) {
      throw new BadRequestException(
        'Account name must match registered name.',
      );
    }

    // ── 5. Create a Flutterwave recipient key ("bankCode::accountNumber") ────
    this.logger.log(`Creating Flutterwave recipient for '${accountName}'`);
    const { recipientCode } = await this.flutterwaveGateway.createRecipient({
      name: accountName,
      accountNumber: dto.accountNumber,
      bankCode: dto.bankCode,
      currency: 'NGN',
    });

    // ── 6. Persist ───────────────────────────────────────────────────────────
    const bankAccount = await this.prisma.artisanBankAccount.create({
      data: {
        artisanProfileId: artisanProfile.id,
        bankName: dto.bankName,
        bankCode: dto.bankCode,
        accountNumber: dto.accountNumber,
        accountName, // verified name from gateway
        paystackRecipientCode: recipientCode,
        isVerified: true,
      },
    });

    this.logger.log(
      `Bank account registered for artisan ${userId} | acct=${dto.accountNumber}`,
    );

    return bankAccount;
  }

  /**
   * Get the bank account for the currently authenticated artisan.
   */
  async findMine(userId: string) {
    const artisanProfile = await this.prisma.artisanProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!artisanProfile) {
      throw new NotFoundException('Artisan profile not found');
    }

    const bankAccount = await this.prisma.artisanBankAccount.findUnique({
      where: { artisanProfileId: artisanProfile.id },
    });

    if (!bankAccount) {
      throw new NotFoundException('No bank account registered yet');
    }

    return bankAccount;
  }

  /**
   * Self-deletion of a saved payout account is disabled so artisans cannot
   * freely swap payout details without support verification.
   */
  async remove(userId: string, id: string): Promise<never> {
    const bankAccount = await this.prisma.artisanBankAccount.findUnique({
      where: { id },
      include: { artisanProfile: { select: { userId: true } } },
    });

    if (!bankAccount) {
      throw new NotFoundException(`Bank account '${id}' not found`);
    }

    if (bankAccount.artisanProfile.userId !== userId) {
      throw new ForbiddenException('You do not own this bank account');
    }

    throw new ForbiddenException(
      'Payout account details cannot be removed or changed directly. Please contact FixConnect support to update your bank account.',
    );
  }

  /**
   * Verify a bank account number without saving it.
   * Useful for the Flutter app to show the account name before the user submits.
   */
  async verifyAccountNumber(accountNumber: string, bankCode: string) {
    return this.flutterwaveGateway.verifyBankAccount({
      accountNumber,
      bankCode,
    });
  }
}
