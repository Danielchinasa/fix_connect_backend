import { IsIn, IsOptional, IsString } from 'class-validator';

export class ResolveProtectionClaimDto {
  @IsString()
  @IsIn(['APPROVE', 'REJECT'], {
    message: 'decision must be APPROVE or REJECT',
  })
  decision!: 'APPROVE' | 'REJECT';

  @IsOptional()
  @IsString()
  reason?: string;
}
