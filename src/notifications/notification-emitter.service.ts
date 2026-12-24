import { Injectable } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { NotificationsGateway } from './notifications.gateway';
import type { Notification, NotificationPriority } from 'src/drizzle/schema';

/** Optional routing + metadata for a billing notification. */
export interface BillingNotificationExtra {
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

/** A role as the product names it, with its article (GUEST is a Viewer). */
const ROLE_PHRASE: Record<'ADMIN' | 'MEMBER' | 'GUEST', string> = {
  ADMIN: 'an Admin',
  MEMBER: 'a Member',
  GUEST: 'a Viewer',
};

/**
 * Helper service for emitting notifications from other services.
 * This provides a clean API for sending various types of notifications.
 */
@Injectable()
export class NotificationEmitterService {
  constructor(
    private readonly notificationsService: NotificationsService,
    private readonly notificationsGateway: NotificationsGateway,
  ) {}

  /**
   * Create and emit a notification to a user
   */
  private async emitNotification(
    userId: string,
    type: Notification['type'],
    title: string,
    message: string,
    options?: {
      priority?: NotificationPriority;
      metadata?: Record<string, unknown>;
      actionUrl?: string;
    },
  ): Promise<Notification> {
    const notification = await this.notificationsService.create({
      userId,
      type,
      title,
      message,
      priority: options?.priority || 'medium',
      metadata: options?.metadata,
      actionUrl: options?.actionUrl,
    });

    // Send via WebSocket if user is connected
    this.notificationsGateway.sendNotificationToUser(userId, notification);

    // Update unread count
    const unreadCount = await this.notificationsService.getUnreadCount(userId);
    this.notificationsGateway.sendUnreadCountUpdate(userId, unreadCount);

    return notification;
  }

  // ==================== Auth & Account ====================

  async emailVerified(userId: string) {
    return this.emitNotification(
      userId,
      'email_verified',
      'Email Verified',
      'Your email has been successfully verified. Welcome to the platform!',
      { priority: 'medium' },
    );
  }

  async passwordChanged(userId: string) {
    return this.emitNotification(
      userId,
      'password_changed',
      'Password Changed',
      'Your password has been successfully changed. If you did not make this change, please contact support immediately.',
      { priority: 'high' },
    );
  }

  async newLogin(userId: string, device?: string, location?: string) {
    return this.emitNotification(
      userId,
      'new_login',
      'New Login Detected',
      `A new login was detected${device ? ` from ${device}` : ''}${location ? ` in ${location}` : ''}.`,
      { priority: 'high', metadata: { device, location } },
    );
  }

  // ==================== Workspace ====================

  async workspaceInvitation(
    userId: string,
    workspaceName: string,
    inviterName: string,
    workspaceId: string,
  ) {
    return this.emitNotification(
      userId,
      'workspace_invitation',
      'Workspace Invitation',
      `${inviterName} has invited you to join "${workspaceName}".`,
      {
        priority: 'high',
        metadata: { workspaceId, inviterName },
        actionUrl: `/workspaces/invitations`,
      },
    );
  }

  async invitationAccepted(
    userId: string,
    memberName: string,
    workspaceName: string,
  ) {
    return this.emitNotification(
      userId,
      'invitation_accepted',
      'Invitation Accepted',
      `${memberName} has accepted your invitation to join "${workspaceName}".`,
      { priority: 'medium', metadata: { memberName, workspaceName } },
    );
  }

  async invitationRejected(
    userId: string,
    memberEmail: string,
    workspaceName: string,
  ) {
    return this.emitNotification(
      userId,
      'invitation_rejected',
      'Invitation Declined',
      `The invitation to ${memberEmail} for "${workspaceName}" was declined.`,
      { priority: 'low', metadata: { memberEmail, workspaceName } },
    );
  }

