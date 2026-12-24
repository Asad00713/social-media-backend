import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import {
  EXPORT_COLUMN_TYPES,
  EXPORT_FORMATS,
  EXPORT_MIME,
  renderExport,
  type ExportCell,
  type ExportColumn,
  type ExportColumnType,
  type ExportFormat,
  type ExportTable,
} from './export-file.render';

/**
 * export_file: Maestro turns data it already has into a CSV, Excel or PDF
 * file the user downloads.
 *
 * It reads nothing: the tables come from the model, which got them from
 * tools the user may already run (insights, reports, posts...). So it is a
 * read (R1 only because it stores a file): anyone who could see the numbers
 * can have them as a file.
 *
 * Stored in the public R2 bucket, the way every other file the app serves
 * is (chat attachments, generated images, library media): an unguessable
 * key under `maestro-exports/<workspaceId>/<uuid>/`, served with
 * `Content-Disposition: attachment` so the browser downloads it.
 */

export const MAX_EXPORT_TABLES = 10;
export const MAX_EXPORT_ROWS = 5000;
export const MAX_EXPORT_COLUMNS = 30;
const MAX_FILENAME = 80;
const MAX_TITLE = 150;
const MAX_NOTES = 20;
const MAX_NOTE = 500;
const MAX_CELL = 2000;

/** The R2 prefix every export lives under. */
export const EXPORT_KEY_PREFIX = 'maestro-exports';

export interface ExportFileToolDeps {
  storage: {
    putObject(
      key: string,
      buffer: Buffer,
      contentType: string,
      options?: { contentDisposition?: string },
    ): Promise<{ key: string; publicUrl: string }>;
  };
  /** Clock seam for specs. */
  now?: () => Date;
}

/** A made file, as the chat draws it and the message stores it. */
export interface MaestroFile {
  /** With its extension, e.g. "report.xlsx". */
  name: string;
  format: ExportFormat;
  mime: string;
  /** Bytes. */
  size: number;
  url: string;
  /** Data rows over all tables (header rows not counted). */
  rows: number;
}

export type ExportFileResult =
  | { kind: 'file'; ok: true; file: MaestroFile }
  | { kind: 'file'; ok: false; message: string };

const POLICY: ToolPolicy = { access: 'read', risk: 'R1' };

const logger = new Logger('MaestroExportFile');

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * A filename safe for a storage key, a URL and a Content-Disposition header:
 * letters, digits, `-`, `_` and `.` only, no extension (one given for any of
 * our formats is dropped), at most 80 characters. Never empty.
 */
export function sanitizeFilename(raw: unknown): string {
  const cleaned = text(raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.(csv|xlsx|xls|pdf)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, MAX_FILENAME)
    .replace(/[-._]+$/g, '');
  return cleaned || 'export';
}

/** The R2 key of an export: scoped to the workspace, unguessable. */
export function exportKey(
  workspaceId: string,
  id: string,
  filename: string,
  format: ExportFormat,
): string {
  return `${EXPORT_KEY_PREFIX}/${workspaceId}/${id}/${filename}.${format}`;
}

export interface ValidExport {
  format: ExportFormat;
  filename: string;
  title?: string;
  tables: ExportTable[];
  notes: string[];
  rows: number;
}

/**
 * The export to make, or a refusal saying what is wrong. Pure. The limits
 * are checked here rather than only in the schema: the Messages-API
 * runtime hands the model's arguments to the handler as they came.
 */
export function validateExport(
  args: Record<string, unknown>,
): { ok: true; value: ValidExport } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  const format = args.format as ExportFormat;
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    return fail(`format must be one of ${EXPORT_FORMATS.join(', ')}.`);
  }
  const rawTables = args.tables;
  if (!Array.isArray(rawTables) || rawTables.length === 0) {
    return fail('There is nothing to export: give at least one table.');
  }
  if (rawTables.length > MAX_EXPORT_TABLES) {
    return fail(
      `A file holds at most ${MAX_EXPORT_TABLES} tables (${rawTables.length} given).`,
    );
  }

  const tables: ExportTable[] = [];
  let rows = 0;
  for (const [ti, raw] of rawTables.entries()) {
    const label = `Table ${ti + 1}`;
    if (!isRecord(raw)) return fail(`${label} is not an object.`);
    const rawCols = raw.columns;
    if (!Array.isArray(rawCols) || rawCols.length === 0) {
      return fail(`${label} has no columns.`);
    }
    if (rawCols.length > MAX_EXPORT_COLUMNS) {
      return fail(
        `${label} has ${rawCols.length} columns; the limit is ${MAX_EXPORT_COLUMNS}. Drop the least useful ones or split the table.`,
      );
    }
    const columns: ExportColumn[] = [];
    const keys = new Set<string>();
    for (const [ci, c] of rawCols.entries()) {
      if (!isRecord(c))
        return fail(`${label}, column ${ci + 1} is not an object.`);
      const key = text(c.key);
      if (!key) return fail(`${label}, column ${ci + 1} has no key.`);
      if (keys.has(key))
        return fail(`${label}: column key "${key}" is used twice.`);
      keys.add(key);
      const type = (EXPORT_COLUMN_TYPES as readonly string[]).includes(
        c.type as string,
      )
        ? (c.type as ExportColumnType)
        : undefined;
      columns.push({
        key,
        label: text(c.label).slice(0, 100) || key,
        ...(type ? { type } : {}),
      });
    }
    const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
    rows += rawRows.length;
    if (rows > MAX_EXPORT_ROWS) {
      return fail(
        `That is more than ${MAX_EXPORT_ROWS} rows in total; a file holds at most ${MAX_EXPORT_ROWS}. Narrow the date range or export a summary.`,
      );
    }
    const tableRows: Record<string, ExportCell>[] = [];
    for (const [ri, r] of rawRows.entries()) {
      if (!isRecord(r))
        return fail(`${label}, row ${ri + 1} is not an object.`);
      const row: Record<string, ExportCell> = {};
      for (const col of columns) {
        const v = r[col.key];
        if (v === undefined || v === null) row[col.key] = null;
        else if (typeof v === 'number') {
          row[col.key] = Number.isFinite(v) ? v : null;
        } else if (typeof v === 'string') {
          row[col.key] = v.slice(0, MAX_CELL);
        } else if (typeof v === 'boolean') row[col.key] = v ? 'yes' : 'no';
        else {
          return fail(
            `${label}, row ${ri + 1}: "${col.key}" must be text, a number or null.`,
          );
        }
      }
      tableRows.push(row);
    }
    const name = text(raw.name).slice(0, 100);
    tables.push({ ...(name ? { name } : {}), columns, rows: tableRows });
  }

  const title = text(args.title).slice(0, MAX_TITLE);
  const notes = Array.isArray(args.notes)
    ? args.notes
        .map((n) => text(n).slice(0, MAX_NOTE))
        .filter(Boolean)
        .slice(0, MAX_NOTES)
    : [];
  return {
    ok: true,
    value: {
      format,
      filename: sanitizeFilename(args.filename),
      ...(title ? { title } : {}),
      tables,
      notes,
      rows,
    },
  };
}

