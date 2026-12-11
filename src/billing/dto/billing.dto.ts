import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsInt,
  IsIn,
  Min,
  Max,
} from 'class-validator';

/**
 * Request bodies for the billing controller.
 *
 * These exist because the global ValidationPipe is configured with
 * `whitelist: true` and `forbidNonWhitelisted: true`, and that pipe only acts
 * on DTO *classes*. An inline body type (`@Body() body: { ... }`) is erased at
 * compile time, so the pipe sees no metadata, strips nothing, and validates
 * nothing — every field arrives exactly as the caller sent it.
 *
 * That is how `trialPeriodDays` became an unbounded, caller-controlled number
 * on the way to Stripe's `trial_period_days`. Anything reaching money or
 * entitlements must be a class with decorators.
 */

export const ADDON_TYPES = [
  'EXTRA_CHANNEL',
  'EXTRA_MEMBER',
  'EXTRA_WORKSPACE',
  'EXTRA_AI_TOKENS',
] as const;

export type AddonTypeDto = (typeof ADDON_TYPES)[number];

/** Upper bound on a promotional trial, in days. */
export const MAX_TRIAL_PERIOD_DAYS = 30;

export class CreateSubscriptionBodyDto {
  @IsString()
  @IsNotEmpty()
  planCode: string;

  @IsString()
  @IsOptional()
  paymentMethodId?: string;

  /**
   * Bounded deliberately. This value is passed to Stripe as
   * `trial_period_days`, so an unbounded number grants unbounded free service —
   * and `trialing` is not one of SUSPENDED_STATUSES, so no guard would catch it.
   */
  @IsInt()
  @Min(0)
  @Max(MAX_TRIAL_PERIOD_DAYS)
  @IsOptional()
  trialPeriodDays?: number;
}

/** Where a paid checkout sends the customer back to. */
export const CHECKOUT_RETURNS = ['billing', 'onboarding'] as const;
export type CheckoutReturn = (typeof CHECKOUT_RETURNS)[number];

export class CreateCheckoutSessionBodyDto {
  @IsString()
  @IsNotEmpty()
  planCode: string;

  /**
   * `onboarding`: the checkout was started from the signup flow's plan step
   * (a visitor who picked a paid plan on the marketing site), so it returns
   * there to finish onboarding. Defaults to `billing`.
   */
  @IsOptional()
  @IsIn(CHECKOUT_RETURNS)
  returnTo?: CheckoutReturn;
}

/** Why the owner cancelled: one of the four choices the cancel dialog offers. */
export const CANCEL_REASONS = [
  'too_expensive',
  'missing_feature',
  'switching_tool',
  'taking_break',
] as const;

export type CancelReason = (typeof CANCEL_REASONS)[number];

export class CancelSubscriptionBodyDto {
  @IsBoolean()
  @IsOptional()
  cancelAtPeriodEnd?: boolean;

  @IsIn(CANCEL_REASONS)
  @IsOptional()
  reason?: CancelReason;
}

export class PurchaseAddonBodyDto {
  @IsIn(ADDON_TYPES)
  addonType: AddonTypeDto;

  @IsInt()
  @Min(1)
  quantity: number;
}

export class RemoveAddonBodyDto {
  @IsInt()
  @Min(1)
  @IsOptional()
  quantity?: number;
}

export class ChangePlanBodyDto {
  @IsString()
  @IsNotEmpty()
  newPlanCode: string;

  /**
   * Unix seconds: the `prorationDate` the plan-change preview returned. An
   * upgrade is then prorated at that same moment and charges exactly the
   * quoted `amountDueNowCents`. The service ignores a stale or future one.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  prorationDate?: number;
}

export class AddPaymentMethodBodyDto {
  @IsString()
  @IsNotEmpty()
  paymentMethodId: string;

  @IsBoolean()
  @IsOptional()
  setAsDefault?: boolean;
}
