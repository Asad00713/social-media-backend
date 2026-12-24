import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import {
  emptySpecFor,
  extractVariables,
} from '../../whatsapp-templates/spec/whatsapp-template-spec';
import type { Viewer } from '../../whatsapp-templates/lib/template-presenter';
import {
  LIST_STATUS_FILTERS,
  type ListStatusFilter,
  type TemplateGroupSummary,
  type TemplateLanguageDetail,
} from '../../whatsapp-templates/types/template-api.types';
import type {
  TemplateSpec,
  VariableSpec,
} from '../../whatsapp-templates/types/template-spec.types';
import { roleCan } from '../../workspace-members/role-capabilities';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { strArg } from './post-collab.shared';
import type { ConfirmText, ToolFeature, ToolPolicy } from './tool-policy';
import type { WhatsAppTemplateDeps } from './channel-admin.shared';

/** The REST controller is behind the Inbox plan feature and the launch gate. */
const FEATURES: ToolFeature[] = [{ plan: 'inbox:use' }, { launch: 'whatsapp' }];

const READ: ToolPolicy = {
  access: 'inbox:view',
  risk: 'R0',
  features: FEATURES,
};
/** POST …/sync needs inbox:reply. Re-reads Meta; changes nothing there. */
const SYNC: ToolPolicy = {
  access: 'inbox:reply',
  risk: 'R1',
  features: FEATURES,
};
/** Drafts stay in Schedura until submitted: POST/PATCH …/drafts, channels:manage. */
const DRAFT: ToolPolicy = {
  access: 'channels:manage',
  risk: 'R1',
  features: FEATURES,
};

/** The server-only argument carrying the draft version a submit card showed. */
const SEEN_VERSION = 'seenDraftVersion';

/** Said when a draft was saved again between the card and the click. */
export const TEMPLATE_DRAFT_CHANGED =
  'This draft changed after you saw the card — ask me again to submit the latest version.';

const ACTIONS = [
  'accounts',
  'list',
  'get',
  'sync',
  'create_draft',
  'edit_draft',
  'submit',
  'delete',
  'send_test',
] as const;
type Action = (typeof ACTIONS)[number];

type Row = Awaited<
  ReturnType<WhatsAppTemplateDeps['templateReads']['findRowInWorkspace']>
>;

/** The viewer the REST list/get builds from the caller's role. */
function viewerOf(ctx: ToolContext): Viewer {
  const role = ctx.role;
  return {
    canManage:
      role === 'SUPER_ADMIN' ||
      (role !== undefined && roleCan(role, 'channels:manage')),
  };
}

function templateIdArg(args: Record<string, unknown>): string {
  const id = strArg(args, 'templateId');
  if (!id) {
    throw new Error('Give the template id (templateId) from list or get.');
  }
  return id;
}

/** How a card names a template: "order_update (en_US)". */
function describeTemplate(
  row: Pick<Row, 'name' | 'language' | 'title'>,
): string {
  const name = row.name || row.title || 'Untitled draft';
  return `"${name}" (${row.language})`;
}

/**
 * Meta's and the validator's refusals carry their reasons in `details`; the
 * model only sees an Error's message, so the issues are spelled out.
 */
async function explained<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof HttpException) {
      const body = err.getResponse();
      const issues =
        typeof body === 'object' && body !== null
          ? (
              body as {
                details?: { issues?: { path: string; message: string }[] };
              }
            ).details?.issues
          : undefined;
      if (Array.isArray(issues) && issues.length > 0) {
        throw new Error(
          `${err.message}: ${issues
            .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
            .join('; ')}`,
        );
      }
    }
    throw err;
  }
}

