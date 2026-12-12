import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  COMPOSER_PLATFORMS,
  type ComposerPlatform,
} from '../lib/composer-assist';
import {
  ACCOUNT_KINDS,
  AI_WRITE_PLATFORMS,
  CAPTION_SURFACES,
  type AccountKind,
  type AiPlatform,
  type CaptionSurface,
} from '../skills/skill-types';

/** The longest caption any channel takes is 5000 (YouTube's description). */
const MAX_CAPTION = 5000;
/**
 * A channel's own limit. Facebook's is 63,206 and a Mastodon instance's can
 * be larger, so the old 10,000 refused real limits (QA #5: Fit failed for a
 * channel set that included Facebook).
 */
const MAX_LIMIT = 100_000;
const MAX_INSTRUCTION = 2000;
const MAX_CHANNELS = 12;

export class ComposerFinishDto {
  @IsString()
  @MinLength(10)
  @MaxLength(MAX_CAPTION)
  caption: string;

  @IsOptional()
  @IsIn(COMPOSER_PLATFORMS)
  platform?: ComposerPlatform;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_LIMIT)
  maxChars?: number;
}

export class FitChannelDto {
  @IsIn(COMPOSER_PLATFORMS)
  platform: ComposerPlatform;

  @IsInt()
  @Min(1)
  @Max(MAX_LIMIT)
  maxChars: number;
}

export class ComposerFitChannelsDto {
  @IsString()
  @MinLength(10)
  @MaxLength(MAX_CAPTION)
  caption: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => FitChannelDto)
  channels: FitChannelDto[];
}

export class ComposerLinkDto {
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  url: string;

  @IsOptional()
  @IsIn(COMPOSER_PLATFORMS)
  platform?: ComposerPlatform;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_LIMIT)
  maxChars?: number;
}

export class ComposerFillBlanksDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_CAPTION)
  caption: string;

  /** The `{{name}}` keys still open in the caption. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @Matches(/^[A-Za-z0-9_-]{1,40}$/, { each: true })
  blanks: string[];
}

export class WriteChannelDto {
  /** The client's id for the channel, echoed back unchanged. */
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  key: string;

  @IsIn(AI_WRITE_PLATFORMS, {
    message: ({ value }) =>
      value === 'google_business'
        ? 'Google Business Profile is not available for AI writing yet.'
        : `platform must be one of: ${AI_WRITE_PLATFORMS.join(', ')}`,
  })
  platform: AiPlatform;

  @IsOptional()
  @IsIn(CAPTION_SURFACES)
  surface?: CaptionSurface;

  @IsOptional()
  @IsIn(ACCOUNT_KINDS)
  accountKind?: AccountKind;

  /** The channel's real body limit, when the client knows it. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_LIMIT)
  maxChars?: number;
}

export class ComposerWriteDto {
  /** What the person typed. */
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_INSTRUCTION)
  @Matches(/\S/, { message: 'instruction must not be blank' })
  instruction: string;

  /** The shared caption already in the composer: context, may be empty. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CAPTION)
  draft?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_CHANNELS)
  @ArrayUnique((c: WriteChannelDto) => c?.key, {
    message: 'each channel key must be unique',
  })
  @ValidateNested({ each: true })
  @Type(() => WriteChannelDto)
  channels: WriteChannelDto[];

  @IsOptional()
  @IsIn(['auto', 'off'])
  improve?: 'auto' | 'off';
}
