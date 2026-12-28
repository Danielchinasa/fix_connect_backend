import { IsBoolean, IsOptional } from 'class-validator';

export class AcceptQuoteDto {
  @IsOptional()
  @IsBoolean()
  customerProvidesMaterials?: boolean;
}
