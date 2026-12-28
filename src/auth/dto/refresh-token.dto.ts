import { IsOptional, IsString, MinLength } from 'class-validator';

export class RefreshTokenDto {
  // Optional for web clients that authenticate refresh/logout via HttpOnly cookie.
  // Mobile clients continue sending refreshToken in the JSON body.
  @IsOptional()
  @IsString()
  @MinLength(10)
  refreshToken?: string;
}
