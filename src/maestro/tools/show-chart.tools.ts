import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import { READ, type ToolPolicy } from './tool-policy';

/**
 * show_chart: Maestro draws a chart or a row of KPI tiles in the chat.
 *
 * Render-only. The model passes numbers it already has (from insights,
 * reports, planner counts...); nothing is read or written here. The chat
 * draws `chart` as it is, so it is validated field by field and only the
 * validated copy is returned (and stored on the message as `maestroCharts`).
 *
 * Hand-rolled validation (product-specific): the shape is our own card
 * contract with the frontend, not a general problem a package solves.
 */

export const CHART_TYPES = ['bar', 'line', 'area', 'pie', 'kpi'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const CHART_UNITS = ['number', 'percent', 'currency'] as const;
export type ChartUnit = (typeof CHART_UNITS)[number];

export const MAX_CHART_SERIES = 6;
export const MAX_CHART_POINTS = 60;
export const MAX_CHART_KPIS = 6;
const MAX_TITLE = 120;
const MAX_SUBTITLE = 200;
const MAX_LABEL = 60;
const MAX_KEY = 60;

export type ChartCell = string | number | null;

export interface ChartSeries {
  key: string;
  label: string;
}

export interface ChartKpi {
  label: string;
  value: number;
  unit?: ChartUnit;
  delta?: number;
  deltaLabel?: string;
}

/** A chart as the chat draws it: the validated input. */
export interface MaestroChart {
  type: ChartType;
  title: string;
  subtitle?: string;
  xKey?: string;
  series?: ChartSeries[];
  data?: Record<string, ChartCell>[];
  unit?: ChartUnit;
  /** ISO 4217, upper case. */
  currency?: string;
  kpis?: ChartKpi[];
}

export type ShowChartResult =
  | { kind: 'chart'; ok: true; chart: MaestroChart }
  | { kind: 'chart'; ok: false; message: string };

const POLICY: ToolPolicy = READ;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function unitOf(v: unknown): ChartUnit | undefined {
  return (CHART_UNITS as readonly string[]).includes(v as string)
    ? (v as ChartUnit)
    : undefined;
}

type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

function fail<T>(message: string): Checked<T> {
  return { ok: false, message };
}

function checkKpis(raw: unknown): Checked<ChartKpi[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail(
      'A kpi chart needs kpis: 1 to 6 tiles, each a label and a value.',
    );
  }
  if (raw.length > MAX_CHART_KPIS) {
    return fail(`At most ${MAX_CHART_KPIS} KPI tiles fit in one card.`);
  }
  const kpis: ChartKpi[] = [];
  for (const [i, k] of raw.entries()) {
    if (!isRecord(k)) return fail(`KPI ${i + 1} is not an object.`);
    const label = text(k.label).slice(0, MAX_LABEL);
    if (!label) return fail(`KPI ${i + 1} needs a label.`);
    if (!finite(k.value)) return fail(`KPI "${label}" needs a numeric value.`);
    if (k.delta !== undefined && k.delta !== null && !finite(k.delta)) {
      return fail(`KPI "${label}": delta must be a number.`);
    }
    const unit = unitOf(k.unit);
    const deltaLabel = text(k.deltaLabel).slice(0, MAX_LABEL);
    kpis.push({
      label,
      value: k.value,
      ...(unit ? { unit } : {}),
      ...(finite(k.delta) ? { delta: k.delta } : {}),
      ...(deltaLabel ? { deltaLabel } : {}),
    });
  }
  return { ok: true, value: kpis };
}

function checkSeries(raw: unknown, type: ChartType): Checked<ChartSeries[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail(`A ${type} chart needs series: which numeric keys to plot.`);
  }
  if (raw.length > MAX_CHART_SERIES) {
    return fail(`At most ${MAX_CHART_SERIES} series fit in one chart.`);
  }
  if (type === 'pie' && raw.length !== 1) {
    return fail('A pie chart takes exactly 1 series (the slice values).');
  }
  const series: ChartSeries[] = [];
  const seen = new Set<string>();
  for (const [i, s] of raw.entries()) {
    if (!isRecord(s)) return fail(`Series ${i + 1} is not an object.`);
    const key = text(s.key).slice(0, MAX_KEY);
    if (!key) return fail(`Series ${i + 1} needs a key.`);
    if (seen.has(key)) return fail(`Series key "${key}" is used twice.`);
    seen.add(key);
    series.push({ key, label: text(s.label).slice(0, MAX_LABEL) || key });
  }
  return { ok: true, value: series };
}

