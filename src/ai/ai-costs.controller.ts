import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  AI_OPERATION_COSTS,
  FIT_CHANNELS_COST,
  WRITE_CHANNELS_COST,
} from './services/ai-token.service';

export interface AiCostsResponse {
  /** The flat price of each operation; for a multi-channel one, its base. */
  operations: Record<string, number>;
  /** write/fit cost `base + perChannel x channels`. */
  perChannel: {
    write_channels: { base: number; perChannel: number };
    fit_channels: { base: number; perChannel: number };
  };
}

/**
 * What each AI action costs in credits, so the composer can say "~N credits"
 * before a run (QA #8). Static: it is the code's own price table.
 */
@Controller('ai')
@UseGuards(JwtAuthGuard)
export class AiCostsController {
  @Get('costs')
  @Header('Cache-Control', 'private, max-age=300')
  costs(): AiCostsResponse {
    return {
      operations: { ...AI_OPERATION_COSTS },
      perChannel: {
        write_channels: { ...WRITE_CHANNELS_COST },
        fit_channels: { ...FIT_CHANNELS_COST },
      },
    };
  }
}
