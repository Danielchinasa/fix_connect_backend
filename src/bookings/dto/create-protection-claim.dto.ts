import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateProtectionClaimDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(5, {
    message:
      'Please provide at least 5 characters explaining the protection claim',
  })
  @MaxLength(2000)
  reason!: string;
}