function checkData(
  raw: unknown,
  type: ChartType,
  xKey: string,
  series: ChartSeries[],
): Checked<Record<string, ChartCell>[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail(`A ${type} chart needs data: at least one row.`);
  }
  if (raw.length > MAX_CHART_POINTS) {
    return fail(
      `At most ${MAX_CHART_POINTS} data points fit in one chart (${raw.length} given). Group them (by week or month) or show the top ones.`,
    );
  }
  const rows: Record<string, ChartCell>[] = [];
  for (const [i, r] of raw.entries()) {
    if (!isRecord(r)) return fail(`Row ${i + 1} is not an object.`);
    const x = r[xKey];
    if (typeof x !== 'string' && !finite(x)) {
      return fail(`Row ${i + 1} has no "${xKey}" label.`);
    }
    const row: Record<string, ChartCell> = {
      [xKey]: typeof x === 'string' ? x.slice(0, MAX_LABEL) : x,
    };
    for (const s of series) {
      const v = r[s.key];
      if (v === null || v === undefined) {
        row[s.key] = null;
        continue;
      }
      if (!finite(v)) {
        return fail(`Row ${i + 1}: "${s.key}" must be a number or null.`);
      }
      if (type === 'pie' && v < 0) {
        return fail(`Row ${i + 1}: a pie slice cannot be negative.`);
      }
      row[s.key] = v;
    }
    // Built from the plotted keys only: nothing else rides along to the chat.
    rows.push(row);
  }
  return { ok: true, value: rows };
}

/**
 * The chart to draw, or why it cannot be drawn. Pure: the tool, the
 * persistence (maestro-artifacts.ts) and the specs all run this.
 */
export function validateChart(args: unknown): ShowChartResult {
  const bad = (message: string): ShowChartResult => ({
    kind: 'chart',
    ok: false,
    message,
  });
  if (!isRecord(args)) return bad('No chart was given.');
  const type = args.type as ChartType;
  if (!(CHART_TYPES as readonly string[]).includes(type)) {
    return bad(`type must be one of ${CHART_TYPES.join(', ')}.`);
  }
  const title = text(args.title).slice(0, MAX_TITLE);
  if (!title) return bad('A chart needs a title.');
  const subtitle = text(args.subtitle).slice(0, MAX_SUBTITLE);
  const unit = unitOf(args.unit);
  const currency = text(args.currency).toUpperCase();
  if (currency && !/^[A-Z]{3}$/.test(currency)) {
    return bad('currency must be a 3-letter ISO code, e.g. USD or PKR.');
  }
  const base = {
    type,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(unit ? { unit } : {}),
    ...(currency ? { currency } : {}),
  };

  if (type === 'kpi') {
    const kpis = checkKpis(args.kpis);
    if (!kpis.ok) return bad(kpis.message);
    return { kind: 'chart', ok: true, chart: { ...base, kpis: kpis.value } };
  }

  const xKey = text(args.xKey).slice(0, MAX_KEY);
  if (!xKey) {
    return bad(
      type === 'pie'
        ? 'A pie chart needs xKey: the key holding each slice label.'
        : `A ${type} chart needs xKey: the key holding each x-axis label.`,
    );
  }
  const series = checkSeries(args.series, type);
  if (!series.ok) return bad(series.message);
  if (series.value.some((s) => s.key === xKey)) {
    return bad('xKey cannot also be a series key.');
  }
  const data = checkData(args.data, type, xKey, series.value);
  if (!data.ok) return bad(data.message);
  return {
    kind: 'chart',
    ok: true,
    chart: { ...base, xKey, series: series.value, data: data.value },
  };
}

/** A value as a person reads it, in the chart's unit. */
export function formatChartValue(
  value: number,
  unit: ChartUnit | undefined,
  currency: string | undefined,
): string {
  const n = value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (unit === 'percent') return `${n}%`;
  if (unit === 'currency') return currency ? `${currency} ${n}` : n;
  return n;
}

const SUMMARY_TOP = 5;

/**
 * The chart as a few plain-text lines, for a chat bridge that cannot draw
 * it: the title, then the KPI values, or the top values of the first series
 * (bar/pie), or its latest and highest point (line/area).
 */
