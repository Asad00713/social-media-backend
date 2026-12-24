import { z } from 'zod';
import type { PickerItem } from '../../whatsapp-templates/types/send-contract';
import type { TemplateSendValues } from '../../whatsapp-templates/types/send-contract';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { InboxActionDeps } from './inbox-actions.deps';
import {
  INBOX,
  WHATSAPP,
  cardText,
  loadConversation,
  quote,
  recipientOf,
  str,
  whatsAppHealthNote,
} from './inbox-action-kit';
import type { ToolPolicy } from './tool-policy';

/** How the user said the person agreed, at least this long to mean something. */
const CONSENT_HOW_MIN = 10;
const CONSENT_HOW_MAX = 300;

/** A WhatsApp DM thread key: `<channelId>:<phone number id>:<contact>`. */
const WA_THREAD_KEY_RE = /^\d+:[^:\s]+:[^:\s]+$/;

const VARIABLE_COMPONENTS = [
  'HEADER',
  'BODY',
  'BUTTON',
  'CARD_BODY',
  'CARD_BUTTON',
] as const;

interface Target {
  threadKey: string;
  channelId: number;
  recipient: string;
  conversationId: string | null;
}

/**
 * The WhatsApp chat a template goes to: an existing conversation, or the
 * thread key whatsapp_new_chat returned for someone new. Either way it must
 * be a WhatsApp DM of THIS workspace — the picker and the send both re-check
 * the channel against ctx.workspaceId.
 */
