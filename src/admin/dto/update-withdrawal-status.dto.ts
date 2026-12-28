import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateWithdrawalStatusDto {
  @IsString()
  @IsIn(['PROCESSING', 'COMPLETED', 'FAILED'], {
    message: 'status must be PROCESSING, COMPLETED, or FAILED',
  })
  status!: 'PROCESSING' | 'COMPLETED' | 'FAILED';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  failureReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;
}
