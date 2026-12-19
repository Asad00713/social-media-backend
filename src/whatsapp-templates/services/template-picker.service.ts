import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { socialMediaChannels } from '../../drizzle/schema/channels.schema';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import { whatsappContacts } from '../../drizzle/schema/whatsapp-contacts.schema';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
} from '../../drizzle/schema/whatsapp-templates.schema';
import { decodeDmThreadKey } from '../../inbox/conversations/lib/thread-key';
import {
  roleCan,
  type WorkspaceRole,
} from '../../workspace-members/role-capabilities';
import { formatTemplateDate } from '../lib/template-dates';
import {
  toTemplateLanguage,
  type PresentCtx,
  type Viewer,
} from '../lib/template-presenter';
import {
  countAskInputs,
  effectiveTemplateType,
  sendSupport,
  type SendSupport,
} from '../lib/template-send';
import { toUiStatus } from '../lib/template-status';
import { extractVariables, upperEnum } from '../spec/whatsapp-template-spec';
import { buildPreview } from '../spec/whatsapp-template-preview';
import type { PickerItem, PickerResponse } from '../types/send-contract';
import type { PreviewModel } from '../types/template-api.types';
import { TemplateReadService } from '../template-read.service';
import { templateError } from '../whatsapp-template-errors';

const t = whatsappMessageTemplates;

// Picker lines (spec F2). The curly apostrophes are part of the copy.
const LINE_WAITING_TAIL = 'usually within 24 h';
const LINE_DISABLED = 'Disabled by Meta';
const LINE_MPM = 'Multi-product messages can’t be sent from Inbox yet';
// NEW copy: a template made in WhatsApp Manager in a shape we can't send.
const LINE_UNSUPPORTED =
  'Made in WhatsApp Manager in a form Schedura can’t send';
// NEW copy: Meta paused it to pace delivery (not a quality pause).
const PAUSE_PACING = 'paced by Meta';
const PAUSE_QUALITY = 'quality low';
const FALLBACK_FIRST_NAME = 'This contact';

interface Contact {
  firstName: string;
  phone: string;
  lastTemplateLanguage: string | null;
}

interface Thread {
  wabaId: string;
  contact: Contact;
  /** templateId -> when it was last sent in this thread. */
  used: Map<string, Date>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function byName(a: WhatsAppMessageTemplate, b: WhatsAppMessageTemplate) {
  return (
    a.name.localeCompare(b.name, 'en') ||
    a.language.localeCompare(b.language, 'en')
  );
}

function titleCase(category: string): string {
  return category.charAt(0).toUpperCase() + category.slice(1).toLowerCase();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function textOf(part: unknown, key: string): string {
  return isObj(part) && typeof part[key] === 'string' ? part[key] : '';
}

/** How many variables the template holds, all of them (not only the asked). */
function variableCount(row: WhatsAppMessageTemplate): number {
  if (row.spec) return row.spec.variables.length;
  // A template made in WhatsApp Manager has no spec: read Meta's components.
  let count = 0;
  const list: unknown = row.components;
  if (!Array.isArray(list)) return 0;
  for (const part of list) {
    if (!isObj(part)) continue;
    const type = upperEnum(part.type);
    if (type === 'HEADER' && upperEnum(part.format) === 'TEXT')
      count += extractVariables(textOf(part, 'text'), 'HEADER').length;
    else if (type === 'BODY')
      count += extractVariables(textOf(part, 'text'), 'BODY').length;
    else if (type === 'BUTTONS' && Array.isArray(part.buttons))
      for (const button of part.buttons)
        count += extractVariables(textOf(button, 'url'), 'BUTTON').length;
  }
  return count;
}

/** "2 variables", "1 variable", "no variables" or "asks to call". */
function describe(row: WhatsAppMessageTemplate): string {
  if (effectiveTemplateType(row) === 'CALL_PERMISSION') return 'asks to call';
  const n = variableCount(row);
  return n === 0 ? 'no variables' : plural(n, 'variable');
}

function previewOf(
  row: WhatsAppMessageTemplate,
  ctx: PresentCtx,
): PreviewModel {
  const components = Array.isArray(row.components) ? row.components : [];
  try {
    return buildPreview(row.spec ?? null, components, ctx.places);
  } catch {
    // One unreadable row must not fail the whole picker.
    return buildPreview(null, components, ctx.places);
  }
}

/** The Inbox picker: which templates a thread can send, and in what groups. */
@Injectable()
export class TemplatePickerService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly reads: TemplateReadService,
  ) {}

