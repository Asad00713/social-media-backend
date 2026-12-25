// The bodies of launching, running and reading back a campaign.

import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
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
import { RESULT_TABS, type ResultTab } from '../report.queries';
import { MessageRulesDto } from './message.dto';
import { IsNested, Tidy } from './validators';

export class LaunchDto {
  /** The number the user read and confirmed. */
  @IsInt()
  @Min(1)
  people!: number;

  /** `updatedAt` of the campaign they read: a later change is asked again. */
  @IsISO8601()
  updatedAt!: string;

  /** "Start now anyway", in quiet hours. */
  @IsOptional()
  @IsBoolean()
  startNow?: boolean;

  /** Leave out whoever would get it after the offer ends. */
  @IsOptional()
  @IsBoolean()
  leaveOutLate?: boolean;
}

export class ResumeDto {
  /** Needed while nobody has got it yet: the number the user confirmed. */
  @IsOptional()
  @IsInt()
  @Min(1)
  people?: number;

  @IsOptional()
  @IsBoolean()
  leaveOutLate?: boolean;
}

export class ChangeRestDto {
  /** Left out: the message it is paused for, or the first. */
  @IsOptional()
  @IsUUID()
  messageId?: string;

  @IsUUID()
  templateId!: string;

  @IsNested()
  @Type(() => MessageRulesDto)
  rules!: MessageRulesDto;
}

export class SetTimeRulesDto {
  /** Null: the same as the last time. */
  @ValidateIf((_o, value) => value !== null)
  @IsNested()
  @Type(() => MessageRulesDto)
  rules!: MessageRulesDto | null;
}

export class AskApprovalDto {
  @IsOptional()
  @Tidy()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Left out: any Owner or Admin. */
  @IsOptional()
  @IsUUID()
  approverId?: string;
}

export class SendBackDto {
  @Tidy()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  note!: string;
}

export class TestMessageDto {
  @Matches(/^\+[\d\s().-]{6,24}$/)
  to!: string;

  /** The person whose name fills the blanks. */
  @IsOptional()
  @IsUUID()
  contactId?: string;

  /** Left out: the first message. */
  @IsOptional()
  @IsUUID()
  messageId?: string;
}

/** A part of a campaign: one of its messages, or one time of a repeat. */
export class PartQueryDto {
  @IsOptional()
  @IsUUID()
  messageId?: string;

  @IsOptional()
  @IsUUID()
  runId?: string;
}

/** The report has every message in it already; only a time can be chosen. */
export class ReportQueryDto {
  @IsOptional()
  @IsUUID()
  runId?: string;
}

export class ResultsQueryDto extends PartQueryDto {
  @IsIn(RESULT_TABS)
  tab: ResultTab = 'all';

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

  /** `asOf` of the first page. */
  @IsOptional()
  @IsISO8601({ strict: true })
  asOf?: string;
}

export class ResultsCsvQueryDto extends PartQueryDto {
  @IsIn(RESULT_TABS)
  tab: ResultTab = 'all';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  q?: string;
}

export class TagResultsDto extends PartQueryDto {
  @IsIn(RESULT_TABS)
  tab!: ResultTab;

  @Tidy()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tag!: string;
}

export class SetOffersDto {
  @IsBoolean()
  isOn!: boolean;
}

export class AnswerStopDto {
  @IsIn(['stop', 'keep'])
  answer!: 'stop' | 'keep';
}
