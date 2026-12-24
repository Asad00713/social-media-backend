import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { UsersService } from '../../users/users.service';
import type { UserPreferencesService } from '../../users/preferences/user-preferences.service';
import type { MarketingEmailsService } from '../../marketing/marketing-emails.service';
import type { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import { UpdatePreferencesDto } from '../../users/preferences/dto/update-preferences.dto';
import {
  COMPOSER_DEFAULT_WHEN,
  DATE_FORMATS,
  HIDEABLE_MODULES,
  LANGUAGES,
  START_PAGES,
  THEMES,
  TIME_FORMATS,
  WEEK_STARTS,
} from '../../users/preferences/user-preferences';
import { USER_USE_CASES } from '../../drizzle/schema/users.schema';
import {
  handoff,
  str,
  transformed,
  validationErrors,
} from './settings-tool-helpers';

/**
 * The caller's OWN account: profile (name, picture, who they post for),
 * personal preferences (theme, language, time zone, formats, start page,
 * composer default) and marketing emails. Everything acts on `ctx.userId`
 * only ('self'), exactly as the REST routes take the id from the token.
 *
 * R3 — never a tool, only a link: the sign-in email, the password, two-step
 * sign-in, Google sign-in, signed-in sessions, deleting the account. A stolen
 * bridge phone must not be able to lock the owner out of their own account.
 */

export interface AccountSettingsDeps {
  users: Pick<UsersService, 'findOne' | 'update' | 'setAvatar'>;
  preferences: Pick<
    UserPreferencesService,
    'getWithExplicitKeys' | 'updateWithExplicitKeys'
  >;
  marketing: Pick<MarketingEmailsService, 'get' | 'set'>;
  r2: Pick<CloudflareR2Service, 'isOwnPublicUrl'>;
}

export const ACCOUNT_ACTIONS = [
  'get',
  'update_profile',
  'set_avatar',
  'update_preferences',
  'set_marketing_emails',
  // R3: answered with where to go.
  'change_email',
  'change_password',
  'two_factor',
  'sign_out_sessions',
  'delete_account',
] as const;
type AccountAction = (typeof ACCOUNT_ACTIONS)[number];

/**
 * The R3 actions: Maestro writes nothing for them, it only says where the
 * user goes. A handoff is R0 — no card, no confirm, nothing to undo.
 */
const HANDOFF_ACTIONS: ReadonlySet<string> = new Set<AccountAction>([
  'change_email',
  'change_password',
  'two_factor',
  'sign_out_sessions',
  'delete_account',
]);

/** Every write is a reversible change to the caller's own account. */
export function accountPolicy(args: Record<string, unknown>): ToolPolicy {
  return args.action === 'get' || HANDOFF_ACTIONS.has(String(args.action))
    ? { access: 'self', risk: 'R0' }
    : { access: 'self', risk: 'R1' };
}

const PREFERENCE_KEYS = [
  'theme',
  'language',
  'timezone',
  'timeFormat',
  'weekStart',
  'dateFormat',
  'startPage',
  'hiddenModules',
  'composerDefaultWhen',
  'writingSuggestions',
] as const;

export function createAccountSettingsTools(
  deps: AccountSettingsDeps,
): AgentToolDefinition[] {
  async function get(ctx: ToolContext) {
    const [user, prefs, marketing] = await Promise.all([
      deps.users.findOne(ctx.userId),
      deps.preferences.getWithExplicitKeys(ctx.userId),
      deps.marketing.get(ctx.userId).catch(() => null),
    ]);
    return {
      profile: {
        name: user.name,
        email: user.email,
        hasAvatar: Boolean(user.avatarUrl),
        useCase: user.useCase,
        workspaceRole: ctx.role ?? 'unknown',
      },
      preferences: prefs,
      marketingEmails: marketing ? marketing.subscribed : 'unknown',
    };
  }

  async function updateProfile(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) {
    // Only these two: email and password go through their own flows (R3), so
    // they are never copied into the update, whatever the args hold.
    const patch: { name?: string; useCase?: (typeof USER_USE_CASES)[number] } =
      {};
    if (typeof args.name === 'string') {
      const name = args.name.trim();
      if (!name || name.length > 60) {
        return { updated: false, message: 'A name is 1 to 60 characters.' };
      }
      patch.name = name;
    }
    if (typeof args.useCase === 'string') {
      if (!(USER_USE_CASES as readonly string[]).includes(args.useCase)) {
        return {
          updated: false,
          message: `useCase is one of: ${USER_USE_CASES.join(', ')}.`,
        };
      }
      patch.useCase = args.useCase as (typeof USER_USE_CASES)[number];
    }
    if (!Object.keys(patch).length) {
      return { updated: false, message: 'Nothing to change was given.' };
    }
    const user = await deps.users.update(ctx.userId, patch);
    return { updated: true, name: user.name, useCase: user.useCase };
  }

  async function setAvatar(args: Record<string, unknown>, ctx: ToolContext) {
    if (args.avatarUrl === null || args.remove === true) {
      await deps.users.setAvatar(ctx.userId, null);
      return { updated: true, hasAvatar: false };
    }
    const url = str(args.avatarUrl);
    // As PATCH /users/:id/avatar: only a file our avatar presign issued. Any
    // other URL would render on every screen that lists this person.
    if (!url || !deps.r2.isOwnPublicUrl(url, 'avatar')) {
      return handoff(
        'settings-profile',
        'A new profile picture is uploaded on the Profile page.',
      );
    }
    await deps.users.setAvatar(ctx.userId, url);
    return { updated: true, hasAvatar: true };
  }

  async function updatePreferences(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) {
    const patch: Record<string, unknown> = {};
    for (const key of PREFERENCE_KEYS) {
      if (args[key] !== undefined) patch[key] = args[key];
    }
    if (!Object.keys(patch).length) {
      return { updated: false, message: 'Nothing to change was given.' };
    }
    const problems = await validationErrors(UpdatePreferencesDto, patch);
    if (problems.length)
      return { updated: false, message: problems.join('; ') };
    const saved = await deps.preferences.updateWithExplicitKeys(
      ctx.userId,
      transformed(UpdatePreferencesDto, patch),
    );
    return { updated: true, preferences: saved };
  }

  return [
    {
      name: 'account_settings',
      description:
        "The user's OWN account (never someone else's).\n\n" +
        'Actions:\n' +
        '- get: name, email, who they post for, preferences, marketing emails.\n' +
        '- update_profile (name, useCase own_brand|clients).\n' +
        '- set_avatar (remove:true to remove it). A NEW picture is uploaded on the Profile page.\n' +
        '- update_preferences (theme, language, timezone — an IANA zone or null to follow the device, timeFormat, weekStart, dateFormat, startPage, hiddenModules, composerDefaultWhen, writingSuggestions — inline writing suggestions on or off). Send only what changes.\n' +
        '- set_marketing_emails (subscribed).\n' +
        '- change_email, change_password, two_factor, sign_out_sessions, delete_account: Maestro never does these — they return where to send the user.',
      inputSchema: {
        action: z.enum(ACCOUNT_ACTIONS),
        name: z.string().max(60).optional(),
        useCase: z.enum(USER_USE_CASES).optional(),
        avatarUrl: z.string().nullable().optional(),
        remove: z.boolean().optional(),
        theme: z.enum(THEMES).optional(),
        language: z.enum(LANGUAGES).optional(),
        timezone: z.string().nullable().optional(),
        timeFormat: z.enum(TIME_FORMATS).optional(),
        weekStart: z.enum(WEEK_STARTS).optional(),
        dateFormat: z.enum(DATE_FORMATS).optional(),
        startPage: z.enum(START_PAGES).optional(),
        hiddenModules: z.array(z.enum(HIDEABLE_MODULES)).optional(),
        composerDefaultWhen: z.enum(COMPOSER_DEFAULT_WHEN).optional(),
        writingSuggestions: z.boolean().optional(),
        subscribed: z.boolean().optional(),
      },
      policy: accountPolicy,
      handler: async (args, ctx) => {
        switch (args.action as AccountAction) {
          case 'get':
            return get(ctx);
          case 'update_profile':
            return updateProfile(args, ctx);
          case 'set_avatar':
            return setAvatar(args, ctx);
          case 'update_preferences':
            return updatePreferences(args, ctx);
          case 'set_marketing_emails':
            if (typeof args.subscribed !== 'boolean') {
              return {
                updated: false,
                message: 'Say subscribed true or false.',
              };
            }
            return {
              updated: true,
              ...(await deps.marketing.set(ctx.userId, args.subscribed)),
            };
          case 'change_email':
            return handoff(
              'settings-change-email',
              'The sign-in email is changed with a code sent to the new address.',
            );
          case 'change_password':
          case 'two_factor':
          case 'sign_out_sessions':
            return handoff(
              'settings-security',
              'Password, two-step sign-in and signed-in devices are security settings.',
            );
          case 'delete_account':
            return handoff(
              'settings-delete-account',
              'Deleting the account is permanent and confirmed by the user.',
            );
          default:
            return {
              message: `Unknown action. Use one of: ${ACCOUNT_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