export function chartSummaryText(chart: MaestroChart): string {
  const lines = [chart.title];
  const fmt = (v: number, unit?: ChartUnit) =>
    formatChartValue(v, unit ?? chart.unit, chart.currency);

  if (chart.type === 'kpi') {
    for (const k of chart.kpis ?? []) {
      const delta =
        k.delta !== undefined
          ? ` (${k.delta > 0 ? '+' : ''}${fmt(k.delta, 'percent')}${
              k.deltaLabel ? ` ${k.deltaLabel}` : ''
            })`
          : '';
      lines.push(`${k.label}: ${fmt(k.value, k.unit)}${delta}`);
    }
    return lines.join('\n');
  }

  const first = chart.series?.[0];
  const xKey = chart.xKey;
  if (!first || !xKey) return lines.join('\n');
  const points = (chart.data ?? [])
    .map((r) => ({ x: String(r[xKey]), v: r[first.key] }))
    .filter((p): p is { x: string; v: number } => typeof p.v === 'number');
  if (points.length === 0) return lines.join('\n');

  if (chart.type === 'line' || chart.type === 'area') {
    const latest = points[points.length - 1];
    const peak = points.reduce((a, b) => (b.v > a.v ? b : a));
    lines.push(`${first.label}, latest (${latest.x}): ${fmt(latest.v)}`);
    lines.push(`${first.label}, highest (${peak.x}): ${fmt(peak.v)}`);
    return lines.join('\n');
  }

  const top = [...points].sort((a, b) => b.v - a.v).slice(0, SUMMARY_TOP);
  for (const p of top) lines.push(`${p.x}: ${fmt(p.v)}`);
  return lines.join('\n');
}

const CELL = z.union([z.string(), z.number(), z.null()]);

export function createShowChartTools(): AgentToolDefinition[] {
  return [
    {
      name: 'show_chart',
      description:
        'Draw a chart or KPI tiles in the chat from numbers you ALREADY have ' +
        '(from insights, reports, planner counts, a table you built). It reads ' +
        'and saves nothing. Use it for numbers over time (line/area), comparing ' +
        'a few things (bar), shares of a whole (pie), and headline metrics ' +
        '(kpi tiles). Never invent numbers to fill a chart.\n\n' +
        'bar/line/area: `data` rows each hold the x label under `xKey` and one ' +
        'number (or null) per `series` key. pie: exactly 1 series; `xKey` names ' +
        'each slice. kpi: only `kpis`. percent values are percentages (12.5 means ' +
        '12.5%). The chart is drawn by the app: do not repeat every number in ' +
        'your reply, just say what it shows.',
      inputSchema: {
        type: z.enum(CHART_TYPES).describe('The kind of chart.'),
        title: z.string().min(1).max(MAX_TITLE).describe('Short title.'),
        subtitle: z
          .string()
          .max(MAX_SUBTITLE)
          .optional()
          .describe('Optional line under the title, e.g. the date range.'),
        xKey: z
          .string()
          .max(MAX_KEY)
          .optional()
          .describe(
            'Key of the x-axis label (bar/line/area) or slice label (pie).',
          ),
        series: z
          .array(
            z.object({
              key: z.string().max(MAX_KEY),
              label: z.string().max(MAX_LABEL),
            }),
          )
          .max(MAX_CHART_SERIES)
          .optional()
          .describe('The numeric keys to plot, each with a display label.'),
        data: z
          .array(z.record(z.string(), CELL))
          .max(MAX_CHART_POINTS)
          .optional()
          .describe(`Up to ${MAX_CHART_POINTS} rows.`),
        unit: z
          .enum(CHART_UNITS)
          .optional()
          .describe('How the values read. Default number.'),
        currency: z
          .string()
          .length(3)
          .optional()
          .describe('ISO 4217 code when unit is currency, e.g. USD.'),
        kpis: z
          .array(
            z.object({
              label: z.string().max(MAX_LABEL),
              value: z.number(),
              unit: z.enum(CHART_UNITS).optional(),
              delta: z
                .number()
                .optional()
                .describe(
                  'PERCENT change vs the previous period, always in percent points whatever the unit (12.5 = +12.5%). The card shows it as a % badge.',
                ),
              deltaLabel: z
                .string()
                .max(MAX_LABEL)
                .optional()
                .describe('e.g. "vs last week".'),
            }),
          )
          .max(MAX_CHART_KPIS)
          .optional()
          .describe(`kpi only: up to ${MAX_CHART_KPIS} tiles.`),
      },
      policy: POLICY,
      handler: (args): Promise<ShowChartResult> =>
        Promise.resolve(validateChart(args)),
    },
  ];
}