  async memberRemoved(
    userId: string,
    workspaceName: string,
    removedBy: string,
  ) {
    return this.emitNotification(
      userId,
      'member_removed',
      'Removed from Workspace',
      `You have been removed from "${workspaceName}" by ${removedBy}.`,
      { priority: 'medium', metadata: { workspaceName, removedBy } },
    );
  }

  /**
   * The member's role in a workspace changed (QA #30). Pushed live like
   * every notification, so the member's open app can refresh its
   * permissions on `type === 'role_changed'` without a reload.
   */
  async roleChanged(
    userId: string,
    args: {
      workspaceId: string;
      workspaceName: string;
      role: 'ADMIN' | 'MEMBER' | 'GUEST';
      previousRole: 'ADMIN' | 'MEMBER' | 'GUEST';
      /**
       * Left out unless the person who made the change belongs to the
       * workspace and has a name: never an email, never platform staff.
       */
      changedByName?: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'role_changed',
      'Your role changed',
      `You're now ${ROLE_PHRASE[args.role]} in ${args.workspaceName}.`,
      {
        priority: 'medium',
        metadata: {
          workspaceId: args.workspaceId,
          role: args.role,
          previousRole: args.previousRole,
          ...(args.changedByName ? { changedByName: args.changedByName } : {}),
        },
        actionUrl: `/w/${args.workspaceId}`,
      },
    );
  }

  // ==================== WhatsApp campaigns ====================

  /** Approval asked or given, or a campaign paused, allowed again, finished. */
  async whatsappCampaignUpdate(
    userId: string,
    title: string,
    message: string,
    options: {
      priority: NotificationPriority;
      actionUrl: string;
      metadata: Record<string, unknown>;
    },
  ) {
    return this.emitNotification(
      userId,
      'whatsapp_campaign_update',
      title,
      message,
      options,
    );
  }

  // ==================== Billing ====================

  /**
   * `extra` lets a caller point the notification at a workspace route (the
   * frontend has no `/billing` page outside `/w/:workspaceId/…`) and attach
   * its own metadata, such as a dedupe key. Both are optional, so existing
   * callers are unchanged.
   */
  async paymentSuccessful(
    userId: string,
    amount: number,
    planName: string,
    extra?: BillingNotificationExtra,
  ) {
    return this.emitNotification(
      userId,
      'payment_successful',
      'Payment Successful',
      `Your payment of $${amount.toFixed(2)} for ${planName} was successful.`,
      {
        priority: 'medium',
        metadata: { amount, planName, ...extra?.metadata },
        actionUrl: extra?.actionUrl,
      },
    );
  }

  async paymentFailed(
    userId: string,
    amount: number,
    reason?: string,
    extra?: BillingNotificationExtra,
  ) {
    return this.emitNotification(
      userId,
      'payment_failed',
      'Payment Failed',
      `Your payment of $${amount.toFixed(2)} failed${reason ? `: ${reason}.` : '. Please update your payment method.'}`,
      {
        priority: 'high',
        metadata: { amount, reason, ...extra?.metadata },
        actionUrl: extra?.actionUrl ?? '/billing',
      },
    );
  }

  /**
   * AI credits reached 80% or 100% of the day's or the month's allowance
   * (audit #9). Once per threshold per period — `AiUsageAlertsService` claims
   * the key before calling this.
   */
  async aiUsageAlert(
    userId: string,
    title: string,
    message: string,
    options: {
      priority: NotificationPriority;
      actionUrl: string;
      metadata: Record<string, unknown>;
    },
  ) {
    return this.emitNotification(
      userId,
      'ai_usage_alert',
      title,
      message,
      options,
    );
  }

