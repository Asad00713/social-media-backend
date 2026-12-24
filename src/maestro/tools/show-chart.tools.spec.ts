import {
  MAX_CHART_KPIS,
  MAX_CHART_POINTS,
  MAX_CHART_SERIES,
  chartSummaryText,
  createShowChartTools,
  validateChart,
  type MaestroChart,
} from './show-chart.tools';
import { policyFor } from './tool-policy';
import type { ToolContext } from '../maestro.types';

const ctx: ToolContext = { userId: 'u1', workspaceId: 'ws1' };

const bar = (over: Record<string, unknown> = {}) => ({
  type: 'bar',
  title: 'Reach by channel',
  xKey: 'channel',
  series: [{ key: 'reach', label: 'Reach' }],
  data: [
    { channel: 'Instagram', reach: 1200 },
    { channel: 'LinkedIn', reach: 800 },
    { channel: 'X', reach: null },
  ],
  ...over,
});

function message(r: ReturnType<typeof validateChart>): string {
  if (r.ok) throw new Error('expected a refusal');
  return r.message;
}

describe('show_chart', () => {
  it('is a read: R0, any member', () => {
    const [tool] = createShowChartTools();
    expect(tool.name).toBe('show_chart');
    expect(policyFor(tool.policy!, {})).toEqual({ access: 'read', risk: 'R0' });
  });

  it('returns the validated chart as its result', async () => {
    const [tool] = createShowChartTools();
    const out = await tool.handler(bar(), ctx);
    expect(out).toEqual({
      kind: 'chart',
      ok: true,
      chart: {
        type: 'bar',
        title: 'Reach by channel',
        xKey: 'channel',
        series: [{ key: 'reach', label: 'Reach' }],
        data: [
          { channel: 'Instagram', reach: 1200 },
          { channel: 'LinkedIn', reach: 800 },
          { channel: 'X', reach: null },
        ],
      },
    });
  });

  it('keeps only the plotted keys of each row', () => {
    const r = validateChart(
      bar({ data: [{ channel: 'IG', reach: 5, secret: 'token-ish' }] }),
    );
    expect(r.ok && r.chart.data).toEqual([{ channel: 'IG', reach: 5 }]);
  });

  describe('kpi', () => {
    it('needs kpis', () => {
      expect(
        message(validateChart({ type: 'kpi', title: 'This week' })),
      ).toMatch(/needs kpis/);
    });

    it('keeps the tiles and drops series/data', () => {
      const r = validateChart({
        type: 'kpi',
        title: 'This week',
        series: [{ key: 'x', label: 'x' }],
        kpis: [
          {
            label: 'Followers',
            value: 1200,
            delta: 35,
            deltaLabel: 'vs last week',
          },
          { label: 'Engagement', value: 4.2, unit: 'percent' },
        ],
      });
      expect(r).toEqual({
        kind: 'chart',
        ok: true,
        chart: {
          type: 'kpi',
          title: 'This week',
          kpis: [
            {
              label: 'Followers',
              value: 1200,
              delta: 35,
              deltaLabel: 'vs last week',
            },
            { label: 'Engagement', value: 4.2, unit: 'percent' },
          ],
        },
      });
    });

    it(`refuses more than ${MAX_CHART_KPIS} tiles`, () => {
      const kpis = Array.from({ length: MAX_CHART_KPIS + 1 }, (_, i) => ({
        label: `K${i}`,
        value: i,
      }));
      expect(message(validateChart({ type: 'kpi', title: 't', kpis }))).toMatch(
        /At most 6/,
      );
      expect(
        validateChart({ type: 'kpi', title: 't', kpis: kpis.slice(1) }).ok,
      ).toBe(true);
    });

    it('a tile needs a numeric value', () => {
      expect(
        message(
          validateChart({
            type: 'kpi',
            title: 't',
            kpis: [{ label: 'A', value: '12' }],
          }),
        ),
      ).toMatch(/numeric value/);
    });
  });

  describe('bar / line / area / pie', () => {
    it.each(['bar', 'line', 'area'])('%s needs data and series', (type) => {
      expect(message(validateChart(bar({ type, data: [] })))).toMatch(
        /needs data/,
      );
      expect(message(validateChart(bar({ type, series: [] })))).toMatch(
        /needs series/,
      );
      expect(message(validateChart(bar({ type, xKey: '' })))).toMatch(
        /needs xKey/,
      );
    });

    it('pie takes exactly one series, and xKey names the slices', () => {
      const two = [
        { key: 'a', label: 'A' },
        { key: 'b', label: 'B' },
      ];
      expect(message(validateChart(bar({ type: 'pie', series: two })))).toMatch(
        /exactly 1 series/,
      );
      expect(message(validateChart(bar({ type: 'pie', xKey: '' })))).toMatch(
        /slice label/,
      );
      expect(validateChart(bar({ type: 'pie' })).ok).toBe(true);
    });

    it('a pie slice cannot be negative', () => {
      expect(
        message(
          validateChart(
            bar({ type: 'pie', data: [{ channel: 'IG', reach: -1 }] }),
          ),
        ),
      ).toMatch(/negative/);
    });

    it(`refuses more than ${MAX_CHART_SERIES} series and ${MAX_CHART_POINTS} points`, () => {
      const series = Array.from({ length: MAX_CHART_SERIES + 1 }, (_, i) => ({
        key: `s${i}`,
        label: `S${i}`,
      }));
      expect(message(validateChart(bar({ series })))).toMatch(
        /At most 6 series/,
      );
      const data = Array.from({ length: MAX_CHART_POINTS + 1 }, (_, i) => ({
        channel: `d${i}`,
        reach: i,
      }));
      expect(message(validateChart(bar({ data })))).toMatch(
        /At most 60 data points/,
      );
      expect(validateChart(bar({ data: data.slice(1) })).ok).toBe(true);
    });

    it('a series value must be a number or null', () => {
      expect(
        message(
          validateChart(bar({ data: [{ channel: 'IG', reach: '1,200' }] })),
        ),
      ).toMatch(/number or null/);
    });

    it('refuses a bad currency code and an unknown type', () => {
      expect(message(validateChart(bar({ currency: 'dollars' })))).toMatch(
        /ISO/,
      );
      expect(message(validateChart(bar({ type: 'radar' })))).toMatch(
        /type must be/,
      );
      expect(message(validateChart(bar({ title: '  ' })))).toMatch(/title/);
    });
  });

  describe('chartSummaryText (bridges)', () => {
    it('a bar chart lists the top values, highest first', () => {
      const r = validateChart(bar());
      expect(chartSummaryText((r as { chart: MaestroChart }).chart)).toBe(
        'Reach by channel\nInstagram: 1,200\nLinkedIn: 800',
      );
    });

    it('KPI tiles read as label: value (delta)', () => {
      const r = validateChart({
        type: 'kpi',
        title: 'This week',
        unit: 'percent',
        kpis: [
          {
            label: 'Engagement',
            value: 4.2,
            delta: 0.5,
            deltaLabel: 'vs last week',
          },
        ],
      });
      expect(chartSummaryText((r as { chart: MaestroChart }).chart)).toBe(
        'This week\nEngagement: 4.2% (+0.5% vs last week)',
      );
    });

    it('a KPI delta is always a percent change, even on a currency tile', () => {
      const r = validateChart({
        type: 'kpi',
        title: 'Revenue',
        unit: 'currency',
        currency: 'USD',
        kpis: [{ label: 'Sales', value: 1200, delta: 12.5 }],
      });
      const text = chartSummaryText((r as { chart: MaestroChart }).chart);
      expect(text).toContain('(+12.5%)');
      expect(text).not.toContain('$12.5');
    });

    it('a line chart gives the latest and the highest point', () => {
      const r = validateChart({
        type: 'line',
        title: 'Followers',
        xKey: 'day',
        series: [{ key: 'f', label: 'Followers' }],
        data: [
          { day: 'Mon', f: 10 },
          { day: 'Tue', f: 30 },
          { day: 'Wed', f: 20 },
        ],
      });
      expect(chartSummaryText((r as { chart: MaestroChart }).chart)).toBe(
        'Followers\nFollowers, latest (Wed): 20\nFollowers, highest (Tue): 30',
      );
    });
  });
});
