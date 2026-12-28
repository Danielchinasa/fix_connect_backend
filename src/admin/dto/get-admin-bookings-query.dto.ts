import { IsEnum, IsIn, IsOptional } from 'class-validator';
import { BookingStatus, PaymentStatus } from '@prisma/client';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export const ADMIN_BOOKING_GROUPS = [
  'RUNNING',
  'PENDING_QUOTES',
  'DISPUTED',
  'CLOSED',
] as const;

export type AdminBookingGroup = (typeof ADMIN_BOOKING_GROUPS)[number];

export class GetAdminBookingsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(ADMIN_BOOKING_GROUPS)
  group?: AdminBookingGroup;

  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;
}
