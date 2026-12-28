// ─── Gateways Module ──────────────────────────────────────────────────────────
// Provides and exports the Flutterwave payment gateway implementation.

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FLUTTERWAVE_GATEWAY } from './payment-gateway.interface';
import { FlutterwaveGatewayService } from './flutterwave.gateway';

@Module({
  imports: [ConfigModule],
  providers: [
    { provide: FLUTTERWAVE_GATEWAY, useClass: FlutterwaveGatewayService },
  ],
  exports: [FLUTTERWAVE_GATEWAY],
})
export class GatewaysModule {}
