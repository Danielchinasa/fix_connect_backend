import { IsNumber, Min } from 'class-validator';

// The artisan uses this DTO to propose their price for a PENDING booking.
// Once submitted, the booking moves to QUOTE_SENT and the customer is notified.
export class SubmitQuoteDto {
  @IsNumber()
  @Min(0)
  quotedAmount!: number;
}
