import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { AutocompleteDto } from './dto/autocomplete.dto';
import {
  AutocompleteService,
  type AutocompleteResult,
} from './autocomplete.service';

/**
 * Inline writing suggestions: the ghost text the Maestro input, the composer
 * caption and the inbox reply box offer, accepted with Tab.
 *
 * The workspace comes in the body (one route for three surfaces, each with
 * its own capability), so membership is checked in the service with
 * WorkspaceAccessService — the guard's service-level counterpart — not with
 * WorkspaceRoleGuard, which reads the path.
 */
@Controller('ai')
@UseGuards(JwtAuthGuard)
export class AutocompleteController {
  constructor(private readonly autocomplete: AutocompleteService) {}

  /** Always 200; `completion` is '' whenever there is nothing to suggest. */
  @Post('autocomplete')
  @HttpCode(HttpStatus.OK)
  complete(
    @CurrentUser() user: { userId: string; email?: string | null },
    @Body() dto: AutocompleteDto,
  ): Promise<AutocompleteResult> {
    return this.autocomplete.complete(dto, {
      userId: user.userId,
      email: user.email,
    });
  }
}
