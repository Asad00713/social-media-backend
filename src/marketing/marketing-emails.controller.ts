import {
  Body,
  Controller,
  Get,
  Put,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { IsBoolean } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  MarketingEmailsService,
  type MarketingEmailsResponse,
} from './marketing-emails.service';

/** The caller, as the JWT strategy attaches it. */
interface Caller {
  userId: string;
}

export class UpdateMarketingEmailsDto {
  @IsBoolean()
  subscribed: boolean;
}

/**
 * Throttle key for the toggle: per user, like the other self-service
 * endpoints. The class-level JwtAuthGuard runs first, so `req.user` is set;
 * if it is not, that is a 401, never a 500.
 */
export function marketingEmailsTracker(req: Record<string, unknown>): string {
  const user = req.user as Partial<Caller> | undefined;
  if (!user?.userId) throw new UnauthorizedException();
  return `marketing-emails:${user.userId}`;
}

/**
 * The signed-in person's marketing-email setting. Always the caller's own
 * row: the id comes from the JWT, never from the URL. Three path segments,
 * so UsersController's `users/:id` routes cannot shadow it.
 */
@Controller('users/me')
@UseGuards(JwtAuthGuard)
export class MarketingEmailsController {
  constructor(private readonly marketingEmails: MarketingEmailsService) {}

  @Get('marketing-emails')
  get(@CurrentUser() caller: Caller): Promise<MarketingEmailsResponse> {
    return this.marketingEmails.get(caller.userId);
  }

  @Put('marketing-emails')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    default: { limit: 10, ttl: 60_000, getTracker: marketingEmailsTracker },
  })
  update(
    @CurrentUser() caller: Caller,
    @Body() dto: UpdateMarketingEmailsDto,
  ): Promise<MarketingEmailsResponse> {
    return this.marketingEmails.set(caller.userId, dto.subscribed);
  }
}
