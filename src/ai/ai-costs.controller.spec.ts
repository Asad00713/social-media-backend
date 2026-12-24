import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AiCostsController } from './ai-costs.controller';
import {
  AI_OPERATION_COSTS,
  FIT_CHANNELS_COST,
  WRITE_CHANNELS_COST,
} from './services/ai-token.service';

describe('GET /ai/costs', () => {
  const controller = new AiCostsController();

  it('serves the flat table and the per-channel formulas, as the contract says', () => {
    expect(controller.costs()).toEqual({
      operations: AI_OPERATION_COSTS,
      perChannel: {
        write_channels: { base: 5, perChannel: 3 },
        fit_channels: { base: 3, perChannel: 3 },
      },
      imageGeneration: {
        klein: { base: 300, perTile: 0, perReference: 10 },
        dev: { base: 18, perTile: 213, perReference: 110 },
        tiles: { square: 4, portrait: 6, landscape: 6, story: 6 },
        tilePx: 512,
      },
    });
  });

  it('hands out a copy of the image prices too', () => {
    controller.costs().imageGeneration.dev.perTile = 0;
    expect(controller.costs().imageGeneration.dev.perTile).toBe(213);
  });

  it('reads the constants, so a price change needs no second edit', () => {
    const { perChannel } = controller.costs();
    expect(perChannel.write_channels).toEqual(WRITE_CHANNELS_COST);
    expect(perChannel.fit_channels).toEqual(FIT_CHANNELS_COST);
  });

  it('hands out a copy: a caller cannot change the prices', () => {
    const out = controller.costs();
    out.operations.finish_draft = 0;
    expect(AI_OPERATION_COSTS.finish_draft).toBe(5);
  });

  it('is GET ai/costs behind JwtAuthGuard only (no workspace)', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- metadata read, never called
    const handler = AiCostsController.prototype.costs;
    expect(Reflect.getMetadata('path', AiCostsController)).toBe('ai');
    expect(Reflect.getMetadata('path', handler)).toBe('costs');
    expect(Reflect.getMetadata('method', handler)).toBe(RequestMethod.GET);
    const guards = [
      ...((Reflect.getMetadata('__guards__', AiCostsController) as unknown[]) ??
        []),
      ...((Reflect.getMetadata('__guards__', handler) as unknown[]) ?? []),
    ];
    expect(guards).toEqual([JwtAuthGuard]);
  });
});
