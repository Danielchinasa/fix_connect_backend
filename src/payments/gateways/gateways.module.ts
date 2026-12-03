// ─── Gateways Module ──────────────────────────────────────────────────────────
// A shared module that provides and exports all payment gateway implementations.
// Both PaymentsModule and BankAccountsModule import this.
// When you have real keys, the gateways pick them up automatically via ConfigService.

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import {
  FLUTTERWAVE_GATEWAY,
  PAYSTACK_GATEWAY,
  STRIPE_GATEWAY,
} from './payment-gateway.interface';
import { FlutterwaveGatewayService } from './flutterwave.gateway';
import { PaystackGatewayService } from './paystack.gateway';
import { StripeGatewayService } from './stripe.gateway';

@Module({
  imports: [ConfigModule],
  providers: [
    { provide: PAYSTACK_GATEWAY, useClass: PaystackGatewayService },
    { provide: STRIPE_GATEWAY, useClass: StripeGatewayService },
    { provide: FLUTTERWAVE_GATEWAY, useClass: FlutterwaveGatewayService },
  ],
  exports: [PAYSTACK_GATEWAY, STRIPE_GATEWAY, FLUTTERWAVE_GATEWAY],
})
export class GatewaysModule {}