  /**
   * A Maestro bridge channel stopped working on its own and needs the user to
   * reconnect it. Today only the WhatsApp agent: WhatsApp refused its key
   * (regenerated, or the agent was removed). Sent once per transition -- the
   * poller only calls this when it is the one that marked the row broken.
   * No actionUrl: Maestro's settings live in the Maestro panel, not a route.
   */
  async maestroBridgeDisconnected(
    userId: string,
    metadata: { channel: 'whatsapp'; reason: 'key_invalid' },
  ) {
    return this.emitNotification(
      userId,
      'maestro_bridge_disconnected',
      'Maestro disconnected from WhatsApp',
      'WhatsApp stopped accepting the agent key, so Maestro can no longer read or answer your messages there. Reconnect it from Maestro settings with a new key.',
      { priority: 'high', metadata },
    );
  }

  /**
   * A WhatsApp message template changed state at Meta (approved, rejected,
   * paused, disabled, recategorised). The title and message are the stored
   * copy; the frontend renders its own from `metadata`. One user per event:
   * the submitter, else the creator, else the workspace owner (chosen by
   * TemplateNotifyService). Migration 0110 added the notification type.
   */
  async whatsappTemplateUpdate(
    userId: string,
    title: string,
    message: string,
    options: {
      priority: NotificationPriority;
      actionUrl: string;
      metadata: Record<string, unknown>;
    },
  ) {
    return this.emitNotification(
      userId,
      'whatsapp_template_update',
      title,
      message,
      options,
    );
  }

  async subscriptionExpiring(
    userId: string,
    daysRemaining: number,
    planName: string,
  ) {
    return this.emitNotification(
      userId,
      'subscription_expiring',
      'Subscription Expiring Soon',
      `Your ${planName} subscription will expire in ${daysRemaining} day${daysRemaining > 1 ? 's' : ''}. Renew now to avoid interruption.`,
      {
        priority: 'high',
        metadata: { daysRemaining, planName },
        actionUrl: '/billing',
      },
    );
  }

  async planChanged(userId: string, oldPlan: string, newPlan: string) {
    return this.emitNotification(
      userId,
      'plan_changed',
      'Plan Updated',
      `Your subscription has been changed from ${oldPlan} to ${newPlan}.`,
      { priority: 'medium', metadata: { oldPlan, newPlan } },
    );
  }

  // ==================== Social Media Channels ====================

  async channelConnected(
    userId: string,
    platform: string,
    accountName: string,
    workspaceId?: string,
  ) {
    return this.emitNotification(
      userId,
      'channel_connected',
      'Channel Connected',
      `${platform} account "${accountName}" has been successfully connected.`,
      { priority: 'medium', metadata: { platform, accountName, workspaceId } },
    );
  }

  async channelDisconnected(
    userId: string,
    platform: string,
    accountName: string,
    reason?: string,
  ) {
    return this.emitNotification(
      userId,
      'channel_disconnected',
      'Channel Disconnected',
      `${platform} account "${accountName}" has been disconnected${reason ? `: ${reason}` : '.'}`,
      { priority: 'high', metadata: { platform, accountName, reason } },
    );
  }

  async tokenExpired(userId: string, platform: string, accountName: string) {
    return this.emitNotification(
      userId,
      'token_expired',
      'Reconnection Required',
      `Your ${platform} account "${accountName}" needs to be reconnected. The authorization has expired.`,
      {
        priority: 'high',
        metadata: { platform, accountName },
        actionUrl: '/channels',
      },
    );
  }

  // ==================== Posts ====================

  async postPublished(userId: string, platform: string, postTitle?: string) {
    return this.emitNotification(
      userId,
      'post_published',
      'Post Published',
      `Your post${postTitle ? ` "${postTitle}"` : ''} has been published to ${platform}.`,
      { priority: 'low', metadata: { platform, postTitle } },
    );
  }

  async postFailed(
    userId: string,
    platform: string,
    postTitle: string,
    error?: string,
  ) {
    return this.emitNotification(
      userId,
      'post_failed',
      'Post Failed',
      `Failed to publish "${postTitle}" to ${platform}${error ? `: ${error}` : '.'}`,
      { priority: 'high', metadata: { platform, postTitle, error } },
    );
  }

