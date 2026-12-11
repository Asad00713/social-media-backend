import {
  Injectable,
  Logger,
  BadRequestException,
  UnauthorizedException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { eq, and, gt, sql } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import {
  oauthStates,
  platformCredentials,
  NewOAuthState,
  SupportedPlatform,
  PLATFORM_CONFIG,
} from '../../drizzle/schema/channels.schema';
import {
  generateSecureToken,
  generateCodeVerifier,
  generateCodeChallenge,
} from '../../common/utils/encryption.util';
import { InitiateOAuthDto, OAuthUrlResponseDto } from '../dto/channel.dto';
import { AccountChannelsService } from '../../billing/services/account-channels.service';
import { ThreadsService } from './threads.service';
import {
  TokenRefreshError,
  isDefinitiveRefreshStatus,
} from '../lib/token-refresh-error';

/**
 * Returns the scope subset to request based on the user's intent.
 * - 'connect' (default): full base scopes for posting + inbox
 * - 'ads': only ads-related scopes for incremental upgrade of an
 *   already-connected Page channel. Requesting ALL scopes again
 *   would force the user through the full consent screen unnecessarily.
 */
export function facebookScopesFor(
  intent: 'connect' | 'ads' = 'connect',
): string[] {
  if (intent === 'ads') {
    return [
      'public_profile',
      'pages_show_list',
      'ads_management',
      'ads_read',
      'leads_retrieval',
      'pages_manage_ads',
      'business_management',
    ];
  }
  // `read_insights` (Page audience location breakdowns) needs Meta App Review
  // approval, so it is only requested once the flag is switched on.
  if (process.env.FACEBOOK_REQUEST_READ_INSIGHTS === 'true') {
    return [...PLATFORM_CONFIG.facebook.oauthScopes, 'read_insights'];
  }
  return PLATFORM_CONFIG.facebook.oauthScopes;
}

/**
 * OAuth configuration for each platform
 */
interface PlatformOAuthConfig {
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  usePKCE: boolean;
  additionalParams?: Record<string, string>;
}

const OAUTH_CONFIGS: Record<SupportedPlatform, PlatformOAuthConfig> = {
  facebook: {
    authorizationUrl: 'https://www.facebook.com/v18.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v18.0/oauth/access_token',
    scopes: PLATFORM_CONFIG.facebook.oauthScopes,
    usePKCE: false,
    additionalParams: {
      auth_type: 'rerequest',
    },
  },
  instagram: {
    // Instagram Business Login (direct Instagram auth without Facebook Pages)
    authorizationUrl: 'https://www.instagram.com/oauth/authorize',
    tokenUrl: 'https://api.instagram.com/oauth/access_token',
    scopes: PLATFORM_CONFIG.instagram.oauthScopes,
    usePKCE: false,
    // Note: Removed enable_fb_login and force_authentication params as they may interfere
  },
  youtube: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: PLATFORM_CONFIG.youtube.oauthScopes,
    usePKCE: true,
    additionalParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  tiktok: {
    authorizationUrl: 'https://www.tiktok.com/v2/auth/authorize',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    scopes: PLATFORM_CONFIG.tiktok.oauthScopes,
    usePKCE: true,
  },
  pinterest: {
    authorizationUrl: 'https://www.pinterest.com/oauth/',
    // Use sandbox token URL when PINTEREST_USE_SANDBOX=true
    tokenUrl:
      process.env.PINTEREST_USE_SANDBOX === 'true'
        ? 'https://api-sandbox.pinterest.com/v5/oauth/token'
        : 'https://api.pinterest.com/v5/oauth/token',
    scopes: PLATFORM_CONFIG.pinterest.oauthScopes,
    usePKCE: false,
  },
  twitter: {
    authorizationUrl: 'https://twitter.com/i/oauth2/authorize',
    tokenUrl: 'https://api.twitter.com/2/oauth2/token',
    scopes: PLATFORM_CONFIG.twitter.oauthScopes,
    usePKCE: true,
  },
  linkedin: {
    authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    scopes: PLATFORM_CONFIG.linkedin.oauthScopes,
    usePKCE: false,
  },
  threads: {
    authorizationUrl: 'https://threads.net/oauth/authorize',
    tokenUrl: 'https://graph.threads.net/oauth/access_token',
    scopes: PLATFORM_CONFIG.threads.oauthScopes,
    usePKCE: false,
  },
  // Reddit — OAuth 2.0 with HTTP Basic auth on token exchange.
  // duration=permanent is added in additionalParams so we get a refresh token.
  reddit: {
    authorizationUrl: 'https://www.reddit.com/api/v1/authorize',
    tokenUrl: 'https://www.reddit.com/api/v1/access_token',
    scopes: PLATFORM_CONFIG.reddit.oauthScopes,
    usePKCE: false,
    additionalParams: {
      duration: 'permanent',
    },
  },
  // Google Business Profile - uses same Google OAuth as YouTube but different scopes
  google_business: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: PLATFORM_CONFIG.google_business.oauthScopes,
    usePKCE: true,
    additionalParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  // Google Drive - uses same Google OAuth as YouTube but different scopes
  google_drive: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: PLATFORM_CONFIG.google_drive.oauthScopes,
    usePKCE: true,
    additionalParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  // Google Photos - uses same Google OAuth as YouTube but different scopes
  google_photos: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: PLATFORM_CONFIG.google_photos.oauthScopes,
    usePKCE: true,
    additionalParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  // Google Calendar - uses same Google OAuth as YouTube but different scopes
  google_calendar: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: PLATFORM_CONFIG.google_calendar.oauthScopes,
    usePKCE: true,
    additionalParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  // Outlook Calendar - Microsoft Graph via Azure AD v2.0 endpoint (same
  // Azure AD app base as OneDrive). The `/common/` tenant supports both
  // personal (MSA) and work/school accounts.
  outlook_calendar: {
    authorizationUrl:
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: PLATFORM_CONFIG.outlook_calendar.oauthScopes,
    usePKCE: true,
    additionalParams: {
      response_type: 'code',
    },
  },
  // OneDrive - Microsoft Graph via Azure AD v2.0 endpoint.
  // The legacy Live Connect API (login.live.com + wl.* scopes) is end-of-life
  // (Nov 2018) and its tokens do NOT work against Microsoft Graph, which the
  // OneDrive provider service uses for all file listing. The `/common/` tenant
  // supports both personal (MSA) and work/school accounts.
  onedrive: {
    authorizationUrl:
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: PLATFORM_CONFIG.onedrive.oauthScopes,
    usePKCE: true, // Azure AD v2.0 supports PKCE alongside a confidential client
    additionalParams: {
      response_type: 'code',
    },
  },
  // Dropbox
  dropbox: {
    authorizationUrl: 'https://www.dropbox.com/oauth2/authorize',
    tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
    scopes: [], // Dropbox doesn't use scopes in OAuth URL, uses App permissions
    usePKCE: true,
    additionalParams: {
      token_access_type: 'offline', // Get refresh token
    },
  },
  // Bluesky - uses App Passwords instead of OAuth
  // Connection is handled via direct endpoint, not OAuth flow
  bluesky: {
    authorizationUrl: '', // Not used - Bluesky uses App Passwords
    tokenUrl: '', // Not used - Bluesky uses App Passwords
    scopes: [],
    usePKCE: false,
  },
  // Mastodon - uses per-instance OAuth (dynamic URLs)
  // Connection is handled via custom endpoints that handle instance-specific OAuth
  mastodon: {
    authorizationUrl: '', // Dynamic - based on instance URL
    tokenUrl: '', // Dynamic - based on instance URL
    scopes: ['read', 'write', 'follow'],
    usePKCE: false,
  },
  // Slack - uses OAuth 2.0 with bot token grant
  slack: {
    authorizationUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: PLATFORM_CONFIG.slack.oauthScopes,
    usePKCE: false,
  },
  // Telegram - uses Bot API token, not OAuth; placeholder for registry consistency
  telegram: {
    authorizationUrl: '', // Not used - Telegram uses Bot API token
    tokenUrl: '', // Not used - Telegram uses Bot API token
    scopes: [],
    usePKCE: false,
  },
  // Discord - uses OAuth 2.0 with bot scope (bot-invite flow). `permissions` is
  // the bot permission bitfield requested at invite time:
  //   VIEW_CHANNEL(1024) + SEND_MESSAGES(2048) + MANAGE_CHANNELS(16) +
  //   READ_MESSAGE_HISTORY(65536) + ATTACH_FILES(32768) = 101392.
  //   MANAGE_CHANNELS powers the compose surface's "create channel". Bots
  //   connected before this change must reconnect to gain it.
  discord: {
    authorizationUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    scopes: PLATFORM_CONFIG.discord.oauthScopes,
    usePKCE: false,
    additionalParams: { permissions: '101392' },
  },
  // WhatsApp Business - uses OAuth 2.0 via Meta (formerly Facebook)
  whatsapp: {
    authorizationUrl: 'https://www.facebook.com/v18.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v18.0/oauth/access_token',
    scopes: PLATFORM_CONFIG.whatsapp.oauthScopes,
    usePKCE: false,
  },
};

/**
 * How long past its expires_at an OAuth state may still be PEEKED (never
 * validated or consumed) so a connect-link visitor whose state timed out on
 * the network's login page still lands back on /c/<token>. Bounded on purpose:
 * the peek must never become a permanent oracle for old state tokens.
 */
export const LINK_STATE_PEEK_GRACE_MS = 60 * 60 * 1000;

@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);

  // OAuth state expiration time (15 minutes)
  private readonly STATE_EXPIRATION_MINUTES = 15;

  constructor(
    @Inject(forwardRef(() => AccountChannelsService))
    private readonly accountChannels: AccountChannelsService,
    // No forwardRef needed: ThreadsService has no dependencies of its own.
    private readonly threads: ThreadsService,
  ) {}

  /**
   * Initiate OAuth flow - generate authorization URL
   */
  async initiateOAuth(
    workspaceId: string,
    userId: string,
    dto: InitiateOAuthDto,
  ): Promise<OAuthUrlResponseDto> {
    const platform = dto.platform;
    const oauthConfig = OAUTH_CONFIGS[platform];

    if (!oauthConfig) {
      throw new BadRequestException(`Unsupported platform: ${platform}`);
    }

    // Every OAuth start (team initiate, reconnect, a connect link's public
    // start) comes through here: a free workspace starting a NEW connect of a
    // paid-only platform (X) is refused before any state is stored. The
    // callback's write refuses it again (ChannelService.createChannel).
    await this.accountChannels.assertCanStartConnect(workspaceId, platform);

    // Get platform credentials
    const credentials = await this.getPlatformCredentials(platform);

    // Generate secure state token
    const stateToken = generateSecureToken(32);

    // Generate PKCE if needed
    let codeVerifier: string | null = null;
    let codeChallenge: string | null = null;

    if (oauthConfig.usePKCE) {
      codeVerifier = generateCodeVerifier();
      codeChallenge = generateCodeChallenge(codeVerifier);
    }

    // Calculate expiration
    const expiresAt = new Date();
    expiresAt.setMinutes(
      expiresAt.getMinutes() + this.STATE_EXPIRATION_MINUTES,
    );

    // Build redirect URI BEFORE saving state so we can store it
    const redirectUri = this.getRedirectUri(platform);

    // Save state to database - include redirect_uri in additionalData to ensure exact match during token exchange
    const additionalDataWithRedirect = {
      ...(dto.additionalData || {}),
      _oauthRedirectUri: redirectUri, // Store the exact redirect_uri used
    };

    await db.insert(oauthStates).values({
      stateToken,
      workspaceId,
      userId,
      platform,
      redirectUrl: dto.redirectUrl || null,
      codeVerifier,
      additionalData: additionalDataWithRedirect,
      expiresAt,
    } as NewOAuthState);

    // Build authorization URL
    const authUrl = new URL(oauthConfig.authorizationUrl);

    // Resolve effective scopes — Facebook supports intent-based scope subsets
    const intent =
      (dto.additionalData?.intent as 'connect' | 'ads') ?? 'connect';
    const effectiveScopes =
      platform === 'facebook' ? facebookScopesFor(intent) : oauthConfig.scopes;

    // TikTok uses client_key instead of client_id
    if (platform === 'tiktok') {
      authUrl.searchParams.set('client_key', credentials.clientId);
    } else {
      authUrl.searchParams.set('client_id', credentials.clientId);
    }
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('state', stateToken);
    // TikTok uses comma-separated scopes instead of space-separated
    if (platform === 'tiktok') {
      authUrl.searchParams.set('scope', effectiveScopes.join(','));
    } else {
      authUrl.searchParams.set('scope', effectiveScopes.join(' '));
    }

    // Add PKCE challenge if needed
    if (codeChallenge) {
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
    }

    // Add platform-specific params
    if (oauthConfig.additionalParams) {
      for (const [key, value] of Object.entries(oauthConfig.additionalParams)) {
        authUrl.searchParams.set(key, value);
      }
    }

    const finalAuthUrl = authUrl.toString();
    this.logger.log(
      `Initiated OAuth flow for ${platform} in workspace ${workspaceId}`,
    );
    this.logger.log(`Authorization URL: ${finalAuthUrl}`);
    this.logger.log(`Redirect URI configured: ${redirectUri}`);
    this.logger.log(`Redirect URI length: ${redirectUri.length}`);
    this.logger.log(
      `Redirect URI char codes: ${redirectUri
        .split('')
        .map((c) => c.charCodeAt(0))
        .join(',')}`,
    );
    this.logger.log(
      `APP_URL env: "${process.env.APP_URL}" (length: ${process.env.APP_URL?.length})`,
    );
    this.logger.log(
      `APP_URL char codes: ${process.env.APP_URL?.split('')
        .map((c) => c.charCodeAt(0))
        .join(',')}`,
    );

    return {
      authorizationUrl: finalAuthUrl,
      state: stateToken,
      expiresAt,
    };
  }

  /**
   * Validate OAuth state token and return the state data
   */
  async validateState(stateToken: string): Promise<{
    workspaceId: string;
    userId: string;
    platform: SupportedPlatform;
    codeVerifier: string | null;
    redirectUrl: string | null;
    additionalData: Record<string, any> | null;
  }> {
    this.logger.log(
      `Validating state token: ${stateToken.substring(0, 10)}...`,
    );

    // First, check if the state token exists at all (ignoring expiration)
    const allStates = await db
      .select()
      .from(oauthStates)
      .where(eq(oauthStates.stateToken, stateToken))
      .limit(1);

    if (allStates.length === 0) {
      this.logger.error(
        `State token not found in database: ${stateToken.substring(0, 10)}...`,
      );
      // Log recent states for debugging
      const recentStates = await db
        .select({
          id: oauthStates.id,
          stateToken: oauthStates.stateToken,
          platform: oauthStates.platform,
          expiresAt: oauthStates.expiresAt,
          usedAt: oauthStates.usedAt,
        })
        .from(oauthStates)
        .orderBy(oauthStates.createdAt)
        .limit(5);
      this.logger.log(
        `Recent states in DB: ${JSON.stringify(recentStates.map((s) => ({ token: s.stateToken.substring(0, 10), platform: s.platform, expires: s.expiresAt })))}`,
      );
      throw new UnauthorizedException(
        'Invalid or expired OAuth state - token not found',
      );
    }

    const foundState = allStates[0];
    this.logger.log(
      `Found state: platform=${foundState.platform}, expiresAt=${foundState.expiresAt}, usedAt=${foundState.usedAt}`,
    );

    // Check if expired
    if (new Date(foundState.expiresAt) < new Date()) {
      this.logger.error(
        `State token expired: expiresAt=${foundState.expiresAt}, now=${new Date().toISOString()}`,
      );
      throw new UnauthorizedException(
        'Invalid or expired OAuth state - token expired',
      );
    }

    if (foundState.usedAt) {
      this.logger.error(`State token already used at: ${foundState.usedAt}`);
      throw new UnauthorizedException('OAuth state already used');
    }

    // Mark state as used
    await db
      .update(oauthStates)
      .set({ usedAt: new Date() })
      .where(eq(oauthStates.id, foundState.id));

    this.logger.log(`State validated successfully, marked as used`);

    return {
      workspaceId: foundState.workspaceId,
      userId: foundState.userId,
      platform: foundState.platform as SupportedPlatform,
      codeVerifier: foundState.codeVerifier,
      redirectUrl: foundState.redirectUrl,
      additionalData: foundState.additionalData,
    };
  }

  /**
   * A state's additionalData, and who it was started for (workspace, user),
   * WITHOUT using the state up, or null for an unknown token. The callback
   * answers with a link page only when that workspace and user are the
   * link's own (isStateOfLink). For the callback's early exits (the network answered with
   * an error, or validation failed): a state started from a connect link must
   * still send the visitor back to the link page. A used state is still read
   * (a replay lands on the link page), and so is an expired one: a visitor
   * can sit on the network's login page past the state's 15 minutes and must
   * still come back to the link page, not the team error page. The window is
   * bounded (LINK_STATE_PEEK_GRACE_MS past expiry): the link page URL carries
   * the raw link token, so an old state must not keep answering with it.
   */
  async peekState(stateToken: string): Promise<{
    workspaceId: string;
    userId: string;
    additionalData: Record<string, unknown> | null;
  } | null> {
    const [row] = await db
      .select({
        workspaceId: oauthStates.workspaceId,
        userId: oauthStates.userId,
        additionalData: oauthStates.additionalData,
      })
      .from(oauthStates)
      .where(
        and(
          eq(oauthStates.stateToken, stateToken),
          gt(
            oauthStates.expiresAt,
            new Date(Date.now() - LINK_STATE_PEEK_GRACE_MS),
          ),
        ),
      )
      .limit(1);
    if (!row) return null;
    return {
      workspaceId: row.workspaceId,
      userId: row.userId,
      additionalData:
        (row.additionalData as Record<string, unknown> | null) ?? null,
    };
  }

  /**
   * Exchange authorization code for tokens
   */
  async exchangeCodeForTokens(
    platform: SupportedPlatform,
    code: string,
    codeVerifier: string | null,
    storedRedirectUri?: string | null, // Use the exact redirect_uri from authorization
  ): Promise<{
    accessToken: string;
    refreshToken: string | null;
    expiresIn: number | null;
    tokenType: string;
    scope: string | null;
  }> {
    const oauthConfig = OAUTH_CONFIGS[platform];
    const credentials = await this.getPlatformCredentials(platform);
    // Use stored redirect_uri if provided, otherwise generate it
    const redirectUri = storedRedirectUri || this.getRedirectUri(platform);

    this.logger.log(`Token exchange for ${platform}:`);
    this.logger.log(`  - Token URL: ${oauthConfig.tokenUrl}`);
    this.logger.log(`  - Redirect URI: ${redirectUri}`);
    this.logger.log(
      `  - Redirect URI (from stored): ${storedRedirectUri ? 'YES' : 'NO'}`,
    );
    this.logger.log(`  - Redirect URI length: ${redirectUri.length}`);
    this.logger.log(
      `  - Redirect URI char codes: ${redirectUri
        .split('')
        .map((c) => c.charCodeAt(0))
        .join(',')}`,
    );
    this.logger.log(
      `  - Client ID: ${credentials.clientId.substring(0, 10)}...`,
    );
    this.logger.log(
      `  - APP_URL env: "${process.env.APP_URL}" (length: ${process.env.APP_URL?.length})`,
    );

    // Instagram Business Login token exchange
    if (platform === 'instagram') {
      // Never log the client secret (whole or partial), the authorization
      // code, or the request body, which carries both.
      this.logger.log(`Instagram token exchange - code length ${code.length}`);

      // Build the request body using URLSearchParams
      // Pass URLSearchParams object directly - fetch will set Content-Type automatically
      const params = new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code: code,
      });

      // Try with explicit x-www-form-urlencoded content type
      const response = await fetch(oauthConfig.tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params,
      });

      if (!response.ok) {
        const errorData = await response.text();
        this.logger.error(
          `Token exchange failed for ${platform}: ${errorData}`,
        );
        let errorMessage = `Failed to exchange authorization code: ${response.status}`;
        try {
          const errorJson = JSON.parse(errorData);
          if (errorJson.error_message) {
            errorMessage = errorJson.error_message;
          } else if (errorJson.error?.message) {
            errorMessage = errorJson.error.message;
          } else if (errorJson.error_description) {
            errorMessage = errorJson.error_description;
          }
        } catch {
          if (errorData && errorData.length < 200) {
            errorMessage = errorData;
          }
        }
        throw new BadRequestException(errorMessage);
      }

      const data = await response.json();
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || null,
        expiresIn: data.expires_in || null,
        tokenType: data.token_type || 'Bearer',
        scope: data.scope || null,
      };
    }

    const tokenParams = new URLSearchParams();
    tokenParams.set('grant_type', 'authorization_code');
    tokenParams.set('code', code);
    tokenParams.set('redirect_uri', redirectUri);

    // Build headers - some platforms require Basic Auth
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };

    // Pinterest, Twitter, and Reddit require Basic Authentication header
    if (
      platform === 'pinterest' ||
      platform === 'twitter' ||
      platform === 'reddit'
    ) {
      const basicAuth = Buffer.from(
        `${credentials.clientId}:${credentials.clientSecret}`,
      ).toString('base64');
      headers['Authorization'] = `Basic ${basicAuth}`;
    } else if (platform === 'tiktok') {
      // TikTok uses client_key instead of client_id
      tokenParams.set('client_key', credentials.clientId);
      tokenParams.set('client_secret', credentials.clientSecret);
    } else {
      // Other platforms use body params for credentials
      tokenParams.set('client_id', credentials.clientId);
      tokenParams.set('client_secret', credentials.clientSecret);
    }

    // Reddit requires a custom User-Agent header — generic UAs are spam-blocked.
    if (platform === 'reddit') {
      headers['User-Agent'] = process.env.REDDIT_USER_AGENT ?? 'Schedura/1.0';
    }

    if (codeVerifier && oauthConfig.usePKCE) {
      tokenParams.set('code_verifier', codeVerifier);
    }

    // Never logged: the body carries the authorization code, the PKCE
    // verifier and, for most platforms, the client secret.
    const requestBody = tokenParams.toString();

    const response = await fetch(oauthConfig.tokenUrl, {
      method: 'POST',
      headers,
      body: requestBody,
    });

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(`Token exchange failed for ${platform}: ${errorData}`);
      // Include actual error message for debugging
      let errorMessage = `Failed to exchange authorization code: ${response.status}`;
      try {
        const errorJson = JSON.parse(errorData);
        if (errorJson.error_message) {
          errorMessage = errorJson.error_message;
        } else if (errorJson.error?.message) {
          errorMessage = errorJson.error.message;
        } else if (errorJson.error_description) {
          errorMessage = errorJson.error_description;
        }
      } catch {
        // If not JSON, use raw error
        if (errorData && errorData.length < 200) {
          errorMessage = errorData;
        }
      }
      throw new BadRequestException(errorMessage);
    }

    const data = await response.json();

    // Threads' code exchange returns a SHORT-lived token: one hour, no
    // `expires_in`. Stored as-is it died an hour after every connect, with no
    // `tokenExpiresAt` for the renewal cron to act on. Swap it for the 60-day
    // token here, where every Threads connect and reconnect passes (team
    // connect, reconnect, connect link). A failed swap fails the connect.
    if (platform === 'threads') {
      const short = data as {
        access_token?: string;
        token_type?: string;
        scope?: string;
      };
      if (!short.access_token) {
        throw new BadRequestException(
          'Threads authorization returned no access token',
        );
      }
      const longLived = await this.threads.exchangeForLongLivedToken(
        short.access_token,
        credentials.clientSecret,
      );
      return {
        accessToken: longLived.accessToken,
        refreshToken: null,
        expiresIn: longLived.expiresIn,
        tokenType: short.token_type || 'Bearer',
        scope: short.scope || null,
      };
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      expiresIn: data.expires_in || null,
      tokenType: data.token_type || 'Bearer',
      scope: data.scope || null,
    };
  }

  /**
   * Swap a short-lived Threads user token for the 60-day one, with the
   * secret of the app that issued it (`platform_credentials` first, then
   * env, the same lookup the code exchange uses).
   *
   * For a Threads token that arrives outside the OAuth callback (the
   * `threads/connect` endpoint), which would otherwise be stored with a
   * one-hour life and no expiry.
   */
  async exchangeForLongLivedThreadsToken(
    shortLivedToken: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const { clientSecret } = await this.getPlatformCredentials('threads');
    return this.threads.exchangeForLongLivedToken(
      shortLivedToken,
      clientSecret,
    );
  }

  /**
   * Refresh an access token
   */
  async refreshAccessToken(
    platform: SupportedPlatform,
    refreshToken: string,
  ): Promise<{
    accessToken: string;
    refreshToken: string | null;
    expiresIn: number | null;
  }> {
    const oauthConfig = OAUTH_CONFIGS[platform];
    const credentials = await this.getPlatformCredentials(platform);

    const tokenParams = new URLSearchParams();
    tokenParams.set('grant_type', 'refresh_token');
    tokenParams.set('refresh_token', refreshToken);

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };

    // The same client authentication as the code exchange: Pinterest,
    // Twitter and Reddit require HTTP Basic on their token endpoint for the
    // refresh_token grant too (Pinterest documents it; sending the secret in
    // the body instead got the refresh refused and the channel marked
    // expired every 30 days).
    if (
      platform === 'pinterest' ||
      platform === 'twitter' ||
      platform === 'reddit'
    ) {
      const basicAuth = Buffer.from(
        `${credentials.clientId}:${credentials.clientSecret}`,
      ).toString('base64');
      headers['Authorization'] = `Basic ${basicAuth}`;
    } else if (platform === 'tiktok') {
      // TikTok uses client_key instead of client_id
      tokenParams.set('client_key', credentials.clientId);
      tokenParams.set('client_secret', credentials.clientSecret);
    } else {
      tokenParams.set('client_id', credentials.clientId);
      tokenParams.set('client_secret', credentials.clientSecret);
    }

    // Reddit spam-blocks generic User-Agents, as in the code exchange.
    if (platform === 'reddit') {
      headers['User-Agent'] = process.env.REDDIT_USER_AGENT ?? 'Schedura/1.0';
    }

    // Every failure says whether the platform refused the grant (definitive:
    // the channel needs a reconnect) or did not decide (transient: try again
    // later). Callers mark a channel expired only on the first.
    let response: Response;
    try {
      response = await fetch(oauthConfig.tokenUrl, {
        method: 'POST',
        headers,
        body: tokenParams.toString(),
      });
    } catch (err) {
      throw new TokenRefreshError(
        `Failed to refresh access token: ${platform} could not be reached (${(err as Error)?.message ?? 'network error'})`,
        { definitive: false },
      );
    }

    if (!response.ok) {
      const errorData = await response.text();
      this.logger.error(
        `Token refresh failed for ${platform}: HTTP ${response.status} ${errorData}`,
      );
      throw new TokenRefreshError(
        `Failed to refresh access token (HTTP ${response.status})`,
        {
          definitive: isDefinitiveRefreshStatus(response.status),
          platformStatus: response.status,
        },
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      // A 200 that carries no token is a refusal too (some platforms answer
      // errors with 200); storing `undefined` as the token helps nobody.
      throw new TokenRefreshError(
        'Failed to refresh access token: the response carried no access token',
        { definitive: true, platformStatus: response.status },
      );
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      expiresIn: data.expires_in || null,
    };
  }

  /**
   * Get platform credentials from database or environment
   */
  private async getPlatformCredentials(
    platform: SupportedPlatform,
  ): Promise<{ clientId: string; clientSecret: string }> {
    // First try database
    const dbCredentials = await db
      .select()
      .from(platformCredentials)
      .where(
        and(
          eq(platformCredentials.platform, platform),
          eq(platformCredentials.isActive, true),
        ),
      )
      .limit(1);

    if (dbCredentials.length > 0) {
      return {
        clientId: dbCredentials[0].clientId,
        clientSecret: dbCredentials[0].clientSecret,
      };
    }

    // Fall back to environment variables
    // Instagram uses Facebook's Meta app credentials (same OAuth provider)
    // Google Drive and Google Photos use YouTube/Google credentials (same OAuth provider)
    let envPrefix: string;
    let hint: string;

    if (platform === 'instagram') {
      envPrefix = 'INSTAGRAM';
      hint =
        'Instagram Business Login. Set INSTAGRAM_CLIENT_ID and INSTAGRAM_CLIENT_SECRET.';
    } else if (platform === 'threads') {
      envPrefix = 'THREADS';
      hint = 'Threads API. Set THREADS_CLIENT_ID and THREADS_CLIENT_SECRET.';
    } else if (
      platform === 'google_drive' ||
      platform === 'google_photos' ||
      platform === 'google_calendar'
    ) {
      envPrefix = 'YOUTUBE'; // Google Drive/Photos/Calendar share the same Google OAuth app as YouTube
      hint =
        'Google services use YouTube credentials. Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET.';
    } else if (platform === 'onedrive' || platform === 'outlook_calendar') {
      envPrefix = 'ONEDRIVE'; // Microsoft Azure AD app (OneDrive + Outlook Calendar share it)
      hint =
        'Microsoft services use OneDrive credentials. Set ONEDRIVE_CLIENT_ID and ONEDRIVE_CLIENT_SECRET.';
    } else if (platform === 'dropbox') {
      envPrefix = 'DROPBOX'; // Dropbox app
      hint =
        'Dropbox uses Dropbox App credentials. Set DROPBOX_CLIENT_ID and DROPBOX_CLIENT_SECRET.';
    } else {
      envPrefix = platform.toUpperCase();
      hint = `Set ${envPrefix}_CLIENT_ID and ${envPrefix}_CLIENT_SECRET environment variables.`;
    }

    const clientId = process.env[`${envPrefix}_CLIENT_ID`];
    const clientSecret = process.env[`${envPrefix}_CLIENT_SECRET`];

    if (!clientId || !clientSecret) {
      throw new BadRequestException(
        `OAuth credentials not configured for ${platform}. ${hint}`,
      );
    }

    return { clientId, clientSecret };
  }

  /**
   * Get OAuth redirect URI for a platform
   */
  private getRedirectUri(platform: SupportedPlatform): string {
    let baseUrl = process.env.APP_URL || 'http://localhost:3000';
    // Trim any whitespace and remove trailing slash if present to avoid double slashes
    baseUrl = baseUrl.trim().replace(/\/+$/, '');
    return `${baseUrl}/channels/oauth/${platform}/callback`;
  }

  /**
   * Clean up expired OAuth states.
   *
   * NOTE: nothing calls this today (no cron, no caller anywhere in src), so
   * `oauth_states` only grows - a pre-existing gap. That is also the only
   * reason peekState's grace period works: a connect-link visitor must land
   * back on `/c/<token>` up to LINK_STATE_PEEK_GRACE_MS past a state's
   * expiry, which needs the row to still exist. If this is ever wired to a
   * cron it MUST delete only rows with
   * `expires_at < now() - LINK_STATE_PEEK_GRACE_MS`, not `< now()` as below,
   * or the grace silently stops working.
   */
  async cleanupExpiredStates(): Promise<number> {
    const result = await db
      .delete(oauthStates)
      .where(sql`${oauthStates.expiresAt} < NOW()`)
      .returning();

    if (result.length > 0) {
      this.logger.log(`Cleaned up ${result.length} expired OAuth states`);
    }

    return result.length;
  }
}
