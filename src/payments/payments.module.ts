// ─── Payments Module ──────────────────────────────────────────────────────────

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EmailModule } from '../email/email.module';
import { GatewaysModule } from './gateways/gateways.module';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';

@Module({
  imports: [
    ConfigModule, // needed for ConfigService (commission %)
    EmailModule, // needed for EmailService (payment confirmation emails)
    GatewaysModule, // provides PAYSTACK_GATEWAY and FLUTTERWAVE_GATEWAY tokens
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService],
  // Export PaymentsService so BookingsModule can call releaseToArtisan()
  exports: [PaymentsService],
})
export class PaymentsModule {}
