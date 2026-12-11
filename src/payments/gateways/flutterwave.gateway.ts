// ─── Flutterwave Gateway Service ──────────────────────────────────────────────
// Real implementation using the Flutterwave REST API v3.
// API docs: https://developer.flutterwave.com/docs
//
// Environment variables required:
//   FLW_SECRET_KEY        → from Flutterwave dashboard → Settings → API
//   FLW_WEBHOOK_SECRET    → from Flutterwave dashboard → Settings → Webhooks (Secret Hash)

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

const FLW_BASE = 'https://api.flutterwave.com/v3';

@Injectable()
export class FlutterwaveGatewayService implements PaymentGatewayInterface {
  private readonly logger = new Logger(FlutterwaveGatewayService.name);
  private readonly secretKey: string;
  private readonly webhookSecret: string;

  constructor(private readonly config: ConfigService) {
    this.secretKey = this.config.getOrThrow<string>('FLW_SECRET_KEY');
    this.webhookSecret = this.config.getOrThrow<string>('FLW_WEBHOOK_SECRET');
  }

  // ─── HTTP helpers ─────────────────────────────────────────────────────────

  private get authHeaders() {
    return {
      Authorization: `Bearer ${this.secretKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${FLW_BASE}${path}`, {
      method: 'POST',
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as {
      status: string;
      message: string;
      data: T;
    };
    if (json.status !== 'success') {
      throw new InternalServerErrorException(
        `Flutterwave error on ${path}: ${json.message}`,
      );
    }
    return json.data;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${FLW_BASE}${path}`, {
      method: 'GET',
      headers: this.authHeaders,
    });
    const json = (await res.json()) as {
      status: string;
      message: string;
      data: T;
    };
    if (json.status !== 'success') {
      throw new InternalServerErrorException(
        `Flutterwave error on ${path}: ${json.message}`,
      );
    }
    return json.data;
  }

  // ─── Interface implementation ─────────────────────────────────────────────

  /**
   * Initialize a Flutterwave Hosted Payment Page (Standard checkout).
   * Returns authorization_url the Flutter app opens in a WebView.
   * Docs: https://developer.flutterwave.com/docs/collecting-payments/standard
   */
  async initiatePayment(
    params: GatewayInitiateParams,
  ): Promise<GatewayInitiateResult> {
    this.logger.log(
      `Initiating Flutterwave payment | booking=${params.bookingId} | ` +
        `amount=₦${params.amount / 100} | ref=${params.reference}`,
    );

    // Flutterwave expects the amount in the base currency unit (Naira, not kobo)
    const nairaAmount = params.amount / 100;

    const data = await this.post<{ link: string }>('/payments', {
      tx_ref: params.reference,
      amount: nairaAmount,
      currency: params.currency,
      payment_options:
        params.currency === 'NGN' ? 'card,banktransfer,ussd' : 'card',
      redirect_url: params.callbackUrl ?? '',
      customer: {
        email: params.customerEmail,
      },
      meta: { bookingId: params.bookingId },
      customizations: {
        title: 'FixConnect',
        description: `Payment for booking ${params.bookingId}`,
        logo: 'https://fixconnect.app/logo.png',
      },
    });

    return {
      paymentUrl: data.link,
      // Flutterwave uses tx_ref as the reference to reconcile webhooks
      gatewayReference: params.reference,
    };
  }

  /**
   * Verify the webhook came from Flutterwave.
   * Flutterwave sends a `verif-hash` header containing the Secret Hash
   * configured in the dashboard (plain string comparison, not HMAC).
   * Docs: https://developer.flutterwave.com/docs/integration-guides/webhooks
   *
   * NOTE: The `signature` argument here carries the value of the
   * `verif-hash` header (set in the controller).
   */
  verifyWebhookSignature(
    _payload: Buffer | string,
    signature: string,
  ): boolean {
    // Constant-time comparison prevents timing attacks
    const expected = Buffer.from(this.webhookSecret);
    const received = Buffer.from(signature ?? '');
    if (expected.length !== received.length) return false;
    return crypto.timingSafeEqual(expected, received);
  }

  /**
   * Parse a Flutterwave webhook event body.
   * Flutterwave webhook shape:
   * {
   *   event: "charge.completed",
   *   data: { tx_ref, amount, currency, status }
   * }
   */
  parseWebhookEvent(payload: Buffer | string): {
    event: string;
    reference: string;
    amount: number;
  } {
    const body =
      typeof payload === 'string'
        ? (JSON.parse(payload) as Record<string, any>)
        : (JSON.parse(payload.toString()) as Record<string, any>);

    return {
      event: (body.event as string) ?? '',
      // tx_ref is the reference we generated during initiation
      reference:
        (body.data?.tx_ref as string) ?? (body.txRef as string) ?? '',
      // Flutterwave amount is already in base unit (Naira); convert to kobo to
      // stay consistent with how we store amounts (multiply × 100)
      amount: Math.round(((body.data?.amount as number) ?? 0) * 100),
    };
  }

  /**
   * Disburse funds to an artisan via Flutterwave Transfer.
   * Docs: https://developer.flutterwave.com/docs/making-payments/transfers
   */
  async disburseToArtisan(
    params: GatewayDisburseParams,
  ): Promise<GatewayDisburseResult> {
    this.logger.log(
      `Initiating Flutterwave transfer | booking=${params.bookingId} | ` +
        `amount=₦${params.amount / 100} | recipient=${params.recipientCode}`,
    );

    // recipientCode is the Flutterwave bank_code::account_number pair joined
    // by '::' when stored (set by BankAccountsService.create). We split it here.
    const [bankCode, accountNumber] = params.recipientCode.split('::');

    try {
      const data = await this.post<{
        id: number;
        reference: string;
        status: string;
      }>('/transfers', {
        account_bank: bankCode,
        account_number: accountNumber,
        amount: params.amount / 100, // Flutterwave uses Naira
        currency: params.currency,
        narration: `FixConnect payout — booking ${params.bookingId}`,
        reference: params.reference,
        debit_currency: params.currency,
      });

      return {
        success: true,
        transferCode: String(data.id),
        message: data.status,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Flutterwave transfer failed: ${message}`);
      return { success: false, message };
    }
  }