/** A workspace id fit for a storage key (it always is: it is a uuid). */
const SAFE_SEGMENT = /^[A-Za-z0-9-]{1,64}$/;

async function exportFile(
  deps: ExportFileToolDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ExportFileResult> {
  const checked = validateExport(args);
  if (!checked.ok) return { kind: 'file', ok: false, message: checked.message };
  const v = checked.value;
  if (!SAFE_SEGMENT.test(ctx.workspaceId)) {
    return {
      kind: 'file',
      ok: false,
      message: 'No workspace to save the file in.',
    };
  }

  let buffer: Buffer;
  try {
    buffer = await renderExport(v.format, {
      ...(v.title ? { title: v.title } : {}),
      tables: v.tables,
      notes: v.notes,
      generatedAt: (deps.now ?? (() => new Date()))(),
    });
  } catch (err) {
    logger.warn(`render ${v.format} failed: ${String(err)}`);
    return { kind: 'file', ok: false, message: 'The file could not be made.' };
  }

  const name = `${v.filename}.${v.format}`;
  const mime = EXPORT_MIME[v.format];
  let url: string;
  try {
    const saved = await deps.storage.putObject(
      exportKey(ctx.workspaceId, randomUUID(), v.filename, v.format),
      buffer,
      mime,
      { contentDisposition: `attachment; filename="${name}"` },
    );
    url = saved.publicUrl;
  } catch (err) {
    logger.warn(`upload failed: ${String(err)}`);
    return {
      kind: 'file',
      ok: false,
      message:
        'The file was made but could not be saved. Try again in a moment.',
    };
  }
  return {
    kind: 'file',
    ok: true,
    file: {
      name,
      format: v.format,
      mime,
      size: buffer.length,
      url,
      rows: v.rows,
    },
  };
}

const CELL = z.union([z.string(), z.number(), z.null()]);

export function createExportFileTools(
  deps: ExportFileToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'export_file',
      description:
        'Make a downloadable CSV, Excel (xlsx) or PDF file from tables of data ' +
        'you ALREADY have in this conversation (from insights, reports, posts, ' +
        'the planner...). Use it whenever the user asks for a CSV, an Excel ' +
        'sheet, a PDF, a "file", an "export" or a "download". Fetch the data ' +
        'with the right tool first; never invent rows.\n\n' +
        `Limits: 1-${MAX_EXPORT_TABLES} tables, ${MAX_EXPORT_ROWS} rows in total, ` +
        `${MAX_EXPORT_COLUMNS} columns per table. Each row is an object keyed by ` +
        'the column keys. Column type sets the format: percent values are ' +
        'percentages (12.5 means 12.5%); date values are ISO dates (2026-12-24). ' +
        'xlsx gets one sheet per table. The PDF uses a Latin font: for text in ' +
        'Urdu, Arabic or other scripts, or with emoji, prefer xlsx or csv.\n\n' +
        'The chat shows the file as a download card: never paste its URL. Say ' +
        'what is in it in one line.',
      inputSchema: {
        format: z.enum(EXPORT_FORMATS).describe('csv, xlsx (Excel) or pdf.'),
        filename: z
          .string()
          .min(1)
          .max(MAX_FILENAME)
          .describe('File name WITHOUT extension, e.g. "instagram-december".'),
        title: z
          .string()
          .max(MAX_TITLE)
          .optional()
          .describe('Heading of the PDF / workbook title.'),
        tables: z
          .array(
            z.object({
              name: z
                .string()
                .max(100)
                .optional()
                .describe('Sheet / section name.'),
              columns: z
                .array(
                  z.object({
                    key: z.string().min(1).max(100),
                    label: z.string().max(100),
                    type: z.enum(EXPORT_COLUMN_TYPES).optional(),
                  }),
                )
                .min(1)
                .max(MAX_EXPORT_COLUMNS),
              rows: z.array(z.record(z.string(), CELL)),
            }),
          )
          .min(1)
          .max(MAX_EXPORT_TABLES),
        notes: z
          .array(z.string().max(MAX_NOTE))
          .max(MAX_NOTES)
          .optional()
          .describe('Footnotes for the PDF, e.g. the date range or a caveat.'),
      },
      policy: POLICY,
      handler: (args, ctx) => exportFile(deps, args, ctx),
    },
  ];
}
