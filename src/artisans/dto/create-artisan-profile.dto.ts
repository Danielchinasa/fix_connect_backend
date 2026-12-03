import {
  IsBoolean,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  MinLength,
} from 'class-validator';

export class CreateArtisanProfileDto {
  // A short personal bio shown on the artisan's public profile card
  @IsOptional()
  @IsString()
  @MinLength(10)
  bio?: string;

  // The artisan's primary trade (e.g. "Plumber", "Electrician")
  @IsString()
  @MinLength(2)
  specialty!: string;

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
