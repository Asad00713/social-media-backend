import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
} from '../../drizzle/schema/whatsapp-campaigns.schema';
import { LEFT_OUT_REASONS, type LeftOutReason } from '../lib/audience';
import { IsNestedList, Tidy } from './validators';

const For = (kind: AudienceKind) =>
  ValidateIf((o: ListChoiceDto) => o.kind === kind);

export class ListChoiceDto {
  @IsIn(['include', 'exclude'])
  mode!: AudienceMode;

  @IsIn(['tag', 'contact', 'file', 'campaign'])
  kind!: AudienceKind;

  @For('tag')
  @Tidy()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tag?: string;

  /** Left out when removing: every hand-picked contact. */
  @ValidateIf(
    (o: ListChoiceDto) => o.kind === 'contact' && o.contactIds !== undefined,
  )
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsUUID('all', { each: true })
  contactIds?: string[];

  @For('file')
  @IsUUID()
  importId?: string;

  @For('campaign')
  @IsUUID()
  campaignId?: string;

  @For('campaign')
  @IsIn(['read_no_reply', 'replied', 'no_read', 'everyone'])
  group?: EarlierGroup;
}

export class ChangeListsDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsNestedList()
  @Type(() => ListChoiceDto)
  add: ListChoiceDto[] = [];

  @IsArray()
  @ArrayMaxSize(50)
  @IsNestedList()
  @Type(() => ListChoiceDto)
  remove: ListChoiceDto[] = [];
}

export class CountListsDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsNestedList()
  @Type(() => ListChoiceDto)
  lists!: ListChoiceDto[];
}

export class PeopleQueryDto {
  @IsIn(['getting', 'left_out'])
  view: 'getting' | 'left_out' = 'getting';

  @IsOptional()
  @IsIn(LEFT_OUT_REASONS)
  reason?: LeftOutReason;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  q?: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000)
  offset: number = 0;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 50;
}

export class ConfirmOptInDto {
  /** `optInToken` of the summary whose people were read and ticked. */
  @Matches(/^[0-9a-f]{64}$/)
  token!: string;

  @Equals(true)
  confirmed!: true;
}
