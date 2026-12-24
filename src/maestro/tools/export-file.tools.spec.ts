import ExcelJS from 'exceljs';
import {
  EXPORT_KEY_PREFIX,
  MAX_EXPORT_COLUMNS,
  MAX_EXPORT_ROWS,
  MAX_EXPORT_TABLES,
  createExportFileTools,
  exportKey,
  sanitizeFilename,
  validateExport,
  type ExportFileToolDeps,
} from './export-file.tools';
import {
  EXPORT_MIME,
  csvField,
  pdfSafe,
  renderCsv,
  renderPdf,
  renderXlsx,
  sheetName,
  type ExportDocument,
} from './export-file.render';
import { policyFor } from './tool-policy';
import type { ToolContext } from '../maestro.types';

const WS = '6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const ctx: ToolContext = { userId: 'u1', workspaceId: WS };
const NOW = new Date('2026-12-24T09:00:00Z');

const TABLE = {
  name: 'Top posts',
  columns: [
    { key: 'title', label: 'Post' },
    { key: 'reach', label: 'Reach', type: 'number' },
    { key: 'rate', label: 'Engagement', type: 'percent' },
    { key: 'day', label: 'Date', type: 'date' },
  ],
  rows: [
    { title: 'Eid sale', reach: 1200, rate: 4.5, day: '2026-12-01' },
    {
      title: '=HYPERLINK("http://x")',
      reach: -5,
      rate: null,
      day: '2026-12-02',
    },
  ],
};

function doc(over: Partial<ExportDocument> = {}): ExportDocument {
  return {
    title: 'December report',
    tables: [TABLE as ExportDocument['tables'][number]],
    notes: ['Threads is not included.'],
    generatedAt: NOW,
    ...over,
  };
}

function storage() {
  const putObject = jest.fn(
    (key: string, buffer: Buffer, contentType: string, options?: unknown) => {
      void buffer;
      void contentType;
      void options;
      return Promise.resolve({
        key,
        publicUrl: `https://cdn.example.com/${key}`,
      });
    },
  );
  const deps: ExportFileToolDeps = { storage: { putObject }, now: () => NOW };
  return { deps, putObject };
}

function tool(deps: ExportFileToolDeps) {
  const [t] = createExportFileTools(deps);
  return t;
}

function refusal(args: Record<string, unknown>): string {
  const r = validateExport(args);
  if (r.ok) throw new Error('expected a refusal');
  return r.message;
}

describe('export_file: policy', () => {
  it('is R1 with read access: it only repackages data the user can see', () => {
    const t = tool(storage().deps);
    expect(t.name).toBe('export_file');
    expect(policyFor(t.policy!, {})).toEqual({ access: 'read', risk: 'R1' });
  });
});

describe('export_file: validation and limits', () => {
  const base = { format: 'csv', filename: 'r', tables: [TABLE] };

  it('accepts a normal export and counts the rows', () => {
    const r = validateExport(base);
    expect(r.ok && r.value.rows).toBe(2);
  });

  it('refuses an unknown format and an empty table list', () => {
    expect(refusal({ ...base, format: 'docx' })).toMatch(/format must be/);
    expect(refusal({ ...base, tables: [] })).toMatch(/nothing to export/);
  });

  it(`refuses more than ${MAX_EXPORT_TABLES} tables`, () => {
    const tables = Array.from({ length: MAX_EXPORT_TABLES + 1 }, () => TABLE);
    expect(refusal({ ...base, tables })).toMatch(/at most 10 tables/);
    expect(validateExport({ ...base, tables: tables.slice(1) }).ok).toBe(true);
  });

  it(`refuses more than ${MAX_EXPORT_COLUMNS} columns in a table`, () => {
    const columns = Array.from({ length: MAX_EXPORT_COLUMNS + 1 }, (_, i) => ({
      key: `c${i}`,
      label: `C${i}`,
    }));
    expect(refusal({ ...base, tables: [{ columns, rows: [] }] })).toMatch(
      /31 columns; the limit is 30/,
    );
    expect(
      validateExport({
        ...base,
        tables: [{ columns: columns.slice(1), rows: [] }],
      }).ok,
    ).toBe(true);
  });

  it(`refuses more than ${MAX_EXPORT_ROWS} rows IN TOTAL, across tables`, () => {
    const rows = (n: number) =>
      Array.from({ length: n }, () => ({ title: 'x' }));
    const half = { columns: TABLE.columns, rows: rows(MAX_EXPORT_ROWS / 2) };
    // Exactly the limit is fine; one more row anywhere is not.
    expect(validateExport({ ...base, tables: [half, half] }).ok).toBe(true);
    expect(
      refusal({
        ...base,
        tables: [
          half,
          { columns: TABLE.columns, rows: rows(MAX_EXPORT_ROWS / 2 + 1) },
        ],
      }),
    ).toMatch(/more than 5000 rows/);
  });

  it('refuses a duplicate column key and an object cell', () => {
    expect(
      refusal({
        ...base,
        tables: [
          {
            columns: [
              { key: 'a', label: 'A' },
              { key: 'a', label: 'B' },
            ],
            rows: [],
          },
        ],
      }),
    ).toMatch(/used twice/);
    expect(
      refusal({
        ...base,
        tables: [
          { columns: [{ key: 'a', label: 'A' }], rows: [{ a: { x: 1 } }] },
        ],
      }),
    ).toMatch(/text, a number or null/);
  });
});

