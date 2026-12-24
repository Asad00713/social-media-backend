import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DrizzleModule } from '../../drizzle/drizzle.module';
import { WorkspaceRoleModule } from '../../workspace-members/workspace-role.module';
import { BillingModule } from '../../billing/billing.module';
import { BrandVoiceModule } from '../../brand-voice/brand-voice.module';
import { MaestroLaunch } from '../../maestro/maestro-launch';
import {
  RedisClientCloser,
  RedisClientProvider,
} from '../../channels/analytics/redis-client.provider';
import { AiModule } from '../ai.module';
import { AutocompleteController } from './autocomplete.controller';
import { AutocompleteService } from './autocomplete.service';
import { AutocompleteGateService } from './autocomplete-gate.service';
import { AutocompleteContextService } from './autocomplete-context.service';
import { AutocompleteLimiter } from './autocomplete-limiter.service';

/**
 * Its own module, not part of AiModule, so AiModule keeps no Redis client
 * (its DI spec builds it without one).
 *
 * MaestroLaunch is provided here directly rather than imported from
 * MaestroModule, which is large and imports AiModule: it only reads
 * ConfigService, so a second copy is free and answers the same.
 */
@Module({
  imports: [
    ConfigModule,
    DrizzleModule,
    AiModule,
    BillingModule,
    WorkspaceRoleModule,
    BrandVoiceModule,
  ],
  controllers: [AutocompleteController],
  providers: [
    AutocompleteService,
    AutocompleteGateService,
    AutocompleteContextService,
    AutocompleteLimiter,
    MaestroLaunch,
    RedisClientProvider,
    RedisClientCloser,
  ],
})
export class AutocompleteModule {}
