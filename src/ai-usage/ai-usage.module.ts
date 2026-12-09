import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module';
import { AiUsageAlertsService } from './ai-usage-alerts.service';

/**
 * The AI-credit alerts (audit #9). Imported ONCE, by AppModule.
 *
 * The meters do not depend on this module: they emit `AI_CREDITS_CHARGED`
 * and `AiUsageAlertsService` listens (see `charge-events.ts` for why).
 * NotifyService, NotificationEmitterService and RecipientsService come from
 * the global NotificationsModule; AppLinks from EmailModule.
 */
@Module({
  imports: [EmailModule],
  providers: [AiUsageAlertsService],
  exports: [AiUsageAlertsService],
})
export class AiUsageModule {}
