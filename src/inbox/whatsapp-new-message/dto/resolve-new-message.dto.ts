import { IsInt, IsString, MaxLength, Min } from 'class-validator';

/** The channel to send from and the number typed into the New message box. */
export class ResolveNewMessageDto {
  @IsInt()
  @Min(1)
  channelId!: number;

  // The number as typed; the service normalises it. Capped well above any E.164
  // number so a pasted blob is refused here, not parsed.
  @IsString()
  @MaxLength(32)
  phone!: string;
}
