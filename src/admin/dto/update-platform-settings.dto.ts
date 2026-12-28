import { IsBoolean, IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

export class UpdatePlatformSettingsDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(50)
  commissionPercent?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000)
  minWithdrawalAmount?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  autoReleaseHours?: number;

  @IsOptional()
  @IsBoolean()
  maintenanceMode?: boolean;
}
