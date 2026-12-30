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
  ValidateIf,
} from 'class-validator';
import {
  MAX_ARTISAN_CATEGORIES,
  MIN_ARTISAN_CATEGORIES,
} from '../artisans.constants';

export class CreateArtisanProfileDto {
  // A short personal bio shown on the artisan's public profile card
  @IsOptional()
  @IsString()
  @MinLength(10)
  bio?: string;

  // The artisan's primary trade label (e.g. "Hair Stylist, Nail Tech").
  // Optional when categoryIds is provided — auto-derived from the selected service names.
  @ValidateIf(
    (o: CreateArtisanProfileDto) =>
      o.specialty !== undefined || !o.categoryIds?.length,
  )
  @IsString()
  @MinLength(2)
  specialty?: string;

  // Service category IDs this artisan offers (1 to 3 services)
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

  // Lowest price the artisan charges — optional in quote-based flow
  @IsOptional()
  @IsNumber()
  @Min(0)
  startingPrice?: number;

  // City or area the artisan serves (e.g. "Lagos, Lekki")
  @IsString()
  @MinLength(2)
  location!: string;

  // Human-readable response time (e.g. "Within 1 hour")
  @IsOptional()
  @IsString()
  responseTime?: string;

  // Whether the artisan is currently available for bookings
  @IsOptional()
  @IsBoolean()
  isOnline?: boolean;

  // Weekly availability schedule e.g. { "Monday": "9am-5pm", "Sunday": null }
  @IsOptional()
  @IsObject()
  weeklySchedule?: Record<string, string | null>;
}
