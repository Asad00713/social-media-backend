import { Transform } from 'class-transformer';
import { IsString, Length } from 'class-validator';

export const REJECTION_REASON_MAX = 500;

/**
 * Trimmed before it is measured: a reason of spaces is no reason, and the
 * author reads it back verbatim. newRejection() stores what it is given, so
 * this DTO is the only place the text is checked.
 */
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Body for `POST .../drafts/:draftId/approval/reject`. */
export class RejectApprovalDto {
  @Transform(trim)
  @IsString()
  @Length(1, REJECTION_REASON_MAX)
  reason!: string;
}
