import { IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export enum GoogleAuthRole {
  CUSTOMER = 'CUSTOMER',
  ARTISAN = 'ARTISAN',
}

export class GoogleAuthDto {
  @IsString()
  @IsNotEmpty({ message: 'Google ID token is required' })
  idToken!: string;

  // Defaults to CUSTOMER when omitted for new accounts; ADMIN is never allowed here.
  @IsOptional()
  @IsEnum(GoogleAuthRole, {
    message: 'role must be either CUSTOMER or ARTISAN',
  })
  role?: GoogleAuthRole;
}
