import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import type { ReportsService } from '../../insights/reports/reports.service';
import type {
  CreateReportDto,
  UpdateReportDto,
} from '../../insights/reports/dto/report-settings.dto';
import {
  MAX_REPORT_NAME,
  MAX_REPORT_NOTE,
  MAX_REPORT_RECIPIENTS,
  REPORT_CADENCES,
  REPORT_CHART_METRICS,
  REPORT_COMPARES,
  REPORT_PERIODS,
  REPORT_SECTIONS,
  type ReportDto,
} from '../../insights/reports/reports.dto';
import type { ToolFeature, ToolPolicy } from './tool-policy';

/**
 * Saved Insights reports by chat: list, read, create, change, delete, share a
 * public link and send now — through ReportsService, as the Reports screen.
 *
 * Mirrors ReportsController: the whole controller sits behind the
 * `insights:scheduled-reports` plan feature; reads need `analytics:view`,
 * every write `reports:manage` (a report emails people outside the workspace).
 *
 * Risk:
 *  - list / get                R0
 *  - create / update           R1, unless it sets a schedule that emails
 *                              people (recipients or the team): then R2,
 *                              always confirmed, because it sends outward
 *  - share on (public link)    R2, always confirmed
 *  - share off                 R1 (only takes access away)
 *  - send now                  R2, always confirmed
 *  - delete                    R2, always confirmed
 *
 * The share URL is returned only by the share action the user asked for;
 * list/get say whether a link is on, never the link itself.
 */

export interface ReportsToolDeps {
  reports: Pick<
    ReportsService,
    'list' | 'get' | 'create' | 'update' | 'remove' | 'setShare' | 'sendNow'
  >;
}

export const REPORT_ACTIONS = [
  'list',
  'get',
  'create',
  'update',
  'delete',
  'share',
  'send',
] as const;
export type ReportAction = (typeof REPORT_ACTIONS)[number];

const PLAN: ToolFeature[] = [{ plan: 'insights:scheduled-reports' }];

interface ScheduleArg {
  cadence: string;
  weekday?: number | null;
  sendMinute: number;
  sendToTeam: boolean;
  recipients: string[];
  attachPdf: boolean;
}

function scheduleOf(args: Record<string, unknown>): ScheduleArg | null {
  const s = args.schedule;
  return s && typeof s === 'object' ? (s as ScheduleArg) : null;
}

/** True when the args set a schedule that will email someone. */
function emailsPeople(args: Record<string, unknown>): boolean {
  const s = scheduleOf(args);
  return Boolean(
    s && (s.sendToTeam || (Array.isArray(s.recipients) && s.recipients.length)),
  );
}

function who(s: ScheduleArg): string {
  const parts: string[] = [];
  if (s.sendToTeam) parts.push('the whole team');
  if (Array.isArray(s.recipients) && s.recipients.length) {
    parts.push(s.recipients.join(', '));
  }
  return parts.join(' and ');
}

function reportLabel(args: Record<string, unknown>): string {
  return typeof args.name === 'string' && args.name.trim()
    ? `"${args.name.trim()}"`
    : typeof args.reportId === 'string'
      ? `report ${args.reportId}`
      : 'this report';
}

