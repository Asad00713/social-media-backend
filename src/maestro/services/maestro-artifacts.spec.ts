import {
  maestroChartOf,
  maestroFileOf,
  mergeWebSources,
} from './maestro-artifacts';

const FILE = {
  name: 'report.xlsx',
  format: 'xlsx',
  mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  size: 6400,
  url: 'https://cdn.example.com/maestro-exports/ws/id/report.xlsx',
  rows: 12,
};

describe('maestroFileOf', () => {
  it('stores a made file, field by field', () => {
    expect(
      maestroFileOf('export_file', {
        kind: 'file',
        ok: true,
        file: { ...FILE, extra: 'not stored' },
      }),
    ).toEqual(FILE);
  });

  it.each([
    [
      'a failure',
      'export_file',
      { kind: 'file', ok: false, message: 'too many rows' },
    ],
    ['another tool', 'search_media', { kind: 'file', ok: true, file: FILE }],
    ['another kind', 'export_file', { kind: 'media', ok: true, file: FILE }],
    [
      'an unknown format',
      'export_file',
      { kind: 'file', ok: true, file: { ...FILE, format: 'exe' } },
    ],
    [
      'no url',
      'export_file',
      { kind: 'file', ok: true, file: { ...FILE, url: '' } },
    ],
    ['no payload', 'export_file', null],
  ])('stores nothing for %s', (_label, tool, data) => {
    expect(maestroFileOf(tool, data)).toBeNull();
  });
});

describe('maestroChartOf', () => {
  const chart = {
    type: 'bar',
    title: 'Reach',
    xKey: 'c',
    series: [{ key: 'r', label: 'Reach' }],
    data: [{ c: 'IG', r: 5 }],
  };

  it('stores the chart re-validated', () => {
    expect(
      maestroChartOf('show_chart', { kind: 'chart', ok: true, chart }),
    ).toEqual(chart);
  });

  it('stores nothing for a failure, another tool, or a chart that no longer validates', () => {
    expect(
      maestroChartOf('show_chart', { kind: 'chart', ok: false, message: 'x' }),
    ).toBeNull();
    expect(
      maestroChartOf('export_file', { kind: 'chart', ok: true, chart }),
    ).toBeNull();
    expect(
      maestroChartOf('show_chart', {
        kind: 'chart',
        ok: true,
        chart: {
          ...chart,
          type: 'pie',
          series: [...chart.series, { key: 'z', label: 'Z' }],
        },
      }),
    ).toBeNull();
  });
});

describe('mergeWebSources', () => {
  const r = (url: string, citation: number) => ({
    title: url,
    url,
    content: 'c',
    citation,
  });

  it('keeps every source of the turn once, ordered by citation', () => {
    const first = mergeWebSources([], [r('a', 1), r('b', 2)]);
    const both = mergeWebSources(first, [r('c', 3), r('a', 1)]);
    expect(both.map((s) => [s.url, s.citation])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
  });

  it('a result with no citation is numbered after the ones held', () => {
    const held = mergeWebSources([], [r('a', 1)]);
    expect(
      mergeWebSources(held, [{ title: 't', url: 'b', content: '' }]).map(
        (s) => s.citation,
      ),
    ).toEqual([1, 2]);
  });

  it('ignores junk', () => {
    expect(mergeWebSources([], 'nope')).toEqual([]);
    expect(mergeWebSources([], [null, { url: '' }])).toEqual([]);
  });
});
