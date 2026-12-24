import { z } from 'zod';
import type { ContactDto } from '../../inbox/contacts/contacts.types';
import type { AgentToolDefinition } from '../maestro.types';
import type { InboxActionDeps } from './inbox-actions.deps';
import { INBOX, WHATSAPP, str, uuidArg } from './inbox-action-kit';
import type { ToolPolicy } from './tool-policy';

const ACTIONS = [
  'list',
  'get',
  'tags',
  'create',
  'update',
  'tag',
  'delete',
] as const;
type ContactAction = (typeof ACTIONS)[number];

/** Same caps as the contacts DTOs. */
const MAX_TAGS = 20;
const MAX_BULK = 500;

function contactOf(c: ContactDto) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone,
    email: c.email,
    tags: c.tags,
    source: c.source,
  };
}

function tagsArg(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  const tags = Array.isArray(v) ? v.map(str).filter(Boolean) : [];
  if (tags.length > MAX_TAGS) throw new Error(`At most ${MAX_TAGS} tags.`);
  if (tags.some((t) => t.length > 40)) {
    throw new Error('A tag can be at most 40 characters.');
  }
  return tags;
}

/**
 * The workspace's saved contacts (Inbox › Contacts), behind the same gates as
 * the REST routes: the Inbox plan feature and the WhatsApp launch switch.
 *
 *  - list / get / tags: R0 `inbox:view`. They return people's names and
 *    numbers, so they taint the turn.
 *  - create / update / tag: R1 `inbox:reply`.
 *  - delete: R2 `contacts:manage` (admins and the owner), always a card,
 *    approved in the web app — their opt-in records go with them.
 *
 * Import is not offered: the server importer takes rows the web app has
 * already parsed (opt-in included), and the backend has no CSV parser.
 */
export function createContactsTools(
  deps: InboxActionDeps,
): AgentToolDefinition[] {
  const features = [INBOX, WHATSAPP];
  const read: ToolPolicy = {
    access: 'inbox:view',
    risk: 'R0',
    taints: true,
    features,
  };
  const write: ToolPolicy = { access: 'inbox:reply', risk: 'R1', features };
  const remove: ToolPolicy = {
    access: 'contacts:manage',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    features,
    confirm: async (args, ctx) => {
      const c = await deps.contactsRead.get(
        ctx.workspaceId,
        uuidArg(args.contactId, 'contactId'),
      );
      const who = [c.name, c.phone ?? c.email].filter(Boolean).join(', ');
      return {
        summary: `Delete the contact ${who || 'with no name'}? Their WhatsApp opt-in records are deleted too, and this cannot be undone.`,
        yesLabel: 'Yes, delete contact',
      };
    },
  };

  return [
    {
      name: 'contacts',
      description:
        "The workspace's saved contacts. list (search q, filter by tags — all must match), get one (with its WhatsApp opt-ins and chat), tags (every tag with its count), create (name, phone with country code and/or email, tags), update (only the fields given; null clears name, phone or email), tag (add or remove ONE tag on up to 500 contacts), delete (admins only; the user confirms on a card in the web app).",
      inputSchema: {
        action: z.enum(ACTIONS),
        q: z.string().max(64).optional(),
        tags: z.array(z.string().max(40)).max(MAX_TAGS).optional(),
        cursor: z.string().max(6000).optional(),
        limit: z.number().int().optional(),
        contactId: z.string().optional(),
        contactIds: z.array(z.string()).max(MAX_BULK).optional(),
        name: z.string().max(255).nullable().optional(),
        phone: z.string().max(32).nullable().optional(),
        email: z.string().max(320).nullable().optional(),
        defaultCountry: z
          .string()
          .length(2)
          .optional()
          .describe('ISO-2 country for a number without a country code.'),
        tag: z
          .string()
          .max(40)
          .optional()
          .describe('tag: the one tag to add or remove.'),
        tagAction: z.enum(['add', 'remove']).optional(),
      },
      policy: (args) => {
        const a = args.action as ContactAction;
        if (a === 'list' || a === 'get' || a === 'tags') return read;
        if (a === 'delete') return remove;
        return write;
      },
      handler: async (args, ctx) => {
        const ws = ctx.workspaceId;
        switch (args.action as ContactAction) {
          case 'list': {
            const res = await deps.contactsRead.list(ws, {
              ...(str(args.q) ? { q: str(args.q) } : {}),
              ...(tagsArg(args.tags)?.length
                ? { tag: tagsArg(args.tags) }
                : {}),
              ...(str(args.cursor) ? { cursor: str(args.cursor) } : {}),
              limit: Math.min(Math.max(Number(args.limit) || 25, 1), 100),
            });
            return {
              total: res.total,
              contacts: res.items.map((c) => ({
                ...contactOf(c),
                whatsAppOptIn: c.optIn,
              })),
              nextCursor: res.nextCursor,
            };
          }
          case 'get': {
            const c = await deps.contactsRead.get(
              ws,
              uuidArg(args.contactId, 'contactId'),
            );
            return {
              contact: contactOf(c),
              whatsAppOptIns: c.optIn,
              chat: c.chat
                ? {
                    conversationId: c.chat.conversationId,
                    lastMessageAt: c.chat.lastMessageAt,
                  }
                : null,
            };
          }
          case 'tags':
            return { tags: (await deps.contactsRead.tags(ws)).items };
          case 'create': {
            const c = await deps.contacts.create(ws, ctx.userId, {
              ...(str(args.name) ? { name: str(args.name) } : {}),
              ...(str(args.phone) ? { phone: str(args.phone) } : {}),
              ...(str(args.email) ? { email: str(args.email) } : {}),
              ...(tagsArg(args.tags) ? { tags: tagsArg(args.tags) } : {}),
              ...(str(args.defaultCountry)
                ? { defaultCountry: str(args.defaultCountry).toUpperCase() }
                : {}),
              source: 'manual',
            });
            return { ok: true, contact: contactOf(c) };
          }
          case 'update': {
            const field = (v: unknown) =>
              v === null ? null : str(v) || undefined;
            const dto = {
              ...(args.name !== undefined ? { name: field(args.name) } : {}),
              ...(args.phone !== undefined ? { phone: field(args.phone) } : {}),
              ...(args.email !== undefined ? { email: field(args.email) } : {}),
              ...(tagsArg(args.tags) ? { tags: tagsArg(args.tags) } : {}),
              ...(str(args.defaultCountry)
                ? { defaultCountry: str(args.defaultCountry).toUpperCase() }
                : {}),
            };
            const c = await deps.contacts.update(
              ws,
              uuidArg(args.contactId, 'contactId'),
              dto,
            );
            return { ok: true, contact: contactOf(c) };
          }
          case 'tag': {
            const ids = Array.isArray(args.contactIds)
              ? args.contactIds.map((id) => uuidArg(id, 'contactIds'))
              : [];
            const tag = str(args.tag);
            if (!ids.length || !tag) {
              return { error: 'tag needs contactIds and a tag.' };
            }
            const action = args.tagAction === 'remove' ? 'remove' : 'add';
            const res = await deps.contacts.bulkTags(ws, ids, tag, action);
            return { ok: true, tag, action, result: res };
          }
          case 'delete':
            await deps.contacts.remove(
              ws,
              uuidArg(args.contactId, 'contactId'),
            );
            return { ok: true, deleted: true };
          default:
            return { error: `action must be one of: ${ACTIONS.join(', ')}.` };
        }
      },
    },
  ];
}
