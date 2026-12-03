import { IsOptional, IsString, Matches, MinLength } from 'class-validator';

export class UpsertPayoutAccountDto {
  @IsString()
  @MinLength(2)
  bankName!: string;

  @IsString()
  @Matches(/^\d{10}$/, {
    message: 'accountNumber must be a 10-digit NUBAN account number',
  })
  accountNumber!: string;

  @IsString()
  @MinLength(2)
  accountName!: string;

  @IsOptional()
  @IsString()
  bankCode?: string;
}