  /**
   * Create a transfer recipient (validate account + store bank details).
   * For Flutterwave, the "recipient code" is simply "bankCode::accountNumber"
   * since FLW doesn't pre-register recipients — it resolves them at transfer time.
   * We still verify the account name first.
   */
  async createRecipient(params: {
    name: string;
    accountNumber: string;
    bankCode: string;
    currency: string;
  }): Promise<{ recipientCode: string }> {
    await this.verifyBankAccount({
      accountNumber: params.accountNumber,
      bankCode: params.bankCode,
    });

    // Store as a composite key so disburseToArtisan can split it
    return { recipientCode: `${params.bankCode}::${params.accountNumber}` };
  }

  /**
   * Resolve an account number against a bank code to get the account name.
   * Docs: https://developer.flutterwave.com/docs/making-payments/resolve-account-details
   */
  async verifyBankAccount(params: {
    accountNumber: string;
    bankCode: string;
  }): Promise<{ accountName: string }> {
    const data = await this.post<{ account_name: string }>(
      '/accounts/resolve',
      {
        account_number: params.accountNumber,
        account_bank: params.bankCode,
      },
    );
    return { accountName: data.account_name };
  }

  /**
   * Verify a transaction by its tx_ref.
   * Docs: https://developer.flutterwave.com/docs/verifying-transactions
   * Returns { paid: true, amount } when the transaction is confirmed successful.
   */
  async verifyTransaction(
    reference: string,
  ): Promise<{ paid: boolean; amount: number } | null> {
    try {
      // Flutterwave verify endpoint uses tx_ref query param
      const data = await this.get<{
        status: string;
        amount: number;
        currency: string;
      }>(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      );

      return {
        paid: data.status === 'successful',
        // Convert Naira amount back to kobo for consistency with our stored amounts
        amount: Math.round(data.amount * 100),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `verifyTransaction failed for ref=${reference}: ${message}`,
      );
      return null;
    }
  }

  /**
   * Refund a Flutterwave transaction by looking up its numeric ID from tx_ref.
   * Docs: https://developer.flutterwave.com/docs/collecting-payments/refunds
   */
  async refundPayment(
    reference: string,
    amountInSmallestUnit?: number,
  ): Promise<{ success: boolean; message: string }> {
    try {
      const tx = await this.get<{ id: number; amount: number }>(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      );
      const nairaAmount =
        amountInSmallestUnit !== undefined
          ? amountInSmallestUnit / 100
          : tx.amount;
      await this.post<unknown>(`/transactions/${tx.id}/refund`, {
        amount: nairaAmount,
      });
      return { success: true, message: 'Flutterwave refund initiated' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, message };
    }
  }
}
