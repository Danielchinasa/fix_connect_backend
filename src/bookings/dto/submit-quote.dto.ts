import {
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

// The artisan uses this DTO to propose their itemized quote (labor + optional materials
// deposit) for a PENDING booking. Backwards-compatible when only `quotedAmount` is sent.
export class SubmitQuoteDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  quotedAmount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  laborAmount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  materialsAmount?: number;

  @IsOptional()
  @IsBoolean()
  requiresMaterialDeposit?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  materialsDescription?: string;

  @IsOptional()
  @IsBoolean()
  allowCustomerMaterials?: boolean;
}
