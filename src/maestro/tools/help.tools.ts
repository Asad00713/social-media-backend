import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { FeedbackService } from '../../feedback/feedback.service';
import type { UsersService } from '../../users/users.service';
import { CreateFeedbackDto } from '../../feedback/dto';
import { FEEDBACK_TYPE } from '../../drizzle/schema/feedback.schema';
import { handoff, str, validationErrors } from './settings-tool-helpers';

/**
 * Help: what changed lately, a support email drafted for the user to send
 * themselves, and a rating with feedback through the existing feedback
 * service.
 *
 * What's new lives in the frontend (its update list ships with the app);
 * there is no backend feed, so the tool points at the sheet. The support
 * draft is text only — Maestro never sends email on the user's behalf.
 */

export interface HelpDeps {
  feedback: Pick<FeedbackService, 'create'>;
  users: Pick<UsersService, 'findOne'>;
  /** The support inbox, as the app's links use it. */
  supportEmail: string;
}

export const HELP_ACTIONS = [
  'whats_new',
  'draft_support_email',
  'send_feedback',
] as const;
type HelpAction = (typeof HELP_ACTIONS)[number];

export function helpPolicy(args: Record<string, unknown>): ToolPolicy {
  return args.action === 'send_feedback'
    ? { access: 'self', risk: 'R1' }
    : { access: 'read', risk: 'R0' };
}

export function createHelpTools(deps: HelpDeps): AgentToolDefinition[] {
  async function draftSupportEmail(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) {
    const user = await deps.users.findOne(ctx.userId);
    const topic = str(args.topic) || 'Help with Schedura';
    const details = str(args.details);
    return {
      draft: true,
      sent: false,
      to: deps.supportEmail,
      subject: topic.slice(0, 120),
      body: [
        'Hi Schedura team,',
        '',
        details || '<describe what happened, what you expected, and when>',
        '',
        `Account: ${user.email}`,
        `Workspace: ${ctx.workspaceId}`,
        '',
        'Thanks,',
        user.name ?? '',
      ].join('\n'),
      note: 'This is a draft for the user to copy and send from their own email. Maestro does not send it.',
    };
  }

  async function sendFeedback(args: Record<string, unknown>, ctx: ToolContext) {
    const dto = {
      type: (FEEDBACK_TYPE as readonly string[]).includes(str(args.type))
        ? str(args.type)
        : 'app',
      rating: args.rating,
      ...(str(args.comment)
        ? { comment: str(args.comment).slice(0, 2000) }
        : {}),
    };
    const problems = await validationErrors(CreateFeedbackDto, dto);
    if (problems.length) return { sent: false, message: problems.join('; ') };
    await deps.feedback.create(dto as CreateFeedbackDto, ctx.userId);
    return { sent: true };
  }

  return [
    {
      name: 'help',
      description:
        'Help and feedback.\n' +
        '- whats_new: where the user reads what changed in Schedura lately.\n' +
        '- draft_support_email (topic, details): a ready-to-send email to Schedura support. It is NOT sent — show it and let the user send it.\n' +
        '- send_feedback (type app|maestro, rating 1-5, comment?): rate Schedura or Maestro. Ask for the rating; never invent it. ' +
        'An app review may be shown publicly once approved — say so if they write a comment.',
      inputSchema: {
        action: z.enum(HELP_ACTIONS),
        topic: z.string().max(120).optional(),
        details: z.string().max(4000).optional(),
        type: z.enum(FEEDBACK_TYPE).optional(),
        rating: z.number().int().min(1).max(5).optional(),
        comment: z.string().max(2000).optional(),
      },
      policy: helpPolicy,
      handler: async (args, ctx) => {
        switch (args.action as HelpAction) {
          case 'whats_new':
            return handoff(
              'whats-new',
              'The list of updates ships with the app.',
            );
          case 'draft_support_email':
            return draftSupportEmail(args, ctx);
          case 'send_feedback':
            return sendFeedback(args, ctx);
          default:
            return {
              message: `Unknown action. Use one of: ${HELP_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
