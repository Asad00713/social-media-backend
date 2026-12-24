/**
 * The export_file and show_chart results a Maestro reply keeps, so the
 * download card and the chart are still there on reload.
 *
 * Stored in message metadata as `maestroFiles` (one entry per successful
 * export_file call of the turn, in order) and `maestroCharts` (one per
 * successful show_chart call). Built field by field from the tool result —
 * the file through its own fields, the chart through the same validator the
 * tool ran — so nothing else on the payload is stored. A failure stores
 * nothing: the reply already says what went wrong.
 *
 * Also the web sources a turn cited (`maestroWeb`): every web_search result
 * of the turn, each URL once, with the `citation` number the model cites.
 */

import { validateChart, type MaestroChart } from '../tools/show-chart.tools';
import type { MaestroFile } from '../tools/export-file.tools';
import { EXPORT_FORMATS, type ExportFormat } from '../tools/export-file.render';

export type { MaestroChart, MaestroFile };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

/** The file to store for one tool result, or null when it is not a made file. */
export function maestroFileOf(
  tool: string | undefined,
  data: unknown,
): MaestroFile | null {
  if (tool !== 'export_file' || !isRecord(data)) return null;
  if (data.kind !== 'file' || data.ok !== true || !isRecord(data.file)) {
    return null;
  }
  const f = data.file;
  const format = f.format as ExportFormat;
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) return null;
  const url = str(f.url);
  const name = str(f.name);
  if (!url || !name) return null;
  return {
    name,
    format,
    mime: str(f.mime),
    size: num(f.size),
    url,
    rows: num(f.rows),
  };
}

/** The chart to store for one tool result, or null when it is not a drawn chart. */
export function maestroChartOf(
  tool: string | undefined,
  data: unknown,
): MaestroChart | null {
  if (tool !== 'show_chart' || !isRecord(data)) return null;
  if (data.kind !== 'chart' || data.ok !== true) return null;
  const checked = validateChart(data.chart);
  return checked.ok ? checked.chart : null;
}

/** One web source a reply may cite as [citation]. */
export interface MaestroWebSource {
  title: string;
  url: string;
  content: string;
  citation: number;
}

/**
 * The turn's web sources so far, plus one web_search result's: each URL
 * once (the first time it came back, with its number), in citation order.
 * A result without a numeric citation (an old payload) is numbered after
 * the ones already held.
 */
export function mergeWebSources(
  held: MaestroWebSource[],
  results: unknown,
): MaestroWebSource[] {
  if (!Array.isArray(results)) return held;
  const out = [...held];
  const seen = new Set(out.map((s) => s.url));
  for (const r of results) {
    if (!isRecord(r)) continue;
    const url = str(r.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const citation =
      typeof r.citation === 'number' &&
      Number.isInteger(r.citation) &&
      r.citation > 0
        ? r.citation
        : Math.max(0, ...out.map((s) => s.citation)) + 1;
    // The same page under another #fragment shares its number: keep one.
    if (out.some((s) => s.citation === citation)) continue;
    out.push({ title: str(r.title), url, content: str(r.content), citation });
  }
  return out.sort((a, b) => a.citation - b.citation);
}
