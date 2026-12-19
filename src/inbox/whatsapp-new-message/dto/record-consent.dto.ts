import { Equals, IsInt, IsString, MaxLength, Min } from 'class-validator';

/** The sender confirming the person agreed to WhatsApp messages. */
export class RecordConsentDto {
  @IsInt()
  @Min(1)
  channelId!: number;

  @IsString()
  @MaxLength(32)
  phone!: string;

  // Only `true` is accepted: there is no way to record a "no".
  @Equals(true)
  agreed!: true;
}
