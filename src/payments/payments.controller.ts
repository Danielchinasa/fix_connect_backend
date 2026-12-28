// ─── Payments Controller ──────────────────────────────────────────────────────
// Routes:
//   POST   /payments/initiate/:bookingId    → customer initiates Flutterwave payment
//   GET    /payments/resolve-account        → resolve Nigerian bank account via Flutterwave
//   GET    /payments/booking/:bookingId     → check payment status
//   POST   /payments/webhook                → Flutterwave webhook (NO JWT auth)
//   POST   /payments/webhook/flutterwave    → Flutterwave webhook alias (NO JWT auth)

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PaymentsService } from './payments.service';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  // ─── Authenticated Routes ─────────────────────────────────────────────────

  /**
   * POST /payments/initiate/:bookingId
   * Customer calls this to start a Flutterwave payment session for their booking.
   */
  @Throttle({
    short: { limit: 2, ttl: 1000 },
    medium: { limit: 15, ttl: 60000 },
  })
  @Post('initiate/:bookingId')
  @UseGuards(JwtAuthGuard)
  initiate(
    @CurrentUser('sub') userId: string,
    @Param('bookingId') bookingId: string,
    @Body() dto: InitiatePaymentDto,
  ) {
    return this.paymentsService.initiate(userId, bookingId, dto);
  }

  /**
   * GET /payments/resolve-account?bankCode=058&accountNumber=0123456789
   * Resolve a bank account number to its account holder name via Flutterwave.
   */
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 20, ttl: 60000 },
  })
  @Get('resolve-account')
  @UseGuards(JwtAuthGuard)
  resolveAccount(
    @Query('bankCode') bankCode: string,
    @Query('accountNumber') accountNumber: string,
  ) {
    return this.paymentsService.resolveAccount(bankCode, accountNumber);
  }

  /**
   * GET /payments/booking/:bookingId
   * Get the current payment status and details for a booking.
   */
  @Get('booking/:bookingId')
  @UseGuards(JwtAuthGuard)
  getStatus(
    @CurrentUser('sub') userId: string,
    @Param('bookingId') bookingId: string,
  ) {
    return this.paymentsService.getStatus(userId, bookingId);
  }

  // ─── Webhook Routes (No JWT Auth) ─────────────────────────────────────────

  /**
   * POST /payments/webhook
   * Flutterwave calls this when a charge/transfer event occurs.
   * Verified via `verif-hash` header against FLW_WEBHOOK_SECRET.
   */
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(@Req() req: RawBodyRequest<Request>) {
    const payload: string = req.rawBody?.toString() ?? JSON.stringify(req.body);
    const signature = (req.headers['verif-hash'] as string) ?? '';

    await this.paymentsService.handleFlutterwaveWebhook(payload, signature);
    return { received: true };
  }

  /**
   * POST /payments/webhook/flutterwave
   * Alias for Flutterwave webhook events.
   */
  @SkipThrottle()
  @Post('webhook/flutterwave')
  @HttpCode(HttpStatus.OK)
  async handleFlutterwaveWebhook(@Req() req: RawBodyRequest<Request>) {
    const payload: string = req.rawBody?.toString() ?? JSON.stringify(req.body);
    const signature = (req.headers['verif-hash'] as string) ?? '';

    await this.paymentsService.handleFlutterwaveWebhook(payload, signature);
    return { received: true };
  }
}
