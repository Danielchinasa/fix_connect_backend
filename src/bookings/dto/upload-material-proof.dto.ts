import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UploadMaterialProofDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
