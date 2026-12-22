import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  HttpCode,
  HttpStatus,
  Res,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type { Response } from 'express';
import { CalendarSubscriptionService } from '../calendar-sync/services/calendar-subscription.service';
import { CalendarPushSyncService } from '../calendar-sync/services/calendar-push-sync.service';
import {
  CALENDAR_RECONCILE_JOB,
  CALENDAR_RECONCILE_QUEUE,
} from '../calendar-sync/calendar-sync.constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { WhatsAppLaunchGuard } from './whatsapp-launch';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { PublicChannelsInterceptor } from './lib/public-channels.interceptor';
import { WorkspaceAccessService } from '../workspace-members/workspace-access.service';
import type { Capability } from '../workspace-members/role-capabilities';
import { ChannelService } from './services/channel.service';
import { ChannelConnectService } from './services/channel-connect.service';
import { OAuthService } from './services/oauth.service';
import { FacebookService } from './services/facebook.service';
import { listFacebookWorkspacePages } from './facebook-workspace-pages';
import { PinterestService } from './services/pinterest.service';
import { YouTubeService } from './services/youtube.service';
import { LinkedInService } from './services/linkedin.service';
import { TikTokService } from './services/tiktok.service';
import { TwitterService } from './services/twitter.service';
import { InstagramService } from './services/instagram.service';
import { ThreadsService } from './services/threads.service';
import { BlueskyService } from './services/bluesky.service';
import { MastodonService } from './services/mastodon.service';
import { safeReturnUrl } from './lib/oauth-return-url';
import { TrackUnsplashDownloadDto } from './dto/unsplash-download.dto';
import {
  MENTION_LOOKUP_PLATFORMS,
  MentionLookupService,
  type MentionLookupPlatform,
} from './services/mention-lookup.service';
import { SlackService } from './services/slack.service';
import {
  DiscordService,
  readInboxChannelIds,
} from './services/discord.service';
import { GoogleDriveService } from './services/google-drive.service';
import { GooglePhotosService } from './services/google-photos.service';
import { GoogleCalendarService } from './services/google-calendar.service';
import { OutlookCalendarService } from './services/outlook-calendar.service';
import { OneDriveService } from './services/onedrive.service';
import { DropboxService } from './services/dropbox.service';
import { UnsplashService } from './services/unsplash.service';
import { RedditService } from './services/reddit.service';
import { SlackBackfillService } from '../inbox/services/slack-backfill.service';
import { InboxService } from '../inbox/inbox.service';
import {
  ListSlackChannelsQueryDto,
  ListSlackMembersQueryDto,
  JoinSlackChannelBodyDto,
  StartSlackDmBodyDto,
  CreateSlackChannelBodyDto,
} from './dto/slack-browse.dto';
import {
  SendDiscordMessageBodyDto,
  CreateDiscordChannelBodyDto,
} from './dto/discord-browse.dto';
import { UpdateDiscordInboxChannelsDto } from './dto/discord-inbox-channels.dto';
import {
  InitiateOAuthDto,
  CreateChannelDto,
  UpdateChannelDto,
  ReorderChannelsDto,
  ChannelQueryDto,
  DisconnectChannelQueryDto,
  FetchPagesDto,
  ConnectFacebookPageDto,
  CreatePinterestBoardDto,
  CreatePinterestBoardSectionDto,
  UpdatePinterestBoardDto,
  CreatePinterestPinDto,
  UploadYouTubeVideoDto,
  CreateLinkedInPostDto,
  PostTikTokVideoDto,
} from './dto/channel.dto';
import {
  SupportedPlatform,
  PLATFORM_CONFIG,
  oauthStates,
} from '../drizzle/schema/channels.schema';
import { db } from '../drizzle/db';
import { eq, and, isNull, gt } from 'drizzle-orm';
import * as crypto from 'crypto';
import { TelegramConnectService } from './services/telegram-connect.service';
import { TelegramService } from './services/telegram.service';
import { ConnectTelegramBotDto } from './dto/telegram-connect.dto';
import { ConnectWhatsAppDto } from './dto/connect-whatsapp.dto';
import { WhatsAppService } from './services/whatsapp.service';
import { whatsappGraphBase } from './services/meta-graph';
import { EmbeddedSignupWhatsAppDto } from './dto/embedded-signup-whatsapp.dto';
import { WhatsAppOnboardingService } from './services/whatsapp-onboarding.service';
import {
  readEmbeddedSignupConfig,
  type EmbeddedSignupConfig,
} from './services/embedded-signup-config';
import { YoutubeDataDeletionService } from './services/youtube-data-deletion.service';
import { ChannelDisconnectService } from './services/channel-disconnect.service';
import type {
  DisconnectChannelResponse,
  RestoreChannelResponse,
} from './dto/channel-disconnect.dto';
import { errorCodeOf } from '../billing/services/channel-limit.error';
import { GoogleOauthRevokeService } from './services/google-oauth-revoke.service';
import {
  ConnectLinkAccessService,
  type ResolvedConnectLink,
} from './connect-links/connect-link-access.service';
import { ConnectLinkConnectService } from './connect-links/connect-link-connect.service';
import { connectLinkError } from './connect-links/lib/connect-link-errors';
import {
  isStateOfLink,
  type StateOwner,
} from './connect-links/lib/connect-link-rules';
import { teamOAuthStateData } from './lib/team-oauth-state';
import { normalizeWebLink } from '../common/net/web-link';
import {
  callbackTarget,
  connectLinkIdOf,
  linkErrorCodeOf,
  NETWORK_DECLINED,
  redactCallbackQuery,
  X_MEDIA_DECLINED_MESSAGE,
  type CallbackTarget,
} from './connect-links/lib/callback-target';

// Every response through the public channel serializer: no token or secret
// from a channel's metadata reaches a client (see lib/public-channel.ts).
@Controller('channels')
@UseInterceptors(PublicChannelsInterceptor)
export class ChannelsController {
  private readonly logger = new Logger(ChannelsController.name);

  constructor(
    private readonly channelService: ChannelService,
    private readonly oauthService: OAuthService,
    private readonly facebookService: FacebookService,
    private readonly pinterestService: PinterestService,
    private readonly youtubeService: YouTubeService,
    private readonly linkedinService: LinkedInService,
    private readonly tiktokService: TikTokService,
    private readonly twitterService: TwitterService,
    private readonly instagramService: InstagramService,
    private readonly threadsService: ThreadsService,
    private readonly blueskyService: BlueskyService,
    private readonly mastodonService: MastodonService,
    private readonly slackService: SlackService,
    private readonly discordService: DiscordService,
    private readonly googleDriveService: GoogleDriveService,
    private readonly googlePhotosService: GooglePhotosService,
    private readonly googleCalendarService: GoogleCalendarService,
    private readonly outlookCalendarService: OutlookCalendarService,
    private readonly oneDriveService: OneDriveService,
    private readonly dropboxService: DropboxService,
    private readonly unsplashService: UnsplashService,
    private readonly redditService: RedditService,
    private readonly slackBackfill: SlackBackfillService,
    private readonly inboxService: InboxService,
    private readonly telegramConnectService: TelegramConnectService,
    private readonly telegramService: TelegramService,
    private readonly whatsappService: WhatsAppService,
    private readonly whatsappOnboardingService: WhatsAppOnboardingService,
    // Calendar two-way sync (Task E). Circular module pair
    // (ChannelsModule ↔ CalendarSyncModule) → forwardRef on the provider tokens.
    @Inject(forwardRef(() => CalendarSubscriptionService))
    private readonly calendarSubscriptionService: CalendarSubscriptionService,
    @Inject(forwardRef(() => CalendarPushSyncService))
    private readonly calendarPushSyncService: CalendarPushSyncService,
    @InjectQueue(CALENDAR_RECONCILE_QUEUE)
    private readonly calendarReconcileQueue: Queue,
    private readonly youtubeDataDeletion: YoutubeDataDeletionService,
    private readonly googleRevoke: GoogleOauthRevokeService,
    private readonly access: WorkspaceAccessService,
    private readonly mentionLookup: MentionLookupService,
    private readonly disconnects: ChannelDisconnectService,
    private readonly channelConnect: ChannelConnectService,
    private readonly connectLinkAccess: ConnectLinkAccessService,
    private readonly connectLinkConnect: ConnectLinkConnectService,
  ) {}

