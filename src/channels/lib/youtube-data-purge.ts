import { BadRequestException } from '@nestjs/common';
import type { ChannelService } from '../services/channel.service';
import type { GoogleOauthRevokeService } from '../services/google-oauth-revoke.service';
import type {
  YoutubeDataDeletionService,
  YoutubeDeletionSummary,
} from '../services/youtube-data-deletion.service';

export interface YoutubeDataPurgeDeps {
  channels: Pick<ChannelService, 'getChannelById' | 'getAccessToken'>;
  youtubeData: Pick<
    YoutubeDataDeletionService,
    'deleteAllYoutubeData' | 'deactivateChannel'
  >;
  googleRevoke: Pick<GoogleOauthRevokeService, 'revokeIfLastGoogleChannel'>;
}

export interface YoutubeDataPurgeResult {
  success: true;
  message: string;
  deleted: YoutubeDeletionSummary;
}

export const YOUTUBE_DATA_PURGED_MESSAGE =
  'Your YouTube inbox comments, metrics, and channel snapshots for this channel have been deleted. The channel has been deactivated to prevent re-ingestion — reconnect it if you want to resume using it.';

/**
 * Delete every piece of YouTube data held for a channel (YouTube Developer
 * Policy III.E.4), revoke the Google grant when no other Google channel
 * remains, and deactivate the channel. One sequence for the REST route and
 * Maestro, so neither can skip a step.
 *
 * The channel is looked up in `workspaceId` first: another workspace's id is
 * "Channel not found", and a channel that is not YouTube is refused.
 *
 * The row is deactivated LAST, after the revoke attempt has read a still-valid
 * access token. Without it InboxPollScheduler would re-ingest the comments
 * just deleted, and publishing would fail silently against a dead grant.
 */
export async function purgeYoutubeData(
  d: YoutubeDataPurgeDeps,
  workspaceId: string,
  channelId: number,
): Promise<YoutubeDataPurgeResult> {
  const channel = await d.channels.getChannelById(channelId, workspaceId);
  if (channel.platform !== 'youtube') {
    throw new BadRequestException('This channel is not a YouTube channel');
  }

  const summary = await d.youtubeData.deleteAllYoutubeData(
    channelId,
    workspaceId,
  );

  try {
    const accessToken = await d.channels.getAccessToken(
      channelId,
      workspaceId,
    );
    await d.googleRevoke.revokeIfLastGoogleChannel(
      channelId,
      workspaceId,
      'youtube',
      accessToken,
    );
  } catch {
    // Best effort — the data is already gone, which is what was requested.
  }

  await d.youtubeData.deactivateChannel(channelId, workspaceId);

  return {
    success: true,
    message: YOUTUBE_DATA_PURGED_MESSAGE,
    deleted: summary,
  };
}
