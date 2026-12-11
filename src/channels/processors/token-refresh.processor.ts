import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { QUEUES } from '../../queue/queue.module';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  socialMediaChannels,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import { OAuthService } from '../services/oauth.service';
import { encrypt, decrypt } from '../../common/utils/encryption.util';
import { ChannelHealthNotifier } from '../services/channel-health-notifier.service';
import { isDisconnected, liveChannel } from '../lib/live-channel';
import { isTransientRefreshFailure } from '../lib/token-refresh-error';

export interface TokenRefreshJob {
  channelId: number;
}

@Processor(QUEUES.TOKEN_REFRESH)
export class TokenRefreshProcessor extends WorkerHost {
  private readonly logger = new Logger(TokenRefreshProcessor.name);

  constructor(
    private readonly oauth: OAuthService,
    @Inject(DRIZZLE) private readonly db: any,
    private readonly health: ChannelHealthNotifier,
  ) {
    super();
  }

  async process(job: Job<TokenRefreshJob>): Promise<{ ok: boolean }> {
    if (job.name !== 'token-refresh') return { ok: true };
    const { channelId } = job.data;

    const rows = await this.db
      .select()
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, channelId))
      .limit(1);
    const channel = rows[0];

    if (!channel) {
      this.logger.warn(`Token refresh: channel ${channelId} not found`);
      return { ok: false };
    }

    // Disconnected: its tokens are kept only for the undo, never renewed.
    if (isDisconnected(channel)) {
      this.logger.log(
        `Token refresh: channel ${channelId} is disconnected, skipping`,
      );
      return { ok: true };
    }

    if (!channel.refreshToken) {
      this.logger.warn(
        `Token refresh: channel ${channelId} has no refresh token, skipping`,
      );
      return { ok: true };
    }

    try {
      const decryptedRefreshToken = decrypt(channel.refreshToken);
      const tokens = await this.oauth.refreshAccessToken(
        channel.platform as SupportedPlatform,
        decryptedRefreshToken,
      );

      const newTokenExpiresAt = tokens.expiresIn
        ? new Date(Date.now() + tokens.expiresIn * 1000)
        : null;

      const updateData: Record<string, any> = {
        accessToken: encrypt(tokens.accessToken),
        connectionStatus: 'connected',
        lastError: null,
        updatedAt: new Date(),
      };

      if (newTokenExpiresAt) updateData.tokenExpiresAt = newTokenExpiresAt;

      // Some platforms rotate refresh tokens — store the new one if provided
      if (tokens.refreshToken) {
        updateData.refreshToken = encrypt(tokens.refreshToken);
        updateData.refreshTokenIssuedAt = new Date();
      }

      // Never onto a row disconnected meanwhile (that would revive it).
      await this.db
        .update(socialMediaChannels)
        .set(updateData)
        .where(and(eq(socialMediaChannels.id, channelId), liveChannel()));

      this.logger.log(
        `Token refresh success: channelId=${channelId} platform=${channel.platform} new_expires_at=${newTokenExpiresAt?.toISOString() ?? 'n/a'}`,
      );
      return { ok: true };
    } catch (err) {
      const message = (err as Error)?.message ?? 'Unknown error';
      this.logger.error(
        `Token refresh failed: channelId=${channelId} platform=${channel.platform}: ${message}`,
      );

      // The platform did not decide (network, 5xx, 429): the refresh token
      // still works. Leave the channel connected so the next run, 10 minutes
      // on, retries it. Marking it expired would ask the user to reconnect a
      // healthy channel and, since the scheduler only refreshes `connected`
      // rows, stop the very refresh that would have kept it alive.
      if (isTransientRefreshFailure(err)) {
        return { ok: false };
      }

      // Mark as expired so user is prompted to reconnect. The notifier flips
      // the status once and emails only the run that actually flipped it.
      await this.health.markExpired(channelId, {
        lastError: `Refresh failed: ${message}`.slice(0, 500),
        updatedAt: new Date(),
      });

      return { ok: false };
    }
  }
}
