import { z } from 'zod';
import {
  NOTE_COLORS,
  type NoteColor,
} from '../../drizzle/schema/calendar-notes.schema';
import { isCalendarDate } from '../../planner/lib/calendar-date';
import type { AgentToolDefinition } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import { requireId, strArg, type PostCollabDeps } from './post-collab.shared';

/** The longest note the Planner takes (UpdateNoteDto / CreateNoteDto). */
const NOTE_MAX = 500;

/** A note the user names no colour for gets the Planner's first one. */
const DEFAULT_COLOR: NoteColor = 'amber';

/** Reading: GET planner/.../notes needs posts:view. */
const LIST: ToolPolicy = { access: 'posts:view', risk: 'R0' };

/**
 * Adding and editing a day note: POST/PATCH need posts:publish. A note is a
 * shared annotation, editable by anyone who may write one — no card.
 */
const WRITE: ToolPolicy = { access: 'posts:publish', risk: 'R1' };

type Notes = Pick<PostCollabDeps, 'notes'>;

function preview(text: string, n = 80): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function colorArg(args: Record<string, unknown>): NoteColor | undefined {
  const c = strArg(args, 'color');
  if (!c) return undefined;
  if (!(NOTE_COLORS as readonly string[]).includes(c)) {
    throw new Error(`color must be one of ${NOTE_COLORS.join(', ')}.`);
  }
  return c as NoteColor;
}

function bodyArg(args: Record<string, unknown>): string | undefined {
  const b = strArg(args, 'body');
  if (!b) return undefined;
  if (b.length > NOTE_MAX) {
    throw new Error(`A note can be at most ${NOTE_MAX} characters.`);
  }
  return b;
}

function dateArg(args: Record<string, unknown>, key: string): string {
  const v = strArg(args, key);
  if (!isCalendarDate(v)) {
    throw new Error(`${key} must be a calendar date written yyyy-MM-dd.`);
  }
  return v;
}

/** The server-only argument carrying the note version a card showed. */
const NOTE_VERSION = 'noteVersion';

/** Deleting is not undoable: always a card, approved in the web app. */
function deletePolicy(d: Notes): ToolPolicy {
  return {
    access: 'posts:publish',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    // The note the user saw: an edit before the click refuses the delete.
    pinKeys: [NOTE_VERSION],
    confirm: async (args, ctx): Promise<ConfirmText> => {
      // Read from this workspace: a note id from another one throws here.
      const note = await d.notes.get(
        ctx.workspaceId,
        requireId(args, 'noteId', 'note'),
      );
      return {
        summary: `Delete the planner note on ${note.date}? This cannot be undone.\n\n"${preview(note.body)}"`,
        yesLabel: 'Yes, delete',
        pin: { [NOTE_VERSION]: note.updatedAt },
      };
    },
  };
}

/** `planner_note`: the Planner's day notes (one per day per workspace). */
export function createPlannerNoteTools(d: Notes): AgentToolDefinition[] {
  const DELETE = deletePolicy(d);
  return [
    {
      name: 'planner_note',
      description: `The Planner's day notes — short shared notes pinned to a calendar day (one per day). action 'list' reads notes between from and to (yyyy-MM-dd, at most 100 days apart); 'create' adds one for a date; 'update' changes a note's body or colour; 'delete' removes it after the user confirms. Colours: ${NOTE_COLORS.join(', ')}.`,
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        from: z.string().optional().describe('list: first day, yyyy-MM-dd.'),
        to: z.string().optional().describe('list: last day, yyyy-MM-dd.'),
        date: z.string().optional().describe('create: the day, yyyy-MM-dd.'),
        noteId: z
          .string()
          .optional()
          .describe('update / delete: the note id from list.'),
        body: z
          .string()
          .max(NOTE_MAX)
          .optional()
          .describe('create / update: the note text.'),
        color: z.enum(NOTE_COLORS).optional(),
        // In the schema so the approval path's parse keeps it.
        [NOTE_VERSION]: z
          .string()
          .optional()
          .describe('Set by the server — do not pass.'),
      },
      policy: (args) => {
        switch (args.action) {
          case 'list':
            return LIST;
          case 'create':
          case 'update':
            return WRITE;
          default:
            return DELETE;
        }
      },
      handler: async (args, ctx) => {
        const action = strArg(args, 'action');

        if (action === 'list') {
          const notes = await d.notes.list(
            ctx.workspaceId,
            dateArg(args, 'from'),
            dateArg(args, 'to'),
          );
          return {
            kind: 'planner_note' as const,
            ok: true,
            action: 'list',
            total: notes.length,
            notes: notes.map((n) => ({
              id: n.id,
              date: n.date,
              body: n.body,
              color: n.color,
              by: n.author?.name ?? null,
            })),
          };
        }

        if (action === 'create') {
          const body = bodyArg(args);
          if (!body) throw new Error('Write the note text (body).');
          const note = await d.notes.create(
            ctx.workspaceId,
            ctx.userId,
            ctx.role,
            {
              date: dateArg(args, 'date'),
              body,
              color: colorArg(args) ?? DEFAULT_COLOR,
            },
          );
          return {
            kind: 'planner_note' as const,
            ok: true,
            action: 'created',
            note: { id: note.id, date: note.date, color: note.color },
          };
        }

        if (action === 'update') {
          const noteId = requireId(args, 'noteId', 'note');
          const body = bodyArg(args);
          const color = colorArg(args);
          if (!body && !color) {
            throw new Error('Give a new body or colour for the note.');
          }
          const note = await d.notes.update(
            ctx.workspaceId,
            noteId,
            ctx.userId,
            ctx.role,
            { ...(body ? { body } : {}), ...(color ? { color } : {}) },
          );
          return {
            kind: 'planner_note' as const,
            ok: true,
            action: 'updated',
            note: { id: note.id, date: note.date, color: note.color },
          };
        }

        if (action === 'delete') {
          const noteId = requireId(args, 'noteId', 'note');
          // Delete always confirms, so a release without the pin did not
          // come from this tool's card.
          const pinned = strArg(args, NOTE_VERSION);
          const current = await d.notes.get(ctx.workspaceId, noteId);
          if (!pinned || current.updatedAt !== pinned) {
            throw new Error(
              'This note changed after you saw the card — ask me again to see the latest version.',
            );
          }
          await d.notes.remove(ctx.workspaceId, noteId, ctx.userId, ctx.role);
          return {
            kind: 'planner_note' as const,
            ok: true,
            action: 'deleted',
            noteId,
          };
        }

        throw new Error(`Unknown action "${action}".`);
      },
    },
  ];
}
