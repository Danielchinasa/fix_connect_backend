import { IsIn, IsOptional, IsString } from 'class-validator';

export class InitiatePaymentDto {
  /**
   * Currency code. Only NGN is supported (via Paystack or Flutterwave).
   */
  @IsString()
  @IsIn(['NGN'], {
    message: 'currency must be NGN',
  })
  currency: string;

  /**
   * Which NGN gateway to use. Defaults to PAYSTACK.
   * Pass FLUTTERWAVE to use Flutterwave Standard checkout instead.
   */
  @IsOptional()
  @IsString()
  @IsIn(['PAYSTACK', 'FLUTTERWAVE'], {
    message: 'gateway must be PAYSTACK or FLUTTERWAVE',
  })
  gateway?: 'PAYSTACK' | 'FLUTTERWAVE';

  /**
   * Deep-link / HTTPS URL the gateway redirects to after the customer pays.
   * Flutter apps typically pass a custom scheme: e.g. fixconnect://payment/callback
   * If omitted, the callback URL configured in the gateway dashboard is used.
   */
  @IsOptional()
  @IsString()
  callbackUrl?: string;
}
