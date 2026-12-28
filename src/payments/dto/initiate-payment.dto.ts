import { IsIn, IsOptional, IsString } from 'class-validator';

export class InitiatePaymentDto {
  /**
   * Currency code. Only NGN is supported (via Flutterwave).
   */
  @IsString()
  @IsIn(['NGN'], {
    message: 'currency must be NGN',
  })
  currency: string;

  /**
   * Payment gateway. Always FLUTTERWAVE.
   */
  @IsOptional()
  @IsString()
  @IsIn(['FLUTTERWAVE'], {
    message: 'gateway must be FLUTTERWAVE',
  })
  gateway?: 'FLUTTERWAVE';

  /**
   * Deep-link / HTTPS URL Flutterwave redirects to after the customer pays.
   */
  @IsOptional()
  @IsString()
  callbackUrl?: string;
}
