// The template and how each blank is filled. Mirrors types/message-rules.ts.
// Only shapes and sizes are checked here: whether the values fit the template
// is `messageIssues`, so a half-filled message can be saved.

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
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
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type {
  BlankRule,
  ContactField,
  MessageRules,
  ValueRule,
} from '../types/message-rules';

const FIELDS: ContactField[] = ['first_name', 'full_name', 'email', 'phone'];

const When = (from: ValueRule['from']) =>
  ValidateIf((o: ValueRuleDto) => o.from === from);

export class ValueRuleDto {
  @IsIn(['same', 'contact', 'date'])
  from!: ValueRule['from'];

  @When('same')
  @IsString()
  @MaxLength(1024)
  text!: string;

  @When('contact')
  @IsIn(FIELDS)
  field!: ContactField;

  @When('contact')
  @IsString()
  @MaxLength(1024)
  fallback!: string;

  @When('date')
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  date!: string;
}

export class BlankRuleDto {
  @IsIn(['HEADER', 'BODY', 'BUTTON'])
  component!: BlankRule['component'];

  @IsString()
  @Length(1, 64)
  key!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9)
  buttonIndex?: number;

  @ValidateNested()
  @Type(() => ValueRuleDto)
  rule!: ValueRuleDto;
}

export class HeaderMediaDto {
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(2000)
  link!: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  filename?: string;
}

export class HeaderLocationDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude!: number;

  @IsString()
  @MaxLength(1000)
  name!: string;

  @IsString()
  @MaxLength(1000)
  address!: string;
}

export class HeaderRuleDto {
  @ValidateIf((o: HeaderRuleDto) => o.location === undefined)
  @ValidateNested()
  @Type(() => HeaderMediaDto)
  media?: HeaderMediaDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => HeaderLocationDto)
  location?: HeaderLocationDto;
}

export class MessageRulesDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BlankRuleDto)
  blanks!: BlankRuleDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => HeaderRuleDto)
  header?: HeaderRuleDto;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  copyCode?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  ltoExpiresAt?: string;
}

export class SetMessageDto {
  /** Null takes the message away. */
  @ValidateIf((_o, value) => value !== null)
  @IsUUID()
  templateId!: string | null;

  @ValidateNested()
  @Type(() => MessageRulesDto)
  rules!: MessageRulesDto;
}

function toValueRule(r: ValueRuleDto): ValueRule {
  switch (r.from) {
    case 'same':
      return { from: 'same', text: r.text };
    case 'contact':
      return { from: 'contact', field: r.field, fallback: r.fallback };
    case 'date':
      return { from: 'date', date: r.date };
  }
}

/** Only the fields that belong to each rule are stored. */
export function toMessageRules(dto: MessageRulesDto): MessageRules {
  const rules: MessageRules = {
    blanks: dto.blanks.map((b) => ({
      component: b.component,
      key: b.key,
      ...(b.buttonIndex == null ? {} : { buttonIndex: b.buttonIndex }),
      rule: toValueRule(b.rule),
    })),
  };
  if (dto.header?.media) {
    const { link, filename } = dto.header.media;
    rules.header = { media: { link, ...(filename ? { filename } : {}) } };
  } else if (dto.header?.location) {
    rules.header = { location: { ...dto.header.location } };
  }
  if (dto.copyCode != null) rules.copyCode = dto.copyCode;
  if (dto.ltoExpiresAt != null) rules.ltoExpiresAt = dto.ltoExpiresAt;
  return rules;
}
