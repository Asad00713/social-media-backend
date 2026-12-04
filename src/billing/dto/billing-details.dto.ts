import { Transform, Type } from 'class-transformer';
import {
  IsDefined,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import type {
  BillingAddress,
  BillingDetailsUpdate,
} from '../providers/payment-provider.interface';

/** Trims a string; a blank one becomes null, so "clear the field" is one value. */
const trimToNull = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Longest a line of the address may be; Polar sets no limit, invoices do. */
const LINE_MAX = 200;

export class BillingAddressDto implements BillingAddress {
  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(LINE_MAX)
  line1: string | null = null;

  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(LINE_MAX)
  line2: string | null = null;

  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(LINE_MAX)
  city: string | null = null;

  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(LINE_MAX)
  state: string | null = null;

  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode: string | null = null;

  /** ISO 3166-1 alpha-2, upper case: the one field Polar requires. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @Matches(/^[A-Z]{2}$/, { message: 'country must be a two-letter code' })
  country: string;
}

/** Body of `PATCH billing/workspaces/:workspaceId/billing-details`. */
export class UpdateBillingDetailsDto implements BillingDetailsUpdate {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  name: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => BillingAddressDto)
  address: BillingAddressDto;

  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxLength(64)
  taxId: string | null = null;
}
