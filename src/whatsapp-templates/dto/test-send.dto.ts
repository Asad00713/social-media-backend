// Request body of `POST /workspaces/:ws/whatsapp-templates/:id/test` (spec §5.10).

import { Type } from 'class-transformer';
import {
  IsDefined,
  IsInt,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { TemplateSendValuesDto } from './send-template-values.dto';

export class TestSendDto {
  /** One of this workspace's active numbers on the template's WABA. */
  @IsInt()
  @Min(1)
  channelId!: number;

  /** The tester's own number, `+` and digits. The service checks the shape. */
  @IsString()
  @MaxLength(20)
  to!: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => TemplateSendValuesDto)
  values!: TemplateSendValuesDto;
}
