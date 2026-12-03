import {
  IsBoolean,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  MinLength,
} from 'class-validator';

// All fields are optional — PATCH only updates what you send.
export class UpdateArtisanProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(10)
  bio?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  specialty?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  startingPrice?: number;

  @IsOptional()
  @IsString()
  @MinLength(2)
  location?: string;

  @IsOptional()
  @IsString()
  responseTime?: string;

  // Artisans can toggle their online/available status from the app
  @IsOptional()
  @IsBoolean()
  isOnline?: boolean;

  // Weekly availability schedule e.g. { "Monday": "9am-5pm", "Sunday": null }
  @IsOptional()
  @IsObject()
  weeklySchedule?: Record<string, string | null>;
}