describe('sanitizeFilename', () => {
  it.each([
    ['December report', 'December-report'],
    ['report.xlsx', 'report'],
    ['../../etc/passwd', 'etc-passwd'],
    ['café: "Q4" / 2026', 'cafe-Q4-2026'],
    ['اردو', 'export'],
    ['', 'export'],
  ])('%s -> %s', (raw, want) => {
    expect(sanitizeFilename(raw)).toBe(want);
  });

  it('caps the name at 80 characters', () => {
    expect(sanitizeFilename('a'.repeat(200))).toHaveLength(80);
  });

  it('never leaves a path separator or a quote', () => {
    for (const raw of ['a/b\\c', 'x"y', "it's", 'a\nb']) {
      expect(sanitizeFilename(raw)).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });
});

describe('CSV: RFC 4180 and formula injection', () => {
  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx'])(
    'a text cell starting %j is neutralised with a quote',
    (cell) => {
      expect(csvField(cell).replace(/^"/, '').startsWith("'")).toBe(true);
    },
  );

  it('a NUMBER is written as a number, never quoted (even when negative)', () => {
    expect(csvField(-5)).toBe('-5');
    expect(csvField(1200.5)).toBe('1200.5');
  });

  it('quotes commas, quotes and line breaks, doubling the quotes', () => {
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField('plain')).toBe('plain');
    expect(csvField(null)).toBe('');
  });

  it('a whole file: BOM, header, CRLF, injected cell defused', () => {
    const csv = renderCsv(doc()).toString('utf8');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('Post,Reach,Engagement,Date');
    expect(lines[1]).toBe('Eid sale,1200,4.5,2026-12-01');
    expect(lines[2]).toBe(`"'=HYPERLINK(""http://x"")",-5,,2026-12-02`);
    // No line of the file starts a formula.
    for (const line of lines) expect(line).not.toMatch(/^[=+@]/);
  });

  it('several tables are named and separated by a blank line', () => {
    const csv = renderCsv(
      doc({
        tables: [
          TABLE,
          { ...TABLE, name: 'Second' },
        ] as ExportDocument['tables'],
      }),
    ).toString('utf8');
    expect(csv).toContain('Top posts\r\nPost,Reach');
    expect(csv).toContain('\r\n\r\nSecond\r\nPost,Reach');
  });
});

describe('XLSX', () => {
  it('is a real workbook: one sheet per table, bold header, typed cells', async () => {
    const buf = await renderXlsx(
      doc({
        tables: [
          TABLE,
          { ...TABLE, name: 'Top posts' },
        ] as ExportDocument['tables'],
      }),
    );
    expect(buf.length).toBeGreaterThan(0);
    // An xlsx is a zip.
    expect(buf.subarray(0, 2).toString('latin1')).toBe('PK');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Top posts',
      'Top posts (2)',
    ]);
    const ws = wb.worksheets[0];
    expect(ws.getCell('A1').font?.bold).toBe(true);
    expect(ws.getCell('D1').font?.bold).toBe(true);
    expect(ws.getCell('A1').value).toBe('Post');
    expect(ws.getCell('B2').value).toBe(1200);
    expect(ws.getCell('D2').value).toBeInstanceOf(Date);
    // A formula-looking string is stored as a string, never as a formula.
    expect(ws.getCell('A3').value).toBe('=HYPERLINK("http://x")');
    expect(ws.getCell('A3').type).toBe(ExcelJS.ValueType.String);
  });

  it('sheet names are what Excel accepts', () => {
    const used = new Set<string>();
    expect(sheetName('Q4: [draft] / final?', 0, used)).toBe('Q4 draft final');
    expect(sheetName('', 1, used)).toBe('Table 2');
    expect(sheetName('x'.repeat(40), 2, used)).toHaveLength(31);
  });
});