  async forThread(
    workspaceId: string,
    threadKey: string,
    role: WorkspaceRole | 'SUPER_ADMIN' | undefined,
    now: Date = new Date(),
  ): Promise<PickerResponse> {
    const thread = await this.readThread(workspaceId, threadKey);

    // Every row of this workspace + WABA, never by channel: a thread on a
    // second number finds the rows stored on the first.
    const all = await this.db
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.wabaId, thread.wabaId)));

    const libraryCounts = { drafts: 0, rejected: 0 };
    const used: WhatsAppMessageTemplate[] = [];
    const ready: WhatsAppMessageTemplate[] = [];
    const waiting: WhatsAppMessageTemplate[] = [];
    const cantSend: WhatsAppMessageTemplate[] = [];
    const support = new Map<string, SendSupport>();

    for (const row of all) {
      const ui = toUiStatus(row.status);
      if (ui === 'draft' || ui === 'submitting') libraryCounts.drafts += 1;
      else if (ui === 'rejected') libraryCounts.rejected += 1;
      if (row.category === 'AUTHENTICATION') continue;

      if (ui === 'in_review') waiting.push(row);
      else if (ui === 'paused' || ui === 'disabled') cantSend.push(row);
      else if (row.status.toUpperCase() === 'APPROVED') {
        const kind = sendSupport(row);
        support.set(row.id, kind);
        if (kind !== 'ok') cantSend.push(row);
        else if (thread.used.has(row.id)) used.push(row);
        else ready.push(row);
      }
      // Anything else (archived, hidden, an unknown status, REINSTATED) is
      // not offered: only APPROVED is sendable (spec 3.2).
    }

    used.sort(
      (a, b) =>
        (thread.used.get(b.id)?.getTime() ?? 0) -
          (thread.used.get(a.id)?.getTime() ?? 0) || byName(a, b),
    );
    ready.sort(byName);
    waiting.sort(
      (a, b) =>
        (b.submittedAt ?? b.createdAt).getTime() -
          (a.submittedAt ?? a.createdAt).getTime() || byName(a, b),
    );
    cantSend.sort(byName);

    const ctx = await this.reads.presentCtx(
      workspaceId,
      [...used, ...ready, ...waiting, ...cantSend],
      viewerOf(role),
      now,
    );

    const item = (row: WhatsAppMessageTemplate, line: string): PickerItem => ({
      ...toTemplateLanguage(row, ctx),
      name: row.name,
      type: effectiveTemplateType(row),
      spec: row.spec ?? null,
      preview: previewOf(row, ctx),
      needsInput: countAskInputs(row),
      lastSentToContactAt: thread.used.get(row.id)?.toISOString() ?? null,
      line,
    });
    const category = (row: WhatsAppMessageTemplate) => titleCase(row.category);
    const firstName = thread.contact.firstName;

    return {
      contact: thread.contact,
      groups: {
        usedWithContact: used.map((row) =>
          item(
            row,
            `${category(row)} · ${describe(row)} · last sent to ${firstName} ${formatTemplateDate(
              thread.used.get(row.id) as Date,
              ctx.timeZone,
              'date',
              ctx.now,
            )}`,
          ),
        ),
        ready: ready.map((row) =>
          item(row, `${category(row)} · ${describe(row)}`),
        ),
        waiting: waiting.map((row) =>
          item(
            row,
            `Submitted ${formatTemplateDate(
              row.submittedAt ?? row.createdAt,
              ctx.timeZone,
              'relative',
              ctx.now,
            )} · ${LINE_WAITING_TAIL}`,
          ),
        ),
        cantSend: cantSend.map((row) =>
          item(row, cantSendLine(row, support.get(row.id), ctx)),
        ),
      },
      libraryCounts,
    };
  }

  /** The thread's number and WABA, the contact, and what was sent here. */
  private async readThread(
    workspaceId: string,
    threadKey: string,
  ): Promise<Thread> {
    const { channelId, conversationId } = decodeDmThreadKey(threadKey);

    const [channel] = await this.db
      .select({
        platform: socialMediaChannels.platform,
        metadata: socialMediaChannels.metadata,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, channelId),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    const rawWaba: unknown = channel?.metadata?.wabaId;
    if (
      !channel ||
      channel.platform !== 'whatsapp' ||
      typeof rawWaba !== 'string' ||
      rawWaba === ''
    ) {
      throw templateError('WABA_NOT_FOUND');
    }

    const thread = and(
      eq(inboxItems.workspaceId, workspaceId),
      eq(inboxItems.channelId, channelId),
      eq(inboxItems.conversationId, conversationId),
    );
    const [latestInbound] = await this.db
      .select({
        displayName: inboxItems.authorDisplayName,
        handle: inboxItems.authorHandle,
      })
      .from(inboxItems)
      .where(and(thread, eq(inboxItems.fromMe, false)))
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(1);

    // A chat we are starting has no inbound row: the Business app's own
    // contact name (never a removed contact's) says who it is.
    const contactKey = conversationId.slice(
      conversationId.lastIndexOf(':') + 1,
    );
    let savedFullName: string | null = null;
    if (!latestInbound) {
      const [saved] = await this.db
        .select({ fullName: whatsappContacts.fullName })
        .from(whatsappContacts)
        .where(
          and(
            eq(whatsappContacts.channelId, channelId),
            eq(whatsappContacts.contactKey, contactKey),
            isNull(whatsappContacts.removedAt),
          ),
        )
        .limit(1);
      savedFullName = saved?.fullName ?? null;
    }

    // Newest first: the first row to name a language is the latest send, and
    // the first row to name a template id is that template's latest send.
    const sent = await this.db
      .select({
        templateId: sql<
          string | null
        >`${inboxItems.metadata}->'template'->>'templateId'`,
        language: sql<
          string | null
        >`${inboxItems.metadata}->'template'->>'language'`,
        at: inboxItems.platformCreatedAt,
      })
      .from(inboxItems)
      .where(
        and(
          thread,
          eq(inboxItems.fromMe, true),
          sql`(${inboxItems.metadata}->'template') is not null`,
        ),
      )
      .orderBy(desc(inboxItems.platformCreatedAt));

    const used = new Map<string, Date>();
    let lastTemplateLanguage: string | null = null;
    for (const row of sent) {
      if (row.templateId && !used.has(row.templateId))
        used.set(row.templateId, row.at);
      if (lastTemplateLanguage === null && row.language)
        lastTemplateLanguage = row.language.replace(/-/g, '_');
    }

    const first = latestInbound
      ? latestInbound.displayName?.trim().split(/\s+/)[0] ||
        latestInbound.handle?.trim()
      : savedFullName?.trim().split(/\s+/)[0];
    return {
      wabaId: rawWaba,
      used,
      contact: {
        firstName: first || FALLBACK_FIRST_NAME,
        phone: `+${contactKey}`,
        lastTemplateLanguage,
      },
    };
  }
}

/** Same rule as the Library's controller: managing templates is channels:manage. */
function viewerOf(role: WorkspaceRole | 'SUPER_ADMIN' | undefined): Viewer {
  return {
    canManage:
      role === 'SUPER_ADMIN' ||
      (role !== undefined && roleCan(role, 'channels:manage')),
  };
}

function cantSendLine(
  row: WhatsAppMessageTemplate,
  kind: SendSupport | undefined,
  ctx: PresentCtx,
): string {
  const ui = toUiStatus(row.status);
  if (ui === 'disabled') return LINE_DISABLED;
  if (ui === 'paused') {
    const why =
      row.pauseReason === 'RATE_LIMITING_PAUSE' ? PAUSE_PACING : PAUSE_QUALITY;
    return row.pausedUntil
      ? `Paused until ${formatTemplateDate(row.pausedUntil, ctx.timeZone, 'time', ctx.now)} · ${why}`
      : `Paused · ${why}`;
  }
  return kind === 'mpm' ? LINE_MPM : LINE_UNSUPPORTED;
}