  /**
   * ONE rule for the generic connect routes (`oauth/initiate`, `complete-oauth`,
   * `reconnect`), which take the platform from the request: WhatsApp is refused
   * for EVERYONE, testers included. It connects only through Embedded Signup or
   * manual connect (both verify with Meta); the generic OAuth callback has no
   * WhatsApp branch, and `complete-oauth` would store any phone-number id and
   * token unverified, letting a caller squat a real business's number (inbound
   * routing picks the oldest channel for a `phone_number_id`).
   */
  private assertNotWhatsApp(platform: string | null | undefined): void {
    if (platform === 'whatsapp') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WHATSAPP_CONNECT_ROUTE',
        message: 'Connect WhatsApp from Channels.',
      });
    }
  }

  /**
   * Where a callback for a connect-link state goes back to: `/c/<token>`.
   * Null when the link row is gone, or when the link is not the state's own
   * (another workspace or sender: a forged state never learns the link's
   * URL). The main callback path refuses both; the early exits fall back to
   * the team error page.
   */
  private async connectLinkTarget(
    linkId: string,
    owner: StateOwner,
    frontendUrl: string,
  ): Promise<CallbackTarget | null> {
    const found = await this.connectLinkAccess.linkOfState(linkId, owner);
    return found.status === 'own' && found.rawToken
      ? callbackTarget({ frontendUrl, linkRaw: found.rawToken })
      : null;
  }

  /**
   * The link target of a state that is NOT being consumed (the network sent
   * an error, or validation failed - including a state that timed out while
   * the visitor sat on the network's login page). Never throws: a lookup
   * failure, or a state older than the peek grace, just leaves the old team
   * error page.
   */
  private async connectLinkTargetOfState(
    state: string | undefined,
    frontendUrl: string,
  ): Promise<CallbackTarget | null> {
    if (!state) return null;
    try {
      const peeked = await this.oauthService.peekState(state);
      const linkId = connectLinkIdOf(peeked?.additionalData);
      return peeked && linkId
        ? await this.connectLinkTarget(linkId, peeked, frontendUrl)
        : null;
    } catch (err) {
      this.logger.warn(
        `Connect-link lookup for an OAuth error failed: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Load a channel addressed only by its numeric id (body `channelId`) and
   * prove the caller may act on the channel's OWN workspace.
   *
   * These routes have no workspace in the path, so WorkspaceRoleGuard cannot
   * protect them. A bare id lookup would let any logged-in user publish as,
   * delete from, or read any customer's channel. Not-a-member and
   * no-such-channel are both NotFound, so ids cannot be probed.
   */
  private async getChannelForCaller(
    channelId: number,
    userId: string,
    cap: Capability,
  ) {
    const channel = await this.channelService.getChannelForPosting(channelId);
    await this.access.assertCan(channel.workspaceId, userId, cap);
    return channel;
  }

  // ==========================================================================
  // OAuth Flow Endpoints
  // ==========================================================================

  /**
   * Initiate OAuth flow - returns authorization URL.
   *
   * For Facebook, pass `additionalData: { intent: 'ads' }` in the request body
   * to request only the ads-related scopes (ads_management, ads_read,
   * leads_retrieval, pages_manage_ads, business_management) instead of the
   * full base scope list. The `intent` value is persisted in the OAuth state
   * row so that the callback can identify the flow type.
   *
   * Default intent is 'connect' (full base scopes for posting + inbox).
   *
   * This stores a TEAM state: only the team keys of `additionalData` are
   * kept (TEAM_OAUTH_STATE_KEYS). `connectLinkId` in particular is dropped -
   * only the public link start may write a link state.
   */
  @Post('workspaces/:workspaceId/oauth/initiate')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async initiateOAuth(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: InitiateOAuthDto,
  ) {
    this.assertNotWhatsApp(dto.platform);
    return await this.oauthService.initiateOAuth(workspaceId, user.userId, {
      ...dto,
      additionalData: teamOAuthStateData(dto.additionalData),
    });
  }

  /**
   * OAuth connect error page (temporary - for debugging)
   */
  @Get('connect/error')
  async oauthConnectError(
    @Query('error') error: string,
    @Query('description') description: string,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/html');
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>OAuth Error</title></head>
        <body style="font-family: Arial, sans-serif; padding: 40px; text-align: center;">
          <h1 style="color: #dc3545;">❌ OAuth Connection Failed</h1>
          <p><strong>Error:</strong> ${error || 'Unknown error'}</p>
          ${description ? `<p><strong>Description:</strong> ${description}</p>` : ''}
          <p style="margin-top: 30px;">
            <a href="javascript:window.close()">Close this window</a>
          </p>
        </body>
      </html>
    `);
  }

  /**
   * OAuth connect success page (temporary - for debugging)
   */
  @Get('connect/success')
  async oauthConnectSuccess(
    @Query('platform') platform: string,
    @Query('workspaceId') workspaceId: string,
    @Query('accessToken') accessToken: string,
    @Query('refreshToken') refreshToken: string,
    @Query('expiresAt') expiresAt: string,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/html');
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>OAuth Success</title></head>
        <body style="font-family: Arial, sans-serif; padding: 40px; text-align: center;">
          <h1 style="color: #28a745;">✅ OAuth Connection Successful</h1>
          <p><strong>Platform:</strong> ${platform}</p>
          <p><strong>Workspace ID:</strong> ${workspaceId}</p>
          <p><strong>Access Token:</strong> ${accessToken ? accessToken.substring(0, 20) + '...' : 'N/A'}</p>
          <p><strong>Refresh Token:</strong> ${refreshToken ? 'Yes' : 'No'}</p>
          <p><strong>Expires At:</strong> ${expiresAt || 'N/A'}</p>
          <hr style="margin: 30px 0;" />
          <p>Now use the <code>/channels/workspaces/{workspaceId}/{platform}/connect</code> endpoint with the access token to complete the connection.</p>
          <p style="margin-top: 30px;">
            <a href="javascript:window.close()">Close this window</a>
          </p>
        </body>
      </html>
    `);
  }

  /**
   * OAuth callback - exchange code for tokens and create channel
   */
  @Get('oauth/:platform/callback')
  async oauthCallback(
    @Param('platform') platform: string,
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') error: string,
    @Query('error_description') errorDescription: string,
    @Query('error_code') errorCode: string,
    @Query('error_message') errorMessage: string,
    @Query() allQuery: Record<string, string>,
    @Res() res: Response,
  ) {
    // Delegate to platform-specific callbacks for platforms with custom OAuth flows
    if (platform === 'mastodon') {
      return this.mastodonOAuthCallback(code, state, res);
    }

    // Get frontend URL for redirect (use backend URL for debug pages)
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const backendUrl = process.env.APP_URL || 'http://localhost:3001';

    // Log incoming callback for debugging
    console.log(`[OAuth Callback] Platform: ${platform}`);
    console.log(
      `[OAuth Callback] ALL Query params: ${JSON.stringify(redactCallbackQuery(allQuery))}`,
    );
    console.log(
      `[OAuth Callback] State token received: ${state ? state.substring(0, 10) + '...' : 'MISSING'}`,
    );
    console.log(`[OAuth Callback] Code received: ${code ? 'YES' : 'NO'}`);
    console.log(`[OAuth Callback] Error: ${error || 'none'}`);

    // Where the browser goes: the team's /channels/connect/* pages, or - for
    // a state started from a client's link page - back to /c/<token>.
    let target = callbackTarget({ frontendUrl, linkRaw: null });
    // The link of a state from a link page, resolved (open, sender allowed).
    let linked: ResolvedConnectLink | null = null;
    let fromLink = false;
    const codeOf = (err: unknown) =>
      fromLink ? linkErrorCodeOf(err) : errorCodeOf(err);

    try {
      // The client cancelled or declined on the network's own screen. There
      // is no code to exchange; a link visitor still goes back to the link
      // page (the state is only peeked, not used up).
      if (error || errorCode || errorMessage) {
        const linkTarget = await this.connectLinkTargetOfState(
          state,
          frontendUrl,
        );
        if (linkTarget) {
          const message = error
            ? errorDescription || error
            : errorMessage || errorCode || 'facebook_error';
          return res.redirect(linkTarget.error(message, NETWORK_DECLINED));
        }
      }

      // Check for OAuth error (standard format)
      if (error) {
        const errorUrl = `${frontendUrl}/channels/connect/error?error=${encodeURIComponent(error)}&description=${encodeURIComponent(errorDescription || '')}`;
        return res.redirect(errorUrl);
      }

      // Check for Facebook-specific error format (error_code, error_message)
      if (errorCode || errorMessage) {
        console.log(
          `[OAuth Callback] Facebook error: code=${errorCode}, message=${errorMessage}`,
        );
        const errorUrl = `${frontendUrl}/channels/connect/error?error=${encodeURIComponent(errorCode || 'facebook_error')}&description=${encodeURIComponent(errorMessage || 'Unknown Facebook error')}`;
        return res.redirect(errorUrl);
      }

      // Check if state is missing
      if (!state) {
        console.log(
          '[OAuth Callback] ERROR: State token is missing from callback',
        );
        const errorUrl = `${frontendUrl}/channels/connect/error?error=${encodeURIComponent('State token missing')}&description=${encodeURIComponent('The platform did not return the state parameter. This may be a configuration issue.')}`;
        return res.redirect(errorUrl);
      }

      // Validate state and get stored data
      console.log(`[OAuth Callback] Validating state token...`);
      let stateData: Awaited<ReturnType<OAuthService['validateState']>>;
      try {
        stateData = await this.oauthService.validateState(state);
      } catch (stateError) {
        // An expired or replayed state of a link still lands on the link
        // page (peekState answers up to LINK_STATE_PEEK_GRACE_MS past expiry).
        const linkTarget = await this.connectLinkTargetOfState(
          state,
          frontendUrl,
        );
        if (linkTarget) {
          target = linkTarget;
          fromLink = true;
        }
        throw stateError;
      }
      console.log(
        `[OAuth Callback] State validated successfully for workspace: ${stateData.workspaceId}`,
      );

      // A connect started from a client's link page: re-check the link (it
      // may have been cancelled or expired, or the sender removed, while the
      // client was on the network) before the code is spent, and only for a
      // network the link offers. Everything below then creates the channels
      // server-side, marked with the link, and answers on the link page.
      const connectLinkId = connectLinkIdOf(stateData.additionalData);
      if (connectLinkId) {
        // Only the public start writes a link state, always for the link's
        // own workspace and sender. A state naming another workspace's link
        // (or another sender's) is forged: an invalid state, answered on the
        // team error page - no code spent, no /c/<token>.
        const found = await this.connectLinkAccess.linkOfState(
          connectLinkId,
          stateData,
        );
        if (found.status === 'foreign') {
          throw new UnauthorizedException(
            'Invalid OAuth state - not started from this link',
          );
        }
        fromLink = true;
        if (found.status === 'own' && found.rawToken) {
          target = callbackTarget({ frontendUrl, linkRaw: found.rawToken });
        }
        // The state was started for one network: it only completes there.
        if (stateData.platform !== platform) {
          throw new UnauthorizedException(
            'Invalid OAuth state - started for another network',
          );
        }
        linked = await this.connectLinkAccess.resolveById(connectLinkId);
        // Defence in depth: the link just resolved must still be the state's.
        if (!isStateOfLink(linked.link, stateData)) {
          fromLink = false;
          target = callbackTarget({ frontendUrl, linkRaw: null });
          throw new UnauthorizedException(
            'Invalid OAuth state - not started from this link',
          );
        }
        if (!linked.link.networks.includes(platform)) {
          throw connectLinkError(
            'NETWORK_NOT_OFFERED',
            'This link does not offer that network.',
          );
        }
      }
      const linkMark = linked
        ? this.connectLinkConnect.markOf(linked)
        : undefined;

      // Get the stored redirect_uri to ensure exact match during token exchange
      const storedRedirectUri = stateData.additionalData?._oauthRedirectUri as
        | string
        | undefined;
      console.log(
        `[OAuth Callback] Stored redirect_uri: ${storedRedirectUri || 'NOT FOUND'}`,
      );

      // Slack: intercept before generic token exchange — uses its own Web API SDK
      if (platform === 'slack') {
        try {
          console.log(
            '[OAuth Callback] Slack: exchanging code for bot token...',
          );
          const slackRedirectUri =
            storedRedirectUri ||
            `${(process.env.APP_URL || 'http://localhost:3000').trim().replace(/\/+$/, '')}/channels/oauth/slack/callback`;

          const tokenResp = await this.slackService.exchangeCode(
            code,
            slackRedirectUri,
          );

          const botProfile = await this.slackService.getBotProfile(
            tokenResp.access_token,
            tokenResp.bot_user_id,
          );

          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'slack',
              accountType: 'workspace',
              platformAccountId: tokenResp.team.id,
              accountName: tokenResp.team.name,
              username: botProfile.name,
              profilePictureUrl: botProfile.avatar ?? undefined,
              accessToken: tokenResp.access_token,
              refreshToken: undefined,
              tokenExpiresAt: undefined,
              permissions: tokenResp.scope.split(','),
              capabilities: {
                canPost: false,
                canSchedule: false,
                canReadAnalytics: false,
                canReply: true,
                canDelete: false,
                supportedMediaTypes: [],
                maxMediaPerPost: 0,
                maxTextLength: 40000,
              },
              metadata: {
                botUserId: tokenResp.bot_user_id,
                teamId: tokenResp.team.id,
                teamName: tokenResp.team.name,
                enterpriseId: tokenResp.enterprise?.id ?? null,
                scopes: tokenResp.scope.split(','),
              },
            },
          );

          console.log(`[OAuth Callback] Slack channel created: ${channel.id}`);

          return res.redirect(target.success('slack', channel.id));
        } catch (slackError) {
          console.error('[OAuth Callback] Slack setup failed:', slackError);
          return res.redirect(
            target.error(
              'Slack setup failed: ' +
                (slackError instanceof Error
                  ? slackError.message
                  : 'Unknown error'),
              codeOf(slackError),
            ),
          );
        }
      }

      // Discord: bot-invite flow — the token response carries the guild the bot
      // was added to. We use the single shared bot token (env) at runtime, so we
      // only need to record the guild_id → workspace mapping here.
      if (platform === 'discord') {
        try {
          console.log('[OAuth Callback] Discord: exchanging code for guild...');
          const discordRedirectUri =
            storedRedirectUri ||
            `${(process.env.APP_URL || 'http://localhost:3000').trim().replace(/\/+$/, '')}/channels/oauth/discord/callback`;

          const { guildId, guildName, guildIconUrl, accessToken } =
            await this.discordService.exchangeOAuthCode(
              code,
              discordRedirectUri,
            );

          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'discord',
              accountType: 'server',
              platformAccountId: guildId,
              accountName: guildName ?? `Discord server ${guildId}`,
              username: guildName ?? guildId,
              profilePictureUrl: guildIconUrl ?? undefined,
              accessToken,
              refreshToken: undefined,
              tokenExpiresAt: undefined,
              permissions: ['bot', 'guilds', 'messages.read'],
              capabilities: {
                canPost: false,
                canSchedule: false,
                canReadAnalytics: false,
                canReply: true,
                canDelete: true,
                supportedMediaTypes: [],
                maxMediaPerPost: 0,
                maxTextLength: 2000,
              },
              metadata: {
                guildId,
                guildName: guildName ?? null,
              },
            },
          );

          console.log(
            `[OAuth Callback] Discord channel created: ${channel.id}`,
          );
          return res.redirect(target.success('discord', channel.id));
        } catch (discordError) {
          console.error('[OAuth Callback] Discord setup failed:', discordError);
          return res.redirect(
            target.error(
              'Discord setup failed: ' +
                (discordError instanceof Error
                  ? discordError.message
                  : 'Unknown error'),
              codeOf(discordError),
            ),
          );
        }
      }

      // Exchange code for tokens
      const tokens = await this.oauthService.exchangeCodeForTokens(
        platform as SupportedPlatform,
        code,
        stateData.codeVerifier,
        storedRedirectUri,
      );

      // Calculate token expiration
      let tokenExpiresAt: Date | null = null;
      if (tokens.expiresIn) {
        tokenExpiresAt = new Date();
        tokenExpiresAt.setSeconds(
          tokenExpiresAt.getSeconds() + tokens.expiresIn,
        );
      }

      // Special handling for Twitter: auto-create channel and chain to OAuth 1.0a
      if (platform === 'twitter') {
        // Set once the X channel exists: a later failure (the OAuth 1.0a
        // request token) no longer means "not connected".
        let xChannelCreated = false;
        try {
          console.log(
            '[OAuth Callback] Twitter: Auto-creating channel and initiating OAuth 1.0a...',
          );

          // Get Twitter user profile
          const twitterUser = await this.twitterService.getCurrentUser(
            tokens.accessToken,
          );

          // Create the Twitter channel automatically
          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'twitter',
              accountType: 'profile',
              platformAccountId: twitterUser.id,
              accountName: twitterUser.name,
              username: twitterUser.username || undefined,
              profilePictureUrl: twitterUser.profileImageUrl || undefined,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken || undefined,
              tokenExpiresAt: tokenExpiresAt?.toISOString(),
              permissions: PLATFORM_CONFIG.twitter.oauthScopes,
              capabilities: {
                canPost: true,
                canSchedule: true,
                canReadAnalytics: true,
                canReply: true,
                canDelete: true,
                supportedMediaTypes: ['text', 'image', 'video', 'gif'],
                maxMediaPerPost: 4,
                maxTextLength: 280,
              },
              metadata: {
                description: twitterUser.description,
                verified: twitterUser.verified,
                verifiedType: twitterUser.verifiedType,
                followersCount: twitterUser.publicMetrics.followersCount,
                followingCount: twitterUser.publicMetrics.followingCount,
                tweetCount: twitterUser.publicMetrics.tweetCount,
                createdAt: twitterUser.createdAt,
              },
            },
            linkMark,
          );

          console.log(
            `[OAuth Callback] Twitter channel created: ${channel.id}`,
          );
          xChannelCreated = true;
          if (linked) {
            await this.connectLinkConnect.notifyConnected(linked, channel);
          }

          // Initiate OAuth 1.0a for media upload support
          const oauth1CallbackUrl = `${backendUrl}/channels/oauth/twitter/oauth1/callback`;
          const oauth1Result =
            await this.twitterService.getOAuth1RequestToken(oauth1CallbackUrl);

          // Store OAuth 1.0a state with channel ID (and the link, so the
          // OAuth 1.0a callback returns a link visitor to the link page)
          await this.channelService.createOAuthState(
            stateData.workspaceId,
            stateData.userId,
            'twitter',
            oauth1Result.oauthToken,
            oauth1CallbackUrl,
            oauth1Result.oauthTokenSecret,
            linked
              ? {
                  channelId: channel.id.toString(),
                  connectLinkId: linked.link.id,
                }
              : { channelId: channel.id.toString() },
          );

          console.log(
            '[OAuth Callback] Twitter: Redirecting to OAuth 1.0a authorization...',
          );

          // Redirect directly to Twitter OAuth 1.0a authorization
          return res.redirect(oauth1Result.authorizationUrl);
        } catch (twitterError) {
          console.error(
            '[OAuth Callback] Twitter auto-setup failed:',
            twitterError,
          );
          // A link visitor whose X account is connected is told so, as for a
          // declined media step - not that the connect failed.
          if (linked && xChannelCreated) {
            return res.redirect(
              target.error(X_MEDIA_DECLINED_MESSAGE, NETWORK_DECLINED),
            );
          }
          return res.redirect(
            target.error(
              'Twitter setup failed: ' +
                (twitterError instanceof Error
                  ? twitterError.message
                  : 'Unknown error'),
              codeOf(twitterError),
            ),
          );
        }
      }

      // Instagram Business Login: Auto-create channel
      if (platform === 'instagram') {
        try {
          console.log(
            '[OAuth Callback] Instagram Business Login: Auto-creating channel...',
          );

          // Instagram Business Login returns short-lived token (1 hour)
          // Exchange for long-lived token (60 days)
          const longLivedTokenData =
            await this.instagramService.exchangeForLongLivedToken(
              tokens.accessToken,
            );
          const longLivedAccessToken = longLivedTokenData.accessToken;

          // Calculate expiration for long-lived token
          const longLivedExpiresAt = new Date();
          longLivedExpiresAt.setSeconds(
            longLivedExpiresAt.getSeconds() + longLivedTokenData.expiresIn,
          );

          // Get Instagram user profile using the long-lived token
          const instagramUser =
            await this.instagramService.getAccountInfoWithUserToken(
              longLivedAccessToken,
            );

          // Create the Instagram channel automatically
          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'instagram',
              accountType: 'business_account',
              platformAccountId: instagramUser.id,
              accountName: instagramUser.name,
              username: instagramUser.username,
              profilePictureUrl: instagramUser.profilePictureUrl || undefined,
              accessToken: longLivedAccessToken,
              tokenExpiresAt: longLivedExpiresAt.toISOString(),
              permissions: PLATFORM_CONFIG.instagram.oauthScopes,
              capabilities: {
                canPost: true,
                canSchedule: true,
                canReadAnalytics: true,
                canReply: true,
                canDelete: false, // Instagram API doesn't support delete
                supportedMediaTypes: ['image', 'video', 'carousel'],
                maxMediaPerPost: 20, // Instagram carousel cap
                maxTextLength: 2200,
              },
              metadata: {
                biography: instagramUser.biography,
                followersCount: instagramUser.followersCount,
                followsCount: instagramUser.followsCount,
                mediaCount: instagramUser.mediaCount,
                tokenType: 'instagram_business_login',
                // The IG professional account ID (`user_id`) that webhook
                // notifications carry as `entry.id`. `platformAccountId` above
                // is the app-scoped `id`, which Graph read/publish uses but
                // webhooks never send — so we key webhook lookups off this.
                igWebhookId: instagramUser.userId ?? null,
              },
            },
            linkMark,
          );

          console.log(
            `[OAuth Callback] Instagram channel created: ${channel.id}`,
          );
          if (linked) {
            await this.connectLinkConnect.notifyConnected(linked, channel);
          }

          // Redirect to frontend success page
          return res.redirect(target.success('instagram', channel.id));
        } catch (igError) {
          console.error('[OAuth Callback] Instagram setup failed:', igError);
          return res.redirect(
            target.error(
              'Instagram setup failed: ' +
                (igError instanceof Error ? igError.message : 'Unknown error'),
              codeOf(igError),
            ),
          );
        }
      }

      // Threads: Auto-create channel. `tokens` already holds the 60-day token
      // and its lifetime: exchangeCodeForTokens swaps Threads' 1-hour token,
      // so `tokenExpiresAt` above is set and the renewal cron can act on it.
      if (platform === 'threads') {
        try {
          console.log('[OAuth Callback] Threads: Auto-creating channel...');

          // Get Threads user profile
          const threadsUser = await this.threadsService.getUserProfile(
            tokens.accessToken,
          );

          // Create the Threads channel automatically
          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'threads',
              accountType: 'profile',
              platformAccountId: threadsUser.id,
              accountName: threadsUser.name || threadsUser.username,
              username: threadsUser.username,
              profilePictureUrl: threadsUser.profilePictureUrl || undefined,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken || undefined,
              tokenExpiresAt: tokenExpiresAt?.toISOString(),
              permissions: PLATFORM_CONFIG.threads.oauthScopes,
              capabilities: {
                canPost: true,
                canSchedule: true,
                canReadAnalytics: true,
                canReply: true,
                canDelete: true,
                supportedMediaTypes: ['text', 'image', 'video'],
                maxMediaPerPost: 10,
                maxTextLength: 500,
              },
              metadata: {
                biography: threadsUser.biography,
                threadsProfileUrl: threadsUser.threadsProfileUrl,
              },
            },
            linkMark,
          );

          console.log(
            `[OAuth Callback] Threads channel created: ${channel.id}`,
          );
          if (linked) {
            await this.connectLinkConnect.notifyConnected(linked, channel);
          }

          // Redirect to frontend success page
          return res.redirect(target.success('threads', channel.id));
        } catch (threadsError) {
          console.error('[OAuth Callback] Threads setup failed:', threadsError);
          return res.redirect(
            target.error(
              'Threads setup failed: ' +
                (threadsError instanceof Error
                  ? threadsError.message
                  : 'Unknown error'),
              codeOf(threadsError),
            ),
          );
        }
      }

      // TikTok: Auto-create channel to ensure refresh token is saved
      if (platform === 'tiktok') {
        try {
          console.log('[OAuth Callback] TikTok: Auto-creating channel...');
          console.log(
            `[OAuth Callback] TikTok tokens - accessToken: ${tokens.accessToken ? 'YES' : 'NO'}, refreshToken: ${tokens.refreshToken ? 'YES' : 'NO'}, expiresIn: ${tokens.expiresIn}`,
          );

          // Get TikTok user profile
          const tiktokUser = await this.tiktokService.getCurrentUser(
            tokens.accessToken,
          );

          // Create the TikTok channel automatically
          const channel = await this.channelService.createChannel(
            stateData.workspaceId,
            stateData.userId,
            {
              platform: 'tiktok',
              accountType: 'business_account',
              platformAccountId: tiktokUser.id,
              accountName: tiktokUser.displayName || tiktokUser.username,
              username: tiktokUser.username || undefined,
              profilePictureUrl: tiktokUser.avatarUrl || undefined,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken || undefined,
              tokenExpiresAt: tokenExpiresAt?.toISOString(),
              permissions: PLATFORM_CONFIG.tiktok.oauthScopes,
              capabilities: {
                canPost: true,
                canSchedule: true,
                canReadAnalytics: true,
                canReply: false,
                canDelete: false,
                supportedMediaTypes: ['video'],
                maxMediaPerPost: 1,
                maxTextLength: 2200,
              },
              metadata: {
                followerCount: tiktokUser.followerCount,
                followingCount: tiktokUser.followingCount,
                likesCount: tiktokUser.likesCount,
                videoCount: tiktokUser.videoCount,
                isVerified: tiktokUser.isVerified,
              },
            },
            linkMark,
          );

          console.log(`[OAuth Callback] TikTok channel created: ${channel.id}`);
          if (linked) {
            await this.connectLinkConnect.notifyConnected(linked, channel);
          }

          // Redirect to frontend success page
          return res.redirect(target.success('tiktok', channel.id));
        } catch (tiktokError) {
          console.error('[OAuth Callback] TikTok setup failed:', tiktokError);
          return res.redirect(
            target.error(
              'TikTok setup failed: ' +
                (tiktokError instanceof Error
                  ? tiktokError.message
                  : 'Unknown error'),
              codeOf(tiktokError),
            ),
          );
        }
      }

      // Calendar (Google / Outlook): Auto-create a storage-type channel so the
      // connect flow actually completes. Calendar channels are NOT publishable
      // (all posting capabilities false) — they mirror the cloud-storage shape.
      if (platform === 'google_calendar' || platform === 'outlook_calendar') {
        console.log(
          `[OAuth Callback] ${platform}: Auto-creating calendar channel...`,
        );

        // Fetch a primary-calendar identity for a friendly account name.
        // Let any failure propagate to the outer callback error handling.
        const primaryCalendar =
          platform === 'google_calendar'
            ? await this.googleCalendarService.getPrimaryCalendar(
                tokens.accessToken,
              )
            : await this.outlookCalendarService.getPrimaryCalendar(
                tokens.accessToken,
              );

        // Calendar identities lack a stable account id, so use a stable
        // per-workspace id (mirrors connectGooglePhotos). One calendar
        // connection per provider per workspace; reconnect updates it.
        const accountName =
          primaryCalendar?.summary ||
          (platform === 'google_calendar'
            ? 'Google Calendar'
            : 'Outlook Calendar');

        const channel = await this.channelService.createChannel(
          stateData.workspaceId,
          stateData.userId,
          {
            platform,
            accountType: 'storage',
            platformAccountId: `${platform}:${stateData.workspaceId}`,
            accountName,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken || undefined,
            tokenExpiresAt: tokenExpiresAt?.toISOString(),
            permissions:
              platform === 'google_calendar'
                ? PLATFORM_CONFIG.google_calendar.oauthScopes
                : PLATFORM_CONFIG.outlook_calendar.oauthScopes,
            capabilities: {
              canPost: false,
              canSchedule: false,
              canReadAnalytics: false,
              canReply: false,
              canDelete: false,
              supportedMediaTypes: [],
              maxMediaPerPost: 0,
              maxTextLength: 0,
            },
            metadata: {
              calendarId: primaryCalendar?.id ?? null,
              calendarName: primaryCalendar?.summary ?? null,
              platformAccountId: `${platform}:${stateData.workspaceId}`,
              accountName,
            },
          },
        );

        console.log(
          `[OAuth Callback] ${platform} channel created: ${channel.id}`,
        );

        // Calendar two-way sync — arm it immediately, but NEVER at the cost of
        // the connect flow: all three are fire-and-forget.
        //   1. subscribe   → provider push notifications (needs a public HTTPS
        //                    callback; silently skipped in local dev)
        //   2. reconcile   → first delta pull, so the user's existing events
        //                    show up in the calendar right away
        //   3. backfill    → push already-scheduled posts onto the new calendar
        // If (1) fails, the 15-min reconcile poll still keeps the sync correct.
        void this.calendarSubscriptionService
          .subscribe(channel.id)
          .catch((err) =>
            this.logger.warn(
              `Calendar push subscription failed for channel ${channel.id} (non-blocking — the reconcile poll covers it): ${(err as Error).message}`,
            ),
          );

        void this.calendarReconcileQueue
          .add(
            CALENDAR_RECONCILE_JOB,
            { channelId: channel.id },
            { jobId: `calendar-reconcile-${channel.id}-connect-${Date.now()}` },
          )
          .catch((err: Error) =>
            this.logger.warn(
              `Initial calendar reconcile enqueue failed for channel ${channel.id}: ${err.message}`,
            ),
          );

        void this.calendarPushSyncService
          .backfillWorkspace(stateData.workspaceId)
          .catch((err) =>
            this.logger.warn(
              `Calendar backfill failed for workspace ${stateData.workspaceId}: ${(err as Error).message}`,
            ),
          );

        return res.redirect(
          `${frontendUrl}/channels/connect/success?platform=${platform}&channelId=${channel.id}`,
        );
      }

      // A link connect never sends tokens to the browser: LinkedIn, YouTube
      // and Pinterest are created here; Facebook's user token is parked as a
      // selection for the link page's Pages picker.
      if (linked) {
        const result = await this.connectLinkConnect.connectFromTokens(
          linked,
          platform,
          {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken || undefined,
            tokenExpiresAt: tokenExpiresAt?.toISOString(),
          },
        );
        return res.redirect(
          result.kind === 'selection'
            ? target.selection(result.id)
            : target.success(platform, result.channel.id),
        );
      }

      // Default flow for other platforms: Redirect to frontend with success and tokens
      // Frontend will fetch account info and complete the channel creation
      const successUrl = new URL(`${frontendUrl}/channels/connect/success`);
      successUrl.searchParams.set('platform', platform);
      successUrl.searchParams.set('workspaceId', stateData.workspaceId);
      successUrl.searchParams.set('accessToken', tokens.accessToken);
      if (tokens.refreshToken) {
        successUrl.searchParams.set('refreshToken', tokens.refreshToken);
      }
      if (tokenExpiresAt) {
        successUrl.searchParams.set('expiresAt', tokenExpiresAt.toISOString());
      }

      return res.redirect(successUrl.toString());
    } catch (err) {
      console.log(`[OAuth Callback] ERROR: ${err.message || 'Unknown error'}`);
      console.log(`[OAuth Callback] Full error:`, err);
      // A coded refusal (CHANNEL_LIMIT_REACHED, LINK_REVOKED, ...) keeps its
      // code through the redirect, so the page can offer the upgrade or show
      // the link's status instead of a bare error.
      return res.redirect(
        target.error(
          err.message || 'Unknown error',
          codeOf(err),
          'State token: ' +
            (state ? state.substring(0, 10) + '...' : 'missing'),
        ),
      );
    }
  }

  /**
   * Complete channel connection after OAuth (called by frontend with account data)
   */
  @Post('workspaces/:workspaceId/complete-oauth')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async completeOAuth(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: CreateChannelDto,
  ) {
    // WhatsApp is never created from caller-supplied account data: this route
    // would store any phone-number id and token without asking Meta, and inbound
    // routing picks the oldest channel for a number, so it could squat a real
    // business's number. It connects only through Embedded Signup or the manual
    // connect route, which verify with Meta. Refused for EVERYONE, testers too.
    this.assertNotWhatsApp(dto.platform);
    return await this.channelService.createChannel(
      workspaceId,
      user.userId,
      dto,
    );
  }

  // ==========================================================================
  // Channel CRUD Endpoints
  // ==========================================================================

  /**
   * Get all channels for a workspace
   */
  @Get('workspaces/:workspaceId')
  @RequireCapability('posts:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getWorkspaceChannels(
    @Param('workspaceId') workspaceId: string,
    @Query() query: ChannelQueryDto,
  ) {
    return await this.channelService.getWorkspaceChannels(workspaceId, query);
  }

  // ==========================================================================
  // Statistics Endpoints
  // ==========================================================================
  // Declared BEFORE `GET workspaces/:workspaceId/:channelId`: Express matches
  // routes in registration order, and Nest registers them in declaration
  // order, so below it `/stats` and `/expiring` were read as a channel id.

  /**
   * Get channel statistics for a workspace
   */
  @Get('workspaces/:workspaceId/stats')
  @RequireCapability('analytics:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getChannelStats(@Param('workspaceId') workspaceId: string) {
    return await this.channelService.getChannelStats(workspaceId);
  }

  /**
   * Channels whose access token or refresh token runs out within `days`
   * (default 7).
   */
  @Get('workspaces/:workspaceId/expiring')
  @RequireCapability('analytics:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getExpiringChannels(
    @Param('workspaceId') workspaceId: string,
    @Query('days') days?: string,
  ) {
    return this.channelService.getExpiringChannels(
      workspaceId,
      days ? parseInt(days, 10) : 7,
    );
  }

  /**
   * Get a single channel
   */
  @Get('workspaces/:workspaceId/:channelId')
  @RequireCapability('posts:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    return await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );
  }

  /**
   * Reorder channels. Declared before `PUT workspaces/:workspaceId/:channelId`,
   * which would otherwise take `reorder` for a channel id.
   */
  @Put('workspaces/:workspaceId/reorder')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.OK)
  async reorderChannels(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: ReorderChannelsDto,
  ) {
    await this.channelService.reorderChannels(workspaceId, dto.channelIds);
    return { message: 'Channels reordered successfully' };
  }

  /**
   * Update a channel
   */
  @Put('workspaces/:workspaceId/:channelId')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:manage')
  async updateChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: UpdateChannelDto,
  ) {
    return await this.channelService.updateChannel(
      parseInt(channelId, 10),
      workspaceId,
      dto,
    );
  }

  /**
   * Disconnect a channel. Soft by default: it stays as history, its
   * scheduled posts pause, and the disconnect can be undone (`/restore`) for
   * CHANNEL_RESTORE_WINDOW_MS; then its tokens are cleared - or the channel
   * is deleted, where the platform's policy requires (disconnect-policy.ts).
   * `?deleteHistory=true` (and every integration) is the old hard delete:
   * gone at once with its history and unpublished posts, no undo. Also how a
   * disconnected channel's history is deleted later.
   */
  @Delete('workspaces/:workspaceId/:channelId')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async deleteChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Query() query: DisconnectChannelQueryDto,
    @CurrentUser() user: { userId: string },
  ): Promise<DisconnectChannelResponse> {
    return this.disconnects.disconnect(
      workspaceId,
      parseInt(channelId, 10),
      user.userId,
      { deleteHistory: query.deleteHistory === true },
    );
  }

  /**
   * Undo a disconnect: only while the channel is disconnected and its undo
   * window is open. Takes its slot back (409 CHANNEL_LIMIT_REACHED when the
   * account is full), restores its status and sync, and releases its paused
   * posts (those that came due meanwhile go out now - counted in
   * `overdueCount`). 409 RESTORE_WINDOW_CLOSED once the window has passed.
   */
  @Post('workspaces/:workspaceId/:channelId/restore')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async restoreChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ): Promise<RestoreChannelResponse> {
    return this.disconnects.restore(workspaceId, parseInt(channelId, 10));
  }

  /**
   * Explicit user-initiated deletion of all YouTube data for a channel.
   * Required by YouTube Developer Policy III.E.4, which wants a stated
   * capability rather than a side-effect of disconnecting.
   *
   * This does NOT delete the channel row itself (that stays `deleteChannel`'s
   * job) — but it does deactivate the channel (connection_status='expired',
   * is_active=false) as part of the same operation. Without that, the row
   * stays a live, polled connection: `InboxPollScheduler` would re-ingest the
   * very comments just deleted within ~30 seconds, and the dead refresh token
   * left behind by the revoke below would silently fail every publish until
   * the weekly authorization check notices, up to 7 days later. So the
   * channel is NOT left "connected" after this call — reconnect it to resume
   * using it.
   *
   * Also revokes the Google grant when no other Google channel remains, matching
   * the disconnect path — the user is withdrawing consent either way.
   */
  @Delete('workspaces/:workspaceId/:channelId/youtube-data')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  async deleteYoutubeData(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const id = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(id, workspaceId);

    if (channel.platform !== 'youtube') {
      throw new BadRequestException('This channel is not a YouTube channel');
    }

    const summary = await this.youtubeDataDeletion.deleteAllYoutubeData(
      id,
      workspaceId,
    );

    try {
      const accessToken = await this.channelService.getAccessToken(
        id,
        workspaceId,
      );
      await this.googleRevoke.revokeIfLastGoogleChannel(
        id,
        workspaceId,
        'youtube',
        accessToken,
      );
    } catch {
      // Best effort — the data is already gone, which is what was requested.
    }

    // Deactivate LAST, after the revoke attempt has had a chance to read a
    // still-valid access token. Stops InboxPollScheduler from re-ingesting
    // the data just deleted and stops publishing from silently failing
    // against a now-dead grant.
    await this.youtubeDataDeletion.deactivateChannel(id, workspaceId);

    return {
      success: true,
      message:
        'Your YouTube inbox comments, metrics, and channel snapshots for this channel have been deleted. The channel has been deactivated to prevent re-ingestion — reconnect it if you want to resume using it.',
      deleted: summary,
    };
  }

  // ==========================================================================
  // Token Management Endpoints
  // ==========================================================================

  /**
   * Refresh tokens for a channel
   */
  @Post('workspaces/:workspaceId/:channelId/refresh-token')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.OK)
  async refreshToken(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const channel = await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );

    const refreshToken = await this.channelService.getRefreshToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    if (!refreshToken) {
      throw new Error('No refresh token available for this channel');
    }

    const tokens = await this.oauthService.refreshAccessToken(
      channel.platform as SupportedPlatform,
      refreshToken,
    );

    let tokenExpiresAt: string | undefined;
    if (tokens.expiresIn) {
      const expiresDate = new Date();
      expiresDate.setSeconds(expiresDate.getSeconds() + tokens.expiresIn);
      tokenExpiresAt = expiresDate.toISOString();
    }

    await this.channelService.updateTokens(
      parseInt(channelId, 10),
      workspaceId,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || undefined,
        tokenExpiresAt,
      },
    );

    return { message: 'Token refreshed successfully' };
  }

  /**
   * Reconnect a channel (initiate new OAuth flow)
   */
  @Post('workspaces/:workspaceId/:channelId/reconnect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async reconnectChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    const channel = await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );
    this.assertNotWhatsApp(channel.platform);

    return await this.oauthService.initiateOAuth(workspaceId, user.userId, {
      platform: channel.platform as SupportedPlatform,
      additionalData: { reconnectChannelId: channelId },
    });
  }

  /**
   * Force-reset a channel's status to 'connected' without going through
   * OAuth. Use when the analytics layer has misclassified a working channel
   * as expired (common with platforms whose analytics adapter is broken but
   * publishing works). The next sync attempt will re-flip if the token is
   * truly bad.
   */
  @Post('workspaces/:workspaceId/:channelId/force-connected')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async forceConnected(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    return this.channelService.forceMarkConnected(
      parseInt(channelId, 10),
      workspaceId,
    );
  }

  // ==========================================================================
  // Facebook/Instagram Specific Endpoints
  // ==========================================================================

  /**
   * Get Facebook Pages the user manages (after OAuth)
   * Returns pages with their Page Access Tokens and connected Instagram accounts
   */
  @Post('facebook/pages')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getFacebookPages(@Body() dto: FetchPagesDto) {
    return this.channelConnect.listFacebookPages(dto.accessToken);
  }

  /**
   * Debug endpoint to check token permissions
   * This helps diagnose why /me/accounts returns empty
   */
  @Post('facebook/debug-token')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async debugFacebookToken(@Body() dto: FetchPagesDto) {
    const graphApiUrl = 'https://graph.facebook.com/v18.0';

    // Get token debug info
    const debugUrl = new URL(`${graphApiUrl}/debug_token`);
    debugUrl.searchParams.set('input_token', dto.accessToken);
    debugUrl.searchParams.set('access_token', dto.accessToken);

    const debugResponse = await fetch(debugUrl.toString());
    const debugData = await debugResponse.json();

    // Get user info
    const meUrl = new URL(`${graphApiUrl}/me`);
    meUrl.searchParams.set('access_token', dto.accessToken);
    meUrl.searchParams.set('fields', 'id,name,email');

    const meResponse = await fetch(meUrl.toString());
    const meData = await meResponse.json();

    // Try /me/accounts with more logging
    const accountsUrl = new URL(`${graphApiUrl}/me/accounts`);
    accountsUrl.searchParams.set('access_token', dto.accessToken);
    accountsUrl.searchParams.set('fields', 'id,name,access_token');

    const accountsResponse = await fetch(accountsUrl.toString());
    const accountsData = await accountsResponse.json();

    return {
      tokenInfo: debugData.data || debugData,
      userInfo: meData,
      pagesResponse: accountsData,
      scopes: debugData.data?.scopes || [],
      hint:
        accountsData.data?.length === 0
          ? 'Empty pages array. You need to add yourself as a Test User in Meta App Dashboard -> App Roles -> Roles'
          : null,
    };
  }

  /**
   * Connect a Facebook Page as a channel
   * Automatically creates the channel with the Page Access Token
   */
  @Post('workspaces/:workspaceId/facebook/connect-page')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectFacebookPage(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: ConnectFacebookPageDto,
  ) {
    const { facebookChannel, instagramChannel } =
      await this.channelConnect.connectFacebookPage(workspaceId, user.userId, {
        userAccessToken: dto.userAccessToken,
        pageId: dto.pageId,
        includeInstagram: dto.includeInstagram,
        intent: dto.intent,
      });

    return {
      facebookChannel,
      instagramChannel,
      message: instagramChannel
        ? 'Facebook Page and Instagram account connected successfully'
        : 'Facebook Page connected successfully',
    };
  }

  /**
   * Get current Facebook user info
   */
  @Post('facebook/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getFacebookUser(@Body() dto: FetchPagesDto) {
    return await this.facebookService.getCurrentUser(dto.accessToken);
  }

  // ==========================================================================
  // Pinterest Specific Endpoints
  // ==========================================================================

  /**
   * Get Pinterest user info and connect as channel
   */
  @Post('workspaces/:workspaceId/pinterest/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectPinterest(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    const channel = await this.channelConnect.connectPinterest(
      workspaceId,
      user.userId,
      dto,
    );

    return {
      channel,
      message: 'Pinterest account connected successfully',
    };
  }

  /**
   * Get Pinterest user info
   */
  @Post('pinterest/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getPinterestUser(@Body() dto: FetchPagesDto) {
    return await this.pinterestService.getCurrentUser(dto.accessToken);
  }

  /**
   * Get Pinterest boards
   */
  @Post('pinterest/boards')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getPinterestBoards(@Body() dto: FetchPagesDto) {
    return await this.pinterestService.getUserBoards(dto.accessToken);
  }

  /**
   * Check a handle typed in the composer's `@` menu — an account outside
   * the workspace — on this channel's network, with its stored token.
   *
   * Bluesky and Mastodon only, where one cheap call answers it (see
   * MentionLookupService). The composer calls it for those two and inserts
   * the handle unchecked everywhere else, so any other platform is a 400.
   * Read-only; `posts:draft` like the other composer lookups.
   */
  @Get('workspaces/:workspaceId/:channelId/mention-lookup')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async lookupMention(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Query('handle') handle: string | undefined,
  ) {
    const id = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(id, workspaceId);
    const platform = channel.platform as MentionLookupPlatform;
    if (!(MENTION_LOOKUP_PLATFORMS as readonly string[]).includes(platform)) {
      throw new BadRequestException(
        `Handles cannot be checked on ${channel.platform}`,
      );
    }
    if (!handle || handle.length > 320) {
      throw new BadRequestException('A handle to check is required');
    }
    const accessToken = await this.channelService.getAccessToken(
      id,
      workspaceId,
    );
    return this.mentionLookup.lookup(
      platform,
      accessToken,
      channel.metadata,
      handle,
    );
  }

  /**
   * List Pinterest boards for a connected channel (composer board picker).
   * Verifies the channel belongs to the workspace and is a Pinterest channel,
   * then uses the stored OAuth token to fetch boards from Pinterest.
   */
  @Get('workspaces/:workspaceId/:channelId/pinterest/boards')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listPinterestBoardsForChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const channel = await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );

    if (channel.platform !== 'pinterest') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Pinterest channel`,
      );
    }

    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const boards = await this.pinterestService.listBoards(accessToken);
    return { boards };
  }

  /**
   * YouTube — list this channel's playlists.
   *
   * A workspace-scoped twin of `POST youtube/playlists`, which takes a
   * raw `accessToken` in its body. The composer never holds one of
   * those — tokens are stored server-side — so the composer could not
   * call it, which is why its Playlist row sat marked while
   * `youtube.publisher.ts` had been forwarding `playlistId` all along.
   */
  @Get('workspaces/:workspaceId/:channelId/youtube/playlists')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listYouTubePlaylistsForChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const channel = await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );

    if (channel.platform !== 'youtube') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a YouTube channel`,
      );
    }

    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const playlists = await this.youtubeService.getPlaylists(accessToken);
    return { playlists };
  }

  /**
   * List the sections of one board of a connected Pinterest channel
   * (composer board picker, second level).
   */
  @Get('workspaces/:workspaceId/:channelId/pinterest/boards/:boardId/sections')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listPinterestBoardSectionsForChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('boardId') boardId: string,
  ) {
    const numericId = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(
      numericId,
      workspaceId,
    );
    if (channel.platform !== 'pinterest') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Pinterest channel`,
      );
    }
    const accessToken = await this.channelService.getAccessToken(
      numericId,
      workspaceId,
    );
    const sections = await this.pinterestService.listBoardSections(
      accessToken,
      boardId,
    );
    return { sections };
  }

  /**
   * Create a section inside a board of a connected Pinterest channel.
   */
  @Post('workspaces/:workspaceId/:channelId/pinterest/boards/:boardId/sections')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async createPinterestBoardSection(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('boardId') boardId: string,
    @Body() dto: CreatePinterestBoardSectionDto,
  ) {
    const numericId = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(
      numericId,
      workspaceId,
    );
    if (channel.platform !== 'pinterest') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Pinterest channel`,
      );
    }
    const accessToken = await this.channelService.getAccessToken(
      numericId,
      workspaceId,
    );
    const section = await this.pinterestService.createBoardSection(
      accessToken,
      boardId,
      dto.name,
    );
    return { section, message: 'Section created successfully' };
  }

  /**
   * The workspace's Facebook Pages with their locations, for the composer's
   * Location (`place`) and Reel Collaborator pickers. Each Page is read with
   * its own token; see `listFacebookWorkspacePages` for why only these.
   */
  @Get('workspaces/:workspaceId/:channelId/facebook/pages')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listFacebookPagesForChannel(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const numericId = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(
      numericId,
      workspaceId,
    );
    if (channel.platform !== 'facebook') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Facebook channel`,
      );
    }

    const pages = await listFacebookWorkspacePages(numericId, {
      listFacebookChannels: () =>
        this.channelService.getWorkspaceChannels(workspaceId, {
          platform: 'facebook',
          isActive: true,
        }),
      getAccessToken: (id) =>
        this.channelService.getAccessToken(id, workspaceId),
      getPageLocation: (pageId, token) =>
        this.facebookService.getPageLocation(pageId, token),
    });
    return { pages };
  }

  /**
   * Reddit — list the user's subscribed + moderated subreddits.
   */
  @Get('workspaces/:workspaceId/:channelId/reddit/subreddits')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listRedditSubreddits(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const numericId = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(
      numericId,
      workspaceId,
    );
    if (channel.platform !== 'reddit') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Reddit channel`,
      );
    }
    const accessToken = await this.channelService.getAccessToken(
      numericId,
      workspaceId,
    );
    return this.redditService.listSubredditsMine(accessToken);
  }

  /**
   * Reddit — list link flairs configured for a given subreddit.
   */
  @Get('workspaces/:workspaceId/:channelId/reddit/flairs')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listRedditFlairs(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Query('subreddit') subreddit: string,
  ) {
    if (!subreddit) {
      throw new BadRequestException('subreddit query param required');
    }
    const numericId = parseInt(channelId, 10);
    const channel = await this.channelService.getChannelById(
      numericId,
      workspaceId,
    );
    if (channel.platform !== 'reddit') {
      throw new BadRequestException(
        `Channel ${channelId} is a ${channel.platform} channel, not a Reddit channel`,
      );
    }
    const accessToken = await this.channelService.getAccessToken(
      numericId,
      workspaceId,
    );
    return this.redditService.getSubredditFlairs(accessToken, subreddit);
  }

  /**
   * Create a new Pinterest board
   */
  @Post('workspaces/:workspaceId/:channelId/pinterest/boards')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async createPinterestBoard(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: CreatePinterestBoardDto,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const board = await this.pinterestService.createBoard(
      accessToken,
      dto.name,
      dto.description,
      dto.privacy,
    );

    return {
      board,
      message: 'Board created successfully',
    };
  }

  /**
   * Update an existing Pinterest board's name / description / privacy.
   */
  @Patch('workspaces/:workspaceId/:channelId/pinterest/boards/:boardId')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async updatePinterestBoard(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('boardId') boardId: string,
    @Body() dto: UpdatePinterestBoardDto,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );
    return this.pinterestService.updateBoard(accessToken, boardId, {
      name: dto.name,
      description: dto.description,
      privacy: dto.privacy,
    });
  }

  /**
   * Delete a Pinterest board and all its pins.
   */
  @Delete('workspaces/:workspaceId/:channelId/pinterest/boards/:boardId')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async deletePinterestBoard(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('boardId') boardId: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );
    await this.pinterestService.deleteBoard(accessToken, boardId);
  }

  /**
   * Create a pin on Pinterest (image or video)
   */
  @Post('workspaces/:workspaceId/:channelId/pinterest/pin')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async createPinterestPin(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: CreatePinterestPinDto,
  ) {
    // Get the channel's access token
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    // Create the pin
    const result = await this.pinterestService.createPin(
      accessToken,
      dto.boardId,
      dto.title?.trim() || undefined,
      dto.description || '',
      dto.mediaUrl,
      {
        // `www.example.com` as the address meant, like the publisher; a
        // link that is no web address is left out rather than sent to fail.
        link: normalizeWebLink(dto.link) ?? undefined,
        mediaType: dto.mediaType || 'image',
        videoCoverImageUrl: dto.videoCoverImageUrl,
      },
    );

    return {
      pinId: result.pinId,
      pinUrl: result.pinUrl,
      message: 'Pin created successfully',
    };
  }

  // ==========================================================================
  // YouTube Specific Endpoints
  // ==========================================================================

  /**
   * Get YouTube channel info and connect as channel
   */
  @Post('workspaces/:workspaceId/youtube/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectYouTube(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    const channel = await this.channelConnect.connectYouTube(
      workspaceId,
      user.userId,
      dto,
    );

    return {
      channel,
      message: 'YouTube channel connected successfully',
    };
  }

  /**
   * Get YouTube channel info
   */
  @Post('youtube/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getYouTubeChannel(@Body() dto: FetchPagesDto) {
    return await this.youtubeService.getCurrentChannel(dto.accessToken);
  }

  /**
   * Get YouTube playlists
   */
  @Post('youtube/playlists')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getYouTubePlaylists(@Body() dto: FetchPagesDto) {
    return await this.youtubeService.getPlaylists(dto.accessToken);
  }

  /**
   * Get YouTube video categories
   */
  @Post('youtube/categories')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getYouTubeCategories(
    @Body() dto: FetchPagesDto,
    @Query('regionCode') regionCode?: string,
  ) {
    return await this.youtubeService.getCategories(
      dto.accessToken,
      regionCode || 'US',
    );
  }

  /**
   * Upload a video to YouTube
   */
  @Post('workspaces/:workspaceId/:channelId/youtube/upload')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async uploadYouTubeVideo(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: UploadYouTubeVideoDto,
  ) {
    // Get the channel's access token
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    // Upload the video
    const result = await this.youtubeService.uploadVideoFromUrl(
      accessToken,
      dto.videoUrl,
      {
        title: dto.title,
        description: dto.description,
        privacyStatus: dto.privacyStatus || 'private',
        tags: dto.tags,
        categoryId: dto.categoryId,
        playlistId: dto.playlistId,
        madeForKids: dto.madeForKids,
        thumbnailUrl: dto.thumbnailUrl,
      },
    );

    return {
      videoId: result.videoId,
      videoUrl: result.videoUrl,
      title: result.title,
      status: result.status,
      message: 'Video uploaded successfully',
    };
  }

  /**
   * Get video status after upload
   */
  @Post('workspaces/:workspaceId/:channelId/youtube/video/:videoId/status')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async getYouTubeVideoStatus(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('videoId') videoId: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    return await this.youtubeService.getVideoStatus(accessToken, videoId);
  }

  // ==========================================================================
  // LinkedIn Specific Endpoints
  // ==========================================================================

  /**
   * Get LinkedIn profile info and connect as channel
   */
  @Post('workspaces/:workspaceId/linkedin/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectLinkedIn(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    const channel = await this.channelConnect.connectLinkedIn(
      workspaceId,
      user.userId,
      dto,
    );

    return {
      channel,
      message: 'LinkedIn profile connected successfully',
    };
  }

  /**
   * Get LinkedIn profile info
   */
  @Post('linkedin/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getLinkedInProfile(@Body() dto: FetchPagesDto) {
    return await this.linkedinService.getCurrentUser(dto.accessToken);
  }

  /**
   * Get LinkedIn organizations (company pages) the user manages
   */
  @Post('linkedin/organizations')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getLinkedInOrganizations(@Body() dto: FetchPagesDto) {
    return await this.linkedinService.getUserOrganizations(dto.accessToken);
  }

  /**
   * Create a LinkedIn post (text, image, video, or link)
   */
  @Post('workspaces/:workspaceId/:channelId/linkedin/post')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async createLinkedInPost(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: CreateLinkedInPostDto,
  ) {
    // Get the channel info
    const channel = await this.channelService.getChannelById(
      parseInt(channelId, 10),
      workspaceId,
    );

    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const isOrganization =
      channel.accountType === 'organization' ||
      channel.metadata?.isOrganization;
    const visibility = dto.visibility || 'PUBLIC';

    let result: { postId: string };

    if (dto.mediaUrl && dto.mediaType === 'video') {
      // Video post
      if (isOrganization) {
        result = await this.linkedinService.createOrganizationPostWithVideo(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.mediaUrl,
          dto.mediaTitle,
        );
      } else {
        result = await this.linkedinService.createPostWithVideo(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.mediaUrl,
          dto.mediaTitle,
          visibility,
        );
      }
    } else if (dto.mediaUrl && dto.mediaType === 'image') {
      // Image post
      if (isOrganization) {
        result = await this.linkedinService.createOrganizationPostWithImage(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.mediaUrl,
          dto.mediaTitle,
        );
      } else {
        result = await this.linkedinService.createPostWithImage(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.mediaUrl,
          dto.mediaTitle,
          visibility,
        );
      }
    } else if (dto.linkUrl) {
      // Link/article post
      if (isOrganization) {
        result = await this.linkedinService.createOrganizationPostWithLink(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.linkUrl,
          dto.linkTitle,
          dto.linkDescription,
        );
      } else {
        result = await this.linkedinService.createPostWithLink(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          dto.linkUrl,
          dto.linkTitle,
          dto.linkDescription,
          visibility,
        );
      }
    } else {
      // Text-only post
      if (isOrganization) {
        result = await this.linkedinService.createOrganizationPost(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
        );
      } else {
        result = await this.linkedinService.createPost(
          accessToken,
          channel.platformAccountId,
          dto.text || '',
          visibility,
        );
      }
    }

    return {
      postId: result.postId,
      postUrl: `https://www.linkedin.com/feed/update/${result.postId}`,
      message: 'Post created successfully',
    };
  }

  // ==========================================================================
  // TikTok Specific Endpoints
  // ==========================================================================

  /**
   * Get TikTok profile info and connect as channel
   */
  @Post('workspaces/:workspaceId/tiktok/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectTikTok(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    // Get TikTok profile info
    const tiktokUser = await this.tiktokService.getCurrentUser(dto.accessToken);

    // Create the TikTok channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'tiktok',
        accountType: 'business_account',
        platformAccountId: tiktokUser.id,
        accountName: tiktokUser.displayName || tiktokUser.username,
        username: tiktokUser.username || undefined,
        profilePictureUrl: tiktokUser.avatarUrl || undefined,
        accessToken: dto.accessToken,
        refreshToken: dto.refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.tiktok.oauthScopes,
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: true,
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['video'],
          maxMediaPerPost: 1,
          maxTextLength: 2200,
        },
        metadata: {
          followerCount: tiktokUser.followerCount,
          followingCount: tiktokUser.followingCount,
          likesCount: tiktokUser.likesCount,
          videoCount: tiktokUser.videoCount,
          isVerified: tiktokUser.isVerified,
        },
      },
    );

    return {
      channel,
      message: 'TikTok account connected successfully',
    };
  }

  /**
   * Get TikTok profile info
   */
  @Post('workspaces/:workspaceId/:channelId/tiktok/me')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async getTikTokProfile(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );
    return await this.tiktokService.getCurrentUser(accessToken);
  }

  /**
   * Get TikTok videos
   */
  @Post('workspaces/:workspaceId/:channelId/tiktok/videos')
  @RequireCapability('analytics:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async getTikTokVideos(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Query('cursor') cursor?: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );
    return await this.tiktokService.getUserVideos(accessToken, 20, cursor);
  }

  /**
   * Get TikTok creator info (posting options available for the user)
   * Uses channelId to automatically decrypt and use the stored access token
   */
  @Post('workspaces/:workspaceId/:channelId/tiktok/creator-info')
  @RequireCapability('posts:draft')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async getTikTokCreatorInfo(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );
    return await this.tiktokService.queryCreatorInfo(accessToken);
  }

  /**
   * Post a video to TikTok from a URL
   * TikTok will pull the video from the provided URL
   */
  @Post('workspaces/:workspaceId/:channelId/tiktok/post')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async postTikTokVideo(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Body() dto: PostTikTokVideoDto,
  ) {
    // Get the channel's access token
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    let result: { publishId: string };

    // Convert thumbnailTime (seconds) to videoCoverTimestampMs if provided
    const videoCoverTimestampMs =
      dto.videoCoverTimestampMs ||
      (dto.thumbnailTime ? dto.thumbnailTime * 1000 : undefined);

    if (dto.useDirectUpload) {
      // Download and upload directly to TikTok (more reliable but slower)
      result = await this.tiktokService.uploadVideoFromUrl(
        accessToken,
        dto.videoUrl,
        {
          title: dto.title,
          privacyLevel: dto.privacyLevel || 'SELF_ONLY',
          disableDuet: dto.disableDuet,
          disableStitch: dto.disableStitch,
          disableComment: dto.disableComment,
          videoCoverTimestampMs,
          brandOrganicToggle: dto.brandOrganicToggle,
          brandContentToggle: dto.brandContentToggle,
        },
      );
    } else {
      // Let TikTok pull from URL (faster but URL must be publicly accessible)
      result = await this.tiktokService.postVideoFromUrl(
        accessToken,
        dto.videoUrl,
        {
          title: dto.title,
          privacyLevel: dto.privacyLevel || 'SELF_ONLY',
          disableDuet: dto.disableDuet,
          disableStitch: dto.disableStitch,
          disableComment: dto.disableComment,
          videoCoverTimestampMs,
          brandOrganicToggle: dto.brandOrganicToggle,
          brandContentToggle: dto.brandContentToggle,
        },
      );
    }

    return {
      publishId: result.publishId,
      message:
        'Video upload initiated. Use the status endpoint to check progress.',
      statusEndpoint: `/channels/workspaces/${workspaceId}/${channelId}/tiktok/status/${result.publishId}`,
    };
  }

  /**
   * Get TikTok video publish status
   */
  @Get('workspaces/:workspaceId/:channelId/tiktok/status/:publishId')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async getTikTokPublishStatus(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('publishId') publishId: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const status = await this.tiktokService.getPublishStatus(
      accessToken,
      publishId,
    );

    return {
      publishId,
      status: status.status,
      videoId: status.videoId,
      failReason: status.failReason,
      videoUrl: status.videoId
        ? `https://www.tiktok.com/@/video/${status.videoId}`
        : null,
    };
  }

  /**
   * Wait for TikTok video publish to complete (polling)
   */
  @Post('workspaces/:workspaceId/:channelId/tiktok/wait/:publishId')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async waitForTikTokPublish(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @Param('publishId') publishId: string,
    @Query('timeout') timeout?: string,
  ) {
    const accessToken = await this.channelService.getAccessToken(
      parseInt(channelId, 10),
      workspaceId,
    );

    const maxWaitMs = timeout ? parseInt(timeout, 10) * 1000 : 120000;
    const result = await this.tiktokService.waitForPublishComplete(
      accessToken,
      publishId,
      maxWaitMs,
    );

    return {
      publishId,
      status: result.status,
      videoId: result.videoId,
      failReason: result.failReason,
      videoUrl: result.videoId
        ? `https://www.tiktok.com/@/video/${result.videoId}`
        : null,
    };
  }

  // ==========================================================================
  // Twitter/X Specific Endpoints
  // ==========================================================================

  /**
   * Get Twitter profile info and connect as channel
   * Optionally initiates OAuth 1.0a flow for media upload support
   */
  @Post('workspaces/:workspaceId/twitter/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectTwitter(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & {
      refreshToken?: string;
      tokenExpiresAt?: string;
      enableMediaUpload?: boolean;
    },
  ) {
    // Get Twitter profile info
    const twitterUser = await this.twitterService.getCurrentUser(
      dto.accessToken,
    );

    // Create the Twitter channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'twitter',
        accountType: 'profile',
        platformAccountId: twitterUser.id,
        accountName: twitterUser.name,
        username: twitterUser.username || undefined,
        profilePictureUrl: twitterUser.profileImageUrl || undefined,
        accessToken: dto.accessToken,
        refreshToken: dto.refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.twitter.oauthScopes,
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: true,
          canReply: true,
          canDelete: true,
          supportedMediaTypes: ['text', 'image', 'video', 'gif'],
          maxMediaPerPost: 4,
          maxTextLength: 280,
        },
        metadata: {
          description: twitterUser.description,
          verified: twitterUser.verified,
          verifiedType: twitterUser.verifiedType,
          followersCount: twitterUser.publicMetrics.followersCount,
          followingCount: twitterUser.publicMetrics.followingCount,
          tweetCount: twitterUser.publicMetrics.tweetCount,
          createdAt: twitterUser.createdAt,
        },
      },
    );

    // If enableMediaUpload is true, initiate OAuth 1.0a flow for media uploads
    let oauth1AuthUrl: string | null = null;
    if (dto.enableMediaUpload !== false) {
      try {
        const appUrl = process.env.APP_URL || 'http://localhost:3001';
        const callbackUrl = `${appUrl}/channels/oauth/twitter/oauth1/callback`;

        const oauth1Result =
          await this.twitterService.getOAuth1RequestToken(callbackUrl);

        // Store the OAuth 1.0a state
        await this.channelService.createOAuthState(
          workspaceId,
          user.userId,
          'twitter',
          oauth1Result.oauthToken,
          callbackUrl,
          oauth1Result.oauthTokenSecret,
          { channelId: channel.id.toString() },
        );

        oauth1AuthUrl = oauth1Result.authorizationUrl;
      } catch (error) {
        console.error(
          'Failed to initiate OAuth 1.0a for Twitter media uploads:',
          error,
        );
        // Don't fail the whole connection, just skip OAuth 1.0a
      }
    }

    return {
      channel,
      message: oauth1AuthUrl
        ? 'Twitter account connected. Redirect to oauth1AuthUrl to enable media uploads.'
        : 'Twitter account connected successfully',
      oauth1AuthUrl,
      mediaUploadEnabled: !oauth1AuthUrl, // If no URL, media was either skipped or already set up
    };
  }

  /**
   * Get Twitter profile info
   */
  @Post('twitter/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getTwitterProfile(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { channelId: number },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'analytics:view',
    );

    if (channel.platform !== 'twitter') {
      throw new BadRequestException('Channel is not a Twitter channel');
    }

    // Use getAccessToken which auto-refreshes expired tokens
    const accessToken = await this.channelService.getAccessToken(
      dto.channelId,
      channel.workspaceId,
    );

    return await this.twitterService.getCurrentUser(accessToken);
  }

  /**
   * Get Twitter user's tweets
   */
  @Post('twitter/tweets')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getTwitterTweets(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { channelId: number },
    @Query('paginationToken') paginationToken?: string,
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'analytics:view',
    );

    if (channel.platform !== 'twitter') {
      throw new BadRequestException('Channel is not a Twitter channel');
    }

    // Use getAccessToken which auto-refreshes expired tokens
    const accessToken = await this.channelService.getAccessToken(
      dto.channelId,
      channel.workspaceId,
    );

    return await this.twitterService.getUserTweets(
      accessToken,
      channel.platformAccountId,
      10,
      paginationToken,
    );
  }

  /**
   * Initiate Twitter OAuth 1.0a flow (for media upload support)
   * Returns an authorization URL to redirect the user to
   */
  @Post('workspaces/:workspaceId/:channelId/twitter/oauth1/initiate')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async initiateTwitterOAuth1(
    @Param('workspaceId') workspaceId: string,
    @Param('channelId') channelId: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    // Use the backend callback URL (ngrok or production URL)
    const appUrl = process.env.APP_URL || 'http://localhost:3001';
    const callbackUrl = `${appUrl}/channels/oauth/twitter/oauth1/callback`;

    const result = await this.twitterService.getOAuth1RequestToken(callbackUrl);

    // Store the request token secret temporarily in oauth_states
    // Also store the channelId in additionalData so we can update the right channel
    await this.channelService.createOAuthState(
      workspaceId,
      user.userId,
      'twitter',
      result.oauthToken,
      callbackUrl,
      result.oauthTokenSecret, // Store as code verifier
      { channelId }, // Store channelId for the callback
    );

    return {
      oauthToken: result.oauthToken,
      authorizationUrl: result.authorizationUrl,
      message: 'Redirect user to authorizationUrl to authorize',
    };
  }

  /**
   * Twitter OAuth 1.0a callback - handles the redirect from Twitter
   */
  @Get('oauth/twitter/oauth1/callback')
  async twitterOAuth1Callback(
    @Query('oauth_token') oauthToken: string,
    @Query('oauth_verifier') oauthVerifier: string,
    @Query('denied') denied: string,
    @Res() res: Response,
  ) {
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    // A Twitter connect started from a link page carries the link into this
    // second (OAuth 1.0a) leg and ends on the link page too. The channel was
    // already created, marked and announced in the first leg.
    let target = callbackTarget({ frontendUrl, linkRaw: null });
    const linkTargetOf = async (oauthState: {
      workspaceId: string;
      userId: string;
      additionalData: unknown;
    }) => {
      const linkId = connectLinkIdOf(
        oauthState.additionalData as Record<string, unknown> | null,
      );
      return linkId
        ? this.connectLinkTarget(linkId, oauthState, frontendUrl)
        : null;
    };

    try {
      // Check if user denied access (`denied` is the request token)
      if (denied) {
        const deniedState =
          await this.channelService.getOAuthStateByToken(denied);
        const linkTarget = deniedState ? await linkTargetOf(deniedState) : null;
        if (linkTarget) {
          return res.redirect(
            linkTarget.error(X_MEDIA_DECLINED_MESSAGE, NETWORK_DECLINED),
          );
        }
        return res.redirect(
          `${frontendUrl}/channels/connect/error?error=User%20denied%20Twitter%20access`,
        );
      }

      if (!oauthToken || !oauthVerifier) {
        return res.redirect(
          `${frontendUrl}/channels/connect/error?error=Missing%20OAuth%20parameters`,
        );
      }

      // Get the stored oauth state
      const oauthState =
        await this.channelService.getOAuthStateByToken(oauthToken);

      if (!oauthState) {
        return res.redirect(
          `${frontendUrl}/channels/connect/error?error=OAuth%20state%20not%20found%20or%20expired`,
        );
      }
      target = (await linkTargetOf(oauthState)) ?? target;

      // Exchange for access tokens
      const credentials = await this.twitterService.getOAuth1AccessToken(
        oauthToken,
        oauthState.codeVerifier || '',
        oauthVerifier,
      );

      // Get the channelId from stored state
      const additionalData = oauthState.additionalData as {
        channelId?: string;
      } | null;
      const channelId = additionalData?.channelId;

      if (!channelId) {
        return res.redirect(target.error('Channel ID not found'));
      }

      // Update the channel's metadata with OAuth 1.0a tokens
      const channel = await this.channelService.getChannelById(
        parseInt(channelId, 10),
        oauthState.workspaceId,
      );

      if (!channel) {
        return res.redirect(target.error('Channel not found'));
      }

      // A server write: the client-facing updateChannel drops server-owned
      // metadata keys such as these.
      await this.channelService.mergeServerMetadata(
        parseInt(channelId, 10),
        oauthState.workspaceId,
        {
          oauthToken: credentials.oauthToken,
          oauthTokenSecret: credentials.oauthTokenSecret,
        },
      );

      // Mark the oauth state as used
      await this.channelService.markOAuthStateUsed(oauthToken);

      // Redirect to success page
      if (target.isLink) {
        return res.redirect(target.success('twitter', parseInt(channelId, 10)));
      }
      return res.redirect(
        `${frontendUrl}/channels/connect/success?platform=twitter&oauth1=true&channelId=${channelId}`,
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      return res.redirect(
        target.error(
          errorMessage,
          target.isLink ? linkErrorCodeOf(err) : errorCodeOf(err),
        ),
      );
    }
  }

  // ==========================================================================
  // Instagram Specific Endpoints
  // ==========================================================================

  /**
   * Connect Instagram Business Account (via Facebook Page)
   * Instagram Business accounts are connected through Facebook Pages
   */
  @Post('workspaces/:workspaceId/instagram/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectInstagram(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      instagramAccountId: string;
      pageAccessToken: string;
    },
  ) {
    // Get Instagram account info
    const instagramUser = await this.instagramService.getAccountInfo(
      dto.instagramAccountId,
      dto.pageAccessToken,
    );

    // Create the Instagram channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'instagram',
        accountType: 'business_account',
        platformAccountId: instagramUser.id,
        accountName: instagramUser.name,
        username: instagramUser.username,
        profilePictureUrl: instagramUser.profilePictureUrl || undefined,
        accessToken: dto.pageAccessToken, // Use Page Access Token for Instagram API
        permissions: PLATFORM_CONFIG.instagram.oauthScopes,
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: true,
          canReply: false,
          canDelete: true,
          supportedMediaTypes: ['image', 'video', 'carousel'],
          maxMediaPerPost: 20, // Instagram carousel cap
          maxTextLength: 2200,
        },
        metadata: {
          biography: instagramUser.biography,
          followersCount: instagramUser.followersCount,
          followsCount: instagramUser.followsCount,
          mediaCount: instagramUser.mediaCount,
          website: instagramUser.website,
        },
      },
    );

    // Phase 2.3 — Auto-subscribe the IG account to webhook events at OAuth
    // connect time so DMs + comments arrive in real time (no need for the
    // user to click "Sync Inbox" once after every connect). The subscribe
    // call is idempotent — Meta accepts repeats without error.
    try {
      await this.instagramService.subscribeAccountToWebhooks(
        instagramUser.id,
        dto.pageAccessToken,
        ['comments', 'messages', 'messaging_postbacks', 'message_reactions'],
      );
    } catch (err) {
      // Surface to logs but don't block the connection — the user can still
      // poll, and the next manual sync will retry the subscription.
      console.warn(
        `[connectInstagram] Webhook auto-subscribe failed for ig=${instagramUser.id}:`,
        (err as Error).message,
      );
    }

    return {
      channel,
      message: 'Instagram account connected successfully',
    };
  }

  /**
   * Get Instagram account info using Instagram User Access Token
   * Use this for tokens generated from Meta Developer Dashboard
   */
  @Post('instagram/me/token')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getInstagramProfileWithToken(@Body() dto: { accessToken: string }) {
    return await this.instagramService.getAccountInfoWithUserToken(
      dto.accessToken,
    );
  }

  /**
   * Connect Instagram using Instagram User Access Token
   * This endpoint works with tokens generated from Meta Developer Dashboard
   * (API setup with Instagram login - "Generate access tokens" section)
   *
   * Note: This token type has limited permissions - it can read account info
   * but may not support content publishing. For full posting capabilities,
   * use the Facebook OAuth flow with connectFacebookPage endpoint.
   */
  @Post('workspaces/:workspaceId/instagram/connect-with-token')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectInstagramWithUserToken(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { accessToken: string },
  ) {
    // Get Instagram account info using User Access Token
    const instagramUser =
      await this.instagramService.getAccountInfoWithUserToken(dto.accessToken);

    // Create the Instagram channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'instagram',
        accountType: 'business_account',
        platformAccountId: instagramUser.id,
        accountName: instagramUser.name,
        username: instagramUser.username,
        profilePictureUrl: instagramUser.profilePictureUrl || undefined,
        accessToken: dto.accessToken, // Instagram User Access Token
        permissions: ['instagram_basic', 'instagram_content_publish'],
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: false, // User tokens have limited analytics access
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['image', 'video', 'carousel'],
          maxMediaPerPost: 20, // Instagram carousel cap
          maxTextLength: 2200,
        },
        metadata: {
          biography: instagramUser.biography,
          followersCount: instagramUser.followersCount,
          followsCount: instagramUser.followsCount,
          mediaCount: instagramUser.mediaCount,
          website: instagramUser.website,
          tokenType: 'instagram_user_token', // Mark token type for reference
        },
      },
    );

    // Phase 2.3 — same auto-subscribe as the page-token connect flow.
    try {
      await this.instagramService.subscribeAccountToWebhooks(
        instagramUser.id,
        dto.accessToken,
        ['comments', 'messages', 'messaging_postbacks', 'message_reactions'],
      );
    } catch (err) {
      console.warn(
        `[connectInstagramWithUserToken] Webhook auto-subscribe failed for ig=${instagramUser.id}:`,
        (err as Error).message,
      );
    }

    return {
      channel,
      message:
        'Instagram account connected successfully using User Access Token',
    };
  }

  /**
   * Get Instagram account info using Page Access Token
   * Use this for tokens from Facebook OAuth flow
   */
  @Post('instagram/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getInstagramProfile(
    @Body() dto: { instagramAccountId: string; pageAccessToken: string },
  ) {
    return await this.instagramService.getAccountInfo(
      dto.instagramAccountId,
      dto.pageAccessToken,
    );
  }

  /**
   * Get Instagram media/posts
   */
  @Post('instagram/media')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getInstagramMedia(
    @Body() dto: { instagramAccountId: string; pageAccessToken: string },
    @Query('after') after?: string,
  ) {
    return await this.instagramService.getUserMedia(
      dto.instagramAccountId,
      dto.pageAccessToken,
      25,
      after,
    );
  }

  /**
   * Get Instagram account insights
   */
  @Post('instagram/insights')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getInstagramInsights(
    @Body() dto: { instagramAccountId: string; pageAccessToken: string },
    @Query('period') period?: 'day' | 'week' | 'days_28',
  ) {
    return await this.instagramService.getAccountInsights(
      dto.instagramAccountId,
      dto.pageAccessToken,
      period || 'day',
    );
  }

  /**
   * Post an image to Instagram
   * Requires a publicly accessible image URL (Instagram fetches the image)
   */
  @Post('instagram/post/image')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postImageToInstagram(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      imageUrl: string;
      caption?: string;
    },
  ) {
    // Get channel to retrieve access token and account ID
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'instagram') {
      throw new BadRequestException('Channel is not an Instagram channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    // Check if this is an Instagram Business Login channel
    const isInstagramBusinessLogin =
      (channel.metadata as any)?.tokenType === 'instagram_business_login';

    let result: { postId: string };

    if (isInstagramBusinessLogin) {
      // Use Instagram Graph API (graph.instagram.com)
      result = await this.instagramService.createImagePostWithUserToken(
        channel.platformAccountId,
        channel.accessToken,
        dto.imageUrl,
        dto.caption,
      );
    } else {
      // Use Facebook Graph API (graph.facebook.com) for Page-linked accounts
      result = await this.instagramService.createImagePost(
        channel.platformAccountId,
        channel.accessToken,
        dto.imageUrl,
        dto.caption,
      );
    }

    // Update last posted timestamp
    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Image posted to Instagram successfully',
    };
  }

  /**
   * Post a video/reel to Instagram
   * Requires a publicly accessible video URL
   */
  @Post('instagram/post/video')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postVideoToInstagram(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      videoUrl: string;
      caption?: string;
      isReel?: boolean;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'instagram') {
      throw new BadRequestException('Channel is not an Instagram channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    // Check if this is an Instagram Business Login channel
    const isInstagramBusinessLogin =
      (channel.metadata as any)?.tokenType === 'instagram_business_login';

    let result: { postId: string };

    if (isInstagramBusinessLogin) {
      // Use Instagram Graph API (graph.instagram.com)
      result = await this.instagramService.createVideoPostWithUserToken(
        channel.platformAccountId,
        channel.accessToken,
        dto.videoUrl,
        dto.caption,
        dto.isReel ?? false,
      );
    } else {
      // Use Facebook Graph API (graph.facebook.com) for Page-linked accounts
      result = await this.instagramService.createVideoPost(
        channel.platformAccountId,
        channel.accessToken,
        dto.videoUrl,
        dto.caption,
        dto.isReel ?? false,
      );
    }

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: dto.isReel
        ? 'Reel posted to Instagram successfully'
        : 'Video posted to Instagram successfully',
    };
  }

  /**
   * Post a carousel (multiple images/videos) to Instagram
   */
  @Post('instagram/post/carousel')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postCarouselToInstagram(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      mediaItems: Array<{ type: 'IMAGE' | 'VIDEO'; url: string }>;
      caption?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'instagram') {
      throw new BadRequestException('Channel is not an Instagram channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    // Check if this is an Instagram Business Login channel
    const isInstagramBusinessLogin =
      (channel.metadata as any)?.tokenType === 'instagram_business_login';

    let result: { postId: string };

    if (isInstagramBusinessLogin) {
      // Use Instagram Graph API (graph.instagram.com)
      result = await this.instagramService.createCarouselPostWithUserToken(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaItems,
        dto.caption,
      );
    } else {
      // Use Facebook Graph API (graph.facebook.com) for Page-linked accounts
      result = await this.instagramService.createCarouselPost(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaItems,
        dto.caption,
      );
    }

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Carousel posted to Instagram successfully',
    };
  }

  /**
   * Post a story to Instagram (image or video)
   * Stories expire after 24 hours. Captions are not supported.
   * Only available for Instagram Business accounts.
   */
  @Post('instagram/story')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postStoryToInstagram(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      mediaUrl: string;
      mediaType: 'IMAGE' | 'VIDEO';
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'instagram') {
      throw new BadRequestException('Channel is not an Instagram channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    // Check if this is an Instagram Business Login channel
    const isInstagramBusinessLogin =
      (channel.metadata as any)?.tokenType === 'instagram_business_login';

    let result: { postId: string };

    if (isInstagramBusinessLogin) {
      // Use Instagram Graph API (graph.instagram.com)
      result = await this.instagramService.createStoryPostWithUserToken(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaUrl,
        dto.mediaType,
      );
    } else {
      // Use Facebook Graph API (graph.facebook.com) for Page-linked accounts
      result = await this.instagramService.createStoryPost(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaUrl,
        dto.mediaType,
      );
    }

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Story posted to Instagram successfully',
    };
  }

  /**
   * Post a story to a Facebook Page (image or video)
   * Stories expire after 24 hours.
   */
  @Post('facebook/story')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postStoryToFacebook(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      mediaUrl: string;
      mediaType: 'IMAGE' | 'VIDEO';
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'facebook') {
      throw new BadRequestException('Channel is not a Facebook channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    let result: { postId: string };

    if (dto.mediaType === 'IMAGE') {
      result = await this.facebookService.postPhotoStoryToPage(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaUrl,
      );
    } else {
      result = await this.facebookService.postVideoStoryToPage(
        channel.platformAccountId,
        channel.accessToken,
        dto.mediaUrl,
      );
    }

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Story posted to Facebook successfully',
    };
  }

  /**
   * Instagram deauthorization webhook
   * Called by Meta when user revokes app access
   * This endpoint is PUBLIC (no auth) as Meta calls it directly
   */
  @Post('instagram/deauthorize')
  @HttpCode(HttpStatus.OK)
  async instagramDeauthorize(@Body() body: any) {
    console.log(
      '[Instagram Deauthorize] Received webhook:',
      JSON.stringify(body),
    );
    // Meta sends a signed_request with user info
    // TODO: Parse signed_request, find channel by platform account ID, mark as revoked
    return { success: true };
  }

  // ==========================================================================
  // Threads Specific Endpoints
  // ==========================================================================

  /**
   * Connect Threads account
   */
  @Post('workspaces/:workspaceId/threads/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectThreads(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: FetchPagesDto,
  ) {
    // A client can only hold a SHORT-lived (1 hour) Threads token: the swap
    // for the 60-day one needs the app secret. Swap it before storing, or the
    // channel dies within the hour with no expiry for the renewal cron.
    const longLived = await this.oauthService.exchangeForLongLivedThreadsToken(
      dto.accessToken,
    );
    const tokenExpiresAt = new Date(
      Date.now() + longLived.expiresIn * 1000,
    ).toISOString();

    // Get Threads profile info
    const threadsUser = await this.threadsService.getUserProfile(
      longLived.accessToken,
    );

    // Create the Threads channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'threads',
        accountType: 'profile',
        platformAccountId: threadsUser.id,
        accountName: threadsUser.name || threadsUser.username,
        username: threadsUser.username,
        profilePictureUrl: threadsUser.profilePictureUrl || undefined,
        accessToken: longLived.accessToken,
        tokenExpiresAt,
        permissions: PLATFORM_CONFIG.threads.oauthScopes,
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: true,
          canReply: true,
          canDelete: true,
          supportedMediaTypes: ['text', 'image', 'video', 'carousel'],
          maxMediaPerPost: 10,
          maxTextLength: 500,
        },
        metadata: {
          biography: threadsUser.biography,
          threadsProfileUrl: threadsUser.threadsProfileUrl,
        },
      },
    );

    return {
      channel,
      message: 'Threads account connected successfully',
    };
  }

  /**
   * Get Threads profile info
   */
  @Post('threads/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getThreadsProfile(@Body() dto: FetchPagesDto) {
    return await this.threadsService.getUserProfile(dto.accessToken);
  }

  /**
   * Get user's Threads posts
   */
  @Post('threads/posts')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getThreadsPosts(
    @Body() dto: FetchPagesDto,
    @Query('after') after?: string,
  ) {
    return await this.threadsService.getUserThreads(
      dto.accessToken,
      'me',
      25,
      after,
    );
  }

  /**
   * Get thread insights
   */
  @Post('threads/insights')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getThreadInsights(@Body() dto: FetchPagesDto & { threadId: string }) {
    return await this.threadsService.getThreadInsights(
      dto.accessToken,
      dto.threadId,
    );
  }

  // ==========================================================================
  // Threads Posting Endpoints
  // ==========================================================================

  /**
   * Post a text-only thread
   */
  @Post('threads/post/text')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postTextToThreads(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      replyToId?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'threads') {
      throw new BadRequestException('Channel is not a Threads channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const result = await this.threadsService.createTextThread(
      channel.accessToken,
      channel.platformAccountId,
      dto.text,
      dto.replyToId,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Text thread posted successfully',
    };
  }

  /**
   * Post an image thread
   */
  @Post('threads/post/image')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postImageToThreads(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      imageUrl: string;
      text?: string;
      replyToId?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'threads') {
      throw new BadRequestException('Channel is not a Threads channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const result = await this.threadsService.createImageThread(
      channel.accessToken,
      channel.platformAccountId,
      dto.imageUrl,
      dto.text,
      dto.replyToId,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Image thread posted successfully',
    };
  }

  /**
   * Post a video thread
   */
  @Post('threads/post/video')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postVideoToThreads(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      videoUrl: string;
      text?: string;
      replyToId?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'threads') {
      throw new BadRequestException('Channel is not a Threads channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const result = await this.threadsService.createVideoThread(
      channel.accessToken,
      channel.platformAccountId,
      dto.videoUrl,
      dto.text,
      dto.replyToId,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Video thread posted successfully',
    };
  }

  /**
   * Post a carousel thread (multiple images/videos)
   */
  @Post('threads/post/carousel')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postCarouselToThreads(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      mediaItems: Array<{ type: 'IMAGE' | 'VIDEO'; url: string }>;
      text?: string;
      replyToId?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'threads') {
      throw new BadRequestException('Channel is not a Threads channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const result = await this.threadsService.createCarouselThread(
      channel.accessToken,
      channel.platformAccountId,
      dto.mediaItems,
      dto.text,
      dto.replyToId,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.postId,
      message: 'Carousel thread posted successfully',
    };
  }

  /**
   * Threads deauthorization webhook
   * Called by Meta when user revokes app access
   * This endpoint is PUBLIC (no auth) as Meta calls it directly
   */
  @Post('threads/deauthorize')
  @HttpCode(HttpStatus.OK)
  async threadsDeauthorize(@Body() body: any) {
    console.log(
      '[Threads Deauthorize] Received webhook:',
      JSON.stringify(body),
    );
    // Meta sends a signed_request with user info
    // TODO: Parse signed_request, find channel by platform account ID, mark as revoked
    return { success: true };
  }

  // ==========================================================================
  // Bluesky Endpoints
  // ==========================================================================

  /**
   * Connect Bluesky account using handle and app password
   * Bluesky uses App Passwords instead of OAuth
   */
  @Post('workspaces/:workspaceId/bluesky/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectBluesky(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      identifier: string; // Handle (e.g., user.bsky.social) or email
      appPassword: string; // App password from Bluesky settings
    },
  ) {
    // Create session with Bluesky
    const session = await this.blueskyService.createSession(
      dto.identifier,
      dto.appPassword,
    );

    // Get user profile
    const profile = await this.blueskyService.getProfile(
      session.accessJwt,
      session.did,
    );

    // Create channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'bluesky',
        accountType: 'profile',
        platformAccountId: session.did,
        accountName: profile.displayName || profile.handle,
        username: profile.handle,
        profilePictureUrl: profile.avatar || undefined,
        accessToken: session.accessJwt,
        refreshToken: session.refreshJwt,
        tokenExpiresAt: undefined, // Bluesky sessions don't have a fixed expiration
        tokenScope: 'atproto',
        metadata: {
          did: session.did,
          handle: profile.handle,
          displayName: profile.displayName,
          description: profile.description,
          followersCount: profile.followersCount,
          followsCount: profile.followsCount,
          postsCount: profile.postsCount,
        },
        capabilities: {
          canPost: true,
          canSchedule: true,
          canReadAnalytics: false,
          canReply: true,
          canDelete: true,
          supportedMediaTypes: ['image', 'video'],
          maxMediaPerPost: 4,
          maxTextLength: 300,
        },
      },
    );

    return {
      channel,
      message: 'Bluesky account connected successfully',
    };
  }

  /**
   * Get Bluesky profile info
   */
  @Post('bluesky/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getBlueskyProfile(@Body() dto: FetchPagesDto & { did: string }) {
    return await this.blueskyService.getProfile(dto.accessToken, dto.did);
  }

  /**
   * Get user's Bluesky posts
   */
  @Post('bluesky/posts')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getBlueskyPosts(
    @Body()
    dto: FetchPagesDto & { actor: string; limit?: number; cursor?: string },
  ) {
    return await this.blueskyService.getAuthorFeed(
      dto.accessToken,
      dto.actor,
      dto.limit || 25,
      dto.cursor,
    );
  }

  /**
   * Refresh Bluesky session
   */
  @Post('bluesky/refresh')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async refreshBlueskySession(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { channelId: number },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'channels:manage',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    // Get refresh token from channel
    if (!channel.refreshToken) {
      throw new BadRequestException(
        'No refresh token available. Please reconnect the account.',
      );
    }

    const newSession = await this.blueskyService.refreshSession(
      channel.refreshToken,
    );

    // Update channel with new tokens
    await this.channelService.updateChannelTokens(
      dto.channelId,
      newSession.accessJwt,
      newSession.refreshJwt,
    );

    return {
      success: true,
      message: 'Bluesky session refreshed successfully',
    };
  }

  // ==========================================================================
  // Bluesky Posting Endpoints
  // ==========================================================================

  /**
   * Post a text-only thread to Bluesky
   */
  @Post('bluesky/post/text')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postTextToBluesky(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      replyTo?: { uri: string; cid: string };
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    const result = await this.blueskyService.createTextPost(
      channel.accessToken,
      metadata.did,
      dto.text,
      dto.replyTo,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postUri: result.uri,
      postCid: result.cid,
      message: 'Text post created successfully on Bluesky',
    };
  }

  /**
   * Post an image to Bluesky
   */
  @Post('bluesky/post/image')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postImageToBluesky(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      imageUrls: string[];
      altTexts?: string[];
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    if (!dto.imageUrls || dto.imageUrls.length === 0) {
      throw new BadRequestException('At least one image URL is required');
    }

    if (dto.imageUrls.length > 4) {
      throw new BadRequestException(
        'Bluesky allows a maximum of 4 images per post',
      );
    }

    const result = await this.blueskyService.createImagePost(
      channel.accessToken,
      metadata.did,
      dto.text,
      dto.imageUrls,
      dto.altTexts,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postUri: result.uri,
      postCid: result.cid,
      message: 'Image post created successfully on Bluesky',
    };
  }

  /**
   * Post a video to Bluesky
   */
  @Post('bluesky/post/video')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postVideoToBluesky(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      videoUrl: string;
      altText?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    const result = await this.blueskyService.createVideoPost(
      channel.accessToken,
      metadata.did,
      dto.text,
      dto.videoUrl,
      dto.altText,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postUri: result.uri,
      postCid: result.cid,
      message: 'Video post created successfully on Bluesky',
    };
  }

  /**
   * Post with a link card to Bluesky
   */
  @Post('bluesky/post/link')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postLinkToBluesky(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      linkUrl: string;
      linkTitle: string;
      linkDescription?: string;
      linkThumbUrl?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    const result = await this.blueskyService.createLinkPost(
      channel.accessToken,
      metadata.did,
      dto.text,
      dto.linkUrl,
      dto.linkTitle,
      dto.linkDescription,
      dto.linkThumbUrl,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postUri: result.uri,
      postCid: result.cid,
      message: 'Link post created successfully on Bluesky',
    };
  }

  /**
   * Delete a Bluesky post
   */
  @Delete('bluesky/post')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async deleteBlueskyPost(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      postUri: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'bluesky') {
      throw new BadRequestException('Channel is not a Bluesky channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { did?: string } | null;
    if (!metadata?.did) {
      throw new BadRequestException('Channel is missing Bluesky DID');
    }

    await this.blueskyService.deletePost(
      channel.accessToken,
      metadata.did,
      dto.postUri,
    );

    return {
      success: true,
      message: 'Post deleted successfully from Bluesky',
    };
  }

  // ==========================================================================
  // Mastodon Endpoints
  // ==========================================================================

  /**
   * Initiate Mastodon OAuth flow
   * Mastodon requires per-instance app registration, so this handles that
   */
  @Post('workspaces/:workspaceId/mastodon/oauth/initiate')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async initiateMastodonOAuth(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      instanceUrl: string; // e.g., "mastodon.social" or "https://mastodon.social"
      redirectUrl?: string; // Frontend URL to redirect after OAuth
    },
  ) {
    // Build our backend callback URL
    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    const redirectUri = `${appUrl}/channels/oauth/mastodon/callback`;

    // Register app with the Mastodon instance
    const app = await this.mastodonService.registerApp(
      dto.instanceUrl,
      redirectUri,
    );

    // Generate state token for CSRF protection
    const stateToken = crypto.randomBytes(32).toString('hex');

    // Store state in database
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 15);

    await db.insert(oauthStates).values({
      stateToken,
      workspaceId,
      userId: user.userId,
      platform: 'mastodon',
      redirectUrl: dto.redirectUrl || null,
      additionalData: {
        instanceUrl: app.instanceUrl,
        clientId: app.clientId,
        clientSecret: app.clientSecret,
        redirectUri,
      },
      expiresAt,
    });

    // Generate authorization URL
    const authorizationUrl = this.mastodonService.getAuthorizationUrl(
      app.instanceUrl,
      app.clientId,
      redirectUri,
      stateToken,
    );

    return {
      authorizationUrl,
      state: stateToken,
    };
  }

  /**
   * Mastodon OAuth callback
   */
  @Get('oauth/mastodon/callback')
  async mastodonOAuthCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Res() res: Response,
  ) {
    // Find and validate state
    const stateRecords = await db
      .select()
      .from(oauthStates)
      .where(
        and(
          eq(oauthStates.stateToken, state),
          eq(oauthStates.platform, 'mastodon'),
          isNull(oauthStates.usedAt),
          gt(oauthStates.expiresAt, new Date()),
        ),
      )
      .limit(1);

    if (stateRecords.length === 0) {
      return res.redirect(
        `/channels/connect/error?error=invalid_state&description=OAuth+state+is+invalid+or+expired`,
      );
    }

    const stateRecord = stateRecords[0];
    const additionalData = stateRecord.additionalData as {
      instanceUrl: string;
      clientId: string;
      clientSecret: string;
      redirectUri: string;
    };

    // Mark state as used
    await db
      .update(oauthStates)
      .set({ usedAt: new Date() })
      .where(eq(oauthStates.id, stateRecord.id));

    try {
      // Exchange code for token
      const tokenData = await this.mastodonService.exchangeCodeForToken(
        additionalData.instanceUrl,
        additionalData.clientId,
        additionalData.clientSecret,
        code,
        additionalData.redirectUri,
      );

      // Get account info
      const account = await this.mastodonService.verifyCredentials(
        additionalData.instanceUrl,
        tokenData.accessToken,
      );

      // Create channel
      await this.channelService.createChannel(
        stateRecord.workspaceId,
        stateRecord.userId,
        {
          platform: 'mastodon',
          accountType: 'profile',
          platformAccountId: account.id,
          accountName: account.displayName || account.username,
          username: `${account.username}@${new URL(additionalData.instanceUrl).hostname}`,
          profilePictureUrl: account.avatar,
          accessToken: tokenData.accessToken,
          tokenScope: tokenData.scope,
          metadata: {
            instanceUrl: additionalData.instanceUrl,
            clientId: additionalData.clientId,
            clientSecret: additionalData.clientSecret,
            acct: account.acct,
            url: account.url,
            followersCount: account.followersCount,
            followingCount: account.followingCount,
            statusesCount: account.statusesCount,
          },
          capabilities: {
            canPost: true,
            canSchedule: true,
            canReadAnalytics: false,
            canReply: true,
            canDelete: true,
            supportedMediaTypes: ['image', 'video', 'gif'],
            maxMediaPerPost: 4,
            maxTextLength: 500,
          },
        },
      );

      // Redirect to frontend: only a FRONTEND_URL-origin return URL is
      // followed (never the API origin, whose callbacks would chain the
      // redirect on); otherwise the absolute frontend page.
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      const redirectUrl = safeReturnUrl(
        stateRecord.redirectUrl,
        `${frontendUrl}/channels/connect/success`,
        [frontendUrl],
      );
      const separator = redirectUrl.includes('?') ? '&' : '?';
      return res.redirect(
        `${redirectUrl}${separator}platform=mastodon&success=true`,
      );
    } catch (error) {
      console.error('[Mastodon OAuth] Error:', error);
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      const redirectUrl = safeReturnUrl(
        stateRecord.redirectUrl,
        `${frontendUrl}/channels/connect/error`,
        [frontendUrl],
      );
      const separator = redirectUrl.includes('?') ? '&' : '?';
      return res.redirect(
        `${redirectUrl}${separator}error=oauth_failed&description=${encodeURIComponent(error.message || 'OAuth failed')}`,
      );
    }
  }

  /**
   * Get Mastodon profile info
   */
  @Post('mastodon/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getMastodonProfile(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { channelId: number },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'analytics:view',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    return await this.mastodonService.verifyCredentials(
      metadata.instanceUrl,
      channel.accessToken!,
    );
  }

  /**
   * Get user's Mastodon posts
   */
  @Post('mastodon/posts')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getMastodonPosts(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: { channelId: number; limit?: number; maxId?: string },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'analytics:view',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    return await this.mastodonService.getAccountStatuses(
      metadata.instanceUrl,
      channel.accessToken!,
      channel.platformAccountId,
      dto.limit || 20,
      dto.maxId,
    );
  }

  // ==========================================================================
  // Mastodon Posting Endpoints
  // ==========================================================================

  /**
   * Post a text status to Mastodon
   */
  @Post('mastodon/post/text')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postTextToMastodon(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      visibility?: 'public' | 'unlisted' | 'private' | 'direct';
      inReplyToId?: string;
      sensitive?: boolean;
      spoilerText?: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    const result = await this.mastodonService.createStatus(
      metadata.instanceUrl,
      channel.accessToken,
      dto.text,
      {
        visibility: dto.visibility,
        inReplyToId: dto.inReplyToId,
        sensitive: dto.sensitive,
        spoilerText: dto.spoilerText,
      },
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.id,
      postUrl: result.url,
      message: 'Status posted successfully to Mastodon',
    };
  }

  /**
   * Post an image to Mastodon
   */
  @Post('mastodon/post/image')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postImageToMastodon(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      imageUrls: string[];
      altTexts?: string[];
      visibility?: 'public' | 'unlisted' | 'private' | 'direct';
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    if (!dto.imageUrls || dto.imageUrls.length === 0) {
      throw new BadRequestException('At least one image URL is required');
    }

    if (dto.imageUrls.length > 4) {
      throw new BadRequestException(
        'Mastodon allows a maximum of 4 images per post',
      );
    }

    const result = await this.mastodonService.createImagePost(
      metadata.instanceUrl,
      channel.accessToken,
      dto.text,
      dto.imageUrls,
      dto.altTexts,
      dto.visibility,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.id,
      postUrl: result.url,
      message: 'Image post created successfully on Mastodon',
    };
  }

  /**
   * Post a video to Mastodon
   */
  @Post('mastodon/post/video')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async postVideoToMastodon(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      text: string;
      videoUrl: string;
      description?: string;
      visibility?: 'public' | 'unlisted' | 'private' | 'direct';
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    const result = await this.mastodonService.createVideoPost(
      metadata.instanceUrl,
      channel.accessToken,
      dto.text,
      dto.videoUrl,
      dto.description,
      dto.visibility,
    );

    await this.channelService.updateLastPostedAt(dto.channelId);

    return {
      success: true,
      postId: result.id,
      postUrl: result.url,
      message: 'Video post created successfully on Mastodon',
    };
  }

  /**
   * Delete a Mastodon post
   */
  @Delete('mastodon/post')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async deleteMastodonPost(
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: {
      channelId: number;
      postId: string;
    },
  ) {
    const channel = await this.getChannelForCaller(
      dto.channelId,
      user.userId,
      'posts:publish',
    );

    if (channel.platform !== 'mastodon') {
      throw new BadRequestException('Channel is not a Mastodon channel');
    }

    if (!channel.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    const metadata = channel.metadata as { instanceUrl?: string } | null;
    if (!metadata?.instanceUrl) {
      throw new BadRequestException('Channel is missing Mastodon instance URL');
    }

    await this.mastodonService.deleteStatus(
      metadata.instanceUrl,
      channel.accessToken,
      dto.postId,
    );

    return {
      success: true,
      message: 'Post deleted successfully from Mastodon',
    };
  }

  // ==========================================================================
  // Google Drive Endpoints
  // ==========================================================================

  /**
   * Connect Google Drive account
   */
  @Post('workspaces/:workspaceId/google-drive/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectGoogleDrive(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    // Decode tokens in case they're URL-encoded
    const accessToken = decodeURIComponent(dto.accessToken);
    const refreshToken = dto.refreshToken
      ? decodeURIComponent(dto.refreshToken)
      : undefined;

    // Get Google Drive user info
    const driveInfo = await this.googleDriveService.getUserInfo(accessToken);

    // Create the Google Drive channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'google_drive',
        accountType: 'storage',
        platformAccountId: driveInfo.email,
        accountName: driveInfo.displayName || driveInfo.email || 'Google Drive',
        username: driveInfo.email || undefined,
        profilePictureUrl: driveInfo.photoLink || undefined,
        accessToken: accessToken,
        refreshToken: refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.google_drive.oauthScopes,
        capabilities: {
          canPost: false,
          canSchedule: false,
          canReadAnalytics: false,
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['image', 'video', 'document'],
          maxMediaPerPost: 0,
          maxTextLength: 0,
        },
        metadata: {
          email: driveInfo.email,
        },
      },
    );

    return {
      channel,
      message: 'Google Drive connected successfully',
    };
  }

  /**
   * Get a specific file from Google Drive
   */
  @Post('google-drive/file/:fileId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDriveFile(
    @Param('fileId') fileId: string,
    @Body() dto: FetchPagesDto,
  ) {
    return await this.googleDriveService.getFile(dto.accessToken, fileId);
  }

  /**
   * Get Google Drive user info
   */
  @Post('google-drive/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDriveUserInfo(@Body() dto: FetchPagesDto) {
    return await this.googleDriveService.getUserInfo(dto.accessToken);
  }

  /**
   * Verify Google Drive access
   */
  @Post('google-drive/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyDriveAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.googleDriveService.verifyAccess(
      dto.accessToken,
    );
    return { hasAccess };
  }

  // ==========================================================================
  // Google Photos Endpoints
  // ==========================================================================

  /**
   * Connect Google Photos account
   */
  @Post('workspaces/:workspaceId/google-photos/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectGooglePhotos(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    // Decode tokens in case they're URL-encoded
    const accessToken = decodeURIComponent(dto.accessToken);
    const refreshToken = dto.refreshToken
      ? decodeURIComponent(dto.refreshToken)
      : undefined;

    // Google Photos API has no user-info endpoint; verify the token works
    const hasAccess = await this.googlePhotosService.verifyAccess(accessToken);
    if (!hasAccess) {
      throw new BadRequestException('Could not verify Google Photos access');
    }

    // Google Photos yields no account identity, so we use a stable
    // per-workspace id (one Google Photos connection per workspace; a
    // reconnect updates the existing channel). Accepted v1 limitation.
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'google_photos',
        accountType: 'storage',
        platformAccountId: `google_photos:${workspaceId}`,
        accountName: 'Google Photos',
        accessToken: accessToken,
        refreshToken: refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.google_photos.oauthScopes,
        capabilities: {
          canPost: false,
          canSchedule: false,
          canReadAnalytics: false,
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['image', 'video', 'document'],
          maxMediaPerPost: 0,
          maxTextLength: 0,
        },
        metadata: {},
      },
    );

    return {
      channel,
      message: 'Google Photos connected successfully',
    };
  }

  /**
   * List media items from Google Photos
   */
  @Post('google-photos/media')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listPhotosMedia(
    @Body()
    dto: FetchPagesDto & {
      pageSize?: number;
      pageToken?: string;
      albumId?: string;
      mediaType?: 'ALL_MEDIA' | 'PHOTO' | 'VIDEO';
    },
  ) {
    return await this.googlePhotosService.listMediaItems(dto.accessToken, {
      pageSize: dto.pageSize,
      pageToken: dto.pageToken,
      albumId: dto.albumId,
      filters: dto.mediaType ? { mediaTypeFilter: dto.mediaType } : undefined,
    });
  }

  /**
   * List only photos from Google Photos
   */
  @Post('google-photos/photos')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listPhotosOnly(
    @Body()
    dto: FetchPagesDto & {
      pageSize?: number;
      pageToken?: string;
      albumId?: string;
    },
  ) {
    return await this.googlePhotosService.listPhotos(dto.accessToken, {
      pageSize: dto.pageSize,
      pageToken: dto.pageToken,
      albumId: dto.albumId,
    });
  }

  /**
   * List only videos from Google Photos
   */
  @Post('google-photos/videos')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listPhotosVideos(
    @Body()
    dto: FetchPagesDto & {
      pageSize?: number;
      pageToken?: string;
      albumId?: string;
    },
  ) {
    return await this.googlePhotosService.listVideos(dto.accessToken, {
      pageSize: dto.pageSize,
      pageToken: dto.pageToken,
      albumId: dto.albumId,
    });
  }

  /**
   * List albums from Google Photos
   */
  @Post('google-photos/albums')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listPhotosAlbums(
    @Body()
    dto: FetchPagesDto & {
      pageSize?: number;
      pageToken?: string;
    },
  ) {
    return await this.googlePhotosService.listAlbums(dto.accessToken, {
      pageSize: dto.pageSize,
      pageToken: dto.pageToken,
    });
  }

  /**
   * Get a specific media item from Google Photos
   */
  @Post('google-photos/media/:mediaItemId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getPhotosMediaItem(
    @Param('mediaItemId') mediaItemId: string,
    @Body() dto: FetchPagesDto,
  ) {
    return await this.googlePhotosService.getMediaItem(
      dto.accessToken,
      mediaItemId,
    );
  }

  /**
   * Verify Google Photos access
   */
  @Post('google-photos/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyPhotosAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.googlePhotosService.verifyAccess(
      dto.accessToken,
    );
    return { hasAccess };
  }

  // ==========================================================================
  // Google Calendar Endpoints
  // ==========================================================================

  /**
   * List user's calendars
   */
  @Post('google-calendar/calendars')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listCalendars(@Body() dto: FetchPagesDto) {
    return await this.googleCalendarService.listCalendars(dto.accessToken);
  }

  /**
   * Get primary calendar
   */
  @Post('google-calendar/primary')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getPrimaryCalendar(@Body() dto: FetchPagesDto) {
    return await this.googleCalendarService.getPrimaryCalendar(dto.accessToken);
  }

  /**
   * List calendar events
   */
  @Post('google-calendar/events')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listCalendarEvents(
    @Body()
    dto: FetchPagesDto & {
      calendarId?: string;
      timeMin?: string;
      timeMax?: string;
      maxResults?: number;
      pageToken?: string;
    },
  ) {
    return await this.googleCalendarService.listEvents(dto.accessToken, {
      calendarId: dto.calendarId,
      timeMin: dto.timeMin ? new Date(dto.timeMin) : undefined,
      timeMax: dto.timeMax ? new Date(dto.timeMax) : undefined,
      maxResults: dto.maxResults,
      pageToken: dto.pageToken,
    });
  }

  /**
   * Create a calendar event
   */
  @Post('google-calendar/events/create')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createCalendarEvent(
    @Body()
    dto: FetchPagesDto & {
      summary: string;
      description?: string;
      startTime: string;
      endTime?: string;
      timeZone?: string;
      colorId?: string;
      calendarId?: string;
    },
  ) {
    return await this.googleCalendarService.createEvent(dto.accessToken, {
      summary: dto.summary,
      description: dto.description,
      startTime: new Date(dto.startTime),
      endTime: dto.endTime ? new Date(dto.endTime) : undefined,
      timeZone: dto.timeZone,
      colorId: dto.colorId,
      calendarId: dto.calendarId,
    });
  }

  /**
   * Create a calendar event for a scheduled post
   */
  @Post('google-calendar/events/post')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createPostCalendarEvent(
    @Body()
    dto: FetchPagesDto & {
      postId: string;
      platforms: string[];
      caption: string;
      scheduledAt: string;
      mediaUrls?: string[];
      workspaceName?: string;
      calendarId?: string;
    },
  ) {
    return await this.googleCalendarService.createPostEvent(
      dto.accessToken,
      {
        postId: dto.postId,
        platforms: dto.platforms,
        caption: dto.caption,
        scheduledAt: new Date(dto.scheduledAt),
        mediaUrls: dto.mediaUrls,
        workspaceName: dto.workspaceName,
      },
      dto.calendarId,
    );
  }

  /**
   * Update a calendar event
   */
  @Post('google-calendar/events/:eventId/update')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async updateCalendarEvent(
    @Param('eventId') eventId: string,
    @Body()
    dto: FetchPagesDto & {
      summary?: string;
      description?: string;
      startTime?: string;
      endTime?: string;
      timeZone?: string;
      colorId?: string;
      calendarId?: string;
    },
  ) {
    return await this.googleCalendarService.updateEvent(
      dto.accessToken,
      eventId,
      {
        summary: dto.summary,
        description: dto.description,
        startTime: dto.startTime ? new Date(dto.startTime) : undefined,
        endTime: dto.endTime ? new Date(dto.endTime) : undefined,
        timeZone: dto.timeZone,
        colorId: dto.colorId,
      },
      dto.calendarId,
    );
  }

  /**
   * Delete a calendar event
   */
  @Post('google-calendar/events/:eventId/delete')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async deleteCalendarEvent(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    await this.googleCalendarService.deleteEvent(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
    return { success: true };
  }

  /**
   * Get a specific calendar event
   */
  @Post('google-calendar/events/:eventId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getCalendarEvent(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.googleCalendarService.getEvent(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Mark a calendar event as published
   */
  @Post('google-calendar/events/:eventId/published')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async markEventPublished(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.googleCalendarService.markEventAsPublished(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Mark a calendar event as failed
   */
  @Post('google-calendar/events/:eventId/failed')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async markEventFailed(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.googleCalendarService.markEventAsFailed(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Verify Google Calendar access
   */
  @Post('google-calendar/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyCalendarAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.googleCalendarService.verifyAccess(
      dto.accessToken,
    );
    return { hasAccess };
  }

  // ==========================================================================
  // Outlook Calendar Endpoints (Microsoft Graph — mirrors Google Calendar)
  // ==========================================================================

  /**
   * List user's Outlook calendars
   */
  @Post('outlook-calendar/calendars')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOutlookCalendars(@Body() dto: FetchPagesDto) {
    return await this.outlookCalendarService.listCalendars(dto.accessToken);
  }

  /**
   * Get primary Outlook calendar
   */
  @Post('outlook-calendar/primary')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getOutlookPrimaryCalendar(@Body() dto: FetchPagesDto) {
    return await this.outlookCalendarService.getPrimaryCalendar(
      dto.accessToken,
    );
  }

  /**
   * List Outlook calendar events
   */
  @Post('outlook-calendar/events')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOutlookCalendarEvents(
    @Body()
    dto: FetchPagesDto & {
      calendarId?: string;
      timeMin?: string;
      timeMax?: string;
      maxResults?: number;
      pageToken?: string;
    },
  ) {
    return await this.outlookCalendarService.listEvents(dto.accessToken, {
      calendarId: dto.calendarId,
      timeMin: dto.timeMin ? new Date(dto.timeMin) : undefined,
      timeMax: dto.timeMax ? new Date(dto.timeMax) : undefined,
      maxResults: dto.maxResults,
      pageToken: dto.pageToken,
    });
  }

  /**
   * Create an Outlook calendar event
   */
  @Post('outlook-calendar/events/create')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createOutlookCalendarEvent(
    @Body()
    dto: FetchPagesDto & {
      summary: string;
      description?: string;
      startTime: string;
      endTime?: string;
      timeZone?: string;
      colorId?: string;
      calendarId?: string;
    },
  ) {
    return await this.outlookCalendarService.createEvent(dto.accessToken, {
      summary: dto.summary,
      description: dto.description,
      startTime: new Date(dto.startTime),
      endTime: dto.endTime ? new Date(dto.endTime) : undefined,
      timeZone: dto.timeZone,
      colorId: dto.colorId,
      calendarId: dto.calendarId,
    });
  }

  /**
   * Create an Outlook calendar event for a scheduled post
   */
  @Post('outlook-calendar/events/post')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createOutlookPostCalendarEvent(
    @Body()
    dto: FetchPagesDto & {
      postId: string;
      platforms: string[];
      caption: string;
      scheduledAt: string;
      mediaUrls?: string[];
      workspaceName?: string;
      calendarId?: string;
    },
  ) {
    return await this.outlookCalendarService.createPostEvent(
      dto.accessToken,
      {
        postId: dto.postId,
        platforms: dto.platforms,
        caption: dto.caption,
        scheduledAt: new Date(dto.scheduledAt),
        mediaUrls: dto.mediaUrls,
        workspaceName: dto.workspaceName,
      },
      dto.calendarId,
    );
  }

  /**
   * Update an Outlook calendar event
   */
  @Post('outlook-calendar/events/:eventId/update')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async updateOutlookCalendarEvent(
    @Param('eventId') eventId: string,
    @Body()
    dto: FetchPagesDto & {
      summary?: string;
      description?: string;
      startTime?: string;
      endTime?: string;
      timeZone?: string;
      colorId?: string;
      calendarId?: string;
    },
  ) {
    return await this.outlookCalendarService.updateEvent(
      dto.accessToken,
      eventId,
      {
        summary: dto.summary,
        description: dto.description,
        startTime: dto.startTime ? new Date(dto.startTime) : undefined,
        endTime: dto.endTime ? new Date(dto.endTime) : undefined,
        timeZone: dto.timeZone,
        colorId: dto.colorId,
      },
      dto.calendarId,
    );
  }

  /**
   * Delete an Outlook calendar event
   */
  @Post('outlook-calendar/events/:eventId/delete')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async deleteOutlookCalendarEvent(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    await this.outlookCalendarService.deleteEvent(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
    return { success: true };
  }

  /**
   * Get a specific Outlook calendar event
   */
  @Post('outlook-calendar/events/:eventId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getOutlookCalendarEvent(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.outlookCalendarService.getEvent(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Mark an Outlook calendar event as published
   */
  @Post('outlook-calendar/events/:eventId/published')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async markOutlookEventPublished(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.outlookCalendarService.markEventAsPublished(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Mark an Outlook calendar event as failed
   */
  @Post('outlook-calendar/events/:eventId/failed')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async markOutlookEventFailed(
    @Param('eventId') eventId: string,
    @Body() dto: FetchPagesDto & { calendarId?: string },
  ) {
    return await this.outlookCalendarService.markEventAsFailed(
      dto.accessToken,
      eventId,
      dto.calendarId,
    );
  }

  /**
   * Verify Outlook Calendar access
   */
  @Post('outlook-calendar/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyOutlookCalendarAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.outlookCalendarService.verifyAccess(
      dto.accessToken,
    );
    return { hasAccess };
  }

  // ==========================================================================
  // OneDrive Endpoints
  // ==========================================================================

  /**
   * Connect OneDrive account
   */
  @Post('workspaces/:workspaceId/onedrive/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectOneDrive(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    // Decode tokens in case they're URL-encoded
    const accessToken = decodeURIComponent(dto.accessToken);
    const refreshToken = dto.refreshToken
      ? decodeURIComponent(dto.refreshToken)
      : undefined;

    // Get OneDrive user info
    const driveInfo = await this.oneDriveService.getUserInfo(accessToken);

    // Create the OneDrive channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'onedrive',
        accountType: 'storage',
        platformAccountId: driveInfo.id,
        accountName: driveInfo.owner?.user?.displayName || 'OneDrive',
        username: driveInfo.owner?.user?.email || undefined,
        accessToken: accessToken,
        refreshToken: refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.onedrive.oauthScopes,
        capabilities: {
          canPost: false,
          canSchedule: false,
          canReadAnalytics: false,
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['image', 'video', 'document'],
          maxMediaPerPost: 0,
          maxTextLength: 0,
        },
        metadata: {
          driveType: driveInfo.driveType,
          quota: driveInfo.quota,
        },
      },
    );

    return {
      channel,
      message: 'OneDrive connected successfully',
    };
  }

  /**
   * Get OneDrive user info
   */
  @Post('onedrive/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getOneDriveUserInfo(@Body() dto: FetchPagesDto) {
    return await this.oneDriveService.getUserInfo(dto.accessToken);
  }

  /**
   * List media files from OneDrive (images and videos)
   */
  @Post('onedrive/media')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOneDriveMedia(
    @Body()
    dto: FetchPagesDto & {
      folderId?: string;
      pageSize?: number;
      nextLink?: string;
    },
  ) {
    return await this.oneDriveService.listMedia(dto.accessToken, {
      folderId: dto.folderId,
      pageSize: dto.pageSize,
      nextLink: dto.nextLink,
    });
  }

  /**
   * List images from OneDrive
   */
  @Post('onedrive/images')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOneDriveImages(
    @Body()
    dto: FetchPagesDto & {
      folderId?: string;
      pageSize?: number;
      nextLink?: string;
    },
  ) {
    return await this.oneDriveService.listImages(dto.accessToken, {
      folderId: dto.folderId,
      pageSize: dto.pageSize,
      nextLink: dto.nextLink,
    });
  }

  /**
   * List videos from OneDrive
   */
  @Post('onedrive/videos')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOneDriveVideos(
    @Body()
    dto: FetchPagesDto & {
      folderId?: string;
      pageSize?: number;
      nextLink?: string;
    },
  ) {
    return await this.oneDriveService.listVideos(dto.accessToken, {
      folderId: dto.folderId,
      pageSize: dto.pageSize,
      nextLink: dto.nextLink,
    });
  }

  /**
   * List folders from OneDrive
   */
  @Post('onedrive/folders')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listOneDriveFolders(
    @Body()
    dto: FetchPagesDto & {
      parentId?: string;
      pageSize?: number;
      nextLink?: string;
    },
  ) {
    return await this.oneDriveService.listFolders(dto.accessToken, {
      parentId: dto.parentId,
      pageSize: dto.pageSize,
      nextLink: dto.nextLink,
    });
  }

  /**
   * Search OneDrive files
   */
  @Post('onedrive/search')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async searchOneDrive(
    @Body()
    dto: FetchPagesDto & {
      query: string;
      pageSize?: number;
      nextLink?: string;
    },
  ) {
    return await this.oneDriveService.searchFiles(dto.accessToken, dto.query, {
      pageSize: dto.pageSize,
      nextLink: dto.nextLink,
    });
  }

  /**
   * Get a specific item from OneDrive
   */
  @Post('onedrive/item/:itemId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getOneDriveItem(
    @Param('itemId') itemId: string,
    @Body() dto: FetchPagesDto,
  ) {
    return await this.oneDriveService.getItem(dto.accessToken, itemId);
  }

  /**
   * Get download URL for a OneDrive file
   */
  @Post('onedrive/download-url/:itemId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getOneDriveDownloadUrl(
    @Param('itemId') itemId: string,
    @Body() dto: FetchPagesDto,
  ) {
    const url = await this.oneDriveService.getDownloadUrl(
      dto.accessToken,
      itemId,
    );
    return { downloadUrl: url };
  }

  /**
   * Verify OneDrive access
   */
  @Post('onedrive/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyOneDriveAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.oneDriveService.verifyAccess(dto.accessToken);
    return { hasAccess };
  }

  // ==========================================================================
  // Dropbox Endpoints
  // ==========================================================================

  /**
   * Connect Dropbox account
   */
  @Post('workspaces/:workspaceId/dropbox/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.CREATED)
  async connectDropbox(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body()
    dto: FetchPagesDto & { refreshToken?: string; tokenExpiresAt?: string },
  ) {
    // Decode tokens in case they're URL-encoded
    const accessToken = decodeURIComponent(dto.accessToken);
    const refreshToken = dto.refreshToken
      ? decodeURIComponent(dto.refreshToken)
      : undefined;

    // Get Dropbox user info
    const dropboxUser = await this.dropboxService.getUserInfo(accessToken);

    // Create the Dropbox channel
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'dropbox',
        accountType: 'storage',
        platformAccountId: dropboxUser.account_id,
        accountName: dropboxUser.name?.display_name || 'Dropbox',
        username: dropboxUser.email || undefined,
        profilePictureUrl: dropboxUser.profile_photo_url || undefined,
        accessToken: accessToken,
        refreshToken: refreshToken,
        tokenExpiresAt: dto.tokenExpiresAt,
        permissions: PLATFORM_CONFIG.dropbox.oauthScopes,
        capabilities: {
          canPost: false,
          canSchedule: false,
          canReadAnalytics: false,
          canReply: false,
          canDelete: false,
          supportedMediaTypes: ['image', 'video', 'document'],
          maxMediaPerPost: 0,
          maxTextLength: 0,
        },
        metadata: {
          email: dropboxUser.email,
          emailVerified: dropboxUser.email_verified,
          country: dropboxUser.country,
        },
      },
    );

    return {
      channel,
      message: 'Dropbox connected successfully',
    };
  }

  /**
   * Get Dropbox user info
   */
  @Post('dropbox/me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDropboxUserInfo(@Body() dto: FetchPagesDto) {
    return await this.dropboxService.getUserInfo(dto.accessToken);
  }

  /**
   * Get Dropbox space usage
   */
  @Post('dropbox/space')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDropboxSpaceUsage(@Body() dto: FetchPagesDto) {
    return await this.dropboxService.getSpaceUsage(dto.accessToken);
  }

  /**
   * List files and folders from Dropbox
   */
  @Post('dropbox/list')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listDropboxFolder(
    @Body()
    dto: FetchPagesDto & {
      path?: string;
      limit?: number;
      cursor?: string;
      recursive?: boolean;
    },
  ) {
    return await this.dropboxService.listFolder(dto.accessToken, {
      path: dto.path,
      limit: dto.limit,
      cursor: dto.cursor,
      recursive: dto.recursive,
    });
  }

  /**
   * List media files from Dropbox (images and videos)
   */
  @Post('dropbox/media')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listDropboxMedia(
    @Body()
    dto: FetchPagesDto & {
      path?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    return await this.dropboxService.listMedia(dto.accessToken, {
      path: dto.path,
      limit: dto.limit,
      cursor: dto.cursor,
    });
  }

  /**
   * List images from Dropbox
   */
  @Post('dropbox/images')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listDropboxImages(
    @Body()
    dto: FetchPagesDto & {
      path?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    return await this.dropboxService.listImages(dto.accessToken, {
      path: dto.path,
      limit: dto.limit,
      cursor: dto.cursor,
    });
  }

  /**
   * List videos from Dropbox
   */
  @Post('dropbox/videos')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listDropboxVideos(
    @Body()
    dto: FetchPagesDto & {
      path?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    return await this.dropboxService.listVideos(dto.accessToken, {
      path: dto.path,
      limit: dto.limit,
      cursor: dto.cursor,
    });
  }

  /**
   * List folders from Dropbox
   */
  @Post('dropbox/folders')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listDropboxFolders(
    @Body()
    dto: FetchPagesDto & {
      path?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    return await this.dropboxService.listFolders(dto.accessToken, {
      path: dto.path,
      limit: dto.limit,
      cursor: dto.cursor,
    });
  }

  /**
   * Search Dropbox files
   */
  @Post('dropbox/search')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async searchDropbox(
    @Body()
    dto: FetchPagesDto & {
      query: string;
      path?: string;
      maxResults?: number;
      cursor?: string;
      fileExtensions?: string[];
    },
  ) {
    return await this.dropboxService.searchFiles(dto.accessToken, dto.query, {
      path: dto.path,
      maxResults: dto.maxResults,
      cursor: dto.cursor,
      fileExtensions: dto.fileExtensions,
    });
  }

  /**
   * Get metadata for a Dropbox file or folder
   */
  @Post('dropbox/metadata')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDropboxMetadata(@Body() dto: FetchPagesDto & { path: string }) {
    return await this.dropboxService.getMetadata(dto.accessToken, dto.path);
  }

  /**
   * Get temporary download link for a Dropbox file
   */
  @Post('dropbox/download-link')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getDropboxDownloadLink(@Body() dto: FetchPagesDto & { path: string }) {
    const link = await this.dropboxService.getTemporaryLink(
      dto.accessToken,
      dto.path,
    );
    return { downloadLink: link };
  }

  /**
   * Verify Dropbox access
   */
  @Post('dropbox/verify')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyDropboxAccess(@Body() dto: FetchPagesDto) {
    const hasAccess = await this.dropboxService.verifyAccess(dto.accessToken);
    return { hasAccess };
  }

  // ==========================================================================
  // Unsplash Image Search Endpoints
  // ==========================================================================

  /**
   * Search for photos on Unsplash
   */
  @Get('unsplash/search')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async searchUnsplashPhotos(
    @Query('query') query: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('orientation') orientation?: 'landscape' | 'portrait' | 'squarish',
    @Query('color') color?: string,
  ) {
    if (!query) {
      throw new BadRequestException('Query parameter is required');
    }
    return await this.unsplashService.searchPhotos(
      query,
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
      orientation,
      color,
    );
  }

  /**
   * Get random photos from Unsplash
   */
  @Get('unsplash/random')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getRandomUnsplashPhotos(
    @Query('query') query?: string,
    @Query('orientation') orientation?: 'landscape' | 'portrait' | 'squarish',
    @Query('count') count?: string,
  ) {
    return await this.unsplashService.getRandomPhoto(
      query,
      orientation,
      count ? parseInt(count, 10) : 1,
    );
  }

  /**
   * Get curated/popular photos from Unsplash
   */
  @Get('unsplash/curated')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getCuratedUnsplashPhotos(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return await this.unsplashService.getCuratedPhotos(
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  /**
   * Get a specific photo by ID
   */
  @Get('unsplash/photos/:photoId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getUnsplashPhoto(@Param('photoId') photoId: string) {
    return await this.unsplashService.getPhoto(photoId);
  }

  /**
   * Track a photo download (required by Unsplash API guidelines)
   * Call this when a user selects/downloads a photo
   */
  @Post('unsplash/download')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async trackUnsplashDownload(@Body() dto: TrackUnsplashDownloadDto) {
    await this.unsplashService.trackDownload(dto.downloadLocation);
    return { success: true, message: 'Download tracked successfully' };
  }

  // ============================================================================
  // Slack — Workspace Browse (Wave 1.A.5)
  // ============================================================================

  /**
   * List all public (and optionally private) channels visible to the Slack bot.
   * Returns paginated results with a `nextCursor` for subsequent pages.
   */
  @Get('workspaces/:workspaceId/slack/:channelId/conversations')
  @RequireCapability('inbox:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listSlackConversations(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Query() query: ListSlackChannelsQueryDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'slack') {
      throw new ForbiddenException('Slack channel not found in this workspace');
    }
    const token = await this.channelService.getAccessToken(channel.id, wid);
    return this.slackService.listAllChannels(token, {
      cursor: query.cursor,
      limit: query.limit,
      includePrivate: query.includePrivate,
    });
  }

  /**
   * List workspace members visible to the Slack bot.
   * Supports optional `query` substring filter and pagination cursor.
   */
  @Get('workspaces/:workspaceId/slack/:channelId/members')
  @RequireCapability('inbox:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listSlackMembers(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Query() query: ListSlackMembersQueryDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'slack') {
      throw new ForbiddenException('Slack channel not found in this workspace');
    }
    const token = await this.channelService.getAccessToken(channel.id, wid);
    return this.slackService.listMembers(token, query);
  }

  /**
   * Bot joins a public Slack channel and backfills the last 50 messages into
   * the inbox. Idempotent — safe to call multiple times.
   */
  @Post('workspaces/:workspaceId/slack/:channelId/join')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async joinSlackChannel(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: JoinSlackChannelBodyDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'slack') {
      throw new ForbiddenException('Slack channel not found in this workspace');
    }
    const token = await this.channelService.getAccessToken(channel.id, wid);
    const joinResult = await this.slackService.joinChannel(
      token,
      body.conversationId,
    );
    const backfill = await this.slackBackfill.backfillConversation(
      wid,
      channel.id,
      body.conversationId,
      50,
    );
    return { ok: true, ...joinResult, backfilled: backfill.ingested };
  }

  /**
   * Open a DM with a Slack workspace member and send the first message.
   * Records the outbound message in the inbox for conversation threading.
   */
  @Post('workspaces/:workspaceId/slack/:channelId/start-dm')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async startSlackDm(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: StartSlackDmBodyDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'slack') {
      throw new ForbiddenException('Slack channel not found in this workspace');
    }
    const token = await this.channelService.getAccessToken(channel.id, wid);
    const { conversationId, ts } = await this.slackService.openDmAndSendFirst(
      token,
      body.userId,
      body.text,
    );
    // Fetch the recipient's profile so the inbox conversation has a real
    // participant identity from the very first outbound message. Without this
    // the conversation row shows "Unknown" until the recipient replies.
    const recipient = await this.slackService
      .getUserInfo(token, body.userId)
      .catch(() => null);
    await this.inboxService.upsertDm({
      workspaceId: wid,
      channelId: channel.id,
      platform: 'slack',
      conversationId,
      platformItemId: ts,
      text: body.text,
      fromMe: true,
      // The teammate who opened the DM: without it the row reads as a reply
      // made on Slack itself (R5), and the new conversation lands in Done.
      authoredByUserId: user.userId,
      authorPlatformId: body.userId,
      authorHandle: recipient?.handle ?? null,
      authorDisplayName: recipient?.displayName ?? null,
      authorAvatarUrl: recipient?.avatarUrl ?? null,
      platformCreatedAt: new Date(Number(ts.split('.')[0]) * 1000),
    });
    return { ok: true, conversationId, ts };
  }

  /**
   * Create a new Slack channel in the connected workspace.
   * The bot is automatically the creator and therefore a member.
   */
  @Post('workspaces/:workspaceId/slack/:channelId/conversations/create')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async createSlackChannel(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: CreateSlackChannelBodyDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'slack') {
      throw new ForbiddenException('Slack channel not found in this workspace');
    }
    const token = await this.channelService.getAccessToken(channel.id, wid);
    const created = await this.slackService.createChannel(token, {
      name: body.name,
      isPrivate: body.isPrivate,
      purpose: body.purpose,
    });
    return { ok: true, ...created };
  }

  // ==========================================================================
  // Discord — Compose surface (list channels, post to channel, create channel)
  // The shared bot token (env) is used, so there is no per-channel token to
  // decrypt; the guild id is the connected channel's platformAccountId.
  // ==========================================================================

  /** List the text channels of the connected Discord server, and which of
   *  them reach the inbox (`inboxChannelIds`, empty until chosen). */
  @Get('workspaces/:workspaceId/discord/:channelId/channels')
  @RequireCapability('inbox:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async listDiscordChannels(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'discord') {
      throw new ForbiddenException(
        'Discord channel not found in this workspace',
      );
    }
    const channels = await this.discordService.listGuildChannels(
      channel.platformAccountId,
    );
    return { channels, inboxChannelIds: readInboxChannelIds(channel.metadata) };
  }

  /** Choose which text channels of the connected Discord server send every
   *  message to the inbox. Ids outside that server are a 400. */
  @Patch('workspaces/:workspaceId/discord/:channelId/inbox-channels')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async updateDiscordInboxChannels(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: UpdateDiscordInboxChannelsDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'discord') {
      throw new ForbiddenException(
        'Discord channel not found in this workspace',
      );
    }
    const channelIds = await this.discordService.saveInboxChannels(
      channel.id,
      channel.platformAccountId,
      body.channelIds,
    );
    return { channelIds };
  }

  /** Post a message into a Discord channel of the connected server. */
  @Post('workspaces/:workspaceId/discord/:channelId/send')
  @RequireCapability('posts:publish')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async sendDiscordChannelMessage(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: SendDiscordMessageBodyDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'discord') {
      throw new ForbiddenException(
        'Discord channel not found in this workspace',
      );
    }
    const res = await this.discordService.createMessage(body.conversationId, {
      content: body.text,
    });
    return { ok: true, messageId: res.id, channelId: res.channelId };
  }

  /** Create a new text channel in the connected Discord server. Requires the
   *  bot to hold MANAGE_CHANNELS (granted via the invite permissions bitfield —
   *  bots connected before that change must reconnect). */
  @Post('workspaces/:workspaceId/discord/:channelId/channels/create')
  @RequireCapability('channels:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async createDiscordChannel(
    @Param('workspaceId') wid: string,
    @Param('channelId') channelId: string,
    @Body() body: CreateDiscordChannelBodyDto,
  ) {
    const channel = await this.channelService.getChannelById(
      Number(channelId),
      wid,
    );
    if (channel.platform !== 'discord') {
      throw new ForbiddenException(
        'Discord channel not found in this workspace',
      );
    }
    const created = await this.discordService.createGuildChannel(
      channel.platformAccountId,
      body.name,
    );
    return { ok: true, ...created };
  }

  // ==========================================================================
  // Telegram — Connect (deep link) + check binding
  // ==========================================================================

  @Post('workspaces/:workspaceId/telegram/connect')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async connectTelegramBot(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: ConnectTelegramBotDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.telegramConnectService.connect(
      workspaceId,
      user.userId,
      dto.token,
    );
  }

  // ==========================================================================
  // WhatsApp — Manual connect (Phase-1 onboarding)
  // ==========================================================================

  /**
   * Public (non-secret) client config for launching WhatsApp Embedded Signup —
   * `app_id` + `config_id` are visible in Meta's consent-dialog URL anyway, so
   * exposing them here (behind auth) avoids duplicating them into a frontend
   * `VITE_*` build-time var. App-level route (no `:workspaceId`): the config
   * is per-deployment, not per-workspace.
   */
  @Get('whatsapp/embedded-signup-config')
  @UseGuards(JwtAuthGuard)
  getWhatsAppEmbeddedSignupConfig(): EmbeddedSignupConfig {
    return readEmbeddedSignupConfig(process.env);
  }

  @Post('workspaces/:workspaceId/whatsapp/connect')
  @UseGuards(JwtAuthGuard, WhatsAppLaunchGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async connectWhatsApp(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: ConnectWhatsAppDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    // Enforce workspace ownership (same guard used by Telegram/Slack connect).
    await this.inboxService.assertWorkspaceAccessPublic(
      workspaceId,
      user.userId,
    );

    // Validate the token + phone number id against Meta before persisting.
    const metaUrl = `${whatsappGraphBase()}/${dto.phoneNumberId}?fields=display_phone_number,verified_name`;
    let verifiedName: string | undefined;
    let displayPhoneNumber: string | undefined;

    // Note: `Response` in this file is Express's type — use the fetch Response.
    let metaRes: Awaited<ReturnType<typeof fetch>>;
    try {
      metaRes = await fetch(metaUrl, {
        headers: { Authorization: `Bearer ${dto.accessToken}` },
      });
    } catch {
      throw new BadRequestException(
        'Could not reach Meta to verify the WhatsApp number. Please try again.',
      );
    }

    if (!metaRes.ok) {
      throw new BadRequestException(
        'Could not verify this WhatsApp number/token with Meta — check the phone number id and token.',
      );
    }

    const metaData = (await metaRes.json()) as {
      display_phone_number?: string;
      verified_name?: string;
    };
    verifiedName = metaData.verified_name;
    displayPhoneNumber = metaData.display_phone_number;

    // Fall back to caller-supplied values when Meta returns nothing.
    const accountName = dto.accountName || verifiedName || dto.phoneNumberId;
    const resolvedDisplayPhone =
      dto.displayPhoneNumber || displayPhoneNumber || dto.phoneNumberId;

    // Build and persist the channel row (createChannel encrypts the token).
    const channel = await this.channelService.createChannel(
      workspaceId,
      user.userId,
      {
        platform: 'whatsapp',
        accountType: 'business_account',
        platformAccountId: dto.phoneNumberId,
        accountName,
        accessToken: dto.accessToken,
        metadata: {
          wabaId: dto.wabaId,
          displayPhoneNumber: resolvedDisplayPhone,
        },
      },
    );

    // Subscribe this app to the WABA so inbound message webhooks are delivered.
    // Best-effort: never block the connect on a subscribe failure.
    try {
      await this.whatsappService.subscribeWaba(dto.accessToken, dto.wabaId);
    } catch (err) {
      this.logger.warn(
        `WABA subscribe failed for waba=${dto.wabaId}: ${(err as Error).message}`,
      );
    }

    return channel;
  }

  // ==========================================================================
  // WhatsApp — Embedded Signup (Tech Provider flow)
  // ==========================================================================

  @Post('workspaces/:workspaceId/whatsapp/embedded-signup')
  @UseGuards(JwtAuthGuard, WhatsAppLaunchGuard, WorkspaceRoleGuard)
  @RequireCapability('channels:connect')
  @HttpCode(HttpStatus.OK)
  async connectWhatsAppEmbeddedSignup(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: EmbeddedSignupWhatsAppDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.whatsappOnboardingService.completeEmbeddedSignup(
      workspaceId,
      user.userId,
      {
        code: dto.code,
        wabaId: dto.wabaId,
        phoneNumberId: dto.phoneNumberId,
        pin: dto.pin,
        onboardingType: dto.onboardingType,
      },
    );
  }
}
