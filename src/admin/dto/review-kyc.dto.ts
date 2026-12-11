import { IsIn, IsOptional, IsString } from 'class-validator';

export class ReviewKycDto {
  @IsString()
  @IsIn(['VERIFIED', 'REJECTED'], {
    message: 'status must be VERIFIED or REJECTED',
  })
  status: 'VERIFIED' | 'REJECTED';

  @IsOptional()
  @IsString()
  rejectionReason?: string;
}