/** The policy for one call, chosen by action. */
export function reportsPolicy(args: Record<string, unknown>): ToolPolicy {
  const action = args.action as ReportAction;
  switch (action) {
    case 'list':
    case 'get':
      return { access: 'analytics:view', risk: 'R0', features: PLAN };
    case 'create':
    case 'update':
      if (!emailsPeople(args)) {
        return { access: 'reports:manage', risk: 'R1', features: PLAN };
      }
      return {
        access: 'reports:manage',
        risk: 'R2',
        alwaysConfirm: true,
        features: PLAN,
        confirm: (a) => {
          const s = scheduleOf(a) as ScheduleArg;
          return {
            summary:
              `${action === 'create' ? 'Create' : 'Update'} the Insights report ${reportLabel(a)} ` +
              `and email it ${s.cadence} to ${who(s)}.`,
            yesLabel:
              action === 'create' ? 'Yes, create and schedule' : 'Yes, update',
          };
        },
      };
    case 'share':
      if (args.enabled === false) {
        return { access: 'reports:manage', risk: 'R1', features: PLAN };
      }
      return {
        access: 'reports:manage',
        risk: 'R2',
        alwaysConfirm: true,
        features: PLAN,
        confirm: (a) => ({
          summary: `Turn on a public link for ${reportLabel(a)}. Anyone with the link can see the report's numbers.`,
          yesLabel: 'Yes, share it',
        }),
      };
    case 'send':
      return {
        access: 'reports:manage',
        risk: 'R2',
        alwaysConfirm: true,
        features: PLAN,
        confirm: (a) => ({
          summary: `Email ${reportLabel(a)} now to everyone on its schedule, including people outside the workspace.`,
          yesLabel: 'Yes, send it',
        }),
      };
    case 'delete':
      return {
        access: 'reports:manage',
        risk: 'R2',
        alwaysConfirm: true,
        features: PLAN,
        confirm: (a) => ({
          summary: `Delete ${reportLabel(a)}. Its schedule stops and its public link stops working.`,
          yesLabel: 'Yes, delete',
        }),
      };
    default:
      // Unknown action: hold it to the strictest shape; the handler refuses it.
      return {
        access: 'reports:manage',
        risk: 'R2',
        alwaysConfirm: true,
        features: PLAN,
        confirm: () => ({
          summary: 'Unknown report action.',
          yesLabel: 'Continue',
        }),
      };
  }
}

/** A saved report, as the model reads it. No share token, no URL. */
function summarize(r: ReportDto) {
  return {
    id: r.id,
    name: r.name,
    channelIds: r.channelIds,
    period: r.period,
    customFrom: r.customFrom,
    customTo: r.customTo,
    compare: r.compare,
    chartMetric: r.chartMetric,
    sections: r.sections,
    note: r.note,
    schedule: r.schedule,
    isShared: Boolean(r.shareUrl),
    optedOut: r.optedOut,
    teamSize: r.teamSize,
    nextRunAt: r.nextRunAt,
    lastSentAt: r.lastSentAt,
    lastError: r.lastError,
    updatedAt: r.updatedAt,
  };
}

/** The settings fields of the args, as the service's DTO. */
function bodyOf(args: Record<string, unknown>): UpdateReportDto {
  const dto: UpdateReportDto = {};
  if (typeof args.name === 'string') dto.name = args.name.trim();
  if (Array.isArray(args.channelIds)) {
    dto.channelIds = args.channelIds as number[];
  }
  if (typeof args.period === 'string') {
    dto.period = args.period as UpdateReportDto['period'];
  }
  if (typeof args.customFrom === 'string') dto.customFrom = args.customFrom;
  if (typeof args.customTo === 'string') dto.customTo = args.customTo;
  if (typeof args.compare === 'string') {
    dto.compare = args.compare as UpdateReportDto['compare'];
  }
  if (typeof args.chartMetric === 'string') {
    dto.chartMetric = args.chartMetric as UpdateReportDto['chartMetric'];
  }
  if (Array.isArray(args.sections)) {
    dto.sections = args.sections as UpdateReportDto['sections'];
  }
  if (typeof args.note === 'string') dto.note = args.note;
  const s = scheduleOf(args);
  if (s) {
    dto.schedule = {
      cadence: s.cadence as 'weekly' | 'monthly',
      weekday: s.weekday ?? null,
      sendMinute: s.sendMinute,
      sendToTeam: s.sendToTeam,
      recipients: s.recipients ?? [],
      attachPdf: s.attachPdf,
    };
  }
  return dto;
}

function idOf(args: Record<string, unknown>): string | null {
  return typeof args.reportId === 'string' && args.reportId.trim()
    ? args.reportId.trim()
    : null;
}

const NEEDS_ID = {
  ok: false,
  message: 'This action needs reportId (from action "list").',
};

