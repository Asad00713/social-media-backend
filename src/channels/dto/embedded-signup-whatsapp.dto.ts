import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsIn,
  Matches,
} from 'class-validator';
import {
  ONBOARDING_TYPES,
  type OnboardingType,
} from '../coexistence/coexistence.types';

export class EmbeddedSignupWhatsAppDto {
  // Short-lived exchangeable code from the Embedded Signup callback (~30s TTL).
  @IsString()
  @IsNotEmpty()
  code!: string;

  // Both ids are OPTIONAL. They only reach us when Meta's `WA_EMBEDDED_SIGNUP`
  // postMessage actually lands in the browser, which is not guaranteed. When
  // either is absent the onboarding service derives it from the business token,
  // which is authoritative about what the customer granted.
  @IsString()
  @IsOptional()
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric id' })
  wabaId?: string;

  @IsString()
  @IsOptional()
  @Matches(/^\d+$/, { message: 'phoneNumberId must be a numeric id' })
  phoneNumberId?: string;

  // 6-digit two-step-verification PIN used to register the number. Defaults to
  // '000000' when the number has no two-step PIN set.
  @IsString()
  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'pin must be 6 digits' })
  pin?: string;

  // Which kind of number the customer connected. `business_app` is a number that
  // is also used in the WhatsApp Business app (coexistence): we never register it
  // and never set a PIN. When absent the server asks Meta which one it is.
  @IsOptional()
  @IsIn(ONBOARDING_TYPES)
  onboardingType?: OnboardingType;
}
