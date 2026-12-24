import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';

/**
 * The file export_file makes, from tables the model already has.
 *
 * - CSV: hand-written RFC 4180 (a few lines; a package would be larger than
 *   the need). Formula injection is neutralised here.
 * - XLSX: exceljs (MIT): one sheet per table, a bold header row, column
 *   number formats from the column type.
 * - PDF: pdfkit (MIT): a plain report (title, date, tables with a repeated
 *   header row across page breaks, notes).
 *
 * Pure: bytes in memory, no storage, no network. The tool uploads them.
 */

export const EXPORT_FORMATS = ['csv', 'xlsx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_COLUMN_TYPES = [
  'text',
  'number',
  'percent',
  'currency',
  'date',
] as const;
export type ExportColumnType = (typeof EXPORT_COLUMN_TYPES)[number];

export type ExportCell = string | number | null;

export interface ExportColumn {
  key: string;
  label: string;
  type?: ExportColumnType;
}

export interface ExportTable {
  name?: string;
  columns: ExportColumn[];
  rows: Record<string, ExportCell>[];
}

export interface ExportDocument {
  title?: string;
  tables: ExportTable[];
  notes?: string[];
  /** When the file was made; printed on the PDF. */
  generatedAt: Date;
}

export const EXPORT_MIME: Record<ExportFormat, string> = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

// ── CSV ─────────────────────────────────────────────────────────────────────

/**
 * First characters a spreadsheet reads as the start of a formula (OWASP
 * "CSV Injection"): = + - @, plus tab and carriage return.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV field. A STRING that a spreadsheet would run as a formula gets a
 * leading `'`, so "=HYPERLINK(...)" shows as text. Numbers are written as
 * numbers: a number cannot carry a formula, and quoting -5 would break it.
 * Then RFC 4180: a field holding a comma, a quote, CR or LF is quoted, its
 * quotes doubled.
 */