  async postScheduledReminder(
    userId: string,
    postTitle: string,
    scheduledTime: Date,
  ) {
    return this.emitNotification(
      userId,
      'post_scheduled_reminder',
      'Scheduled Post Reminder',
      `Your post "${postTitle}" is scheduled to be published soon.`,
      { priority: 'medium', metadata: { postTitle, scheduledTime } },
    );
  }

  /**
   * "Publish: Remind me" — the post's time has come and the platform cannot
   * take it as designed (music, stickers, link taps), so the person posts
   * it by hand from what this carries. Reuses the existing
   * `post_scheduled_reminder` type: no enum change, no migration.
   */
  async postReminder(
    userId: string,
    args: {
      workspaceId: string;
      postId: string;
      channelId: string;
      platform: string;
      title: string;
      message: string;
      mediaUrls: string[];
      note?: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'post_scheduled_reminder',
      args.title,
      args.message,
      {
        priority: 'high',
        metadata: {
          kind: 'post_reminder',
          workspaceId: args.workspaceId,
          postId: args.postId,
          channelId: args.channelId,
          platform: args.platform,
          mediaUrls: args.mediaUrls,
          ...(args.note ? { note: args.note } : {}),
        },
        actionUrl: `/w/${args.workspaceId}/planner?post=${args.postId}`,
      },
    );
  }

  // ==================== Drip Campaigns ====================

  async campaignStarted(
    userId: string,
    campaignName: string,
    campaignId: string,
  ) {
    return this.emitNotification(
      userId,
      'campaign_started',
      'Campaign Started',
      `Your drip campaign "${campaignName}" has started.`,
      { priority: 'medium', metadata: { campaignName, campaignId } },
    );
  }

  async campaignCompleted(
    userId: string,
    campaignName: string,
    postsPublished: number,
  ) {
    return this.emitNotification(
      userId,
      'campaign_completed',
      'Campaign Completed',
      `Your drip campaign "${campaignName}" has completed. ${postsPublished} posts were published.`,
      { priority: 'medium', metadata: { campaignName, postsPublished } },
    );
  }

  async campaignPostFailed(
    userId: string,
    campaignName: string,
    postTitle: string,
    error?: string,
  ) {
    return this.emitNotification(
      userId,
      'campaign_post_failed',
      'Campaign Post Failed',
      `A post in campaign "${campaignName}" failed to publish${error ? `: ${error}` : '.'}`,
      { priority: 'high', metadata: { campaignName, postTitle, error } },
    );
  }

  // ==================== Admin Notifications (for Super Admins) ====================

  async newUserRegistered(
    adminUserId: string,
    newUserEmail: string,
    newUserName?: string,
  ) {
    return this.emitNotification(
      adminUserId,
      'new_user_registered',
      'New User Registered',
      `A new user has registered: ${newUserName || newUserEmail}`,
      { priority: 'low', metadata: { newUserEmail, newUserName } },
    );
  }

  async newFeedbackSubmitted(
    adminUserId: string,
    rating: number,
    userName: string,
  ) {
    return this.emitNotification(
      adminUserId,
      'new_feedback_submitted',
      'New Feedback Received',
      `${userName} submitted ${rating}-star feedback.`,
      {
        priority: 'medium',
        metadata: { rating, userName },
        actionUrl: '/admin/feedback',
      },
    );
  }

  // ==================== Planner ====================

  async draftReady(
    userId: string,
    args: {
      workspaceId: string;
      postId: string;
      markedByName: string;
      preview: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'draft_ready',
      'Draft ready to schedule',
      `${args.markedByName} marked a draft ready: "${args.preview}"`,
      {
        priority: 'medium',
        metadata: {
          workspaceId: args.workspaceId,
          postId: args.postId,
          markedByName: args.markedByName,
        },
        actionUrl: `/w/${args.workspaceId}/planner?post=${args.postId}`,
      },
    );
  }

