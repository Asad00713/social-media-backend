import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { RateLimiterService } from './rate-limiter.service';
import { WorkerDrainService } from './worker-drain.service';

// Queue names
export const QUEUES = {
  POST_PUBLISHING: 'post-publishing',
  TOKEN_REFRESH: 'token-refresh',
  DRIP_CAMPAIGNS: 'drip-campaigns',
  CHANNEL_SNAPSHOTS: 'channel-snapshots',
  INBOX_POLLING: 'inbox-polling',
  SCHEDULED_INBOX: 'scheduled-inbox',
  LEAD_INTAKE: 'lead-intake',
  LEAD_DELIVERY: 'lead-delivery',
  AD_INSIGHTS_SYNC: 'ad-insights-sync',
  SLACK_INGEST: 'slack-ingest',
  TELEGRAM_INGEST: 'telegram-ingest',
  DISCORD_INGEST: 'discord-ingest',
  WHATSAPP_INGEST: 'whatsapp-ingest',
  // The WhatsApp Business app history import, apart from live messages.
  WHATSAPP_HISTORY: 'whatsapp-history',
  MAESTRO_BRIDGE: 'maestro-bridge',
  EVERGREEN_ROTATION: 'evergreen-rotation',
  FIRST_WEEK: 'first-week',
  INBOX_LATER: 'inbox-later',
  INBOX_RESYNC: 'inbox-resync',
  REPORTS: 'reports',
  EMAIL: 'email',
  // Finalize of a soft-disconnected channel when its undo window closes.
  CHANNEL_DISCONNECT: 'channel-disconnect',
  PLATFORM_STATUS: 'platform-status',
  // A workspace time-zone change too large to move its scheduled posts inline.
  WORKSPACE_TZ_MOVE: 'workspace-tz-move',
  // One user's Sender.net marketing subscriber, brought in line (src/marketing).
  MARKETING_SYNC: 'marketing-sync',
  // The one-time WhatsApp Business app contacts + history sync, started at connect.
  WHATSAPP_COEXISTENCE: 'whatsapp-coexistence',
  // Messenger / Instagram DM files copied off Meta's expiring CDN to R2.
  META_DM_MEDIA: 'meta-dm-media',
  // WhatsApp campaigns: one sending job per number.
  WHATSAPP_CAMPAIGN: 'whatsapp-campaign',
  // What Meta tells us about them, apart so a long send never holds it up.
  WHATSAPP_CAMPAIGN_SIGNALS: 'whatsapp-campaign-signals',
} as const;

@Module({
  imports: [
    // WorkerDrainService discovers every WorkerHost to close workers early.
    DiscoveryModule,
    ConfigModule,
    // BullMQ configuration with Redis
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: {
          host: configService.get<string>('REDIS_HOST', 'localhost'),
          port: configService.get<number>('REDIS_PORT', 6379),
          password: configService.get<string>('REDIS_PASSWORD', ''),
          // For cloud Redis (like Upstash), you might need TLS
          ...(configService.get<string>('REDIS_TLS') === 'true' && {
            tls: {},
          }),
        },
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 1000, // Start with 1 second, then 2s, 4s...
          },
          removeOnComplete: {
            count: 1000, // Keep last 1000 completed jobs
            age: 24 * 3600, // Keep for 24 hours
          },
          removeOnFail: {
            count: 5000, // Keep last 5000 failed jobs for debugging
            age: 7 * 24 * 3600, // Keep for 7 days
          },
        },
      }),
    }),

    // Register queues
    BullModule.registerQueue(
      { name: QUEUES.POST_PUBLISHING },
      { name: QUEUES.TOKEN_REFRESH },
      { name: QUEUES.DRIP_CAMPAIGNS },
      { name: QUEUES.CHANNEL_SNAPSHOTS },
      { name: QUEUES.INBOX_POLLING },
      { name: QUEUES.SCHEDULED_INBOX },
      { name: QUEUES.LEAD_INTAKE },
      { name: QUEUES.LEAD_DELIVERY },
      { name: QUEUES.AD_INSIGHTS_SYNC },
      { name: QUEUES.SLACK_INGEST },
      { name: QUEUES.TELEGRAM_INGEST },
      { name: QUEUES.DISCORD_INGEST },
      { name: QUEUES.WHATSAPP_INGEST },
      { name: QUEUES.WHATSAPP_HISTORY },
      { name: QUEUES.MAESTRO_BRIDGE },
      { name: QUEUES.EVERGREEN_ROTATION },
      { name: QUEUES.FIRST_WEEK },
      { name: QUEUES.INBOX_LATER },
      { name: QUEUES.INBOX_RESYNC },
      { name: QUEUES.REPORTS },
      { name: QUEUES.EMAIL },
      { name: QUEUES.CHANNEL_DISCONNECT },
      { name: QUEUES.PLATFORM_STATUS },
      { name: QUEUES.WORKSPACE_TZ_MOVE },
      { name: QUEUES.MARKETING_SYNC },
      { name: QUEUES.WHATSAPP_COEXISTENCE },
      { name: QUEUES.META_DM_MEDIA },
      { name: QUEUES.WHATSAPP_CAMPAIGN },
      { name: QUEUES.WHATSAPP_CAMPAIGN_SIGNALS },
    ),
  ],
  providers: [RateLimiterService, WorkerDrainService],
  exports: [BullModule, RateLimiterService],
})
export class QueueModule {}
