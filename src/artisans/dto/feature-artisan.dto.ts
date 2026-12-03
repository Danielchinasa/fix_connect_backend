import { IsInt, IsOptional, Min } from 'class-validator';

export class FeatureArtisanDto {
  // Number of days to feature the artisan.
  // 0 = remove featured status.
  // Omit (null) = feature indefinitely with no expiry date.
  @IsOptional()
  @IsInt()
  @Min(0)
  days?: number;
}
