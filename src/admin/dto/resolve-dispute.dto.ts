import { IsIn, IsOptional, IsString } from 'class-validator';

export class ResolveDisputeDto {
  @IsString()
  @IsIn(['RELEASE_TO_ARTISAN', 'REFUND_CUSTOMER'], {
    message: 'resolution must be RELEASE_TO_ARTISAN or REFUND_CUSTOMER',
  })
  resolution: 'RELEASE_TO_ARTISAN' | 'REFUND_CUSTOMER';

  @IsOptional()
  @IsString()
  reason?: string;
}