describe('PDF', () => {
  it('is a real PDF, and long tables break across pages', async () => {
    const small = await renderPdf(doc());
    expect(small.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const many = await renderPdf(
      doc({
        tables: [
          {
            ...TABLE,
            rows: Array.from({ length: 300 }, (_, i) => ({
              title: `Post ${i}`,
              reach: i,
            })),
          },
        ] as ExportDocument['tables'],
      }),
    );
    const pages = (s: Buffer) =>
      (s.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
    expect(pages(small)).toBe(1);
    expect(pages(many)).toBeGreaterThan(1);
  });

  it('pdfSafe keeps Latin text and marks what Helvetica cannot draw', () => {
    expect(pdfSafe('Café — “ok” €5')).toBe('Café — “ok” €5');
    expect(pdfSafe('اردو 😀')).toBe('???? ?');
  });
});

describe('export_file: upload', () => {
  it.each([
    ['csv', 'text/csv'],
    ['xlsx', EXPORT_MIME.xlsx],
    ['pdf', 'application/pdf'],
  ] as const)(
    '%s: uploads a non-empty file with the right mime',
    async (format, mime) => {
      const { deps, putObject } = storage();
      const out = (await tool(deps).handler(
        { format, filename: 'December report', title: 'Dec', tables: [TABLE] },
        ctx,
      )) as { ok: boolean; file: Record<string, unknown> };

      expect(out.ok).toBe(true);
      const [key, buffer, contentType, options] = putObject.mock.calls[0];
      expect(contentType).toBe(mime);
      expect(buffer.length).toBeGreaterThan(0);
      expect(options).toEqual({
        contentDisposition: `attachment; filename="December-report.${format}"`,
      });
      expect(out.file).toEqual({
        name: `December-report.${format}`,
        format,
        mime,
        size: buffer.length,
        url: `https://cdn.example.com/${key}`,
        rows: 2,
      });
    },
  );

  it("the key is scoped to the CALLER's workspace and unguessable", async () => {
    const { deps, putObject } = storage();
    const t = tool(deps);
    // A workspaceId in the arguments is not a thing: only ctx decides.
    await t.handler(
      {
        format: 'csv',
        filename: 'a',
        tables: [TABLE],
        workspaceId: 'other-ws',
      },
      ctx,
    );
    await t.handler({ format: 'csv', filename: 'a', tables: [TABLE] }, ctx);
    const keys = putObject.mock.calls.map((c) => c[0]);
    for (const key of keys) {
      expect(key).toMatch(
        new RegExp(`^${EXPORT_KEY_PREFIX}/${WS}/[0-9a-f-]{36}/a\\.csv$`),
      );
      expect(key).not.toContain('other-ws');
    }
    expect(keys[0]).not.toBe(keys[1]);
    expect(exportKey(WS, 'id', 'f', 'pdf')).toBe(
      `maestro-exports/${WS}/id/f.pdf`,
    );
  });

  it('refuses a workspace id that is not a safe key segment', async () => {
    const { deps, putObject } = storage();
    const out = await tool(deps).handler(
      { format: 'csv', filename: 'a', tables: [TABLE] },
      { ...ctx, workspaceId: '../x' },
    );
    expect(out).toMatchObject({ kind: 'file', ok: false });
    expect(putObject).not.toHaveBeenCalled();
  });

  it('a refusal uploads nothing', async () => {
    const { deps, putObject } = storage();
    const out = await tool(deps).handler(
      { format: 'csv', filename: 'a', tables: [] },
      ctx,
    );
    expect(out).toMatchObject({ kind: 'file', ok: false });
    expect(putObject).not.toHaveBeenCalled();
  });

  it('a storage failure is an ok:false result, not a throw', async () => {
    const deps: ExportFileToolDeps = {
      storage: { putObject: () => Promise.reject(new Error('R2 down')) },
      now: () => NOW,
    };
    const out = await tool(deps).handler(
      { format: 'csv', filename: 'a', tables: [TABLE] },
      ctx,
    );
    expect(out).toMatchObject({ kind: 'file', ok: false });
    expect((out as { message: string }).message).toMatch(/could not be saved/);
  });
});
