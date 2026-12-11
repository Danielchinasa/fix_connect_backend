// ─── Paystack Gateway Service ─────────────────────────────────────────────────
// Real implementation using the Paystack REST API.
// API docs: https://paystack.com/docs/api/
//
// Environment variables required:
//   PAYSTACK_SECRET_KEY       → from Paystack dashboard → Settings → API Keys
//   PAYSTACK_WEBHOOK_SECRET   → from Paystack dashboard → Settings → Webhooks

import * as crypto from 'crypto';
import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GatewayDisburseParams,
  GatewayDisburseResult,
  GatewayInitiateParams,
  GatewayInitiateResult,
  PaymentGatewayInterface,
} from './payment-gateway.interface';

const PAYSTACK_BASE = 'https://api.paystack.co';

@Injectable()
export class PaystackGatewayService implements PaymentGatewayInterface {
  private readonly logger = new Logger(PaystackGatewayService.name);
  private readonly secretKey: string;
  private readonly webhookSecret: string;

  constructor(private readonly config: ConfigService) {
    this.secretKey = this.config.getOrThrow<string>('PAYSTACK_SECRET_KEY');
    this.webhookSecret = this.config.getOrThrow<string>(
      'PAYSTACK_WEBHOOK_SECRET',
    );
  }

  // ─── HTTP helpers ─────────────────────────────────────────────────────────

  private get authHeaders() {
    return {
      Authorization: `Bearer ${this.secretKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${PAYSTACK_BASE}${path}`, {
      method: 'POST',
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as {
      status: boolean;
      message: string;
      data: T;
    };
    if (!json.status) {
      throw new InternalServerErrorException(
        `Paystack error on ${path}: ${json.message}`,
      );
    }
    return json.data;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${PAYSTACK_BASE}${path}`, {
      method: 'GET',
      headers: this.authHeaders,
    });
    const json = (await res.json()) as {
      status: boolean;
      message: string;
      data: T;
    };
    if (!json.status) {
      throw new InternalServerErrorException(
        `Paystack error on ${path}: ${json.message}`,
      );
    }
    return json.data;
  }

  // ─── Interface implementation ─────────────────────────────────────────────

  async initiatePayment(
    params: GatewayInitiateParams,
  ): Promise<GatewayInitiateResult> {
    this.logger.log(
      `Initiating Paystack payment | booking=${params.bookingId} | ` +
        `amount=₦${params.amount / 100} | ref=${params.reference}`,
    );

    const data = await this.post<{
      authorization_url: string;
      access_code: string;
      reference: string;
    }>('/transaction/initialize', {
      email: params.customerEmail,
      amount: params.amount, // kobo
      currency: params.currency,
      reference: params.reference,
      ...(params.callbackUrl && { callback_url: params.callbackUrl }),
      metadata: { bookingId: params.bookingId },
      channels: ['card', 'bank', 'ussd', 'bank_transfer'],
    });

    return {
      paymentUrl: data.authorization_url,
      gatewayReference: data.reference,
      accessCode: data.access_code,
    };
  }

  verifyWebhookSignature(payload: Buffer | string, signature: string): boolean {
    // Paystack signs webhooks with HMAC-SHA512 using the webhook secret
    const hash = crypto
      .createHmac('sha512', this.webhookSecret)
      .update(typeof payload === 'string' ? payload : payload.toString())
      .digest('hex');
    if (!signature) return false;
    const expected = Buffer.from(hash, 'utf8');
    const received = Buffer.from(signature, 'utf8');
    if (expected.length !== received.length) return false;
    return crypto.timingSafeEqual(expected, received);
  }

  parseWebhookEvent(payload: Buffer | string): {
    event: string;
    reference: string;
    amount: number;
  } {
    const body =
      typeof payload === 'string'
        ? (JSON.parse(payload) as Record<string, any>)
        : (JSON.parse(payload.toString()) as Record<string, any>);

    // Paystack webhook shape: { event: "charge.success", data: { reference, amount } }
    return {
      event: (body.event as string) ?? '',
      reference: (body.data?.reference as string) ?? '',
      amount: (body.data?.amount as number) ?? 0, // kobo
    };
  }

  async disburseToArtisan(
    params: GatewayDisburseParams,
  ): Promise<GatewayDisburseResult> {
    this.logger.log(
      `Initiating Paystack transfer | booking=${params.bookingId} | ` +
        `amount=₦${params.amount / 100} | recipient=${params.recipientCode}`,
    );

    try {
      const data = await this.post<{ transfer_code: string }>('/transfer', {
        source: 'balance',
        amount: params.amount, // kobo
        recipient: params.recipientCode,
        reference: params.reference,
        reason: `FixConnect payout — booking ${params.bookingId}`,
      });
      return {
        success: true,
        transferCode: data.transfer_code,
        message: 'Transfer initiated',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Paystack transfer failed: ${message}`);
      return { success: false, message };
    }
  }

  // ─── Extra Paystack-specific methods (used by BankAccountsService) ────────

  async createRecipient(params: {
    name: string;
    accountNumber: string;
    bankCode: string;
    currency: string;
  }): Promise<{ recipientCode: string }> {
    const data = await this.post<{ recipient_code: string }>(
      '/transferrecipient',
      {
        type: 'nuban',
        name: params.name,
        account_number: params.accountNumber,
        bank_code: params.bankCode,
        currency: params.currency,
      },
    );
    return { recipientCode: data.recipient_code };
  }

  async verifyBankAccount(params: {
    accountNumber: string;
    bankCode: string;
  }): Promise<{ accountName: string }> {
    const data = await this.get<{ account_name: string }>(
      `/bank/resolve?account_number=${params.accountNumber}&bank_code=${params.bankCode}`,
    );
    return { accountName: data.account_name };
  }

  /**
   * Verify a transaction by its reference.
   * Docs: https://paystack.com/docs/api/transaction/#verify
   */
  async verifyTransaction(
    reference: string,
  ): Promise<{ paid: boolean; amount: number } | null> {
    try {
      const data = await this.get<{ status: string; amount: number }>(
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );
      return {
        paid: data.status === 'success',
        amount: data.amount, // already in kobo
      };
    } catch {
      return null;
    }
  }

  /**
   * Refund a Paystack transaction by its reference.
   * Docs: https://paystack.com/docs/api/refund/#create
   */
  async refundPayment(
    reference: string,
    amountInSmallestUnit?: number,
  ): Promise<{ success: boolean; message: string }> {
    try {
      await this.post<unknown>('/refund', {
        transaction: reference,
        ...(amountInSmallestUnit !== undefined && {
          amount: amountInSmallestUnit,
        }),
      });
      return { success: true, message: 'Paystack refund initiated' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, message };
    }
  }
}
