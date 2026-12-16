import { IsInt, Min } from 'class-validator';

/**
 * `POST /drafts/:id/submit` (spec 5.6.2). `draftVersion` is the version the
 * builder shows: a newer save by someone else is `409 DRAFT_CHANGED`.
 */
export class SubmitDraftDto {
  @IsInt()
  @Min(0)
  draftVersion!: number;
}
