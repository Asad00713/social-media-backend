import {
  IsString,
  IsOptional,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsObject,
  Matches,
  ValidateIf,
  ValidateNested,
  ArrayNotEmpty,
  ArrayMaxSize,
  IsUUID,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CAMPAIGN_STATUSES } from '../../drizzle/schema/campaigns.schema';
import type { ChannelDayContentJson } from '../../drizzle/schema/campaigns.schema';

// =============================================================================
// Write DTOs
// =============================================================================

/**
 * A campaign writes its days from one template; evergreen campaigns rotate a
 * handful. The cap is here so an unbounded array cannot be posted into a jsonb
 * column — it is not a product limit anybody is expected to reach.
 */
export const MAX_LIBRARY_TEMPLATES = 20;

/** Bounds how many posts one create call can add, not a product limit. */
export const MAX_CAMPAIGN_CHANNELS = 50;

export class CreateSimpleCampaignDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsDateString()
  startDate: string; // yyyy-MM-dd

  @IsDateString()
  endDate: string; // yyyy-MM-dd

  @IsString()
  timezone: string;

  @Matches(/^\d{2}:\d{2}$/, {
    message: 'defaultTime must be in HH:mm format',
  })
  defaultTime: string;

  @IsBoolean()
  skipWeekends: boolean;

  /** Channels to post to: each gets an empty post on every posting day. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CAMPAIGN_CHANNELS)
  @Matches(/^\d{1,15}$/, {
    each: true,
    message: 'each channelId must be a channel id',
  })
  channelIds?: string[];
}

export class CreateDripCampaignDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsDateString()
  startDate: string; // yyyy-MM-dd

  @IsDateString()
  endDate: string; // yyyy-MM-dd — REQUIRED in v1 (finite materialization)

  @IsString()
  timezone: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekdays: number[]; // 0=Sun … 6=Sat

  @IsArray()
  @ArrayNotEmpty()
  @Matches(/^\d{2}:\d{2}$/, { each: true, message: 'each time must be HH:mm' })
  times: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  maxPostCount?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  blackoutDates?: string[];
}

export class UpdateCampaignDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  channelIds?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  platforms?: string[];

  @IsOptional()
  @IsString()
  contentSource?: string;

  @IsOptional()
  @IsObject()
  aiConfig?: Record<string, unknown> | null;

  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, {
    message: 'scheduleDefaultTime must be in HH:mm format',
  })
  scheduleDefaultTime?: string;

  @IsOptional()
  @IsBoolean()
  skipWeekends?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  blackoutDates?: string[];

  /** Simple campaigns: the first and last day. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'startDate must be yyyy-MM-dd' })
  startDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'endDate must be yyyy-MM-dd' })
  endDate?: string;

  /**
   * The Library templates this campaign's days are written from.
   *
   * Real input, not a derived cache like `channelIds`/`platforms` — the
   * builder's fill-in table reads the blanks out of the referenced template's
   * own wording, so this is the only thing that tells it which wording to
   * read. Each id is checked against the caller's workspace in the service:
   * the id picks the text the campaign will publish, so an id from another
   * workspace would otherwise be fetchable through the campaign.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LIBRARY_TEMPLATES)
  @IsUUID('4', { each: true })
  libraryTemplateIds?: string[];
}

// =============================================================================
// Query DTOs
// =============================================================================

const LIST_STATUS_VALUES = [...CAMPAIGN_STATUSES, 'all'] as const;

export class ListCampaignsQueryDto {
  @IsOptional()
  @IsEnum(LIST_STATUS_VALUES)
  status?: (typeof LIST_STATUS_VALUES)[number];

  @IsOptional()
  @IsString()
  search?: string;
}

// =============================================================================
// Day DTOs
// =============================================================================

export class AddDayDto {
  @IsDateString()
  date: string;
}

export class DuplicateDayDto {
  /** The day the copy goes on: one with no posts yet. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be yyyy-MM-dd' })
  date: string;
}

export class SetDaySkipDto {
  @IsBoolean()
  skip: boolean;
}

// =============================================================================
// Event (slot) DTOs
// =============================================================================

export class AddEventDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;

  @IsOptional()
  @IsString()
  postType?: string;

  @IsOptional()
  @IsString()
  platform?: string;

  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'time must be HH:mm' })
  time?: string;
}

export class UpdateEventDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;

  @IsObject()
  patch: Partial<ChannelDayContentJson>;

  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'time must be HH:mm' })
  time?: string;

  // Optional content-preserving time move: when present and different from the
  // matched slot's current `time`, updateEvent moves the slot to this time.
  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'newTime must be HH:mm' })
  newTime?: string;
}

export class RemoveEventDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;

  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'time must be HH:mm' })
  time?: string;
}

export class AiEventDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;
}

// =============================================================================
// Sync DTOs
// =============================================================================

export class SyncSourceDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;
}

export class SetSyncDto {
  @IsIn(['off', 'channels', 'all'])
  mode: 'off' | 'channels' | 'all';

  /** Mode `channels` only: the channels whose post repeats. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  channelIds?: string[];

  /** The written post to use, when the days already have different ones. */
  @IsOptional()
  @ValidateNested()
  @Type(() => SyncSourceDto)
  source?: SyncSourceDto;

  /** Days that already have a different post keep it. */
  @IsOptional()
  @IsBoolean()
  keepWritten?: boolean;
}

export class SetEventOwnDto {
  @IsDateString()
  date: string;

  @IsString()
  channelId: string;

  /** true: this day has its own post; false: it follows the others again. */
  @IsBoolean()
  own: boolean;
}
