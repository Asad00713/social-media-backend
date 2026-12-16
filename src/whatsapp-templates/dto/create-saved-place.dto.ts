import { Transform, type TransformFnParams } from 'class-transformer';
import {
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** The column width of `whatsapp_saved_places.name` / `address`. */
export const SAVED_PLACE_TEXT_MAX = 1024;

/** Surrounding spaces never count toward the 1–1024 characters. */
function trimTransform({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

/**
 * `POST /saved-places` (spec 5.13 "Saved places"): a place for a location
 * header. Matches the FE's `NewSavedPlace` (FE-1's `SavedPlace` without `id`).
 */
export class CreateSavedPlaceDto {
  @Transform(trimTransform)
  @IsString()
  @MinLength(1)
  @MaxLength(SAVED_PLACE_TEXT_MAX)
  name!: string;

  @Transform(trimTransform)
  @IsString()
  @MinLength(1)
  @MaxLength(SAVED_PLACE_TEXT_MAX)
  address!: string;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  latitude!: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  longitude!: number;
}
