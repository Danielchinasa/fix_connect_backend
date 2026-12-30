import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsString,
} from 'class-validator';
import {
  MAX_ARTISAN_CATEGORIES,
  MIN_ARTISAN_CATEGORIES,
} from '../artisans.constants';

export class SetCategoriesDto {
  // The full list of service category IDs this artisan offers (1 to 3 services).
  // Sending this REPLACES the previous list entirely (not additive).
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
  categoryIds!: string[];
}
