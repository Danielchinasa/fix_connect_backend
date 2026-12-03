import { IsOptional, IsString } from 'class-validator';

export class CompleteBookingDto {
  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsString()
  reason?: string;
}