async function targetOf(
  deps: InboxActionDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<Target> {
  if (str(args.conversationId)) {
    const detail = await loadConversation(deps, ctx, args.conversationId);
    const row = detail.row;
    if (row.platform !== 'whatsapp' || row.kind !== 'dm') {
      throw new Error('Templates can only be sent in a WhatsApp chat.');
    }
    return {
      threadKey: row.threadKey,
      channelId: row.channelId,
      recipient: recipientOf(row),
      conversationId: row.id,
    };
  }
  const threadKey = str(args.threadKey);
  if (!WA_THREAD_KEY_RE.test(threadKey)) {
    throw new Error(
      'Give the conversationId of a WhatsApp chat, or the threadKey whatsapp_new_chat returned.',
    );
  }
  const last = threadKey.slice(threadKey.lastIndexOf(':') + 1);
  return {
    threadKey,
    channelId: Number(threadKey.split(':')[0]),
    recipient: /^\d{6,15}$/.test(last) ? `+${last}` : 'this WhatsApp contact',
    conversationId: null,
  };
}

function summarizeTemplate(t: PickerItem) {
  return {
    templateId: t.id,
    name: t.name,
    language: t.language,
    category: t.category,
    needsInput: t.needsInput,
    body: quote(t.preview.body, 400),
    variables: (t.spec?.variables ?? []).map((v) => ({
      component: v.component,
      key: v.key,
      ...(v.buttonIndex != null ? { buttonIndex: v.buttonIndex } : {}),
      ...(v.cardIndex != null ? { cardIndex: v.cardIndex } : {}),
      example: v.sample,
    })),
    ...(t.preview.header && t.preview.header.kind !== 'text'
      ? { headerNeeds: t.preview.header.kind }
      : {}),
    lastSentToContactAt: t.lastSentToContactAt,
  };
}

/** The sendable template with this id for this chat, or a refusal. */
async function sendableTemplate(
  deps: InboxActionDeps,
  ctx: ToolContext,
  threadKey: string,
  templateId: string,
): Promise<PickerItem> {
  const picker = await deps.templatePicker.forThread(
    ctx.workspaceId,
    threadKey,
    ctx.role,
  );
  const ready = [...picker.groups.usedWithContact, ...picker.groups.ready];
  const found = ready.find((t) => t.id === templateId);
  if (found) return found;
  const blocked = [...picker.groups.waiting, ...picker.groups.cantSend].find(
    (t) => t.id === templateId,
  );
  if (blocked) {
    throw new Error(
      `The template "${blocked.name}" cannot be sent right now (${blocked.line || blocked.uiStatus}).`,
    );
  }
  throw new Error(
    'No sendable template with that id for this chat. Call whatsapp_template_send with action "list" first.',
  );
}

function valuesOf(args: Record<string, unknown>): TemplateSendValues {
  const variables = Array.isArray(args.variables)
    ? (args.variables as Record<string, unknown>[]).map((v) => {
        // A non-string component can't name one; '' fails the check below.
        const raw = v?.component ?? 'BODY';
        const component = typeof raw === 'string' ? raw : '';
        if (!(VARIABLE_COMPONENTS as readonly string[]).includes(component)) {
          throw new Error(`Unknown template component "${component}".`);
        }
        return {
          component: component as (typeof VARIABLE_COMPONENTS)[number],
          key: str(v?.key),
          value: str(v?.value),
          ...(typeof v?.buttonIndex === 'number'
            ? { buttonIndex: v.buttonIndex }
            : {}),
          ...(typeof v?.cardIndex === 'number'
            ? { cardIndex: v.cardIndex }
            : {}),
        };
      })
    : [];
  if (variables.some((v) => !v.key || !v.value)) {
    throw new Error('Every template variable needs a key and a value.');
  }
  const headerText = str(args.headerText);
  return { variables, ...(headerText ? { header: { text: headerText } } : {}) };
}

/**
 * WhatsApp outreach that costs money or needs consent.
 *
 *  - whatsapp_template_send: list (R0) the templates this chat can get;
 *    send (R2) is PAID by Meta, so its card shows even when the user turned
 *    confirmation off, and it is approved in the web app only.
 *  - whatsapp_new_chat: check (R0) whether a number has a chat or consent;
 *    start (R2, always a card, web only) records that the person agreed to
 *    WhatsApp messages. That is the user's legal attestation: it is never
 *    inferred — the user must have said it, in their own words, this turn.
 *
 * Both sit behind the Inbox plan feature and the WhatsApp launch switch,
 * like their REST routes.
 */
export function createWhatsAppOutreachTools(
  deps: InboxActionDeps,
): AgentToolDefinition[] {
  const features = [INBOX, WHATSAPP];

  const sendPolicy: ToolPolicy = {
    access: 'inbox:reply',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    features,
    confirm: async (args, ctx) => {
      const target = await targetOf(deps, ctx, args);
      const t = await sendableTemplate(
        deps,
        ctx,
        target.threadKey,
        str(args.templateId),
      );
      valuesOf(args);
      const health = await whatsAppHealthNote(
        deps,
        ctx,
        'whatsapp',
        target.channelId,
      );
      return {
        summary: cardText(
          `Send the WhatsApp template "${t.name}" (${t.language}, ${t.category.toLowerCase()}) to ${target.recipient}. Meta charges for template messages.\n"${quote(t.preview.body)}"`,
          [health],
        ),
        yesLabel: 'Yes, send template',
      };
    },
  };

  const startPolicy: ToolPolicy = {
    access: 'inbox:reply',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    features,
    confirm: (args) => {
      const how = assertConsentStated(args);
      return {
        summary: `Record that ${str(args.phone)} agreed to get WhatsApp messages from this business, as you said: "${quote(how, 200)}". You are confirming this on the workspace's behalf.`,
        yesLabel: 'Yes, they agreed',
      };
    },
  };

  return [
    {
      name: 'whatsapp_template_send',
      description:
        'WhatsApp message templates for one chat. action "list" shows the templates this chat can be sent (id, body, the variables each needs). action "send" sends one — it is PAID by Meta and the only way to message someone after their 24-hour window closed, or someone new (use the threadKey from whatsapp_new_chat). Fill every variable the template lists. The user always approves the send on a card in the web app.',
      inputSchema: {
        action: z.enum(['list', 'send']),
        conversationId: z
          .string()
          .optional()
          .describe('A WhatsApp chat (uuid).'),
        threadKey: z
          .string()
          .optional()
          .describe(
            'Or the threadKey whatsapp_new_chat returned, for someone new.',
          ),
        templateId: z
          .string()
          .optional()
          .describe('send: the template id from list.'),
        variables: z
          .array(
            z.object({
              component: z.enum(VARIABLE_COMPONENTS),
              key: z.string(),
              value: z.string().max(1024),
              buttonIndex: z.number().int().optional(),
              cardIndex: z.number().int().optional(),
            }),
          )
          .max(50)
          .optional(),
        headerText: z.string().max(60).optional(),
      },
      policy: (args) =>
        args.action === 'list'
          ? { access: 'inbox:view', risk: 'R0', features }
          : sendPolicy,
      handler: async (args, ctx) => {
        const target = await targetOf(deps, ctx, args);
        if (args.action === 'list') {
          const picker = await deps.templatePicker.forThread(
            ctx.workspaceId,
            target.threadKey,
            ctx.role,
          );
          return {
            to: target.recipient,
            ready: [
              ...picker.groups.usedWithContact,
              ...picker.groups.ready,
            ].map(summarizeTemplate),
            notSendable: [...picker.groups.waiting, ...picker.groups.cantSend]
              .slice(0, 20)
              .map((t) => ({
                name: t.name,
                language: t.language,
                why: t.line,
              })),
          };
        }
        await sendableTemplate(
          deps,
          ctx,
          target.threadKey,
          str(args.templateId),
        );
        await deps.inbox.sendDmTemplate(
          ctx.workspaceId,
          ctx.userId,
          target.threadKey,
          { templateId: str(args.templateId), values: valuesOf(args) },
        );
        return { ok: true, sent: true, to: target.recipient };
      },
    },

    {
      name: 'whatsapp_new_chat',
      description:
        'Start a WhatsApp chat with a phone number. action "check" says whether the number already has a chat (its conversationId) or recorded consent. action "start" records that the person AGREED to get WhatsApp messages — ONLY when the user has told you so themselves in this conversation: set consentStatedByUser true and put in consentHowGiven how they said consent was given (e.g. "she signed up on our website form"). NEVER infer or assume consent, and never fill it in for the user; if they have not said it, ask them. After "start", send the first message with whatsapp_template_send using the returned threadKey.',
      inputSchema: {
        action: z.enum(['check', 'start']),
        channelId: z
          .number()
          .int()
          .positive()
          .describe('The WhatsApp channel id (list_channels).'),
        phone: z.string().max(32).describe('The number, with country code.'),
        consentStatedByUser: z
          .literal(true)
          .optional()
          .describe('start: true ONLY when the user said the person agreed.'),
        consentHowGiven: z
          .string()
          .max(CONSENT_HOW_MAX)
          .optional()
          .describe(
            'start: how the user said the person agreed, in their words.',
          ),
      },
      policy: (args) =>
        args.action === 'check'
          ? { access: 'inbox:reply', risk: 'R0', features }
          : startPolicy,
      handler: async (args, ctx) => {
        const target = {
          channelId: Number(args.channelId),
          phone: str(args.phone),
        };
        if (!Number.isInteger(target.channelId) || target.channelId <= 0) {
          return { error: 'channelId must be a WhatsApp channel id.' };
        }
        if (!target.phone) return { error: 'A phone number is required.' };
        if (args.action === 'start') {
          assertConsentStated(args);
          await deps.waNewMessage.recordConsent(
            ctx.workspaceId,
            ctx.userId,
            target,
          );
        }
        const r = await deps.waNewMessage.resolve(ctx.workspaceId, target);
        return {
          phone: r.phone,
          threadKey: r.threadKey,
          conversationId: r.conversationId,
          consentRecorded: r.consent !== null,
          needsConsent: r.needsConsent,
          next: r.needsConsent
            ? 'Ask the user whether this person agreed to WhatsApp messages. Do not assume it.'
            : 'Send the first message with whatsapp_template_send (a template is required to open a chat).',
        };
      },
    },
  ];
}

/** The consent the user stated, or a refusal. Never filled in by Maestro. */
function assertConsentStated(args: Record<string, unknown>): string {
  const how = str(args.consentHowGiven);
  if (args.consentStatedByUser !== true || how.length < CONSENT_HOW_MIN) {
    throw new Error(
      'Consent was not stated. Only the user can say this person agreed to WhatsApp messages — ask them how the person agreed, and do not assume it. Nothing was recorded.',
    );
  }
  return how;
}
