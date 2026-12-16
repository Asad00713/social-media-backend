import { IsInt, IsObject, ValidateIf } from 'class-validator';

/**
 * `POST /:id/edit` (spec 5.6.3). `spec` is shape-checked in the service with
 * `checkSpecShape` (class-validator cannot express the spec's unions), the
 * way drafts are. `ttlSeconds` is required: a number, or `null` to send none
 * (a `null` never clears Meta's value).
 */
export class EditTemplateDto {
  @IsObject()
  spec!: object;

  @ValidateIf((o: EditTemplateDto) => o.ttlSeconds !== null)
  @IsInt()
  ttlSeconds!: number | null;
}