export function createReportsTools(
  deps: ReportsToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'reports',
      description:
        'Saved Insights reports (the Reports tab): list, get, create, update, delete, ' +
        'share (public link on/off) and send (email now). ' +
        'Use for "make a monthly report for the client", "send the report now", "who gets the weekly report". ' +
        'Reports email people outside the workspace: sending, sharing a public link, deleting, ' +
        "and scheduling emails all need the user's approval on a card. " +
        'For the numbers themselves use get_insights.',
      inputSchema: {
        action: z.enum(REPORT_ACTIONS),
        reportId: z
          .string()
          .optional()
          .describe('get, update, delete, share, send: the report id.'),
        name: z.string().max(MAX_REPORT_NAME).optional(),
        channelIds: z
          .array(z.number().int())
          .min(1)
          .max(50)
          .optional()
          .describe('Channels in the report (ids from list_channels).'),
        period: z.enum(REPORT_PERIODS).optional(),
        customFrom: z
          .string()
          .optional()
          .describe('YYYY-MM-DD, period custom.'),
        customTo: z.string().optional().describe('YYYY-MM-DD, period custom.'),
        compare: z.enum(REPORT_COMPARES).optional(),
        chartMetric: z.enum(REPORT_CHART_METRICS).optional(),
        sections: z.array(z.enum(REPORT_SECTIONS)).min(1).max(20).optional(),
        note: z.string().max(MAX_REPORT_NOTE).optional(),
        schedule: z
          .object({
            cadence: z.enum(REPORT_CADENCES),
            weekday: z
              .number()
              .int()
              .min(0)
              .max(6)
              .optional()
              .describe('weekly: 0 = Monday.'),
            sendMinute: z
              .number()
              .int()
              .min(0)
              .max(1425)
              .multipleOf(15)
              .describe('Minutes after local midnight, in 15s (540 = 9:00).'),
            sendToTeam: z.boolean(),
            recipients: z.array(z.email()).max(MAX_REPORT_RECIPIENTS),
            attachPdf: z.boolean(),
          })
          .optional()
          .describe(
            'Email schedule; replaces the whole schedule. Omit to leave it as it is.',
          ),
        enabled: z
          .boolean()
          .optional()
          .describe('share: true turns the public link on, false off.'),
      },
      policy: reportsPolicy,
      handler: async (args, ctx) => {
        const ws = ctx.workspaceId;
        const action = args.action as ReportAction;
        switch (action) {
          case 'list': {
            const rows = await deps.reports.list(ws);
            return { count: rows.length, reports: rows.map(summarize) };
          }
          case 'get': {
            const id = idOf(args);
            if (!id) return NEEDS_ID;
            return { report: summarize(await deps.reports.get(ws, id)) };
          }
          case 'create': {
            const dto = bodyOf(args) as CreateReportDto;
            const created = await deps.reports.create(ws, ctx.userId, dto);
            return { created: true, report: summarize(created) };
          }
          case 'update': {
            const id = idOf(args);
            if (!id) return NEEDS_ID;
            const updated = await deps.reports.update(
              ws,
              ctx.userId,
              id,
              bodyOf(args),
            );
            return { updated: true, report: summarize(updated) };
          }
          case 'delete': {
            const id = idOf(args);
            if (!id) return NEEDS_ID;
            await deps.reports.remove(ws, id);
            return { deleted: true, reportId: id };
          }
          case 'share': {
            const id = idOf(args);
            if (!id) return NEEDS_ID;
            const enabled = args.enabled !== false;
            const { url } = await deps.reports.setShare(
              ws,
              ctx.userId,
              id,
              enabled,
            );
            return { shared: enabled, url };
          }
          case 'send': {
            const id = idOf(args);
            if (!id) return NEEDS_ID;
            const { recipients } = await deps.reports.sendNow(ws, id);
            return { queued: true, recipients };
          }
          default:
            return {
              ok: false,
              message: `action must be one of ${REPORT_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
