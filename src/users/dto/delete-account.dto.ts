import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteAccountDto {
  // Required when the account has a password (hasPassword === true)
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;

  // Option A (recommended) for Google-only accounts (hasPassword === false):
  // Fresh Google ID token re-verified against the authenticated user.
  @IsOptional()
  @IsString()
  googleIdToken?: string;

  // Option B (fallback) for Google-only accounts (hasPassword === false):
  // Explicit confirmation text "DELETE".
  @IsOptional()
  @IsString()
  @MaxLength(32)
  confirmation?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
