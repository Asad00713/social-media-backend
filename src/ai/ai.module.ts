import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiController } from './ai.controller';
import { GroqService } from './groq.service';
import { AiTextService } from './ai-text.service';
import { TavilyService } from './services/tavily.service';
import { DripContentGeneratorService } from './services/drip-content-generator.service';
import { AiTokenService } from './services/ai-token.service';
import { ElevenLabsSttService } from './services/elevenlabs-stt.service';
import { ComposerAiService } from './composer-ai.service';
import { InboxAiService } from './inbox-ai.service';
import { ClaudeTextService } from './claude-text.service';
import { ComposerAssistService } from './composer-assist.service';
import { ComposerAssistController } from './composer-assist.controller';
import { AiCostsController } from './ai-costs.controller';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { GeminiChatProvider } from '../chatbot/llm/gemini.provider';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { BrandVoiceModule } from '../brand-voice/brand-voice.module';
import { BillingModule } from '../billing/billing.module';

// GeminiChatProvider is provided here directly (not imported from
// ChatbotModule) to avoid a circular module dependency: ChatbotModule
// already imports AiModule, so AiModule importing ChatbotModule back would
// cycle. GeminiChatProvider's constructor only depends on ConfigService
// (already available via ConfigModule here), so instantiating a second,
// AiModule-scoped copy is cheap and side-effect-free.
@Module({
  imports: [
    WorkspaceRoleModule,
    ConfigModule,
    DrizzleModule,
    BrandVoiceModule,
    // PlanFeatureGuard (on AiController, for the transcribe route) needs
    // SubscriptionLookupService. Plain import, not forwardRef: nothing that
    // BillingModule imports, directly or through its chain, imports AiModule.
    BillingModule,
  ],
  controllers: [AiController, ComposerAssistController, AiCostsController],
  providers: [
    ClaudeTextService,
    ComposerAssistService,
    GroqService,
    GeminiChatProvider,
    AiTextService,
    TavilyService,
    DripContentGeneratorService,
    AiTokenService,
    ElevenLabsSttService,
    ComposerAiService,
    InboxAiService,
  ],
  exports: [
    ClaudeTextService,
    GroqService,
    AiTextService,
    TavilyService,
    DripContentGeneratorService,
    AiTokenService,
    ElevenLabsSttService,
    ComposerAiService,
    InboxAiService,
  ],
})
export class AiModule {}
