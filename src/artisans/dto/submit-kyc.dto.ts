import { IsNotEmpty, IsString } from 'class-validator';

export class SubmitKycDto {
  @IsString()
  @IsNotEmpty()
  idType!: string;
}
