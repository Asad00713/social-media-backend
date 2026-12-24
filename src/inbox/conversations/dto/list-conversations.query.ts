import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  LEGACY_VIEWS,
  type InboxSort,
  type InboxType,
  type InboxView,
} from './contract';

const VIEWS = ['all', 'later', 'scheduled'] as const;

/** A pre-Part-3 view ('to_reply' / 'done') lists All. */
const toView = ({ value }: { value: unknown }): unknown =>
  (LEGACY_VIEWS as readonly unknown[]).includes(value) ? 'all' : value;
const toFlag = ({ value }: { value: unknown }): unknown => {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return value;
};
const TYPES = ['all', 'message', 'comment', 'mention'] as const;
const SORTS = ['newest', 'oldest', 'window'] as const;

export class ListConversationsQueryDto {
  @IsOptional()
  @Transform(toView)
  @IsIn(VIEWS)
  view?: InboxView = 'all';

  @IsOptional()
  @IsIn(TYPES)
  type?: InboxType = 'all';

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined
      ? undefined
      : ((Array.isArray(value) ? value : [value]) as unknown[]).map((v) =>
          typeof v === 'string' && v.trim() !== '' ? Number(v) : v,
        ),
  )
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2147483647, { each: true })
  @ArrayMaxSize(50)
  channelIds?: number[];

  @IsOptional()
  @IsIn(['me', 'unassigned'])
  assigned?: 'me' | 'unassigned';

  @IsOptional()
  @Transform(toFlag)
  @IsBoolean()
  unread?: boolean;

  /** Chats this WhatsApp campaign messaged. */
  @IsOptional()
  @IsUUID()
  campaignId?: string;

  /** With `campaignId`: only people who wrote back to it. */
  @IsOptional()
  @Transform(toFlag)
  @IsBoolean()
  campaignReplied?: boolean;

  /** With `campaignId`: only replies nobody has answered, while we still can. */
  @IsOptional()
  @Transform(toFlag)
  @IsBoolean()
  campaignWaiting?: boolean;

  /** Leaves out chats that hold a campaign's message and no answer yet. */
  @IsOptional()
  @Transform(toFlag)
  @IsBoolean()
  hideCampaigns?: boolean;

  @IsOptional()
  @IsIn(SORTS)
  sort?: InboxSort = 'newest';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 30;
}
