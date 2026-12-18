import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { TemplateSendValuesDto } from '../../whatsapp-templates/dto/send-template-values.dto';

/**
 * Send a WhatsApp template. Two bodies are accepted:
 * - new: `{ templateId, values }`, the template by id with the values filled;
 * - legacy: `{ name, language }`, today's client, no values. It still sends a
 *   template with no variables; one that has variables gets a 422.
 */
export class SendDmTemplateDto {
  @IsOptional()
  @IsUUID()
  templateId?: string;

  /** Required unless `templateId` is given. */
  @ValidateIf(
    (o: SendDmTemplateDto) => o.templateId == null || o.name !== undefined,
  )
  @IsString()
  @MaxLength(512)
  name?: string;

  /** Required unless `templateId` is given. */
  @ValidateIf(
    (o: SendDmTemplateDto) => o.templateId == null || o.language !== undefined,
  )
  @IsString()
  @MaxLength(32)
  language?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => TemplateSendValuesDto)
  values?: TemplateSendValuesDto;

  /** @deprecated accepted and ignored until FE Part 3 is live (Done removed, 0111). */
  @IsOptional()
  @IsBoolean()
  markDone?: boolean;
}
