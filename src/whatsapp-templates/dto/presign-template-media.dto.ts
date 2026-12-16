import { IsIn, IsInt, IsString, Length, MaxLength, Min } from 'class-validator';
import type { MediaFormat } from '../whatsapp-template-limits';

const FORMATS: readonly MediaFormat[] = ['IMAGE', 'VIDEO', 'DOCUMENT'];

/**
 * `POST uploads/presign` (spec 5.7). Shape only: the type and size caps per
 * format are `MEDIA`'s, checked by `TemplateMediaService.assertAllowed` so the
 * refusal is a 422 with the file's own name in it.
 */
export class PresignTemplateMediaDto {
  @IsIn(FORMATS)
  format!: MediaFormat;

  @IsString()
  @MaxLength(255)
  contentType!: string;

  @IsInt()
  @Min(1)
  sizeBytes!: number;

  @IsString()
  @Length(1, 255)
  filename!: string;
}
