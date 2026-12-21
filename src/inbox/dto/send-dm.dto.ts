import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SendOptionsDto } from './send-options.dto';

export const DM_ATTACHMENT_KINDS = [
  'image',
  'voice',
  'audio',
  'video',
  'file',
] as const;
export type DmAttachmentKindDto = (typeof DM_ATTACHMENT_KINDS)[number];

export class DmAttachmentDto {
  @IsEnum(DM_ATTACHMENT_KINDS)
  kind: DmAttachmentKindDto;

  @IsString()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2000)
  url: string;

  @IsString()
  @MaxLength(255)
  contentType: string;

  /**
   * Accepted and ignored. The Inbox builds every attachment with the same
   * shape it reads back (`thumbnailUrl` included) and sends it as is; without
   * this field forbidNonWhitelisted made every attachment send a 400.
   */
  @IsOptional()
  @IsString()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2000)
  thumbnailUrl?: string | null;

  /** The file's original name. The R2 key is not something to show anyone. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string | null;

  /** Bytes, as uploaded. */
  @IsOptional()
  @IsInt()
  @Min(0)
  size?: number | null;
}

export class SendDmDto extends SendOptionsDto {
  @IsString()
  @MaxLength(10000)
  text: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DmAttachmentDto)
  attachments?: DmAttachmentDto[];

  /**
   * Our inbox_items id of the message this DM answers. A retry of a failed
   * send sends the same body, so it carries the same target.
   */
  @IsOptional()
  @IsUUID()
  replyToItemId?: string | null;
}
