import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { UsersService, PublicUser } from '../users/users.service';
import {
  AccountSecurityService,
  type RequestContext,
} from '../users/account-security.service';
import { AppLinks } from '../email/links/app-links';
import { EmailOutboxService } from '../email/queue/email-outbox.service';
import { resetPasswordTemplate } from '../email/templates/security/reset-password';
import { verifyEmailTemplate } from '../email/templates/security/verify-email';
import { LoginDto } from './dto/login.dto';
import { WelcomeEmailService } from './welcome-email.service';
import type { User, UserRole } from '../drizzle/schema';
import { users, workspace, workspaceInvitation } from '../drizzle/schema';
import { CreateUserDto } from '../users/dto/create-user.dto';
import {
  generateOtp,
  generateSecureToken,
  hash,
  secureCompare,
} from '../common/utils/encryption.util';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { LoginActivityService } from './services/login-activity.service';
import type { DbType } from '../drizzle/db';
import { and, eq } from 'drizzle-orm';
import { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { AdminChallengeService } from './admin-challenge.service';
import {
  mergeWorkspacesWithRoles,
  type WorkspaceWithRole,
  type PublicWorkspace,
} from './workspace-membership.util';
import { isEmailAllowlisted } from './allowlist';
// A pure function, not MaestroModule: AuthModule must not import the agent's
// module graph just to answer one boolean.
import { isMaestroOpenForEnv } from '../maestro/maestro-launch';
import { isWhatsAppOpenForEnv } from '../channels/whatsapp-launch';
import { isDiscordOpenForEnv } from '../channels/discord-launch';
import { isCampaignsOpenForEnv } from '../campaigns/campaigns-launch';
import {
  MAX_CODE_ATTEMPTS,
  verificationCodeError,
} from './verification-code-error';
import {
  inLiveWorkspace,
  liveWorkspaces,
} from '../posts/soft-delete/soft-delete';

// Columns returned to the client for any workspace row reachable from
// /auth/me. Deliberately excludes `suspensionNote` (admin-only note) and
// `suspendedById` (admin user id) — never leak these to the client.
const PUBLIC_WORKSPACE_COLUMNS = {
  id: true,
  name: true,
  slug: true,
  description: true,
  logo: true,
  ownerId: true,
  timezone: true,
  preferredAiProvider: true,
  isActive: true,
  suspendedReason: true,
  suspendedAt: true,
  createdAt: true,
  updatedAt: true,
  // Selected here, in the same reads, so /auth/me costs no extra query per
  // workspace for it. See PublicWorkspace.
  approvalPolicy: true,
} as const;

// OTP expires in 10 minutes — short-lived because the code space is small (1M).
const OTP_TTL_MS = 10 * 60 * 1000;
// Resend rate-limit window: must wait at least this long between requests.
const RESEND_COOLDOWN_MS = 60 * 1000;

export interface MeResponse {
  user: PublicUser;
  workspaces: WorkspaceWithRole[];
  lastAccessedWorkspace: PublicWorkspace | null;
  isAllowlisted: boolean;
  /**
   * Whether Maestro (the agent) is open for THIS user: on for everyone
   * (`MAESTRO_ENABLED`), or this user is a listed tester
   * (`MAESTRO_TESTER_EMAILS`). The list itself is never sent.
   */
  maestroEnabled: boolean;
  /**
   * Whether WhatsApp is open for THIS user: on for everyone
   * (`WHATSAPP_ENABLED`), or this user is a listed tester
   * (`WHATSAPP_TESTER_EMAILS`). The list itself is never sent.
   */
  whatsappEnabled: boolean;
  /**
   * Whether the Discord connect is open for THIS user while Discord is still
   * "Coming soon": on for everyone (`DISCORD_ENABLED`), or this user is a
   * listed tester (`DISCORD_TESTER_EMAILS`). The list itself is never sent.
   */
  discordEnabled: boolean;
  /**
   * Whether Campaigns is open for THIS user: on for everyone
   * (`CAMPAIGNS_ENABLED`), or this user is a listed tester
   * (`CAMPAIGNS_TESTER_EMAILS`). The list itself is never sent.
   */
  campaignsEnabled: boolean;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(DRIZZLE) private db: DbType,
    private usersService: UsersService,
    private emailOutbox: EmailOutboxService,
    private notificationEmitter: NotificationEmitterService,
    // One-way dependency: the challenge service knows nothing about AuthService,
    // so this needs no forwardRef.
    private adminChallengeService: AdminChallengeService,
    private loginActivityService: LoginActivityService,
    private appLinks: AppLinks,
    private accountSecurity: AccountSecurityService,
    private welcomeEmail: WelcomeEmailService,
  ) {}

  /**
   * Creates the account and sends A1. Mints nothing: the controller hands
   * the new user to SessionIssuer, the only code that signs a session.
   */
  async register(
    registerDto: CreateUserDto,
    ip?: string,
  ): Promise<{ user: PublicUser; message: string }> {
    // Signup always produces a plain user. Role is never derived from the
    // address someone typed into a public form — SUPER_ADMIN_EMAILS used to do
    // exactly that, which meant anyone who learned a listed address could grant
    // themselves the platform by registering with it first. Promotion is a
    // deliberate database change now, made by someone who already has access.
    const user = await this.usersService.create(registerDto, 'USER');

    // Generate verification token and send email.
    //
    // Deliberately non-fatal. The account row already exists by this point, so
    // letting a mail failure escape would 500 the registration and leave an
    // unverified account behind that the same person can never register again
    // — every retry answers "User with this email already exists". That traps
    // them permanently, which is strictly worse than a missing email.
    //
    // So we keep the 201 and let them through to the OTP screen, which carries
    // a Resend button. The message tells them the truth about what happened
    // instead of "check your email" for a message that was never sent.
    let emailDelivered = true;
    try {
      await this.sendVerificationEmailInternal(user.id, user.email);
    } catch (error) {
      emailDelivered = false;
      this.logger.error(
        `Registration for user ${user.id} completed but the verification email failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }

    // Stamp signup-time last-seen and region from the request IP. Awaited
    // (recordSync) so the country is persisted before we return — a signup
    // should have its region the moment the account exists, not only after a
    // first login. Fault-tolerant: a geo miss leaves country null and never
    // blocks the registration.
    await this.loginActivityService.recordSync(user.id, ip);

    return {
      user,
      message: emailDelivered
        ? 'Registration successful. Please check your email to verify your account.'
        : 'Your account was created, but we could not send the verification code. Use "Resend code" to try again.',
    };
  }

  /**
   * Every first-factor check of a password sign-in. Mints nothing and
   * records nothing: the controller passes the user to SessionIssuer, which
   * signs the session and stamps last-seen.
   */
  async login(loginDto: LoginDto): Promise<User> {
    const user = await this.validateUser(loginDto.email, loginDto.password);

    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Block login for suspended accounts. Without this, a suspended user
    // "logs in" successfully, then immediately 401s on /auth/me — confusing.
    if (!user.isActive) {
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'ACCOUNT_SUSPENDED',
        reason: user.suspendedReason ?? 'manual',
        message: 'Your account has been suspended.',
      });
    }

    // Block login if email is not verified (only for SUPER_ADMIN)
    if (user.role === 'SUPER_ADMIN' && !user.isEmailVerified) {
      throw new UnauthorizedException(
        'Please verify your email before logging in. Check your inbox for the verification link.',
      );
    }

    // Second factor, super admins only. A correct password on its own is not
    // enough to reach an account that can read every customer's data — the
    // caller must also have proved control of the mailbox in this same flow.
    //
    // Scoped to SUPER_ADMIN deliberately: making every customer type an
    // emailed code on every sign-in would cost far more in abandoned logins
    // than it buys, and their accounts are not the ones worth this friction.
    if (user.role === 'SUPER_ADMIN') {
      // Consumed only now that the password is known to be right, so a typo
      // does not burn the emailed code. TOTP, when on, is asked after this
      // by the issuer (via 'admin'; B5).
      await this.adminChallengeService.consumeChallengeToken(
        loginDto.challengeToken,
        user.id,
      );
    }

    return user;
  }

  async validateUser(email: string, password: string): Promise<User | null> {
    const user = await this.usersService.findByEmail(email);

    // A Google-only account has no password. bcrypt.compare throws on null, so
    // answer the way a wrong password does instead of a 500.
    if (!user || !user.password) {
      return null;
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      return null;
    }

    return user;
  }

  async whoAmI(userId: string): Promise<MeResponse> {
    const user = await this.usersService.findOne(userId);

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Get all workspaces for the user
    const workspaces = await this.db.query.workspace.findMany({
      where: and(eq(workspace.ownerId, userId), liveWorkspaces()),
      orderBy: (workspace, { desc }) => [desc(workspace.createdAt)],
      columns: PUBLIC_WORKSPACE_COLUMNS,
    });

    // Get accepted memberships (workspaces the user belongs to but doesn't own)
    const memberRows = await this.db.query.workspaceInvitation.findMany({
      where: and(
        eq(workspaceInvitation.userId, userId),
        eq(workspaceInvitation.status, 'ACCEPTED'),
        // The membership row outlives a soft delete of its workspace.
        inLiveWorkspace(workspaceInvitation.workspaceId),
      ),
      with: { workspace: { columns: PUBLIC_WORKSPACE_COLUMNS } },
    });
    const memberships = memberRows
      .filter((r) => r.workspace)
      .map((r) => ({
        workspace: r.workspace,
        role: r.role,
      }));
    const merged = mergeWorkspacesWithRoles(workspaces, memberships);

    // Get last accessed workspace if exists
    let lastAccessedWorkspace: PublicWorkspace | null = null;
    if (user.lastAccessedWorkspaceId) {
      const foundWorkspace = await this.db.query.workspace.findFirst({
        where: and(
          eq(workspace.id, user.lastAccessedWorkspaceId),
          liveWorkspaces(),
        ),
        columns: PUBLIC_WORKSPACE_COLUMNS,
      });
      lastAccessedWorkspace = foundWorkspace || null;
    }

    return {
      user,
      workspaces: merged,
      lastAccessedWorkspace,
      isAllowlisted: isEmailAllowlisted(user.email, user.role),
      maestroEnabled: isMaestroOpenForEnv(user.email),
      whatsappEnabled: isWhatsAppOpenForEnv(user.email),
      discordEnabled: isDiscordOpenForEnv(user.email),
      campaignsEnabled: isCampaignsOpenForEnv(user.email),
    };
  }

  /**
   * Stamps the user as having completed the multi-step onboarding flow and
   * returns the fresh `whoAmI` payload so the frontend can replace its
   * cached /auth/me without a second round-trip.
   */
  async markOnboardingCompleted(userId: string): Promise<MeResponse> {
    await this.usersService.markOnboardingCompleted(userId);
    return this.whoAmI(userId);
  }

  // ==================== Email Verification ====================

  /**
   * Internal method to generate an OTP and send the verification email.
   *
   * Stores the SHA-256 hash of the OTP so a database leak doesn't expose
   * codes. The plain OTP is sent to the user via email and is what they
   * type into the OTP form.
   */
  private async sendVerificationEmailInternal(
    userId: string,
    email: string,
  ): Promise<void> {
    const otp = generateOtp(6);
    const hashedOtp = hash(otp);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    await this.usersService.setEmailVerificationToken(
      userId,
      hashedOtp,
      expiresAt,
    );

    // Inline, never queued: queued job data (the code included) would sit in
    // Redis and Bull Board for a day.
    const result = await this.emailOutbox.sendNow({
      template: verifyEmailTemplate,
      props: { code: otp, email },
      to: { email, userId },
      workspaceId: null,
      idempotencyKey: `verify.${userId}.${expiresAt.getTime()}`,
    });

    // sendNow never throws — it reports failure in its return value, and
    // this call site used to discard it. That silence is what reached a real
    // user: a misconfigured RESEND_API_KEY meant no verification email was
    // ever sent, while registration still answered 201 "check your email".
    // They waited for a message that did not exist.
    //
    // The OTP is the only way to finish signing up, so a failure here is not a
    // background concern to be logged and shrugged off — it has to surface.
    if (!result.success) {
      this.logger.error(
        // The code only: a provider message can quote the recipient address.
        `Verification email for user ${userId} failed: ${result.errorCode ?? (result.retryable ? 'retryable' : 'failed')}`,
      );
      throw new InternalServerErrorException({
        statusCode: 500,
        error: 'Internal Server Error',
        code: 'VERIFICATION_EMAIL_FAILED',
        message:
          'We could not send your verification email. Please try again in a moment.',
      });
    }
  }

  /**
   * Resend verification email
   */
  async resendVerificationEmail(email: string): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(email);

    if (!user) {
      // Don't reveal if user exists
      return {
        message:
          'If an account with that email exists, a verification email has been sent.',
      };
    }

    if (user.isEmailVerified) {
      throw new BadRequestException('Email is already verified.');
    }

    // Rate limiting: enforce a cooldown between resend requests so users
    // can't spam the email service.
    if (user.emailVerificationTokenExpiresAt) {
      const issuedAt =
        user.emailVerificationTokenExpiresAt.getTime() - OTP_TTL_MS;
      const ageMs = Date.now() - issuedAt;
      if (ageMs < RESEND_COOLDOWN_MS) {
        // 429 with the true remaining wait, so the countdown on the code screen
        // resumes from the server's clock instead of restarting at 60.
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((RESEND_COOLDOWN_MS - ageMs) / 1000),
        );
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'CODE_COOLDOWN',
            message: `Wait ${retryAfterSeconds}s before requesting another code.`,
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    await this.sendVerificationEmailInternal(user.id, user.email);

    return { message: 'Verification email sent. Please check your inbox.' };
  }

  /**
   * Verify email with token (legacy link-based flow).
   *
   * Kept for backwards compatibility — the primary verification path is now
   * OTP-based via `verifyEmailWithOtp`, which is auth-required and looks up
   * by user ID to avoid cross-user OTP collisions.
   */
  async verifyEmail(token: string): Promise<{ message: string }> {
    const hashedToken = hash(token);

    const user = await this.usersService.findByVerificationToken(hashedToken);

    if (!user) {
      throw new BadRequestException('Invalid or expired verification token.');
    }

    if (
      !user.emailVerificationTokenExpiresAt ||
      user.emailVerificationTokenExpiresAt < new Date()
    ) {
      throw new BadRequestException(
        'Verification token has expired. Please request a new one.',
      );
    }

    await this.usersService.verifyEmail(user.id);
    // F1: fire and forget, it never rejects and never delays the response.
    void this.welcomeEmail.send({
      id: user.id,
      email: user.email,
      name: user.name,
    });

    await this.notificationEmitter.emailVerified(user.id);

    return { message: 'Email verified successfully. You can now log in.' };
  }

  /**
   * Verify email with OTP for an authenticated user.
   *
   * Looks up the OTP hash on the user's own record (no cross-user search),
   * so two users with the same 6-digit code don't collide.
   */
  async verifyEmailWithOtp(
    userId: string,
    otp: string,
  ): Promise<{ message: string }> {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, userId),
    });

    if (!user) {
      throw new NotFoundException('User not found.');
    }

    if (user.isEmailVerified) {
      return { message: 'Email is already verified.' };
    }

    if (
      !user.emailVerificationToken ||
      !user.emailVerificationTokenExpiresAt ||
      user.emailVerificationTokenExpiresAt < new Date()
    ) {
      throw verificationCodeError(
        'CODE_EXPIRED',
        'This code has expired. Send a new one.',
      );
    }

    // The attempt is claimed atomically BEFORE the comparison, so a parallel
    // burst cannot test more than MAX_CODE_ATTEMPTS codes: every request
    // spends one of the five, whether or not its guess is right. Null means
    // the ceiling was already reached (or the code was replaced meanwhile).
    const attempts = await this.usersService.incrementVerificationAttempts(
      user.id,
      user.emailVerificationToken,
      MAX_CODE_ATTEMPTS,
    );

    if (attempts === null) {
      await this.usersService.clearEmailVerificationToken(
        user.id,
        user.emailVerificationToken,
      );
      throw verificationCodeError(
        'CODE_LOCKED',
        'This code has expired. Send a new one.',
      );
    }

    if (secureCompare(hash(otp), user.emailVerificationToken)) {
      await this.usersService.verifyEmail(user.id);
      // F1: fire and forget, it never rejects and never delays the response.
      void this.welcomeEmail.send({
        id: user.id,
        email: user.email,
        name: user.name,
      });
      await this.notificationEmitter.emailVerified(user.id);
      return { message: 'Email verified successfully.' };
    }

    if (attempts >= MAX_CODE_ATTEMPTS) {
      await this.usersService.clearEmailVerificationToken(
        user.id,
        user.emailVerificationToken,
      );
      throw verificationCodeError(
        'CODE_LOCKED',
        'This code has expired. Send a new one.',
      );
    }

    throw verificationCodeError(
      'CODE_INVALID',
      'That code didn’t work. Check the email and try again.',
      { attemptsLeft: MAX_CODE_ATTEMPTS - attempts },
    );
  }

  // ==================== Password Reset ====================

  /**
   * Request password reset (forgot password)
   */
  async forgotPassword(email: string): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(email);

    // Always return same message to prevent email enumeration
    const successMessage =
      'If an account with that email exists, a password reset link has been sent.';

    if (!user) {
      return { message: successMessage };
    }

    // Rate limiting: Check if reset was requested recently (within 5 minutes)
    if (user.passwordResetTokenExpiresAt) {
      const tokenAge =
        new Date().getTime() -
        (user.passwordResetTokenExpiresAt.getTime() - 60 * 60 * 1000);
      if (tokenAge < 5 * 60 * 1000) {
        // Less than 5 minutes ago
        return { message: successMessage }; // Silent fail for rate limiting
      }
    }

    // The answer stays the same whether or not the email went out, so it
    // cannot reveal the account.
    await this.issuePasswordReset(user);

    return { message: successMessage };
  }

  /**
   * Issues a fresh one-hour reset token (replacing any earlier one, which stops
   * working) and sends A2 with it to the account's address. Shared by "Forgot
   * password" and the "This wasn't me" security link. Never throws for a
   * failed send; returns whether the email went out.
   */
  async issuePasswordReset(user: {
    id: string;
    email: string;
  }): Promise<boolean> {
    // Generate a secure token
    const rawToken = generateSecureToken(32);
    const hashedToken = hash(rawToken);

    // Token expires in 1 hour
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 1);

    // Store hashed token in database
    await this.usersService.setPasswordResetToken(
      user.id,
      hashedToken,
      expiresAt,
    );

    // Send email with raw token. Inline, never queued: queued job data (the
    // reset link included) would sit in Redis and Bull Board for a day.
    const result = await this.emailOutbox.sendNow({
      template: resetPasswordTemplate,
      props: {
        email: user.email,
        resetUrl: this.appLinks.resetPassword(rawToken),
      },
      to: { email: user.email, userId: user.id },
      workspaceId: null,
      idempotencyKey: `reset.${user.id}.${expiresAt.getTime()}`,
    });
    if (!result.success) {
      // The code only: a provider message can quote the recipient address.
      this.logger.error(
        `Password reset email for user ${user.id} failed (${result.errorCode ?? (result.retryable ? 'retryable' : 'failed')})`,
      );
    }
    return result.success;
  }

  /**
   * Reset password with token
   */
  async resetPassword(
    token: string,
    newPassword: string,
    ctx: RequestContext = { ip: null, userAgent: null },
  ): Promise<{ message: string }> {
    // Hash the provided token to compare with stored hash
    const hashedToken = hash(token);

    const user = await this.usersService.findByPasswordResetToken(hashedToken);

    if (!user) {
      throw new BadRequestException('Invalid or expired reset token.');
    }

    // Check if token has expired
    if (
      !user.passwordResetTokenExpiresAt ||
      user.passwordResetTokenExpiresAt < new Date()
    ) {
      throw new BadRequestException(
        'Reset token has expired. Please request a new one.',
      );
    }

    // Reset the password; the same write ends every session.
    await this.usersService.resetPassword(user.id, newPassword);

    // A5 and the bell. Never throws.
    await this.accountSecurity.sendPasswordChanged(user.id, ctx, 'reset');

    return {
      message:
        'Password reset successfully. You can now log in with your new password.',
    };
  }
}
