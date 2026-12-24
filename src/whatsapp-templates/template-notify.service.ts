import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { liveWorkspaces } from '../posts/soft-delete/soft-delete';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { workspace } from '../drizzle/schema/workspace.schema';
import { workspaceInvitation } from '../drizzle/schema/workspace-invitation.schema';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
  type WhatsAppTemplateRowStatus,
} from '../drizzle/schema/whatsapp-templates.schema';
import { NotificationEmitterService } from '../notifications/notification-emitter.service';
import {
  templateNotificationCopy,
  type TemplateNotifyEvent,
} from './lib/template-notification-copy';

export type { TemplateNotifyEvent };

/** Statuses that mean a language of the template can be sent today. */
const ACTIVE_STATUSES: WhatsAppTemplateRowStatus[] = [
  'APPROVED',
  'REINSTATED',
  'UNARCHIVED',
];

/**
 * `name` and `code` of an error, for a log line. A pg error's code lives on
 * the error itself or, wrapped by Drizzle, on its `cause`.
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const own = (err as { code?: unknown }).code;
  const cause = (err as { cause?: unknown }).cause;
  const fromCause =
    cause && typeof cause === 'object'
      ? (cause as { code?: unknown }).code
      : undefined;
  const code = own ?? fromCause;
  return typeof code === 'string' || typeof code === 'number'
    ? `${err.name} (code ${code})`
    : err.name;
}

/**
 * Tells one person when Meta changes a template (spec 5.15): the submitter,
 * else the creator, else the workspace owner (a template made in WhatsApp
 * Manager has neither), skipping anyone no longer in the workspace. Never
 * throws: a failed bell must not fail the webhook or sync that caused it.
 */
@Injectable()
export class TemplateNotifyService {
  private readonly logger = new Logger(TemplateNotifyService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly emitter: NotificationEmitterService,
  ) {}

  async notify(
    row: WhatsAppMessageTemplate,
    event: TemplateNotifyEvent,
    extra?: { previousCategory?: string; newCategory?: string },
  ): Promise<void> {
    try {
      const userId = await this.recipient(row);
      if (!userId) {
        this.logger.warn(
          `No recipient for template ${row.id} (${event}); notification skipped`,
        );
        return;
      }

      const origin = row.origin
        ? {
            threadKey: row.origin.threadKey,
            contactName: row.origin.contactName,
          }
        : null;
      const otherActiveLanguage =
        event === 'APPROVED' ? await this.otherActiveLanguage(row) : null;
      const recategorised = event === 'RECATEGORISED';
      const newCategory = recategorised
        ? (extra?.newCategory ?? row.category)
        : null;
      const previousCategory = recategorised
        ? (extra?.previousCategory ?? row.previousCategory ?? null)
        : null;

      const copy = templateNotificationCopy({
        event,
        name: row.name,
        language: row.language,
        origin,
        otherActiveLanguage,
        rejectionText: row.rejectionInfo?.reason ?? null,
        rejectionReason: row.rejectionReason ?? null,
        pauseReason: row.pauseReason ?? null,
        newCategory,
      });

      const ws = encodeURIComponent(row.workspaceId);
      const actionUrl =
        event === 'APPROVED' && origin
          ? `/w/${ws}/inbox?thread=${encodeURIComponent(origin.threadKey)}&waSend=${encodeURIComponent(row.id)}`
          : `/w/${ws}/library?tab=whatsapp&item=${encodeURIComponent(row.id)}`;

      await this.emitter.whatsappTemplateUpdate(
        userId,
        copy.title,
        copy.message,
        {
          priority: copy.priority,
          actionUrl,
          metadata: {
            workspaceId: row.workspaceId,
            templateId: row.id,
            groupKey: `${row.wabaId}:${row.name}`,
            name: row.name,
            language: row.language,
            languageLabel: null,
            event,
            reason:
              event === 'REJECTED'
                ? (row.rejectionReason ?? null)
                : event === 'PAUSED'
                  ? (row.pauseReason ?? null)
                  : null,
            pausedUntil:
              event === 'PAUSED' && row.pausedUntil
                ? row.pausedUntil.toISOString()
                : null,
            newCategory,
            previousCategory,
            origin,
            otherActiveLanguage,
          },
        },
      );
    } catch (err) {
      // Ids, the error class and its code only. Never err.message: a Drizzle
      // message embeds the query parameters, and those carry the template
      // name and other customer text.
      this.logger.warn(
        `Template notification failed (template ${row.id}, workspace ${row.workspaceId}, ${event}): ${describeError(err)}`,
      );
    }
  }

  /**
   * The submitter, else the creator, else the owner: the first of them who
   * is still in the workspace (its owner, or an ACCEPTED invitation). A
   * removed member never hears about a workspace they left.
   */
  private async recipient(
    row: WhatsAppMessageTemplate,
  ): Promise<string | null> {
    const candidates = [
      ...new Set(
        [row.submittedByUserId, row.createdByUserId].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    const [ws] = await this.db
      .select({ ownerId: workspace.ownerId })
      .from(workspace)
      .where(and(eq(workspace.id, row.workspaceId), liveWorkspaces()))
      .limit(1);
    const ownerId = ws?.ownerId ?? null;
    const others = candidates.filter((id) => id !== ownerId);
    const members = new Set<string>();
    if (others.length > 0) {
      const accepted = await this.db
        .select({ userId: workspaceInvitation.userId })
        .from(workspaceInvitation)
        .where(
          and(
            eq(workspaceInvitation.workspaceId, row.workspaceId),
            eq(workspaceInvitation.status, 'ACCEPTED'),
            inArray(workspaceInvitation.userId, others),
          ),
        );
      for (const m of accepted) if (m.userId) members.add(m.userId);
    }
    return (
      candidates.find((id) => id === ownerId || members.has(id)) ?? ownerId
    );
  }

  /** The earliest-created other language of (workspace, WABA, name) that is already active. */
  private async otherActiveLanguage(
    row: WhatsAppMessageTemplate,
  ): Promise<string | null> {
    const [other] = await this.db
      .select({ language: whatsappMessageTemplates.language })
      .from(whatsappMessageTemplates)
      .where(
        and(
          eq(whatsappMessageTemplates.workspaceId, row.workspaceId),
          eq(whatsappMessageTemplates.wabaId, row.wabaId),
          eq(whatsappMessageTemplates.name, row.name),
          ne(whatsappMessageTemplates.language, row.language),
          inArray(whatsappMessageTemplates.status, ACTIVE_STATUSES),
        ),
      )
      .orderBy(asc(whatsappMessageTemplates.createdAt))
      .limit(1);
    return other?.language ?? null;
  }
}
