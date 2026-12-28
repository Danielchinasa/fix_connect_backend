// ─── Payment Gateway Interface ────────────────────────────────────────────────
// Flutterwave gateway contract used by PaymentsService, ArtisansService,
// and BankAccountsService.

export const FLUTTERWAVE_GATEWAY = 'FLUTTERWAVE_GATEWAY';

// ─── Input / Output shapes ────────────────────────────────────────────────────

export interface GatewayInitiateParams {
  /** Amount in the gateway's smallest unit (kobo for NGN) */
  amount: number;
  currency: string;
  /** Unique reference string generated per payment; used to reconcile webhooks */
  reference: string;
  customerEmail: string;
  /** Stored as metadata so the webhook can map the event back to a booking */
  bookingId: string;
  /** Optional redirect URL after the customer completes payment in the WebView */
  callbackUrl?: string;
}

export interface GatewayInitiateResult {
  /** URL to redirect the customer to complete payment */
  paymentUrl: string;
  /** The gateway's transaction reference (tx_ref) used for reconciliation */
  gatewayReference: string;
  accessCode?: string;
  ussdCode?: string;
  bankTransferBankName?: string;
  bankTransferAccount?: string;
}

export interface GatewayDisburseParams {
  /** Amount to send in smallest unit (kobo for NGN) */
  amount: number;
  currency: string;
  /** Flutterwave composite recipient key: "bankCode::accountNumber" */
  recipientCode: string;
  /** Unique reference for this transfer */
  reference: string;
  bookingId: string;
}

export interface GatewayDisburseResult {
  success: boolean;
  /** Gateway transfer ID for audit logs */
  transferCode?: string;
  message: string;
}

// ─── Interface ────────────────────────────────────────────────────────────────

export interface PaymentGatewayInterface {
  initiatePayment(
    params: GatewayInitiateParams,
  ): Promise<GatewayInitiateResult>;

  verifyWebhookSignature(payload: Buffer | string, signature: string): boolean;

  parseWebhookEvent(payload: Buffer | string): {
    event: string;
    reference: string;
    amount: number;
  };

  disburseToArtisan(
    params: GatewayDisburseParams,
  ): Promise<GatewayDisburseResult>;

  createRecipient(params: {
    name: string;
    accountNumber: string;
    bankCode: string;
    currency: string;
  }): Promise<{ recipientCode: string }>;

  verifyBankAccount(params: {
    accountNumber: string;
    bankCode: string;
  }): Promise<{ accountName: string }>;

  verifyTransaction(
    reference: string,
  ): Promise<{ paid: boolean; amount: number } | null>;

  refundPayment?(
    reference: string,
    amountInSmallestUnit?: number,
  ): Promise<{ success: boolean; message: string }>;
}
