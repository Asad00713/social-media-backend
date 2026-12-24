import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  AI_OPERATION_COSTS,
  FIT_CHANNELS_COST,
  WRITE_CHANNELS_COST,
} from './services/ai-token.service';
import {
  BILLING_TILE_PX,
  IMAGE_GENERATION_COSTS,
  IMAGE_SIZES,
  billedTiles,
  type ImageAspect,
} from './image-generation/image-generation.constants';

interface ImageModelCost {
  base: number;
  perTile: number;
  perReference: number;
}

export interface AiCostsResponse {
  /** The flat price of each operation; for a multi-channel one, its base. */
  operations: Record<string, number>;
  /** write/fit cost `base + perChannel x channels`. */
  perChannel: {
    write_channels: { base: number; perChannel: number };
    fit_channels: { base: number; perChannel: number };
  };
  /**
   * An image costs base + perTile x tiles[aspect] + perReference x
   * reference images (operations image_generation_klein / _dev).
   */
  imageGeneration: {
    klein: ImageModelCost;
    dev: ImageModelCost;
    /** Billed 512x512 output tiles per aspect, rounded up per side. */
    tiles: Record<ImageAspect, number>;
    tilePx: number;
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
      imageGeneration: {
        klein: { ...IMAGE_GENERATION_COSTS.klein },
        dev: { ...IMAGE_GENERATION_COSTS.dev },
        tiles: Object.fromEntries(
          (Object.keys(IMAGE_SIZES) as ImageAspect[]).map((a) => [
            a,
            billedTiles(a),
          ]),
        ) as Record<ImageAspect, number>,
        tilePx: BILLING_TILE_PX,
      },
    };
  }
}