  /**
   * "Needs approval" was switched on. Sent as `draft_ready`: the type the
   * Notifications page files under its Approvals tab, and adding an enum
   * value would need a migration.
   */
  async approvalRequested(
    userId: string,
    args: {
      workspaceId: string;
      postId: string;
      requestedByName: string;
      preview: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'draft_ready',
      'Approval requested',
      `${args.requestedByName} asked you to approve a draft: "${args.preview}"`,
      {
        priority: 'medium',
        metadata: {
          workspaceId: args.workspaceId,
          postId: args.postId,
          requestedByName: args.requestedByName,
          approval: 'requested',
        },
        actionUrl: `/w/${args.workspaceId}/planner?post=${args.postId}`,
      },
    );
  }

  /**
   * An approver sent the draft back. Typed 'draft_ready' like the approval:
   * a new notification type would need an enum migration for one more bell
   * line in the same Planner thread.
   */
  async draftRejected(
    userId: string,
    args: {
      workspaceId: string;
      postId: string;
      rejectedByName: string;
      reason: string;
      preview: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'draft_ready',
      'Draft sent back',
      `${args.rejectedByName} sent your draft back: "${args.reason}"`,
      {
        priority: 'medium',
        metadata: {
          workspaceId: args.workspaceId,
          postId: args.postId,
          rejectedByName: args.rejectedByName,
          preview: args.preview,
          approval: 'rejected',
        },
        actionUrl: `/w/${args.workspaceId}/planner?post=${args.postId}`,
      },
    );
  }

  /** The draft someone asked to have approved was approved. */
  async draftApproved(
    userId: string,
    args: {
      workspaceId: string;
      postId: string;
      approvedByName: string;
      preview: string;
    },
  ) {
    return this.emitNotification(
      userId,
      'draft_ready',
      'Draft approved',
      `${args.approvedByName} approved your draft: "${args.preview}"`,
      {
        priority: 'medium',
        metadata: {
          workspaceId: args.workspaceId,
          postId: args.postId,
          approvedByName: args.approvedByName,
          approval: 'approved',
        },
        actionUrl: `/w/${args.workspaceId}/planner?post=${args.postId}`,
      },
    );
  }

  // ==================== Inbox ====================

  async inboxAssigned(
    userId: string,
    args: {
      workspaceId: string;
      conversationId: string;
      assignedByName: string;
    },
  ) {
    return this.emitInbox(
      userId,
      'inbox_assigned',
      'Assigned to you',
      `${args.assignedByName} assigned you a conversation`,
      'medium',
      args,
    );
  }

  async inboxNoteMention(
    userId: string,
    args: { workspaceId: string; conversationId: string; authorName: string },
  ) {
    return this.emitInbox(
      userId,
      'inbox_note_mention',
      'Mentioned in a note',
      `${args.authorName} mentioned you in a note`,
      'medium',
      args,
    );
  }

  async inboxNewMessage(
    userId: string,
    args: { workspaceId: string; conversationId: string; authorName: string },
  ) {
    return this.emitInbox(
      userId,
      'inbox_new_message',
      'New message',
      `New message from ${args.authorName}`,
      'low',
      args,
    );
  }

  private emitInbox(
    userId: string,
    type: Notification['type'],
    title: string,
    message: string,
    priority: NotificationPriority,
    args: { workspaceId: string; conversationId: string },
  ) {
    return this.emitNotification(userId, type, title, message, {
      priority,
      metadata: {
        workspaceId: args.workspaceId,
        conversationId: args.conversationId,
      },
      actionUrl: `/w/${args.workspaceId}/inbox?c=${args.conversationId}`,
    });
  }

  // ==================== System ====================

  async systemAnnouncement(
    userIds: string[],
    title: string,
    message: string,
    actionUrl?: string,
  ) {
    const notifications = await Promise.all(
      userIds.map((userId) =>
        this.emitNotification(userId, 'system_announcement', title, message, {
          priority: 'medium',
          actionUrl,
        }),
      ),
    );
    return notifications;
  }
}