export function csvField(value: ExportCell | undefined): string {
  if (value === null || value === undefined) return '';
  let s: string;
  if (typeof value === 'number') {
    s = Number.isFinite(value) ? String(value) : '';
  } else {
    s = String(value);
    if (FORMULA_START.test(s)) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(cells: (ExportCell | undefined)[]): string {
  return cells.map(csvField).join(',');
}

/**
 * The tables as CSV: CRLF line ends, a UTF-8 BOM so Excel reads non-Latin
 * text right. One table is plain CSV; with several, each starts with its
 * name on a line of its own and a blank line separates them.
 */
export function renderCsv(doc: ExportDocument): Buffer {
  const blocks = doc.tables.map((t, i) => {
    const lines: string[] = [];
    if (doc.tables.length > 1)
      lines.push(csvLine([t.name || `Table ${i + 1}`]));
    lines.push(csvLine(t.columns.map((c) => c.label)));
    for (const row of t.rows) {
      lines.push(csvLine(t.columns.map((c) => row[c.key])));
    }
    return lines.join('\r\n');
  });
  return Buffer.from(`\uFEFF${blocks.join('\r\n\r\n')}\r\n`, 'utf8');
}

// ── XLSX ────────────────────────────────────────────────────────────────────

const NUM_FMT: Partial<Record<ExportColumnType, string>> = {
  number: '#,##0.##########',
  // Values are percentages already (12.5 means 12.5%): a literal % sign,
  // not Excel's x100 percent format.
  percent: '0.##"%"',
  currency: '#,##0.00',
  date: 'yyyy-mm-dd',
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** A date string as a Date for Excel, or null when it is not an ISO date. */
function isoDate(value: string): Date | null {
  if (!ISO_DATE.test(value)) return null;
  const d =
    value.length === 10 ? new Date(`${value}T00:00:00Z`) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function xlsxValue(
  value: ExportCell | undefined,
  type: ExportColumnType | undefined,
): string | number | Date | null {
  if (value === null || value === undefined) return null;
  if (type === 'date' && typeof value === 'string') {
    return isoDate(value) ?? value;
  }
  return value;
}

/** A sheet name Excel accepts: ≤31 chars, none of []:*?/\, unique. */
export function sheetName(
  raw: string | undefined,
  index: number,
  used: Set<string>,
): string {
  const cleaned = (raw ?? '')
    .replace(/[[\]:*?/\\]/g, ' ')
    .replace(/^'+|'+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31)
    .trim();
  const base = cleaned || `Table ${index + 1}`;
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
  }
  used.add(name.toLowerCase());
  return name;
}

/** Wide enough for the header and the longest of the first rows. */
function columnWidth(table: ExportTable, column: ExportColumn): number {
  let longest = column.label.length;
  for (const row of table.rows.slice(0, 200)) {
    const v = row[column.key];
    if (v !== null && v !== undefined) {
      longest = Math.max(longest, String(v).length);
    }
  }
  return Math.min(Math.max(longest + 2, 8), 60);
}

export async function renderXlsx(doc: ExportDocument): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Schedura';
  wb.created = doc.generatedAt;
  if (doc.title) wb.title = doc.title;
  const used = new Set<string>();
  doc.tables.forEach((table, i) => {
    const ws = wb.addWorksheet(sheetName(table.name, i, used), {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    ws.columns = table.columns.map((c) => ({
      header: c.label,
      key: c.key,
      width: columnWidth(table, c),
      ...(c.type && NUM_FMT[c.type]
        ? { style: { numFmt: NUM_FMT[c.type] } }
        : {}),
    }));
    // Strings go in as plain strings, never as formulas: exceljs only
    // writes a formula for a `{ formula }` value, which is never built here.
    for (const row of table.rows) {
      ws.addRow(table.columns.map((c) => xlsxValue(row[c.key], c.type)));
    }
    const header = ws.getRow(1);
    header.font = { bold: true };
    header.alignment = { vertical: 'middle' };
  });
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

// ── PDF ─────────────────────────────────────────────────────────────────────

/**
 * Characters pdfkit's built-in Helvetica can draw (WinAnsi: Latin-1 plus a
 * few typographic marks). Anything else would print as a wrong glyph, so it
 * becomes "?" instead. Urdu, Arabic, CJK and emoji need a bundled Unicode
 * font; the tool description steers those exports to xlsx/csv.
 */
const WIN_ANSI_EXTRA = new Set(Array.from('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'));

export function pdfSafe(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '\t') out += ' ';
    else if (cp === 10 || (cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255)) {
      out += ch;
    } else if (WIN_ANSI_EXTRA.has(ch)) out += ch;
    else if (cp < 32 || (cp >= 127 && cp < 160)) out += ' ';
    else out += '?';
  }
  return out;
}

/** A cell as the PDF prints it. */
export function displayValue(
  value: ExportCell | undefined,
  type: ExportColumnType | undefined,
): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    if (type === 'currency') {
      return value.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }
    const n = value.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return type === 'percent' ? `${n}%` : n;
  }
  return String(value);
}

const PAGE_MARGIN = 40;
const CELL_PAD = 4;
const ROW_FONT = 8.5;
const ROW_HEIGHT = 16;

export function renderPdf(doc: ExportDocument): Promise<Buffer> {
  const widest = Math.max(...doc.tables.map((t) => t.columns.length));
  const pdf = new PDFDocument({
    size: 'A4',
    layout: widest > 6 ? 'landscape' : 'portrait',
    margin: PAGE_MARGIN,
    bufferPages: false,
    info: {
      Title: pdfSafe(doc.title || 'Report'),
      Creator: 'Schedura',
      CreationDate: doc.generatedAt,
    },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
  });

  const left = PAGE_MARGIN;
  const width = pdf.page.width - PAGE_MARGIN * 2;
  const bottom = () => pdf.page.height - PAGE_MARGIN;

  pdf
    .font('Helvetica-Bold')
    .fontSize(18)
    .fillColor('#111111')
    .text(pdfSafe(doc.title || 'Report'), left, PAGE_MARGIN, { width });
  pdf
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#666666')
    .text(
      `Generated ${doc.generatedAt.toISOString().slice(0, 10)} by Schedura`,
      { width },
    );
  pdf.moveDown(1);

  for (const [ti, table] of doc.tables.entries()) {
    const colW = width / table.columns.length;
    const drawRow = (cells: string[], header: boolean) => {
      if (pdf.y + ROW_HEIGHT > bottom()) {
        pdf.addPage();
        pdf.y = PAGE_MARGIN;
        if (!header)
          drawRow(
            table.columns.map((c) => c.label),
            true,
          );
      }
      const y = pdf.y;
      if (header) {
        pdf.rect(left, y, width, ROW_HEIGHT).fill('#EEEEEE');
      }
      pdf
        .font(header ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(ROW_FONT)
        .fillColor('#111111');
      cells.forEach((cell, ci) => {
        const numeric =
          !header &&
          ['number', 'percent', 'currency'].includes(
            table.columns[ci].type ?? '',
          );
        pdf.text(pdfSafe(cell), left + ci * colW + CELL_PAD, y + 4, {
          width: colW - CELL_PAD * 2,
          // One line, clipped with an ellipsis: a long caption must not
          // spill into the next row.
          height: ROW_FONT * 1.3,
          ellipsis: true,
          align: numeric ? 'right' : 'left',
        });
      });
      pdf
        .moveTo(left, y + ROW_HEIGHT)
        .lineTo(left + width, y + ROW_HEIGHT)
        .lineWidth(0.5)
        .strokeColor('#DDDDDD')
        .stroke();
      pdf.x = left;
      pdf.y = y + ROW_HEIGHT;
    };

    if (pdf.y + ROW_HEIGHT * 3 > bottom()) {
      pdf.addPage();
      pdf.y = PAGE_MARGIN;
    }
    if (table.name || doc.tables.length > 1) {
      pdf
        .font('Helvetica-Bold')
        .fontSize(12)
        .fillColor('#111111')
        .text(pdfSafe(table.name || `Table ${ti + 1}`), left, pdf.y, {
          width,
        });
      pdf.moveDown(0.4);
    }
    drawRow(
      table.columns.map((c) => c.label),
      true,
    );
    for (const row of table.rows) {
      drawRow(
        table.columns.map((c) => displayValue(row[c.key], c.type)),
        false,
      );
    }
    pdf.moveDown(1.2);
  }

  const notes = (doc.notes ?? []).filter((n) => n.trim());
  if (notes.length) {
    if (pdf.y + ROW_HEIGHT * 3 > bottom()) {
      pdf.addPage();
      pdf.y = PAGE_MARGIN;
    }
    pdf
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor('#111111')
      .text('Notes', left, pdf.y, { width });
    pdf.font('Helvetica').fontSize(9).fillColor('#333333');
    for (const note of notes) {
      pdf.text(`• ${pdfSafe(note)}`, left, pdf.y, { width });
    }
  }

  pdf.end();
  return done;
}

/** The file's bytes for a format. */
export function renderExport(
  format: ExportFormat,
  doc: ExportDocument,
): Promise<Buffer> {
  if (format === 'csv') return Promise.resolve(renderCsv(doc));
  if (format === 'xlsx') return renderXlsx(doc);
  return renderPdf(doc);
}
