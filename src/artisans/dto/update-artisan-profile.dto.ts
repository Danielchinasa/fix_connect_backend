import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  MinLength,
} from 'class-validator';
import {
  MAX_ARTISAN_CATEGORIES,
  MIN_ARTISAN_CATEGORIES,
} from '../artisans.constants';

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

  // Replace the artisan's offered service categories (1 to 3 services)
  @IsOptional()
  @IsArray()
  @ArrayMinSize(MIN_ARTISAN_CATEGORIES, {
    message: `An artisan must provide at least ${MIN_ARTISAN_CATEGORIES} service`,
  })
  @ArrayMaxSize(MAX_ARTISAN_CATEGORIES, {
    message: `An artisan can provide at most ${MAX_ARTISAN_CATEGORIES} services`,
  })
  @ArrayUnique({ message: 'Duplicate service category IDs are not allowed' })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  categoryIds?: string[];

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
