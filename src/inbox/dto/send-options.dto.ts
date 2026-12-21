import { IsBoolean, IsISO8601, IsOptional } from 'class-validator';
import type { SendOptions } from '../inbox.service';

/** Body fields every send route accepts besides its content (additive). */
export class SendOptionsDto {
  /** @deprecated accepted and ignored until FE Part 3 is live (Done removed, 0111). */
  @IsOptional()
  @IsBoolean()
  markDone?: boolean;

  /** When the sender started typing; a teammate's reply after it is a collision. */
  @IsOptional()
  @IsISO8601()
  typingStartedAt?: string;

  /** "Send mine too": skip the collision check. */
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

/** Only the keys the client sent. `markDone` is never copied: a send changes no status. */
export function toSendOptions(
  dto: Pick<SendOptionsDto, 'markDone' | 'typingStartedAt' | 'force'> & {
    /** Only the DM send body has it (SendDmDto). */
    replyToItemId?: string | null;
  },
): SendOptions {
  const opts: SendOptions = {};
  // `!= null`: an explicit JSON null passes @IsOptional and must mean "not
  // sent", never new Date(null) (the epoch, which would collide with everything).
  if (dto.typingStartedAt != null) {
    opts.typingStartedAt = new Date(dto.typingStartedAt);
  }
  if (dto.force != null) opts.force = dto.force;
  if (dto.replyToItemId != null) opts.replyToItemId = dto.replyToItemId;
  return opts;
}
