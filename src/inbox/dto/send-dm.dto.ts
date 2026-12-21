import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { SendOptionsDto } from './send-options.dto';
import type { ContactCard, SharedLocation } from '../lib/dm-card';
import { PHONE_DIGITS_MAX, PHONE_DIGITS_MIN } from '../lib/dm-cards';

/**
 * A phone: an optional '+', then digits with spaces, brackets and dashes
 * between them, and as many digits as the stored card's reader keeps, so a
 * sent card is never shown without its number.
 */
const PHONE_PATTERN = new RegExp(
  `^\\+?(?:[ ()-]*\\d){${PHONE_DIGITS_MIN},${PHONE_DIGITS_MAX}}[ ()-]*$`,
);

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

/** A contact card to send (WhatsApp and Telegram). */
export class ContactCardDto {
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'name must not be blank' })
  name: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @Length(3, 32, { each: true })
  @Matches(PHONE_PATTERN, {
    each: true,
    message: `each phone must have ${PHONE_DIGITS_MIN} to ${PHONE_DIGITS_MAX} digits`,
  })
  phones: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsEmail({}, { each: true })
  emails?: string[];
}

/** A point on the map to send (WhatsApp and Telegram). */
export class SharedLocationDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string | null;
}

/** A card goes alone: never a contact AND a location, never with files. */
@ValidatorConstraint({ name: 'dmCardAlone', async: false })
export class DmCardAloneConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const o = args.object as SendDmDto;
    const hasContact = o.contact != null;
    const hasLocation = o.location != null;
    if (hasContact && hasLocation) return false;
    return !(Array.isArray(o.attachments) && o.attachments.length > 0);
  }
  defaultMessage(): string {
    return 'Send a contact card or a location on its own: not both, and not with attachments';
  }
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

  /** Send this contact card instead of text (text may then be ''). */
  @IsOptional()
  @Validate(DmCardAloneConstraint)
  @ValidateNested()
  @Type(() => ContactCardDto)
  contact?: ContactCardDto;

  /** Send this location instead of text (text may then be ''). */
  @IsOptional()
  @Validate(DmCardAloneConstraint)
  @ValidateNested()
  @Type(() => SharedLocationDto)
  location?: SharedLocationDto;
}

/**
 * The send options a card body carries, in the stored shape: trimmed, with
 * `emails` always a list and a missing name / address as null.
 */
export function toCardOptions(dto: Pick<SendDmDto, 'contact' | 'location'>): {
  contact?: ContactCard;
  location?: SharedLocation;
} {
  if (dto.contact != null) {
    return {
      contact: {
        name: dto.contact.name.trim(),
        phones: dto.contact.phones.map((p) => p.trim()),
        emails: (dto.contact.emails ?? []).map((e) => e.trim()),
      },
    };
  }
  if (dto.location != null) {
    return {
      location: {
        latitude: dto.location.latitude,
        longitude: dto.location.longitude,
        name: dto.location.name?.trim() || null,
        address: dto.location.address?.trim() || null,
      },
    };
  }
  return {};
}