/** The WABA to use: the one given, or the workspace's only one. */
async function wabaArg(
  d: WhatsAppTemplateDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<string> {
  const given = strArg(args, 'wabaId');
  const { accounts } = await d.templateReads.listAccounts(ctx.workspaceId);
  if (given) {
    if (!accounts.some((a) => a.wabaId === given)) {
      throw new Error(
        'No WhatsApp Business account with that id in this workspace.',
      );
    }
    return given;
  }
  if (accounts.length === 0) {
    throw new Error(
      'No WhatsApp Business account is connected to this workspace.',
    );
  }
  if (accounts.length > 1) {
    throw new Error(
      `Several WhatsApp Business accounts are connected: ${accounts
        .map((a) => `${a.name ?? 'Unnamed'} (wabaId ${a.wabaId})`)
        .join(', ')}. Say which one with wabaId.`,
    );
  }
  return accounts[0].wabaId;
}

/**
 * Body variables re-derived from the text, keeping the samples already set
 * and taking new ones from `samples` (key → example), as the builder keeps
 * `spec.variables` in step with the texts.
 */
function textVariables(
  component: 'BODY' | 'HEADER',
  text: string,
  previous: VariableSpec[],
  samples: Record<string, string>,
): VariableSpec[] {
  return extractVariables(text, component).map((key) => {
    const old = previous.find(
      (v) => v.component === component && v.key === key,
    );
    return {
      component,
      key,
      sample: samples[key] ?? old?.sample ?? '',
      fillFrom: old?.fillFrom ?? { kind: 'ask' },
    };
  });
}

function samplesArg(args: Record<string, unknown>): Record<string, string> {
  const raw = args.samples;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * A plain text template's spec: body, and an optional text header and footer.
 * Other kinds (media headers, buttons, carousels, OTP) are built in the
 * template builder, where their samples and rules are shown.
 */
function withTexts(
  base: TemplateSpec,
  args: Record<string, unknown>,
): TemplateSpec {
  const samples = samplesArg(args);
  const body =
    typeof args.body === 'string' ? args.body : (base.body?.text ?? '');
  const header =
    typeof args.header === 'string'
      ? args.header.trim()
        ? { format: 'TEXT' as const, text: args.header }
        : null
      : base.header;
  const footer =
    typeof args.footer === 'string'
      ? args.footer.trim()
        ? { text: args.footer }
        : null
      : base.footer;
  const keep = base.variables.filter(
    (v) => v.component !== 'BODY' && v.component !== 'HEADER',
  );
  const variables = [
    ...(header && header.format === 'TEXT'
      ? textVariables('HEADER', header.text, base.variables, samples)
      : []),
    ...textVariables('BODY', body, base.variables, samples),
    ...keep,
  ];
  const named = variables.some((v) => !/^\d+$/.test(v.key));
  return {
    ...base,
    body: { text: body },
    header,
    footer,
    variables,
    parameterFormat: named ? 'NAMED' : 'POSITIONAL',
  };
}

function groupView(g: TemplateGroupSummary) {
  return {
    templateId: g.primaryId,
    wabaId: g.wabaId,
    name: g.name,
    title: g.title,
    category: g.category,
    type: g.type,
    status: g.uiStatus,
    quality: g.quality,
    languages: g.languages.map((l) => ({
      templateId: l.id,
      language: l.language,
      status: l.uiStatus,
    })),
    lastEditedAt: g.lastEditedAt,
  };
}

function languageView(l: TemplateLanguageDetail) {
  return {
    templateId: l.id,
    language: l.language,
    status: l.uiStatus,
    category: l.category,
    type: l.type,
    quality: l.quality,
    rejection: l.rejection,
    lastSubmitError: l.lastSubmitError,
    editQuota: l.editQuota,
    draftVersion: l.draftVersion,
    // The texts, so a draft can be read back and edited.
    header:
      l.spec?.header && l.spec.header.format === 'TEXT'
        ? l.spec.header.text
        : (l.spec?.header?.format ?? null),
    body: l.spec?.body?.text ?? null,
    footer: l.spec?.footer?.text ?? null,
    buttons: l.spec?.buttons?.length ?? 0,
    variables: (l.spec?.variables ?? []).map((v) => ({
      component: v.component,
      key: v.key,
      sample: v.sample,
    })),
  };
}

/** `whatsapp_templates`: the WhatsApp message templates of the workspace. */
export function createWhatsAppTemplateTools(
  d: WhatsAppTemplateDeps,
): AgentToolDefinition[] {
  /**
   * Submitting sends the draft to Meta for review. A card per the user's
   * setting; it pins the draft version it showed, so a later save is not
   * what gets submitted.
   */
  const SUBMIT: ToolPolicy = {
    access: 'channels:manage',
    risk: 'R2',
    bridge: 'web-only',
    features: FEATURES,
    pinKeys: [SEEN_VERSION],
    confirm: async (args, ctx): Promise<ConfirmText> => {
      const row = await d.templateReads.findRowInWorkspace(
        ctx.workspaceId,
        templateIdArg(args),
      );
      if (row.status !== 'DRAFT') {
        throw new Error(`${describeTemplate(row)} is not a draft.`);
      }
      return {
        summary: `Submit the draft ${describeTemplate(row)} to Meta for review? Meta checks it before it can be sent; a review usually takes minutes, sometimes up to a day.`,
        yesLabel: 'Yes, submit',
        pin: { [SEEN_VERSION]: row.draftVersion },
      };
    },
  };

  /** Deleting reaches Meta and cannot be undone: always a card, web only. */
  const DELETE: ToolPolicy = {
    access: 'channels:manage',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    features: FEATURES,
    confirm: async (args, ctx): Promise<ConfirmText> => {
      const row = await d.templateReads.findRowInWorkspace(
        ctx.workspaceId,
        templateIdArg(args),
      );
      const all = args.scope === 'all';
      const what = all
        ? `the template "${row.name || row.title || 'Untitled draft'}" in every language, its drafts included`
        : `the ${row.language} version of ${describeTemplate(row)}`;
      return {
        summary: `Delete ${what}? ${row.status === 'DRAFT' ? 'This cannot be undone.' : 'It is deleted at Meta too, and its name cannot be reused for 30 days. This cannot be undone.'}`,
        yesLabel: 'Yes, delete',
      };
    },
  };

  /** A real WhatsApp message Meta charges for: always a card, web only. */
  const SEND_TEST: ToolPolicy = {
    access: 'inbox:reply',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    features: FEATURES,
    confirm: async (args, ctx): Promise<ConfirmText> => {
      const row = await d.templateReads.findRowInWorkspace(
        ctx.workspaceId,
        templateIdArg(args),
      );
      if (row.status !== 'APPROVED') {
        throw new Error(
          `${describeTemplate(row)} is not approved yet, so it cannot be sent.`,
        );
      }
      const to = strArg(args, 'to');
      if (!to) throw new Error('Give the number to send the test to (to).');
      const number = await senderOf(row, args, ctx);
      return {
        summary: `Send a test of ${describeTemplate(row)} to ${to} from ${number.label}? It is a real WhatsApp message, and Meta charges for it.`,
        yesLabel: 'Yes, send test',
      };
    },
  };

  /** The sending number: the one given, or the WABA's only one. */
  async function senderOf(
    row: Row,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<{ channelId: number; label: string }> {
    const { accounts } = await d.templateReads.listAccounts(ctx.workspaceId);
    const numbers =
      accounts.find((a) => a.wabaId === row.wabaId)?.numbers ?? [];
    const given = typeof args.channelId === 'number' ? args.channelId : null;
    if (given !== null) {
      const n = numbers.find((x) => x.channelId === given);
      if (!n) {
        throw new Error(
          'That WhatsApp number is not on this template’s business account in this workspace.',
        );
      }
      return n;
    }
    if (numbers.length === 1) return numbers[0];
    if (numbers.length === 0) {
      throw new Error('This business account has no active WhatsApp number.');
    }
    throw new Error(
      `Say which number sends the test (channelId): ${numbers
        .map((n) => `${n.label} (${n.channelId})`)
        .join(', ')}.`,
    );
  }

  const POLICIES: Record<Action, ToolPolicy> = {
    accounts: READ,
    list: READ,
    get: READ,
    sync: SYNC,
    create_draft: DRAFT,
    edit_draft: DRAFT,
    submit: SUBMIT,
    delete: DELETE,
    send_test: SEND_TEST,
  };

  return [
    {
      name: 'whatsapp_templates',
      description:
        "WhatsApp message templates (needed to message a customer outside WhatsApp's 24-hour window). 'accounts' lists the WhatsApp Business accounts and their numbers. 'list' shows templates (filter by status or q); 'get' one template with every language. 'sync' re-reads them from Meta. 'create_draft' starts a plain text template (body, optional text header and footer; variables like {{1}} or {{first_name}} need a sample each in samples). 'edit_draft' changes a draft's title, name, language or texts. 'submit' sends a draft to Meta for review. 'delete' removes one language (scope 'language') or the whole template ('all'). 'send_test' sends an approved template to a phone number: a paid message. Media headers, buttons and carousels are built in the web app's template builder. submit asks the user to confirm; delete and send_test always ask, in the web app.",
      inputSchema: {
        action: z.enum(ACTIONS),
        templateId: z
          .string()
          .optional()
          .describe(
            'get, edit_draft, submit, delete, send_test: the template (language) id.',
          ),
        wabaId: z
          .string()
          .max(64)
          .optional()
          .describe(
            'list / create_draft: the business account, when several are connected.',
          ),
        status: z
          .array(z.enum(LIST_STATUS_FILTERS))
          .optional()
          .describe('list only: status filter.'),
        q: z.string().max(200).optional().describe('list only: search text.'),
        title: z.string().max(512).optional(),
        name: z
          .string()
          .max(512)
          .optional()
          .describe('create_draft / edit_draft: lowercase_with_underscores.'),
        language: z
          .string()
          .max(32)
          .optional()
          .describe(
            'create_draft / edit_draft: Meta language code, e.g. en_US.',
          ),
        category: z
          .enum(['MARKETING', 'UTILITY'])
          .optional()
          .describe('create_draft only.'),
        header: z.string().max(60).optional(),
        body: z.string().max(1024).optional(),
        footer: z.string().max(60).optional(),
        samples: z
          .record(z.string(), z.string().max(1024))
          .optional()
          .describe('Example value per variable key, for Meta review.'),
        scope: z.enum(['language', 'all']).optional().describe('delete only.'),
        to: z
          .string()
          .max(20)
          .optional()
          .describe('send_test only: +country code and number.'),
        channelId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'send_test only: the sending WhatsApp number (from accounts).',
          ),
        variables: z
          .array(
            z.object({
              component: z.enum(['HEADER', 'BODY']),
              key: z.string().max(64),
              value: z.string().max(1024),
            }),
          )
          .max(100)
          .optional()
          .describe('send_test only: a value for each variable.'),
        [SEEN_VERSION]: z
          .number()
          .int()
          .optional()
          .describe('Set by the server — do not pass.'),
      },
      // The pin key on every branch, not only submit's, so no action can be
      // handed a model-set draft version (see ToolPolicy.pinKeys).
      policy: (args) => ({
        ...(Object.hasOwn(POLICIES, String(args.action))
          ? POLICIES[args.action as Action]
          : DELETE),
        pinKeys: [SEEN_VERSION],
      }),
      handler: async (args, ctx) => {
        const action = args.action as Action;
        const { workspaceId, userId } = ctx;
        const base = { kind: 'whatsapp_templates' as const, ok: true, action };

        switch (action) {
          case 'accounts': {
            const { accounts } =
              await d.templateReads.listAccounts(workspaceId);
            return {
              ...base,
              accounts: accounts.map((a) => ({
                wabaId: a.wabaId,
                name: a.name,
                templates: a.templateCount,
                limit: a.templateLimit,
                numbers: a.numbers,
                lastSyncedAt: a.sync.lastSyncedAt,
              })),
            };
          }
          case 'list': {
            const status = Array.isArray(args.status)
              ? (args.status as ListStatusFilter[])
              : undefined;
            const q = strArg(args, 'q');
            const list = await d.templateReads.listGroups(
              workspaceId,
              {
                ...(strArg(args, 'wabaId')
                  ? { wabaId: strArg(args, 'wabaId') }
                  : {}),
                ...(status ? { status } : {}),
                ...(q ? { q } : {}),
              },
              viewerOf(ctx),
            );
            return {
              ...base,
              wabaId: list.wabaId,
              templates: list.groups.map(groupView),
              lastSyncedAt: list.sync.lastSyncedAt,
            };
          }
          case 'get': {
            const g = await d.templateReads.getGroup(
              workspaceId,
              templateIdArg(args),
              viewerOf(ctx),
            );
            return {
              ...base,
              name: g.name,
              title: g.title,
              wabaId: g.wabaId,
              account: g.account.name,
              languages: g.languages.map(languageView),
            };
          }
          case 'sync': {
            // An explicit ask, like the button: past the per-WABA throttle.
            const r = await d.templateSync.syncWorkspace(workspaceId, {
              force: true,
            });
            return { ...base, synced: r.synced };
          }
          case 'create_draft': {
            const wabaId = await wabaArg(d, ctx, args);
            const category =
              args.category === 'MARKETING' ? 'MARKETING' : 'UTILITY';
            const language = strArg(args, 'language');
            if (!language) throw new Error('Give the language, e.g. en_US.');
            const spec = withTexts(emptySpecFor(category, 'DEFAULT'), args);
            const created = await explained(() =>
              d.templateDrafts.create(
                workspaceId,
                userId,
                {
                  wabaId,
                  title: strArg(args, 'title'),
                  name: strArg(args, 'name'),
                  language,
                  spec,
                },
                // Drafts need channels:manage, which the gate just checked.
                { canManage: true },
              ),
            );
            return { ...base, draft: languageView(created) };
          }
          case 'edit_draft': {
            const id = templateIdArg(args);
            const row = await d.templateReads.findRowInWorkspace(
              workspaceId,
              id,
            );
            if (row.status !== 'DRAFT') {
              throw new Error(
                `${describeTemplate(row)} is not a draft. Editing a template Meta holds is done in the template builder.`,
              );
            }
            const touchesText = ['body', 'header', 'footer', 'samples'].some(
              (k) => args[k] !== undefined,
            );
            let spec: TemplateSpec | undefined;
            if (touchesText) {
              if (!row.spec || (row.spec.type !== 'DEFAULT' && row.spec.type)) {
                throw new Error(
                  'Only a plain text template’s texts can be edited here; open it in the template builder.',
                );
              }
              spec = withTexts(row.spec, args);
            }
            const saved = await explained(() =>
              d.templateDrafts.update(workspaceId, userId, id, {
                draftVersion: row.draftVersion,
                ...(typeof args.title === 'string'
                  ? { title: args.title }
                  : {}),
                ...(typeof args.name === 'string' ? { name: args.name } : {}),
                ...(typeof args.language === 'string'
                  ? { language: args.language }
                  : {}),
                ...(spec ? { spec } : {}),
              }),
            );
            return {
              ...base,
              templateId: id,
              draftVersion: saved.draftVersion,
            };
          }
          case 'submit': {
            const id = templateIdArg(args);
            const row = await d.templateReads.findRowInWorkspace(
              workspaceId,
              id,
            );
            // A card pinned the version the user saw; with no card (the
            // confirm setting off) the version as it stands now is submitted.
            const pinned = args[SEEN_VERSION];
            if (typeof pinned === 'number' && pinned !== row.draftVersion) {
              throw new Error(TEMPLATE_DRAFT_CHANGED);
            }
            const r = await explained(() =>
              d.templateWrites.submit(
                workspaceId,
                userId,
                id,
                row.draftVersion,
              ),
            );
            return r.httpStatus === 200
              ? { ...base, templateId: id, status: r.body.uiStatus }
              : {
                  ...base,
                  templateId: id,
                  status: 'submitting',
                  note: 'Meta has not answered yet; the next sync shows the result.',
                };
          }
          case 'delete': {
            const id = templateIdArg(args);
            await d.templateGroupOps.delete(
              workspaceId,
              id,
              args.scope === 'all' ? 'all' : 'language',
            );
            return { ...base, templateId: id, deleted: true };
          }
          case 'send_test': {
            const id = templateIdArg(args);
            const row = await d.templateReads.findRowInWorkspace(
              workspaceId,
              id,
            );
            const number = await senderOf(row, args, ctx);
            const variables = Array.isArray(args.variables)
              ? (args.variables as {
                  component: 'HEADER' | 'BODY';
                  key: string;
                  value: string;
                }[])
              : [];
            const r = await explained(() =>
              d.templateTestSend.send(workspaceId, userId, id, {
                channelId: number.channelId,
                to: strArg(args, 'to'),
                values: { variables },
              }),
            );
            return {
              ...base,
              templateId: id,
              sent: true,
              messageId: r.messageId,
            };
          }
          default:
            throw new Error(`Unknown action "${String(action)}".`);
        }
      },
    },
  ];
}
