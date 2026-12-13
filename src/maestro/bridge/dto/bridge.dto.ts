import { Transform } from 'class-transformer';
import {
  Equals,
  IsNotEmpty,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/** Body for issuing a Telegram connect deep-link token. */
export class TelegramLinkTokenDto {
  @IsString()
  @IsNotEmpty()
  workspaceId!: string;
}

/**
 * Body for `POST /maestro/bridge/whatsapp-agent`: the API key the user copied
 * from WhatsApp → Settings → Agents → their agent → API key.
 */
export class ConnectWhatsAppAgentDto {
  /** The workspace Maestro acts on first (`/switch` changes it later). */
  @IsUUID()
  workspaceId!: string;

  /** Opaque bearer secret (manual: "do not parse it"). Trimmed; no spaces. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  @Matches(/^\S+$/, { message: 'apiKey must not contain spaces' })
  apiKey!: string;

  /**
   * The user accepted that chats with Maestro on WhatsApp are NOT end-to-end
   * encrypted and that Schedura receives and stores them (WhatsApp's
   * third-party agent terms make the provider's own terms mandatory).
   */
  @Equals(true, { message: 'acceptedTerms must be true' })
  acceptedTerms!: true;
}
